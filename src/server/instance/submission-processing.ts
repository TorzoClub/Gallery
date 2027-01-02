import fs from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { timeout } from 'vait'
import type { GalleryID } from '../common/ID'
import { uuidv7 } from '../common/uuid'
import { photoThumbFilename, photoVariantFilename } from '../common/image-name'
import type { InstanceConfig } from '../config/instance'
import type { Photo } from '../core/Photo'
import type { Pool, PhotoUpdateInput } from '../core/Pool'
import type { Logger } from '../logger'
import type { Storage } from '../storage'
import { fileExists } from '../storage/fs'
import { PHOTO_PROCESSING_FAILURE_LIMIT } from '../../shared/photo-processing'
import type { ImagePipeline } from './prepare-photo'
import { previewFromThumb, removePreview, type Preview } from './photo-preview'

type Stage = 'thumb' | 'sdr' | 'hdr'
type Options = {
  storage: Storage
  images: ImagePipeline
  logger: Logger
  stageDelayMs: number
  pool(): Pool
  config(): InstanceConfig
  update(gallery: GalleryID, original: Photo, patch: PhotoUpdateInput): Promise<boolean>
}

// Photo 是队列的持久化记录。临时产物只由当前进程持有，重启时从最后发布的阶段继续。
export function createSubmissionProcessing(options: Options) {
  const { storage, images, logger } = options
  type ActiveEntry = {
    generation: number
    key: string
    identity: string
    promise: Promise<void>
  }
  const active = new Map<number, ActiveEntry>()
  const generations = new Map<number, number>()
  const delayed = new Set<() => void>()
  let closing = false

  function photoKey(id: number): string {
    return `photo:${id}`
  }

  function photoIdentity(photo: Photo): string {
    return [photo.id, photo.src, photo.submission_key ?? ''].join('|')
  }

  // 演示时只推迟发布，不持有转换队列。关服时立即放行，由 current() 阻止过期结果落盘。
  async function delayStage() {
    const { promise, resolve } = Promise.withResolvers<void>()
    delayed.add(resolve)
    try {
      await Promise.race([timeout(options.stageDelayMs), promise])
    } finally {
      delayed.delete(resolve)
    }
  }

  function launch(gallery: GalleryID, original: Photo, fresh: boolean, replace: boolean) {
    const generation = (generations.get(original.id) ?? 0) + 1
    generations.set(original.id, generation)
    const key = photoKey(original.id)
    if (replace) images.sequence.cancel(key)
    const lookup = () => options.pool().galleries.get(gallery)?.photos.get(original.id)
    const history = (original.processing_status ?? 'READY') === 'READY'
    const current = () => {
      const photo = lookup()
      return !closing && generations.get(original.id) === generation && photo?.src === original.src &&
        photo.submission_key === original.submission_key &&
        (history || photo.processing_status !== 'READY')
        ? photo : undefined
    }

    let sample: Preview | undefined
    async function sampleThumb(filename: string) {
      if (!current()) return
      try {
        sample = await previewFromThumb(storage, original.id, filename)
      } catch (error) {
        logger.warn('preview unavailable', { photo_id: original.id, error: String(error) })
      }
    }

    async function render(stage: Stage, target: string): Promise<boolean> {
      // 新 ID 没有旧产物，释放投稿意向前同步排入 P0；重启、重试才检查断点。
      const newThumb = fresh && stage === 'thumb'
      fresh = false
      if (!newThumb && await fileExists(target)) {
        if (stage === 'thumb') await images.sequence(() => sampleThumb(target), 0, key)
        return true
      }
      const output_path = storage.tempPath(`${uuidv7()}.avif`)
      const started = performance.now()
      try {
        const written = await images.sequence.run(
          {
            stage, source_path: storage.imagePath('source', original.src), output_path,
            temp_dir: storage.paths.temp, format: original.format, config: options.config(),
          },
          stage === 'thumb' ? 0 : stage === 'sdr' ? 1 : 2,
          stage === 'thumb' ? () => sampleThumb(output_path) : undefined,
          key,
        )
        if (options.stageDelayMs && current()) await delayStage()
        if (!written || !current()) {
          return false
        }
        await fs.rename(output_path, target)
        if (!closing && lookup()?.src !== original.src) {
          await fs.rm(target, { force: true })
          return false
        }
        return true
      } finally {
        await fs.rm(output_path, { force: true })
        logger.info('submission stage including queue', {
          photo_id: original.id, stage, duration_ms: Math.round(performance.now() - started),
        })
      }
    }

    async function processPhoto() {
      const thumb = storage.imagePath('thumb', photoThumbFilename(original.src))
      const sdr = storage.imagePath('optimized', photoVariantFilename(original.src, 'sdr'))
      const hdr = storage.imagePath('optimized', photoVariantFilename(original.src, 'hdr'))
      for (;;) {
        const photo = current()
        if (!photo) return
        const status = photo.processing_status ?? 'READY'
        try {
          if (status === 'RECEIVED' || status === 'READY') {
            if (status === 'READY') {
              await images.sequence(() => sampleThumb(thumb), 3, key)
              if (!sample) return
            } else if (!await render('thumb', thumb)) {
              if (sample && !closing && sample.preview_url !== lookup()?.preview_url) await removePreview(storage, sample.preview_url)
              return
            }
            const updated = await options.update(gallery, photo, {
              ...sample, processing_failures: 0,
              processing_status: status === 'READY' ? 'READY' : 'THUMB_READY',
            })
            if (!updated && sample && sample.preview_url !== lookup()?.preview_url && !closing) {
              await removePreview(storage, sample.preview_url)
            }
            if (!updated || status === 'READY') {
              return
            }
            continue
          }

          if (!await fileExists(thumb)) {
            await options.update(gallery, photo, { processing_status: 'RECEIVED' })
            continue
          }
          if (!await render('sdr', sdr) || !current()) {
            return
          }
          let has_hdr_optimized = false
          if (['jpg', 'avif', 'heic', 'png'].includes(photo.format)) {
            try {
              has_hdr_optimized = await render('hdr', hdr)
            } catch (error) {
              if (!current()) {
                return
              }
              logger.warn('HDR processing failed; using SDR', { photo_id: photo.id, error: String(error) })
            }
          }
          if (current()) {
            await options.update(gallery, photo, { processing_status: 'READY', has_hdr_optimized, processing_failures: 0 })
          }
          return
        } catch (error) {
          if (!current() || status === 'READY') {
            return
          }
          const failures = (photo.processing_failures ?? 0) + 1
          logger.error('submission stage failed', { photo_id: photo.id, failures, error: String(error) })
          if (!await options.update(gallery, photo, { processing_failures: failures }) ||
              failures >= PHOTO_PROCESSING_FAILURE_LIMIT) {
            return
          }
        }
      }
    }

    const work = processPhoto().catch(error => {
      logger.error('submission update failed', { photo_id: original.id, error: String(error) })
    }).finally(() => {
      if (active.get(original.id)?.generation === generation) {
        active.delete(original.id)
      }
    })
    active.set(original.id, {
      generation,
      key,
      identity: photoIdentity(original),
      promise: work,
    })
  }

  function start(gallery: GalleryID, original: Photo, fresh = false) {
    if (closing || active.has(original.id) ||
        (original.processing_failures ?? 0) >= PHOTO_PROCESSING_FAILURE_LIMIT) {
      return
    }
    launch(gallery, original, fresh, false)
  }

  // 换图受理后旧任务注定作废：取消同相片的旧任务（包括正在跑的旧 P0），再从新原图重新排 P0。
  function restart(gallery: GalleryID, original: Photo) {
    if (closing || (original.processing_failures ?? 0) >= PHOTO_PROCESSING_FAILURE_LIMIT ||
        (original.processing_status ?? 'READY') === 'READY') {
      return
    }
    const existing = active.get(original.id)
    if (existing?.identity === photoIdentity(original)) {
      return
    }
    launch(gallery, original, true, true)
  }

  async function restore() {
    const pool = options.pool()
    await images.recoverReceipts(pool)
    const history: [GalleryID, Photo][] = []
    for (const gallery of pool.galleries.values()) {
      for (const photo of gallery.photos.values()) {
        if ((photo.processing_status ?? 'READY') !== 'READY') {
          start(gallery.id, photo)
        } else if (!photo.average_color || !photo.preview_url) {
          history.push([gallery.id, photo])
        }
      }
    }
    // 历史补色逐张排入，避免一次排入整个图库，挤占新任务和启动时间。
    async function backfill() {
      for (const [gallery, photo] of history) {
        if (closing) {
          return
        }
        start(gallery, photo)
        await active.get(photo.id)
      }
    }
    void backfill()
  }

  return {
    start, restart, restore,
    async close() {
      closing = true
      for (const release of delayed) release()
      await images.close()
      await Promise.all([...active.values()].map(entry => entry.promise))
    },
  }
}
