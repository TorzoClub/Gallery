import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { timeout } from 'vait'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestContext, type TestContext } from '../helpers/app'
import * as workers from '../../src/server/instance/image-process'
import { hdrToolsAvailable } from '../../src/server/storage/hdr'
import { heicToolsAvailable } from '../../src/server/storage/heic-hdr'
import { photoThumbFilename } from '../../src/server/common/image-name'
import type { PhotoDTO } from '../../src/shared/dto'

vi.mock(import('vait'), async importOriginal => {
  const actual = await importOriginal()
  return { ...actual, timeout: vi.fn(actual.timeout) }
})

let ctx: TestContext
let dir: string
const qq_num = 80123

async function setup(submission_stage_delay_ms?: number) {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-accept-'))
  ctx = await createTestContext({ storage_path: dir, submission_stage_delay_ms })
  await ctx.createMember({ qq_num })
  const gallery = await ctx.createGallery()
  const upload = await ctx.uploadImage()
  return {
    gallery_id: Number(gallery.id), qq_num, temp_id: upload.temp_id,
    request_id: randomUUID(), desc: 'new photo', preview: { width: 1, height: 1, rgb: 'EjRW' },
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await ctx?.close()
  if (dir) await fs.rm(dir, { recursive: true, force: true })
})

function holdNextStage() {
  const gate = Promise.withResolvers<boolean>()
  const worker = vi.spyOn(workers, 'startImageProcess').mockImplementationOnce(() => ({
    result: gate.promise, stop: gate.reject, pause() {}, resume() {},
  }))
  return { gate, worker }
}

async function waitForStatus(status: string) {
  return vi.waitFor(async () => {
    const photo = (await ctx.adminPool()).galleries[0]?.photos[0]
    expect(photo?.processing_status).toBe(status)
    return photo!
  }, { timeout: 30_000, interval: 50 })
}

const hasImageTools = await hdrToolsAvailable() && await heicToolsAvailable()

describe('new submissions', () => {
  it('delays each background stage in demo mode without delaying acceptance', async () => {
    const input = await setup(30_000)
    const waits = Array.from({ length: 3 }, () => Promise.withResolvers<void>())
    const delay = vi.mocked(timeout).mockReset()
    for (const wait of waits) delay.mockReturnValueOnce(wait.promise)
    const accepted = await ctx.mutate('acceptSubmission', input)
    expect(accepted.body.data.processing_status).toBe('RECEIVED')
    for (const [i, wait] of waits.entries()) {
      await vi.waitFor(() => expect(delay).toHaveBeenNthCalledWith(i + 1, 30_000), { timeout: 10_000 })
      const photo = (await ctx.adminPool()).galleries[0]!.photos[0]!
      expect(photo.processing_status).toBe(i === 0 ? 'RECEIVED' : 'THUMB_READY')
      expect(photo.src_optimized).toBe('')
      wait.resolve()
    }
    await waitForStatus('READY')
    expect(delay).toHaveBeenCalledTimes(3)
  })

  it.runIf(hasImageTools)('accepts an HEIC while JPEG HDR is running and finishes both', async () => {
    const input = await setup()
    const other = 80124
    await ctx.createMember({ qq_num: other })
    const load = async (name: string) => ctx.uploadImage(
      await fs.readFile(new URL(`../fixtures/hdr/${name}`, import.meta.url)), name,
    )
    const jpeg = await load('apple_gainmap_new.jpg')
    const heic = await load('iphone-hdr.heic')
    const start = workers.startImageProcess
    const seen: string[] = []
    vi.spyOn(workers, 'startImageProcess').mockImplementation((task, sweep) => {
      seen.push(`${task.format}:${task.stage}`)
      return start(task, sweep)
    })
    const first = await ctx.mutate('acceptSubmission', { ...input, temp_id: jpeg.temp_id })
    expect(first.status).toBe(200)
    await vi.waitFor(() => expect(seen).toContain('jpg:hdr'), { timeout: 45_000 })
    expect((await ctx.mutate('submissionIntent', {
      gallery_id: input.gallery_id, qq_num: other, intent_id: randomUUID(), release: false,
    })).status).toBe(200)
    const before = performance.now()
    const second = await ctx.mutate('acceptSubmission', {
      ...input, qq_num: other, temp_id: heic.temp_id, request_id: randomUUID(), preview: undefined,
    })
    const accept_ms = Math.round(performance.now() - before)
    expect(second.body.data.processing_status).toBe('RECEIVED')
    await vi.waitFor(async () => {
      const photos = (await ctx.adminPool()).galleries[0]!.photos
      expect(photos.map(photo => photo.processing_status)).toEqual(['READY', 'READY'])
      expect(photos.every(photo => photo.has_hdr_optimized && photo.average_color)).toBe(true)
    }, { timeout: 150_000, interval: 250 })
    expect(seen.indexOf('heic:thumb')).toBeLessThan(seen.lastIndexOf('jpg:hdr'))
    expect(seen.filter(stage => stage === 'jpg:hdr')).toHaveLength(2)
    expect(seen.filter(stage => stage === 'jpg:sdr')).toHaveLength(1)
    if (process.env.MEASURE_SUBMISSION) {
      const peak = await fs.readFile('/sys/fs/cgroup/memory.peak', 'utf8')
      console.info({ accept_ms, peak_mib: Math.ceil(Number(peak) / 1024 ** 2), seen })
    }
  })

  it('accepts before any conversion, persists the preview, deduplicates, and allows voting on a placeholder', async () => {
    const input = await setup()
    const { worker } = holdNextStage()
    const [accepted, replay] = await Promise.all([
      ctx.mutate('acceptSubmission', input), ctx.mutate('acceptSubmission', input),
    ])
    expect(accepted.status).toBe(200)
    const photo = accepted.body.data as PhotoDTO
    expect(photo).toMatchObject({ processing_status: 'RECEIVED', thumb: '', src_optimized: '', average_color: '#123456' })
    expect(replay.body.data.id).toBe(photo.id)
    expect((await ctx.mutate('acceptSubmission', { ...input, desc: 'changed' })).status).toBe(409)
    expect((await ctx.mutate('acceptSubmission', { ...input, request_id: randomUUID() })).status).toBe(409)
    expect(worker).toHaveBeenCalledOnce()
    const preview = await ctx.app.request(photo.preview_url!)
    expect(preview.headers.get('content-type')).toBe('image/png')
    await preview.arrayBuffer()
    const events = ctx.instance.getPoolEvents(ctx.now)
    expect(events.photos_json).toContain('RECEIVED')
    expect(events.photos_json).not.toContain(input.request_id)
    expect(events.photos_json).not.toContain('submission_fingerprint')
    expect(events.admin_json).not.toContain(input.request_id)
    expect(await ctx.storage.findTempFile(input.temp_id)).toBeNull()
    const stored = JSON.parse(await fs.readFile(path.join(dir, 'galleries', `${input.gallery_id}.json`), 'utf8'))
    expect(stored.photos).toHaveLength(1)
    expect(stored.photos[0].processing_status).toBe('RECEIVED')
    ctx.setNow(new Date(ctx.now.getTime() + 86_400_000))
    expect((await ctx.vote({ gallery_id: input.gallery_id, qq_num, photo_ids: [photo.id] })).status).toBe(200)
    await ctx.close()
    vi.restoreAllMocks()
    ctx = await createTestContext({ storage_path: dir, now: ctx.now })
    const ready = await waitForStatus('READY')
    expect(ready.id).toBe(photo.id)
    expect(ready.vote_count).toBe(1)
    expect((await ctx.mutate('acceptSubmission', input)).body.data.id).toBe(photo.id)
    expect((await ctx.query('fetchClientPool')).body.data.submissions).toBe(1)
  })

  it('prioritizes the thumbnail during another intent, then publishes SDR via SSE with the same id', async () => {
    const input = await setup()
    await ctx.createMember({ qq_num: 80124 })
    const intent = { gallery_id: input.gallery_id, qq_num: 80124, intent_id: randomUUID(), release: false }
    expect((await ctx.mutate('submissionIntent', intent)).status).toBe(200)
    const events: string[] = []
    const unsubscribe = ctx.instance.subscribePoolUpdates(event => {
      if (event.type === 'photos') {
        events.push(JSON.parse(event.json).galleries[0].photos[0].processing_status)
      }
    })
    const accepted = await ctx.mutate('acceptSubmission', { ...input, preview: undefined })
    expect(accepted.body.data.average_color).toBeNull()
    ctx.setNow(new Date(ctx.now.getTime() + 121_000))
    const thumb = await waitForStatus('THUMB_READY')
    expect(thumb.average_color).toMatch(/^#[0-9a-f]{6}$/)
    expect(thumb.thumb).toContain('.avif')
    expect(thumb.src_optimized).toBe('')
    expect((await ctx.mutate('submissionIntent', { ...intent, release: true })).status).toBe(200)
    const ready = await waitForStatus('READY')
    expect(ready.id).toBe(accepted.body.data.id)
    expect(ready.updated_at > thumb.updated_at).toBe(true)
    expect(ready.src_optimized).toContain('-sdr.avif')
    expect(events).toEqual(['RECEIVED', 'THUMB_READY', 'READY'])
    unsubscribe()
  })

  it('does not publish stale work after withdrawal or revive it on retry', async () => {
    const input = await setup()
    const { worker, gate } = holdNextStage()
    const accepted = await ctx.mutate('acceptSubmission', input)
    const photo = accepted.body.data as PhotoDTO
    const task = worker.mock.calls[0]![0]
    expect((await ctx.mutate('cancelSubmission', { photo_id: photo.id, qq_num })).status).toBe(200)
    await fs.writeFile(task.output_path, 'stale')
    gate.resolve(true)
    await vi.waitFor(async () => expect(fs.access(task.output_path)).rejects.toThrow())
    await expect(fs.access(ctx.storage.imagePath('thumb', photoThumbFilename(photo.src)))).rejects.toThrow()
    expect((await ctx.mutate('acceptSubmission', input)).status).toBe(400)
    expect((await ctx.query('fetchClientPool')).body.data.submissions).toBe(0)
  })

  it('keeps the original after three failed conversions and allows an administrator to retry', async () => {
    const input = await setup()
    const worker = vi.spyOn(workers, 'startImageProcess').mockImplementation(() => ({
      result: Promise.reject(new Error('conversion failed')), stop() {}, pause() {}, resume() {},
    }))
    const accepted = await ctx.mutate('acceptSubmission', input)
    const photo = accepted.body.data as PhotoDTO
    await vi.waitFor(async () => {
      expect((await ctx.adminPool()).galleries[0]?.photos[0]).toMatchObject({
        processing_status: 'RECEIVED', processing_failures: 3,
      })
    })
    expect(worker).toHaveBeenCalledTimes(3)
    expect(ctx.instance.getPoolEvents(ctx.now).photos_json).not.toContain('processing_failures')
    expect(ctx.instance.getPoolEvents(ctx.now).photos_json).toContain('"processing_failed":true')
    const public_pool = await ctx.query('fetchClientPool')
    expect(public_pool.body.data.galleries[0].photos[0].processing_failed).toBe(true)
    expect(JSON.stringify(public_pool.body)).not.toContain('processing_failures')
    worker.mockRestore()
    expect((await ctx.adminMutate('adminRefreshThumb', { photo_id: photo.id })).status).toBe(200)
    const ready = await waitForStatus('READY')
    expect(ready.processing_failures).toBe(0)
    expect((await ctx.query('getPhoto', { photo_id: photo.id })).body.data.processing_failed).toBe(false)
    expect(ready.preview_url).not.toBe(photo.preview_url)
    expect(ready.thumb).toContain('.avif')
  })

  it('confirms a write that errored after rename and resumes from the existing thumbnail on restart', async () => {
    const input = await setup()
    await ctx.createMember({ qq_num: 80124 })
    await ctx.mutate('submissionIntent', {
      gallery_id: input.gallery_id, qq_num: 80124, intent_id: randomUUID(), release: false,
    })
    const store = ctx.storage.storeByDiff
    vi.spyOn(ctx.storage, 'storeByDiff').mockImplementation(async (next, prev) => {
      await store(next, prev)
      if (next.galleries !== prev.galleries) throw new Error('simulated failure after rename')
    })
    const accepted = await ctx.mutate('acceptSubmission', input)
    expect(accepted.status).toBe(200)
    const thumb = await waitForStatus('THUMB_READY')
    await ctx.close()
    const worker = vi.spyOn(workers, 'startImageProcess')
    ctx = await createTestContext({ storage_path: dir })
    const ready = await waitForStatus('READY')
    expect(ready.id).toBe(thumb.id)
    expect(worker.mock.calls[0]?.[0].stage).toBe('sdr')
    expect((await ctx.mutate('acceptSubmission', input)).body.data.id).toBe(ready.id)
  })

  it('does not reserve a submission slot at intent or upload time', async () => {
    const input = await setup()
    const intent = { gallery_id: input.gallery_id, qq_num, intent_id: randomUUID(), release: false }
    expect((await ctx.mutate('submissionIntent', intent)).status).toBe(200)
    ctx.setNow(new Date(ctx.now.getTime() + 86_400_001))
    expect((await ctx.mutate('acceptSubmission', input)).status).toBe(403)
    expect((await ctx.query('fetchClientPool')).body.data.submissions).toBe(0)
  })

  it('rejects malformed previews before consuming the upload, and never publishes a failed disk write', async () => {
    const input = await setup()
    expect((await ctx.mutate('acceptSubmission', {
      ...input, preview: { ...input.preview, height: 2 },
    })).status).toBe(400)
    const store = ctx.storage.storeByDiff
    vi.spyOn(ctx.storage, 'storeByDiff').mockImplementation(async (next, prev) => {
      if (next.galleries !== prev.galleries) throw new Error('simulated disk fault')
      return store(next, prev)
    })
    expect((await ctx.mutate('acceptSubmission', input)).status).toBe(500)
    expect((await ctx.query('fetchClientPool')).body.data.submissions).toBe(0)
    await ctx.close()
    ctx = await createTestContext({ storage_path: dir })
    expect((await ctx.query('fetchClientPool')).body.data.submissions).toBe(0)
    expect((await fs.readdir(ctx.storage.paths.source)).filter(name => name.startsWith('photo-'))).toEqual([])
  })
})
