const FEED_MS = 5000
const HOLD_MS = 3000
const SCROLL_MS = 600

type FrameClock = {
  performance: { now(): number }
  requestAnimationFrame(tick: (now: number) => void): number
  cancelAnimationFrame(frame: number): void
}

type ScrollPage = FrameClock & {
  readonly scrollY: number
  scrollTo(options: { top: number; behavior: 'instant' }): void
  matchMedia(query: string): { matches: boolean }
}

/** 进纸有最大速度，没收到新字节的时间不能攒起来供下一次跳进度。 */
function advanceFeed(position: number, target: number, elapsed: number) {
  const step = Math.max(0, elapsed) * 100 / FEED_MS
  return Math.max(position, Math.min(target, position + step))
}

/** 网络请求不等进纸。最后 1% 等服务器确认，失败或离开时停止并解除等待。 */
export function startFeed(clock: FrameClock, signal: AbortSignal, draw: (position: number) => void) {
  let position = 0
  let target = 0
  let last = 0
  let frame: number | undefined
  let stopped = false
  let done: () => void
  const finished = new Promise<void>(resolve => { done = resolve })

  function stop() {
    if (stopped) return
    stopped = true
    signal.removeEventListener('abort', stop)
    if (frame !== undefined) clock.cancelAnimationFrame(frame)
    done()
  }

  function tick(now: number) {
    frame = undefined
    position = advanceFeed(position, target, now - last)
    last = Math.max(last, now)
    draw(position)
    if (position === 100) stop()
    else if (position < target) frame = clock.requestAnimationFrame(tick)
  }

  function moveTo(percent: number) {
    if (stopped || percent <= target) return
    target = percent
    if (frame === undefined) {
      last = clock.performance.now()
      frame = clock.requestAnimationFrame(tick)
    }
  }

  if (signal.aborted) stop()
  else {
    signal.addEventListener('abort', stop, { once: true })
    draw(0)
  }
  return {
    onProgress: (percent: number) => moveTo(Math.min(99, percent)),
    finish() {
      moveTo(100)
      return finished
    },
    stop,
  }
}

/** 成功音后停留，再从当时的实际位置滚回顶部。换台不能把新页面滚走。 */
export function returnToTop(page: ScrollPage, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    let frame: number | undefined
    const timer = setTimeout(() => {
      const from = page.scrollY
      const start = page.performance.now()
      const instant = from <= 0 || page.matchMedia('(prefers-reduced-motion: reduce)').matches
      function scroll(now: number) {
        const t = instant ? 1 : Math.min(1, Math.max(0, (now - start) / SCROLL_MS))
        page.scrollTo({ top: from * (1 - t) ** 3, behavior: 'instant' })
        if (t === 1 && page.scrollY <= 0) done()
        else frame = page.requestAnimationFrame(scroll)
      }
      frame = page.requestAnimationFrame(scroll)
    }, HOLD_MS)
    function done() {
      signal.removeEventListener('abort', done)
      clearTimeout(timer)
      if (frame !== undefined) page.cancelAnimationFrame(frame)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}
