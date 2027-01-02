import fs from 'node:fs/promises'
import path from 'node:path'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import {
  type GalleryID,
  type MemberID,
  type PhotoID,
} from '../common/ID'
import {
  badRequest,
  notFound,
} from '../common/error'
import {
  avatarThumbFilename,
  formatFromFilename,
  legacyPhotoVariantFilename,
  legacyUnversionedPhotoFilenames,
  photoThumbFilename,
  photoVariantFilename,
} from '../common/image-name'
import { crc32ToHex } from '../common/crc32'
import { isUuidV7, uuidV7Timestamp, uuidv7 } from '../common/uuid'
import { type PhotoDraft } from '../core/Photo'
import { type Pool } from '../core/Pool'
import { type InstanceConfig } from '../config/instance'
import { type Storage } from '../storage'
import { ensureDir, fileExists } from '../storage/fs'
import { type Logger } from '../logger'
import {
  assertDerivableImage,
  readImageInfo,
  type ImageInfo,
} from '../storage/image'
import type { ImageTask } from './image-process'
import { CreateImageSequence } from './image-sequence'
import { previewFromThumb, savePreview, removePreview, type PreviewInput } from './photo-preview'

export const TEMP_IMAGE_TTL_MS = 24 * 60 * 60 * 1000
export const TEMP_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000

export type TempImage = {
  temp_id: string
  width: number
  height: number
  format: string
  size: number
  crc32: number
}

type PreparedImage = {
  src: string
  width: number
  height: number
  has_hdr_optimized: boolean
  discard(): Promise<void>
}

export type PreparedPhoto = PhotoDraft & {
  discard(): Promise<void>
}

export type PreparedPhotoReplacement =
  | { same_content: true; old_src: string; discard(): Promise<void> }
  | { same_content: false; old_src: string; draft: PhotoDraft; marker: string; discard(): Promise<void> }

export type PreparedAvatar = {
  member_id: MemberID
  avatar_src: string
  discard(): Promise<void>
}

export type ImagePipeline = {
  sequence: ReturnType<typeof CreateImageSequence>
  receivePhoto(input: {
    gallery_id: GalleryID
    photo_id: PhotoID
    temp_id: string
    desc: string
    member_id: MemberID
    preview?: PreviewInput
  }): Promise<PreparedPhoto>
  receiveReplacement(input: {
    gallery_id: GalleryID
    photo_id: PhotoID
    temp_id: string
    desc: string
    index: number
    member_id: MemberID
    old_src: string
    old_preview_url: string | null
    preview?: PreviewInput
  }): Promise<PreparedPhotoReplacement>
  recoverReceipts(pool: Pool): Promise<void>
  finishReceipt(src: string): Promise<void>
  finishReplacement(pool: Pool, new_src: string): Promise<void>
  storeTempImage(input: {
    stream: Readable
    temp_id: string
    format: string
    crc32: Promise<number>
  }): Promise<TempImage>
  preparePhoto(input: {
    gallery_id: GalleryID
    photo_id: PhotoID
    temp_id: string
    desc: string
    index: number
    member_id: MemberID
  }): Promise<PreparedPhoto>
  prepareAvatar(input: {
    member_id: MemberID
    temp_id: string
  }): Promise<PreparedAvatar>
  refreshThumb(source_filename: string): Promise<boolean>
  preview(photo_id: PhotoID, src: string): Promise<Awaited<ReturnType<typeof previewFromThumb>> | undefined>
  refreshAvatar(source_filename: string): Promise<void>
  collectGarbage(prev: Pool, next: Pool): Promise<void>
  cleanupStaleTemps(): Promise<void>
  close(): Promise<void>
}

type TempMetadata = {
  crc32: number
  format: string
  size: number
  width: number
  height: number
}

function sourceNamesOfPool(pool: Pool): Set<string> {
  const used = new Set<string>()
  pool.galleries.forEach((gallery) => {
    gallery.photos.forEach((photo) => used.add(photo.src))
  })
  pool.members.forEach((member) => used.add(member.avatar_src))
  return used
}

function previewUrlsOfPool(pool: Pool): Set<string> {
  const used = new Set<string>()
  pool.galleries.forEach((gallery) => {
    gallery.photos.forEach((photo) => {
      if (photo.preview_url) used.add(photo.preview_url)
    })
  })
  return used
}

export function createImagePipeline(options: {
  storage: Storage
  getConfig: () => InstanceConfig
  logger?: Logger
  now?: () => number
  cleanup_interval_ms?: number
  image_processing_timeout_ms?: number
}): ImagePipeline {
  const { storage, getConfig, logger } = options
  const now = options.now ?? Date.now
  const cleanup_interval_ms = options.cleanup_interval_ms ?? TEMP_CLEANUP_INTERVAL_MS
  const temp_metadata = new Map<string, TempMetadata>()
  const imageSequence = CreateImageSequence(logger, options.image_processing_timeout_ms)
  let closing = false
  let cleanup_promise: Promise<void> | null = null

  async function storeTempImage(input: {
    stream: Readable
    temp_id: string
    format: string
    crc32: Promise<number>
  }): Promise<TempImage> {
    if (!isUuidV7(input.temp_id)) {
      throw badRequest('非法的 temp_id')
    }
    const format = formatFromFilename(`upload.${input.format}`)
    if (format === null || format !== input.format) {
      throw badRequest('不支持的图片格式')
    }

    const temp_filename = `${input.temp_id}.${format}`
    const temp_path = storage.tempPath(temp_filename)

    try {
      await pipeline(
        input.stream,
        createWriteStream(temp_path, { flags: 'wx', mode: 0o600 }),
      )
      const crc32 = await input.crc32
      const info = await readImageInfo(temp_path)
      if (info.format !== format) {
        throw badRequest(`图片实际格式(${info.format})与扩展名(${format})不一致`)
      }
      // 太长的图在上传这一步就拒绝，不等到投稿 / 保存时才在生成缩略图时失败
      assertDerivableImage(info, getConfig())
      const stat = await fs.stat(temp_path)
      temp_metadata.set(input.temp_id, {
        crc32,
        format: info.format,
        size: stat.size,
        width: info.width,
        height: info.height,
      })
      return {
        temp_id: input.temp_id,
        width: info.width,
        height: info.height,
        format: info.format,
        size: stat.size,
        crc32,
      }
    } catch (error) {
      await fs.rm(temp_path, { force: true })
      temp_metadata.delete(input.temp_id)
      throw error
    }
  }

  async function cleanupLegacyPhotoVariants(
    source_filename: string,
    kind: 'optimized' | 'thumb',
    variant: 'sdr' | 'hdr',
  ): Promise<void> {
    const legacy_variant = legacyPhotoVariantFilename(source_filename, variant)
    const current_variant = kind === 'optimized'
      ? photoVariantFilename(source_filename, variant)
      : photoThumbFilename(source_filename)
    if (legacy_variant !== current_variant) {
      await fs.rm(storage.imagePath(kind, legacy_variant), { force: true })
    }
    // Early AVIF naming used -sdr.avif in the thumb directory.
    if (kind === 'thumb') {
      const old_avif_variant = photoVariantFilename(source_filename, variant)
      if (old_avif_variant !== current_variant) {
        await fs.rm(storage.imagePath(kind, old_avif_variant), { force: true })
      }
    }
    const legacy_names = legacyUnversionedPhotoFilenames(source_filename)
      .filter(name => kind !== 'thumb' || name !== photoThumbFilename(source_filename))
    for (const legacy_name of legacy_names) {
      await fs.rm(storage.imagePath(kind, legacy_name), { force: true })
    }
  }

  async function prepareImage(input: {
    temp_filename: string
    format: string
    crc32: number
    prefix: string
    kind: 'photo' | 'avatar'
  }): Promise<PreparedImage> {
    const temp_path = storage.tempPath(input.temp_filename)
    const source_filename = `${input.prefix}-${crc32ToHex(input.crc32)}.${input.format}`
    const source_path = storage.imagePath('source', source_filename)
    const source_existed = await fileExists(source_path)
    let source_created = false
    let hdr_created = false
    let discarded = false

    type DerivedFile = {
      kind: 'optimized' | 'thumb'
      variant: 'sdr' | 'hdr'
      path: string
      existed: boolean
      created: boolean
    }

    const derived: DerivedFile[] = []

    const discard = async (): Promise<void> => {
      if (discarded) {
        return
      }
      discarded = true
      if (source_created) {
        await fs.rm(source_path, { force: true })
      }
      const hdr_path = storage.imagePath('optimized', photoVariantFilename(source_filename, 'hdr'))
      if (hdr_created) {
        await fs.rm(hdr_path, { force: true })
      }
      for (const file of derived) {
        if (file.created) {
          await fs.rm(file.path, { force: true })
        }
      }
    }

    try {
      if (!source_existed) {
        const staging = storage.tempPath(`${uuidv7()}.${input.format}`)
        try {
          await fs.copyFile(temp_path, staging)
          await fs.rename(staging, source_path)
        } finally {
          await fs.rm(staging, { force: true })
        }
        source_created = true
      }

      const source_info = source_existed
        ? await readImageInfo(source_path)
        : await readImageInfo(temp_path)

      if (input.kind === 'photo') {
        const target = storage.imagePath(
          'optimized',
          photoVariantFilename(source_filename, 'sdr'),
        )
        derived.push({
          kind: 'optimized',
          variant: 'sdr',
          path: target,
          existed: await fileExists(target),
          created: false,
        })
        const thumb_target = storage.imagePath('thumb', photoThumbFilename(source_filename))
        derived.push({
          kind: 'thumb',
          variant: 'sdr',
          path: thumb_target,
          existed: await fileExists(thumb_target),
          created: false,
        })
      } else {
        const target = storage.imagePath('thumb', avatarThumbFilename(source_filename))
        derived.push({
          kind: 'thumb',
          variant: 'sdr',
          path: target,
          existed: await fileExists(target),
          created: false,
        })
      }

      for (const file of derived) {
        if (!source_created && file.existed) {
          continue
        }
        file.created = true
        const stage = file.kind === 'optimized' ? 'sdr' : input.kind === 'photo' ? 'thumb' : 'avatar'
        await convert(source_filename, source_info.format, stage, file.path)
      }

      let has_hdr_optimized = false
      if (input.kind === 'photo') {
        for (const variant of ['sdr', 'hdr'] as const) {
          await cleanupLegacyPhotoVariants(source_filename, 'optimized', variant)
          await cleanupLegacyPhotoVariants(source_filename, 'thumb', variant)
        }
        await cleanupLegacyPhotoVariants(source_filename, 'thumb', 'hdr')

        const hdr_path = storage.imagePath(
          'optimized',
          photoVariantFilename(source_filename, 'hdr'),
        )
        has_hdr_optimized = await fileExists(hdr_path)
        if (!has_hdr_optimized) {
          has_hdr_optimized = await refreshHdr(source_filename, source_info.format)
          hdr_created = has_hdr_optimized
        }

        await fs.rm(storage.imagePath('thumb', photoVariantFilename(source_filename, 'hdr')), {
          force: true,
        })
      } else if (source_filename !== avatarThumbFilename(source_filename)) {
        await fs.rm(storage.imagePath('thumb', source_filename), { force: true })
      }

      return {
        src: source_filename,
        width: source_info.width,
        height: source_info.height,
        has_hdr_optimized,
        discard,
      }
    } catch (error) {
      await discard()
      throw error
    }
  }

  async function loadTemp(temp_id: string): Promise<{
    meta: TempMetadata
    temp_filename: string
  }> {
    if (!isUuidV7(temp_id)) {
      throw badRequest('临时图片不存在或已过期')
    }
    const temp_filename = await storage.findTempFile(temp_id)
    const meta = temp_metadata.get(temp_id)
    if (meta === undefined || temp_filename === null) {
      throw badRequest('临时图片不存在或已过期')
    }
    temp_metadata.delete(temp_id)
    return { meta, temp_filename }
  }

  async function discardTemp(temp_id: string, temp_filename: string): Promise<void> {
    temp_metadata.delete(temp_id)
    await storage.removeTemp(temp_filename)
  }

  // 原图先于 gallery JSON 落盘。只回收有明确接收标记的文件，不能扫描删除其他孤立原图。
  const receipts = path.join(storage.paths.root, 'pending-receipts')
  const replacements = path.join(storage.paths.root, 'pending-replacements')
  async function finishReceipt(src: string): Promise<void> {
    await fs.rm(path.join(receipts, src), { force: true })
  }

  function replacementMarkerPath(new_src: string): string {
    return path.join(replacements, `${new_src}.json`)
  }

  // 旧图不能在新原图真正落盘前删除。替换标记让崩溃后的启动能按当前 Pool 判断：
  // 旧 source 已不再被引用就清理旧图；仍被引用（提交未发生）就只移除标记，保持旧图完整。
  async function cleanupReplacement(marker_path: string, pool: Pool): Promise<void> {
    let raw: string
    try {
      raw = await fs.readFile(marker_path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let marker: { old_source?: unknown; old_preview_url?: unknown }
    try {
      marker = JSON.parse(raw) as { old_source?: unknown; old_preview_url?: unknown }
    } catch (error) {
      throw new Error(`替换标记损坏: ${marker_path}`, { cause: error })
    }
    if (typeof marker.old_source === 'string' && !sourceNamesOfPool(pool).has(marker.old_source)) {
      await storage.removeImage(marker.old_source)
    }
    if (typeof marker.old_preview_url === 'string' &&
        !previewUrlsOfPool(pool).has(marker.old_preview_url)) {
      await removePreview(storage, marker.old_preview_url)
    }
    await fs.rm(marker_path, { force: true })
  }

  async function finishReplacement(pool: Pool, new_src: string): Promise<void> {
    if (!/^photo-\d+-\d+-[a-f0-9]{8}\.[a-z]+$/.test(new_src)) return
    await cleanupReplacement(replacementMarkerPath(new_src), pool)
  }

  async function recoverReceipts(pool: Pool): Promise<void> {
    await ensureDir(receipts)
    const used = sourceNamesOfPool(pool)
    for (const src of await fs.readdir(receipts)) {
      if (!/^photo-\d+-\d+-[a-f0-9]{8}\.[a-z]+$/.test(src)) {
        continue
      }
      if (!used.has(src)) {
        await storage.removeImage(src)
        await removePreview(storage, await fs.readFile(path.join(receipts, src), 'utf8'))
      }
      await finishReceipt(src)
    }
    await ensureDir(replacements)
    for (const name of await fs.readdir(replacements)) {
      if (!name.endsWith('.json')) continue
      await cleanupReplacement(path.join(replacements, name), pool)
    }
  }

  const receivePhoto: ImagePipeline['receivePhoto'] = async input => {
    const { meta, temp_filename } = await loadTemp(input.temp_id)
    const src = `photo-${input.gallery_id}-${input.photo_id}-${crc32ToHex(meta.crc32)}.${meta.format}`
    const source = storage.imagePath('source', src)
    let created = false
    let preview_url: string | undefined
    const discard = async () => {
      if (created) {
        await fs.rm(source, { force: true })
      }
      if (preview_url) {
        await removePreview(storage, preview_url)
      }
      await finishReceipt(src)
    }
    try {
      assertDerivableImage(meta, getConfig())
      const preview = input.preview ? await savePreview(storage, input.photo_id, input.preview) : undefined
      preview_url = preview?.preview_url
      await fs.writeFile(path.join(receipts, src), preview_url ?? '', { flag: 'wx', mode: 0o600 })
      // 同一 storage 内建立硬链接，避免读回或复制整张照片。
      await fs.link(storage.tempPath(temp_filename), source)
      created = true
      const handle = await fs.open(source, 'r')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
      return {
        id: input.photo_id, member_id: input.member_id, desc: input.desc, index: 0,
        src, width: meta.width, height: meta.height, has_hdr_optimized: false,
        processing_status: 'RECEIVED', ...preview, discard,
      }
    } catch (error) {
      await discard()
      throw error
    } finally {
      await discardTemp(input.temp_id, temp_filename)
    }
  }

  const receiveReplacement: ImagePipeline['receiveReplacement'] = async input => {
    const { meta, temp_filename } = await loadTemp(input.temp_id)
    const src = `photo-${input.gallery_id}-${input.photo_id}-${crc32ToHex(meta.crc32)}.${meta.format}`
    const source = storage.imagePath('source', src)
    let created = false
    let preview_url: string | undefined
    let marker_path: string | undefined
    const discard = async () => {
      if (created) {
        await fs.rm(source, { force: true })
      }
      if (preview_url && preview_url !== input.old_preview_url) {
        await removePreview(storage, preview_url)
      }
      await finishReceipt(src)
      if (marker_path !== undefined) {
        await fs.rm(marker_path, { force: true })
      }
    }
    try {
      assertDerivableImage(meta, getConfig())
      // 同一份字节重新上传：图片本身没有变化，不重建也不重置处理状态。
      if (src === input.old_src) {
        return { same_content: true, old_src: input.old_src, discard: async () => {} }
      }
      const preview = input.preview ? await savePreview(storage, input.photo_id, input.preview) : undefined
      preview_url = preview?.preview_url
      await fs.writeFile(path.join(receipts, src), preview_url ?? '', { flag: 'wx', mode: 0o600 })
      await ensureDir(replacements)
      marker_path = replacementMarkerPath(src)
      await fs.writeFile(marker_path, JSON.stringify({
        old_source: input.old_src,
        old_preview_url: input.old_preview_url,
      }), { flag: 'wx', mode: 0o600 })
      // 同一 storage 内建立硬链接，避免读回或复制整张照片。
      await fs.link(storage.tempPath(temp_filename), source)
      created = true
      const handle = await fs.open(source, 'r')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
      return {
        same_content: false,
        old_src: input.old_src,
        draft: {
          id: input.photo_id, member_id: input.member_id, desc: input.desc, index: input.index,
          src, width: meta.width, height: meta.height, has_hdr_optimized: false,
          processing_status: 'RECEIVED', processing_failures: 0,
          average_color: preview?.average_color ?? null,
          preview_url: preview?.preview_url ?? null,
        },
        marker: marker_path,
        discard,
      }
    } catch (error) {
      await discard()
      throw error
    } finally {
      await discardTemp(input.temp_id, temp_filename)
    }
  }

  const preview: ImagePipeline['preview'] = (id, src) => imageSequence(
    () => previewFromThumb(storage, id, storage.imagePath('thumb', photoThumbFilename(src))),
  ).catch(error => {
    logger?.warn('preview unavailable', { photo_id: id, error: String(error) })
    return undefined
  })

  async function preparePhoto(input: {
    gallery_id: GalleryID
    photo_id: PhotoID
    temp_id: string
    desc: string
    index: number
    member_id: MemberID
  }): Promise<PreparedPhoto> {
    const { meta, temp_filename } = await loadTemp(input.temp_id)
    try {
      const prepared = await prepareImage({
        temp_filename,
        format: meta.format,
        crc32: meta.crc32,
        prefix: `photo-${input.gallery_id}-${input.photo_id}`,
        kind: 'photo',
      })
      const sample = await preview(input.photo_id, prepared.src)
      return {
        ...sample,
        id: input.photo_id,
        index: input.index,
        desc: input.desc,
        src: prepared.src,
        width: prepared.width,
        height: prepared.height,
        has_hdr_optimized: prepared.has_hdr_optimized,
        member_id: input.member_id,
        discard: async () => {
          await prepared.discard()
          if (sample && !await fileExists(storage.imagePath('source', prepared.src))) {
            await removePreview(storage, sample.preview_url)
          }
        },
      }
    } finally {
      await discardTemp(input.temp_id, temp_filename)
    }
  }

  async function prepareAvatar(input: {
    member_id: MemberID
    temp_id: string
  }): Promise<PreparedAvatar> {
    const { meta, temp_filename } = await loadTemp(input.temp_id)
    try {
      const prepared = await prepareImage({
        temp_filename,
        format: meta.format,
        crc32: meta.crc32,
        prefix: `avatar-${Number(input.member_id)}`,
        kind: 'avatar',
      })
      return {
        member_id: input.member_id,
        avatar_src: prepared.src,
        discard: prepared.discard,
      }
    } finally {
      await discardTemp(input.temp_id, temp_filename)
    }
  }

  async function convert(
    source_filename: string, format: ImageInfo['format'], stage: ImageTask['stage'], target: string,
  ): Promise<boolean> {
    const source_path = storage.imagePath('source', source_filename)
    const staging = storage.tempPath(`${uuidv7()}.avif`)
    try {
      const written = await imageSequence.run({
        stage, source_path, output_path: staging, temp_dir: storage.paths.temp, format, config: getConfig(),
      }, 3)
      if (!await fileExists(source_path)) {
        throw notFound('原图不存在')
      }
      if (written) {
        await fs.rename(staging, target)
      }
      return written
    } finally {
      await fs.rm(staging, { force: true })
    }
  }

  async function refreshHdr(source_filename: string, format: ImageInfo['format']): Promise<boolean> {
    const hdr_path = storage.imagePath(
      'optimized',
      photoVariantFilename(source_filename, 'hdr'),
    )
    try {
      const written = await convert(source_filename, format, 'hdr', hdr_path)
      if (!written) {
        await fs.rm(hdr_path, { force: true })
      }
      return written
    } catch (error) {
      logger?.warn('HDR optimized generation failed; keeping existing file', {
        source: source_filename,
        error: error instanceof Error ? error.message : String(error),
      })
      return fileExists(hdr_path)
    }
  }

  async function refreshThumb(source_filename: string): Promise<boolean> {
    const { format } = await readImageInfo(storage.imagePath('source', source_filename))
    await convert(source_filename, format, 'sdr', storage.imagePath('optimized', photoVariantFilename(source_filename, 'sdr')))
    await cleanupLegacyPhotoVariants(source_filename, 'optimized', 'sdr')
    await convert(source_filename, format, 'thumb', storage.imagePath('thumb', photoThumbFilename(source_filename)))
    await cleanupLegacyPhotoVariants(source_filename, 'thumb', 'sdr')
    const has_hdr = await refreshHdr(source_filename, format)
    await fs.rm(storage.imagePath('thumb', photoVariantFilename(source_filename, 'hdr')), {
      force: true,
    })
    await cleanupLegacyPhotoVariants(source_filename, 'optimized', 'hdr')
    await cleanupLegacyPhotoVariants(source_filename, 'thumb', 'hdr')
    return has_hdr
  }

  async function refreshAvatar(source_filename: string): Promise<void> {
    const source_path = storage.imagePath('source', source_filename)
    const { format } = await readImageInfo(source_path)
    await convert(source_filename, format, 'avatar', storage.imagePath('thumb', avatarThumbFilename(source_filename)))
    if (source_filename !== avatarThumbFilename(source_filename)) {
      await fs.rm(storage.imagePath('thumb', source_filename), { force: true })
    }
  }

  async function collectGarbage(prev: Pool, next: Pool): Promise<void> {
    const prev_used = sourceNamesOfPool(prev)
    const next_used = sourceNamesOfPool(next)
    for (const source of prev_used) {
      if (!next_used.has(source)) {
        await storage.removeImage(source)
      }
    }
    for (const gallery of prev.galleries.values()) {
      const current = next.galleries.get(gallery.id)
      if (gallery === current) {
        continue
      }
      for (const photo of gallery.photos.values()) {
        if (photo.preview_url && current?.photos.get(photo.id)?.preview_url !== photo.preview_url) {
          await removePreview(storage, photo.preview_url)
        }
      }
    }
  }

  async function cleanupStaleTemps(): Promise<void> {
    if (closing) {
      return
    }
    if (cleanup_promise !== null) {
      return cleanup_promise
    }

    cleanup_promise = (async () => {
      const cutoff = now() - TEMP_IMAGE_TTL_MS
      let entries: string[]
      try {
        entries = await fs.readdir(storage.paths.temp)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return
        }
        throw error
      }

      for (const filename of entries) {
        const ext = path.extname(filename)
        const temp_id = filename.slice(0, filename.length - ext.length)
        if (formatFromFilename(filename) === null) {
          continue
        }
        const timestamp = uuidV7Timestamp(temp_id)
        if (timestamp === null || timestamp > cutoff) {
          continue
        }
        await storage.removeTemp(filename)
        temp_metadata.delete(temp_id)
      }
    })()

    try {
      await cleanup_promise
    } finally {
      cleanup_promise = null
    }
  }

  const cleanup_timer = setInterval(() => {
    void cleanupStaleTemps().catch(() => undefined)
  }, cleanup_interval_ms)
  cleanup_timer.unref()

  async function close(): Promise<void> {
    if (closing) {
      return
    }
    closing = true
    clearInterval(cleanup_timer)
    await imageSequence.close()
    if (cleanup_promise !== null) {
      await cleanup_promise
    }
  }

  return {
    sequence: imageSequence,
    receivePhoto,
    receiveReplacement,
    finishReceipt,
    finishReplacement,
    recoverReceipts,
    storeTempImage,
    preparePhoto,
    preview,
    prepareAvatar,
    refreshThumb,
    refreshAvatar,
    collectGarbage,
    cleanupStaleTemps,
    close,
  }
}
