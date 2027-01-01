import { afterEach, describe, expect, it, vi } from 'vitest'
import { returnToTop, startFeed } from '../../src/web/components/Submission/upload-motion'

/** 手动推进帧时间，覆盖断流和等待受理，不依赖浏览器或真实计时。 */
function fakePage() {
  let now = 0
  let frame: ((now: number) => void) | undefined
  const page = {
    scrollY: 800,
    scrollTo: vi.fn(({ top }: { top: number }) => { page.scrollY = top }),
    matchMedia: () => ({ matches: false }),
    performance: { now: () => now },
    requestAnimationFrame(callback: (now: number) => void) {
      frame = callback
      return 1
    },
    cancelAnimationFrame() { frame = undefined },
    advance(ms: number) {
      now += ms
      const run = frame
      frame = undefined
      run?.(now)
    },
  }
  return page
}

afterEach(() => {
  vi.useRealTimers()
})

describe('submission upload drive', () => {
  it('takes at least five seconds even when the server accepts immediately', async () => {
    const page = fakePage()
    const { advance } = page
    const draw = vi.fn()
    const feed = startFeed(page, new AbortController().signal, draw)
    feed.onProgress(100)
    const done = feed.finish()
    advance(2500)
    expect(draw).toHaveBeenLastCalledWith(50)
    advance(2499)
    expect(draw.mock.lastCall?.[0]).toBeLessThan(100)
    advance(2)
    await done
    expect(draw).toHaveBeenLastCalledWith(100)
  })

  it('does not outrun a slow network, jump after a stall or finish before acceptance', async () => {
    const page = fakePage()
    const { advance } = page
    const draw = vi.fn()
    const feed = startFeed(page, new AbortController().signal, draw)
    feed.onProgress(30)
    advance(2000)
    feed.onProgress(10)
    advance(20_000)
    expect(draw).toHaveBeenLastCalledWith(30)
    feed.onProgress(100)
    advance(500)
    expect(draw).toHaveBeenLastCalledWith(40)
    advance(5000)
    expect(draw).toHaveBeenLastCalledWith(99)
    const done = feed.finish()
    advance(50)
    await done
    expect(draw).toHaveBeenLastCalledWith(100)
  })

  it('cancels unfinished motion and ignores late network callbacks on leaving', async () => {
    const page = fakePage()
    const { advance } = page
    const controller = new AbortController()
    const draw = vi.fn()
    const feed = startFeed(page, controller.signal, draw)
    feed.onProgress(60)
    advance(1000)
    controller.abort()
    feed.onProgress(100)
    await feed.finish()
    advance(5000)
    expect(draw).toHaveBeenLastCalledWith(20)
  })

  it('holds for three seconds, then waits for the actual scroll position to reach zero', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const page = fakePage()
    const { advance } = page
    const thanks = vi.fn()
    const done = returnToTop(page, new AbortController().signal).then(thanks)
    vi.advanceTimersByTime(2999)
    advance(2999)
    expect(page.scrollTo).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    advance(300)
    expect(page.scrollY).toBe(100)
    page.scrollTo.mockImplementationOnce(() => {})
    advance(300)
    await Promise.resolve()
    expect(thanks).not.toHaveBeenCalled()
    advance(16)
    await done
    expect(page.scrollY).toBe(0)
    expect(thanks).toHaveBeenCalledOnce()
  })

  it('does not scroll a different channel after leaving during the success hold', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const done = returnToTop(fakePage(), controller.signal)
    controller.abort()
    await done
    expect(vi.getTimerCount()).toBe(0)
  })
})
