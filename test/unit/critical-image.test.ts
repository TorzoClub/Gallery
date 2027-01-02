import { describe, expect, it, vi } from 'vitest'
import { criticalImageQueue, triggerCriticalImageLoad } from '../../src/web/utils/critical-image'
import { createImageQueue } from '../../src/web/utils/image-queue'

const tick = () => Promise.resolve()

describe('critical image queue', () => {
  it('waits for a full critical task before triggering an ordinary download', async () => {
    const gate = Promise.withResolvers<void>()
    const order: string[] = []
    const full = criticalImageQueue(async () => {
      order.push('hold:start')
      await gate.promise
      order.push('hold:end')
    })
    await vi.waitFor(() => expect(order).toEqual(['hold:start']))

    const download = triggerCriticalImageLoad(async () => {
      order.push('download:trigger')
      return 'blob'
    })
    await tick()
    expect(order).toEqual(['hold:start'])

    gate.resolve()
    await full
    await expect(download).resolves.toBe('blob')
    expect(order).toEqual(['hold:start', 'hold:end', 'download:trigger'])
  })

  it('releases the executor as soon as the download is triggered', async () => {
    const download = Promise.withResolvers<string>()
    let started = false
    const triggered = triggerCriticalImageLoad(() => {
      started = true
      return download.promise
    })
    await vi.waitFor(() => expect(started).toBe(true))

    const order: string[] = []
    await criticalImageQueue(async () => {
      order.push('after trigger')
    })
    expect(order).toEqual(['after trigger'])

    let settled = false
    void triggered.then(() => { settled = true })
    await tick()
    expect(settled).toBe(false)

    download.resolve('blob')
    await expect(triggered).resolves.toBe('blob')
  })

  it('rejects the trigger result but keeps the channel usable', async () => {
    const failed = triggerCriticalImageLoad(async () => {
      throw new Error('download failed')
    })
    await expect(failed).rejects.toThrow('download failed')

    const failed_sync = triggerCriticalImageLoad(() => {
      throw new Error('sync failure')
    })
    await expect(failed_sync).rejects.toThrow('sync failure')

    await expect(criticalImageQueue(async () => 'next')).resolves.toBe('next')
  })

  it('only triggers a queued image queue download after the critical task releases', async () => {
    const gate = Promise.withResolvers<void>()
    const hold = criticalImageQueue(async () => {
      await gate.promise
    })
    const download = vi.fn(async (src: string) => src)
    let load_calls = 0
    const queue = createImageQueue({
      load: async (src) => {
        load_calls += 1
        const blob = await triggerCriticalImageLoad(() => download(src))
        return { blob: new Blob([blob]), blobUrl: `blob:${blob}` }
      },
      capacity: 1,
    })
    queue.startWorking()
    const first = queue.send('photo')
    await vi.waitFor(() => expect(load_calls).toBe(1))
    expect(download).not.toHaveBeenCalled()

    gate.resolve()
    await hold
    const result = await first.getResult()
    expect(result.scene).toBe('done')
    expect(download).toHaveBeenCalledOnce()

    const second = await queue.send('photo').getResult()
    expect(second.scene).toBe('done')
    expect(load_calls).toBe(1)
    expect(download).toHaveBeenCalledOnce()
  })
})
