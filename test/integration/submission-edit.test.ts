import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestContext, makePng, type TestContext } from '../helpers/app'
import * as workers from '../../src/server/instance/image-process'
import { crc32ToHex } from '../../src/server/common/crc32'
import { photoThumbFilename, photoVariantFilename } from '../../src/server/common/image-name'
import { PHOTO_PROCESSING_FAILED_TEXT } from '../../src/shared/photo-processing'
import type { PhotoDTO } from '../../src/shared/dto'

vi.mock(import('vait'), async importOriginal => {
  const actual = await importOriginal()
  return { ...actual, timeout: vi.fn(actual.timeout) }
})

let ctx: TestContext
let dir: string
const qq_num = 90101
const preview = { width: 1, height: 1, rgb: 'EjRW' }

afterEach(async () => {
  vi.restoreAllMocks()
  await ctx?.close()
  if (dir) await fs.rm(dir, { recursive: true, force: true })
})

async function setup() {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-edit-'))
  ctx = await createTestContext({ storage_path: dir })
  await ctx.createMember({ qq_num })
  const gallery = await ctx.createGallery()
  const photo = await ctx.submitPhoto({
    gallery_id: Number(gallery.id), qq_num, desc: 'old',
    image: await makePng(240, 160, { r: 210, g: 120, b: 80 }),
  })
  return {
    gallery_id: Number(gallery.id),
    photo: photo as unknown as PhotoDTO,
  }
}

function holdNextStage() {
  const gate = Promise.withResolvers<boolean>()
  const original = workers.startImageProcess
  const worker = vi.spyOn(workers, 'startImageProcess').mockImplementationOnce((task, sweep) => {
    const real = original(task, sweep)
    return {
      result: real.result.then(written => gate.promise.then(() => written)),
      stop(reason) { real.stop(reason); gate.reject(reason) },
      pause() { real.pause() },
      resume() { real.resume() },
    }
  })
  return { gate, worker }
}

async function waitReady(photo_id: number) {
  return vi.waitFor(async () => {
    const photo = (await ctx.adminPool()).galleries
      .flatMap(gallery => gallery.photos)
      .find(item => item.id === photo_id)
    expect(photo?.processing_status).toBe('READY')
    return photo!
  }, { timeout: 30_000, interval: 50 })
}

function editPayload(photo: PhotoDTO, upload: { temp_id: string }, desc = 'updated') {
  return {
    photo_id: photo.id,
    qq_num,
    desc,
    temp_id: upload.temp_id,
    request_id: randomUUID(),
    preview,
  }
}

function exists(file: string) {
  return fs.access(file).then(() => true, () => false)
}

function previewPath(url: string) {
  return ctx.storage.imagePath('thumb', url.slice('/images/thumb/'.length))
}

describe('fast submission edits', () => {
  it('accepts before conversion, removes the old image, preserves identity, and publishes stages', async () => {
    const { photo: old } = await setup()
    const oldPreview = old.preview_url!
    expect(oldPreview).toMatch(/^\/images\/thumb\/preview-/)
    const oldThumb = ctx.storage.imagePath('thumb', photoThumbFilename(old.src))
    const oldSdr = ctx.storage.imagePath('optimized', photoVariantFilename(old.src, 'sdr'))
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(true)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(old.src)))).toBe(true)
    expect(await exists(previewPath(oldPreview))).toBe(true)

    const upload = await ctx.uploadImage(await makePng(200, 300, { r: 40, g: 90, b: 180 }))
    const payload = editPayload(old, upload)
    const { gate, worker } = holdNextStage()
    const events: string[] = []
    const unsubscribe = ctx.instance.subscribePoolUpdates(event => {
      if (event.type === 'photos') {
        const photos = JSON.parse(event.json).galleries.flatMap((gallery: any) => gallery.photos)
        const photo = photos.find((item: any) => item.id === old.id)
        if (photo) events.push(photo.processing_status)
      }
    })

    const accepted = await ctx.mutate('acceptSubmissionEdit', payload)
    expect(accepted.status).toBe(200)
    const edited = accepted.body.data as PhotoDTO
    expect(edited).toMatchObject({
      id: old.id, index: old.index, member_id: old.member_id,
      desc: 'updated', processing_status: 'RECEIVED',
      thumb: '', thumb_url: '', src_optimized: '', src_optimized_hdr: null,
      average_color: '#123456',
    })
    expect(edited.src).not.toBe(old.src)
    expect(edited.member?.qq_num).toBeNull()
    expect(edited).not.toHaveProperty('processing_failures')
    expect(edited).not.toHaveProperty('submission_key')
    expect(edited).not.toHaveProperty('edit_key')
    expect(edited).not.toHaveProperty('edit_fingerprint')
    expect(JSON.stringify(accepted.body)).not.toContain(payload.request_id)

    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(false)
    expect(await exists(oldThumb)).toBe(false)
    expect(await exists(oldSdr)).toBe(false)
    expect(await exists(previewPath(oldPreview))).toBe(false)
    expect(await exists(ctx.storage.imagePath('source', edited.src))).toBe(true)
    expect(await exists(previewPath(edited.preview_url!))).toBe(true)
    const oldResponse = await ctx.app.request(`/images/source/${encodeURIComponent(old.src)}`)
    await oldResponse.arrayBuffer()
    expect(oldResponse.status).toBe(404)

    await vi.waitFor(() => expect(worker).toHaveBeenCalledOnce())
    expect(events).toEqual(['RECEIVED'])
    const replay_while_active = await ctx.mutate('acceptSubmissionEdit', payload)
    expect(replay_while_active.status).toBe(200)
    expect(replay_while_active.body.data).toMatchObject({
      id: edited.id, src: edited.src, processing_status: 'RECEIVED',
    })
    expect(worker).toHaveBeenCalledOnce()
    gate.resolve(true)
    const ready = await waitReady(edited.id)
    expect(ready.processing_status).toBe('READY')
    expect(ready.processing_failures).toBe(0)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(edited.src)))).toBe(true)
    expect(await exists(ctx.storage.imagePath('optimized', photoVariantFilename(edited.src, 'sdr')))).toBe(true)
    expect(events).toEqual(['RECEIVED', 'THUMB_READY', 'READY'])
    for (const folder of ['pending-receipts', 'pending-replacements']) {
      expect(await fs.readdir(path.join(dir, folder))).toEqual([])
    }
    unsubscribe()
  })

  it('replays the same edit request, rejects key reuse, and never rolls back a newer edit', async () => {
    const { photo: old } = await setup()
    const firstUpload = await ctx.uploadImage(await makePng(180, 120, { r: 10, g: 20, b: 30 }))
    const first = editPayload(old, firstUpload)
    const accepted = await ctx.mutate('acceptSubmissionEdit', first)
    expect(accepted.status).toBe(200)
    const firstSrc = accepted.body.data.src
    await waitReady(old.id)

    const replay = await ctx.mutate('acceptSubmissionEdit', first)
    expect(replay.status).toBe(200)
    expect(replay.body.data).toMatchObject({ id: old.id, src: firstSrc, processing_status: 'READY' })
    const changed = await ctx.mutate('acceptSubmissionEdit', { ...first, desc: 'changed' })
    expect(changed.status).toBe(409)

    const secondUpload = await ctx.uploadImage(await makePng(180, 120, { r: 200, g: 20, b: 30 }))
    const second = editPayload(old, secondUpload, 'second')
    const secondAccepted = await ctx.mutate('acceptSubmissionEdit', second)
    expect(secondAccepted.status).toBe(200)
    const secondSrc = secondAccepted.body.data.src
    await waitReady(old.id)

    const stale = await ctx.mutate('acceptSubmissionEdit', first)
    expect(stale.status).not.toBe(200)
    const current = (await ctx.adminPool()).galleries[0]!.photos[0]!
    expect(current.src).toBe(secondSrc)
    expect(current.desc).toBe('second')
    expect(await exists(ctx.storage.imagePath('source', firstSrc))).toBe(false)
  })

  it('treats a byte-identical reupload as a no-op', async () => {
    const { photo: old } = await setup()
    const bytes = await fs.readFile(ctx.storage.imagePath('source', old.src))
    const upload = await ctx.uploadImage(bytes, `same.${old.format}`)
    const payload = {
      photo_id: old.id,
      qq_num,
      desc: 'same image',
      temp_id: upload.temp_id,
      request_id: randomUUID(),
    }
    const response = await ctx.mutate('acceptSubmissionEdit', payload)
    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({
      id: old.id, src: old.src, desc: 'same image', processing_status: 'READY',
    })
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(true)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(old.src)))).toBe(true)
    const replay = await ctx.mutate('acceptSubmissionEdit', payload)
    expect(replay.status).toBe(200)
    expect(replay.body.data.src).toBe(old.src)
  })

  it('uses arrival time for the submission deadline, while allowing a confirmed replay', async () => {
    const { gallery_id, photo: old } = await setup()
    const upload = await ctx.uploadImage(await makePng(180, 120, { r: 20, g: 120, b: 30 }))
    const payload = editPayload(old, upload)
    const accepted = await ctx.mutate('acceptSubmissionEdit', payload)
    expect(accepted.status).toBe(200)
    await waitReady(old.id)
    const gallery = (await ctx.adminPool()).galleries.find(item => item.id === gallery_id)!
    ctx.setNow(new Date(Date.parse(gallery.submission_expire) + 1000))
    expect((await ctx.mutate('acceptSubmissionEdit', payload)).status).toBe(200)
    const later = await ctx.uploadImage(await makePng(180, 120, { r: 20, g: 30, b: 160 }))
    expect((await ctx.mutate('acceptSubmissionEdit', editPayload(old, later))).status).toBe(403)
  })

  it('rejects edits by other members and handles edit intents without allowing a second submission', async () => {
    const { gallery_id, photo: old } = await setup()
    await ctx.createMember({ qq_num: qq_num + 1 })
    const upload = await ctx.uploadImage(await makePng(180, 120, { r: 20, g: 130, b: 160 }))
    expect((await ctx.mutate('acceptSubmissionEdit', {
      ...editPayload(old, upload), qq_num: qq_num + 1,
    })).status).toBe(403)

    const intent = {
      gallery_id, qq_num, intent_id: randomUUID(), release: false, photo_id: old.id,
    }
    expect((await ctx.mutate('submissionIntent', intent)).status).toBe(200)
    expect((await ctx.mutate('submissionIntent', { ...intent, release: true })).status).toBe(200)
    expect((await ctx.mutate('submissionIntent', {
      gallery_id, qq_num, intent_id: randomUUID(), release: false,
    })).status).toBe(409)
    expect((await ctx.mutate('submissionIntent', {
      ...intent, photo_id: undefined, intent_id: randomUUID(),
    })).status).toBe(409)
  })

  it('cancels an obsolete active P0 task for the same photo and runs the new edit', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-edit-'))
    ctx = await createTestContext({ storage_path: dir })
    await ctx.createMember({ qq_num })
    const gallery = await ctx.createGallery()
    const original = workers.startImageProcess
    const calls: Array<{
      task: Parameters<typeof workers.startImageProcess>[0]
      gate?: PromiseWithResolvers<boolean>
      stopped: boolean
    }> = []
    vi.spyOn(workers, 'startImageProcess').mockImplementation((task, sweep) => {
      if (calls.length === 0) {
        const gate = Promise.withResolvers<boolean>()
        const entry = { task, gate, stopped: false }
        calls.push(entry)
        return {
          result: gate.promise,
          stop() { entry.stopped = true; gate.reject(new Error('canceled')) },
          pause() {},
          resume() {},
        }
      }
      calls.push({ task, stopped: false })
      return original(task, sweep)
    })

    const firstUpload = await ctx.uploadImage(await makePng(180, 120, { r: 30, g: 80, b: 180 }))
    const accepted = await ctx.mutate('acceptSubmission', {
      gallery_id: gallery.id, qq_num, desc: 'first', temp_id: firstUpload.temp_id,
      request_id: randomUUID(), preview,
    })
    expect(accepted.status).toBe(200)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    const firstPhoto = accepted.body.data as PhotoDTO
    expect(firstPhoto.processing_status).toBe('RECEIVED')

    const editUpload = await ctx.uploadImage(await makePng(180, 120, { r: 180, g: 40, b: 20 }))
    const edited = await ctx.mutate('acceptSubmissionEdit', editPayload(firstPhoto, editUpload, 'replacement'))
    expect(edited.status).toBe(200)
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[0]!.stopped).toBe(true)
    expect(calls[0]!.task.stage).toBe('thumb')
    expect(calls[1]!.task.stage).toBe('thumb')
    expect(calls[1]!.task.source_path).toContain(edited.body.data.src)

    const ready = await waitReady(firstPhoto.id)
    expect(ready.processing_status).toBe('READY')
    expect(ready.processing_failures ?? 0).toBe(0)
    expect(await exists(ctx.storage.imagePath('source', firstPhoto.src))).toBe(false)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(firstPhoto.src)))).toBe(false)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(ready.src)))).toBe(true)
  })

  it('keeps other photos ahead in the same-priority FIFO queue when an edit cancels its old P0', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-edit-'))
    ctx = await createTestContext({ storage_path: dir })
    const other_qq = qq_num + 2
    await ctx.createMember({ qq_num })
    await ctx.createMember({ qq_num: other_qq })
    const gallery = await ctx.createGallery()
    const original = workers.startImageProcess
    let first = true
    const thumbs: string[] = []
    const held = Promise.withResolvers<boolean>()
    let first_stopped = false
    vi.spyOn(workers, 'startImageProcess').mockImplementation((task, sweep) => {
      if (first) {
        first = false
        thumbs.push(task.source_path)
        return {
          result: held.promise,
          stop() { first_stopped = true; held.reject(new Error('canceled')) },
          pause() {},
          resume() {},
        }
      }
      if (task.stage === 'thumb') thumbs.push(task.source_path)
      return original(task, sweep)
    })

    const firstUpload = await ctx.uploadImage(await makePng(180, 120, { r: 20, g: 40, b: 200 }))
    const accepted_a = await ctx.mutate('acceptSubmission', {
      gallery_id: gallery.id, qq_num, desc: 'A', temp_id: firstUpload.temp_id,
      request_id: randomUUID(), preview,
    })
    expect(accepted_a.status).toBe(200)
    const photo_a = accepted_a.body.data as PhotoDTO
    await vi.waitFor(() => expect(thumbs).toHaveLength(1))

    const secondUpload = await ctx.uploadImage(await makePng(180, 120, { r: 200, g: 40, b: 20 }))
    const accepted_b = await ctx.mutate('acceptSubmission', {
      gallery_id: gallery.id, qq_num: other_qq, desc: 'B', temp_id: secondUpload.temp_id,
      request_id: randomUUID(), preview,
    })
    expect(accepted_b.status).toBe(200)
    const photo_b = accepted_b.body.data as PhotoDTO
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(thumbs).toHaveLength(1)

    const editUpload = await ctx.uploadImage(await makePng(180, 120, { r: 40, g: 200, b: 20 }))
    const edited = await ctx.mutate('acceptSubmissionEdit', editPayload(photo_a, editUpload, 'A2'))
    expect(edited.status).toBe(200)
    const new_a_src = edited.body.data.src as string

    await waitReady(photo_a.id)
    await waitReady(photo_b.id)
    expect(first_stopped).toBe(true)
    expect(thumbs.map(src => path.basename(src))).toEqual([
      photo_a.src,
      photo_b.src,
      new_a_src,
    ])
    expect((await ctx.adminPool()).galleries[0]!.photos.every(photo => photo.processing_status === 'READY')).toBe(true)
  })

  it('publishes a public processing failure after three failures and clears it via admin rebuild', async () => {
    const { photo: old } = await setup()
    vi.spyOn(workers, 'startImageProcess').mockImplementation(() => ({
      result: Promise.reject(new Error('conversion failed')),
      stop() {},
      pause() {},
      resume() {},
    }))
    const upload = await ctx.uploadImage(await makePng(180, 120, { r: 100, g: 30, b: 140 }))
    const failed = await ctx.mutate('acceptSubmissionEdit', editPayload(old, upload))
    expect(failed.status).toBe(200)
    await vi.waitFor(async () => {
      const photo = (await ctx.adminPool()).galleries.flatMap(gallery => gallery.photos)
        .find(item => item.id === old.id)
      expect(photo).toMatchObject({ processing_status: 'RECEIVED', processing_failures: 3 })
    }, { timeout: 30_000, interval: 50 })

    const pool = await ctx.query('fetchClientPool')
    const publicPhoto = pool.body.data.galleries.flatMap((gallery: any) => gallery.photos)
      .find((item: any) => item.id === old.id)
    expect(publicPhoto.processing_failed).toBe(true)
    expect(JSON.stringify(pool.body)).not.toContain('processing_failures')
    expect(ctx.instance.getPoolEvents(ctx.now).photos_json).toContain('"processing_failed":true')
    expect(ctx.instance.getPoolEvents(ctx.now).photos_json).not.toContain('processing_failures')

    vi.restoreAllMocks()
    expect((await ctx.adminMutate('adminRefreshThumb', { photo_id: old.id })).status).toBe(200)
    const ready = await waitReady(old.id)
    expect(ready.processing_failures).toBe(0)
    const after = await ctx.query('getPhoto', { photo_id: old.id })
    expect(after.body.data.processing_failed).toBe(false)
    expect(PHOTO_PROCESSING_FAILED_TEXT).toBe('啊哦，图片处理失败')
  })

  it('discards the new files when commit persistence fails and keeps the old image intact', async () => {
    const { gallery_id, photo: old } = await setup()
    const upload = await ctx.uploadImage(await makePng(180, 120, { r: 160, g: 40, b: 20 }))
    const newSrc = `photo-${gallery_id}-${old.id}-${crc32ToHex(upload.crc32)}.${upload.format}`
    const store = ctx.storage.storeByDiff
    vi.spyOn(ctx.storage, 'storeByDiff').mockImplementation(async () => {
      throw new Error('simulated disk fault')
    })
    const response = await ctx.mutate('acceptSubmissionEdit', editPayload(old, upload))
    expect(response.status).toBe(500)
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(true)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(old.src)))).toBe(true)
    expect(await exists(ctx.storage.imagePath('source', newSrc))).toBe(true)
    expect(store).toBeDefined()
    vi.restoreAllMocks()
    await ctx.close()
    ctx = await createTestContext({ storage_path: dir })
    expect(await exists(ctx.storage.imagePath('source', newSrc))).toBe(false)
    for (const folder of ['pending-receipts', 'pending-replacements']) {
      expect(await fs.readdir(path.join(dir, folder))).toEqual([])
    }
    const photo = (await ctx.adminPool()).galleries.flatMap(gallery => gallery.photos)
      .find(item => item.id === old.id)!
    expect(photo).toMatchObject({ src: old.src, processing_status: 'READY' })
  })

  it('recovers old-file cleanup left behind after a commit on restart', async () => {
    const { photo: old } = await setup()
    const upload = await ctx.uploadImage(await makePng(180, 120, { r: 30, g: 160, b: 90 }))
    const remove = ctx.storage.removeImage
    vi.spyOn(ctx.storage, 'removeImage').mockImplementation(async source => {
      if (source === old.src) throw new Error('simulated cleanup failure')
      return remove(source)
    })
    const response = await ctx.mutate('acceptSubmissionEdit', editPayload(old, upload))
    expect(response.status).toBe(200)
    const newSrc = response.body.data.src
    const marker = path.join(dir, 'pending-replacements', `${newSrc}.json`)
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(true)
    expect(await exists(marker)).toBe(true)
    vi.restoreAllMocks()
    await ctx.close()
    ctx = await createTestContext({ storage_path: dir })
    expect(await exists(marker)).toBe(false)
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(false)
    expect(await exists(ctx.storage.imagePath('thumb', photoThumbFilename(old.src)))).toBe(false)
    const photo = (await ctx.adminPool()).galleries.flatMap(gallery => gallery.photos)
      .find(item => item.id === old.id)!
    expect(photo.src).toBe(newSrc)
    await waitReady(old.id)
  })

  it('resumes an edit after a write that errored after rename', async () => {
    const { photo: old } = await setup()
    const upload = await ctx.uploadImage(await makePng(180, 120, { r: 80, g: 180, b: 40 }))
    const store = ctx.storage.storeByDiff
    vi.spyOn(ctx.storage, 'storeByDiff').mockImplementation(async (next, prev) => {
      await store(next, prev)
      if (next.galleries !== prev.galleries) throw new Error('simulated failure after rename')
    })
    const response = await ctx.mutate('acceptSubmissionEdit', editPayload(old, upload))
    expect(response.status).toBe(200)
    const newSrc = response.body.data.src
    expect(newSrc).not.toBe(old.src)
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(false)
    vi.restoreAllMocks()
    await ctx.close()
    ctx = await createTestContext({ storage_path: dir })
    await waitReady(old.id)
    const photo = (await ctx.adminPool()).galleries.flatMap(gallery => gallery.photos)
      .find(item => item.id === old.id)!
    expect(photo).toMatchObject({ src: newSrc, processing_status: 'READY' })
    expect(await exists(ctx.storage.imagePath('source', old.src))).toBe(false)
  })
})
