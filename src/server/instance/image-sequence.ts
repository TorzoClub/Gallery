import type { Logger } from '../logger'
import { startImageProcess, type ImageTask } from './image-process'

export type { ImageTask }

export type ImageSequence = {
  <T>(task: () => Promise<T>, priority?: number): Promise<T>
  run(input: ImageTask, priority: number, onWritten?: () => Promise<void>): Promise<boolean>
  intent(key: string, release: boolean): void
  close(): Promise<void>
}

const LEASE_MS = 60_000
const MAX_HOLD_MS = 300_000

type Job = {
  priority: number
  queued: number
  stage: ImageTask['stage'] | 'legacy'
  execute(): Promise<void>
  reject(error: unknown): void
}

/** 同级 FIFO，始终只有一个转换占用内存。旧调用可能已经写入正式文件，不能中断重放。 */
export function CreateImageSequence(logger?: Logger): ImageSequence {
  const pending: Job[] = []
  const leases = new Map<string, number>()
  const initialized = new Set<string>()
  const preempted = new Error('image process preempted')
  const closed = new Error('image sequence closed')
  const idle = Promise.withResolvers<void>()
  let closing = false
  let holdUntil = 0
  let leaseTimer: NodeJS.Timeout | undefined
  let active: Job | undefined
  let worker: ReturnType<typeof startImageProcess> | undefined

  function schedule(): void {
    if (closing) {
      if (!active) idle.resolve()
      return
    }
    const next = pending[0]
    const hold = performance.now() < holdUntil
    if (active) {
      if (active.priority > 0 && worker) {
        // SIGSTOP 不释放内存。实际 P0 一律杀组，等待退出和清理后再调度。
        if (next?.priority === 0) worker.stop(preempted)
        else if (hold) worker.pause()
        else worker.resume()
      }
      return
    }
    if (!next || (hold && next.priority > 0)) return
    pending.shift()
    active = next
    void dispatch(next)
  }

  async function dispatch(job: Job): Promise<void> {
    const start = performance.now()
    const meta = { stage: job.stage, priority: job.priority, wait_ms: Math.round(start - job.queued) }
    try {
      await job.execute()
      logger?.info('image task completed', { ...meta, duration_ms: Math.round(performance.now() - start) })
    } catch (error) {
      if (error === preempted && !closing) {
        // 放回原优先级队首，同级任务不能越过已开始的任务。
        job.queued = performance.now()
        pending.unshift(job)
        pending.sort((a, b) => a.priority - b.priority)
        logger?.info('image task preempted', { ...meta, duration_ms: Math.round(job.queued - start) })
      } else {
        if (!closing) logger?.warn('image task failed', {
          ...meta,
          duration_ms: Math.round(performance.now() - start),
          error: error instanceof Error ? error.message : String(error),
        })
        job.reject(closing ? closed : error)
      }
    } finally {
      active = undefined
      worker = undefined
      schedule()
    }
  }

  function enqueue<T>(task: () => Promise<T>, priority = 3, stage: Job['stage'] = 'legacy'): Promise<T> {
    if (closing) return Promise.reject(closed)
    return new Promise((resolve, reject) => {
      pending.push({
        priority, stage, queued: performance.now(), reject,
        execute: async () => resolve(await task()),
      })
      pending.sort((a, b) => a.priority - b.priority)
      schedule()
    })
  }

  function run(input: ImageTask, priority: number, onWritten?: () => Promise<void>): Promise<boolean> {
    return enqueue(async () => {
      worker = startImageProcess(input, !initialized.has(input.temp_dir))
      initialized.add(input.temp_dir)
      const written = await worker.result
      worker = undefined
      // 缩略图和从中取得的微型预览共用一次 P0，避免刚恢复的 HDR 又被补色抢占。
      if (written) await onWritten?.()
      return written
    }, priority, input.stage)
  }

  // 续租不重置整个连续阻塞窗口，即使多个成员交替续租也不能无限暂停。
  function updateLeases(key?: string, release = false): void {
    if (closing) return
    clearTimeout(leaseTimer)
    const now = performance.now()
    for (const [member, expiry] of leases) {
      if (expiry <= now) leases.delete(member)
    }
    if (key !== undefined) {
      if (release) leases.delete(key)
      else {
        if (!leases.size) holdUntil = now + MAX_HOLD_MS
        leases.set(key, now + LEASE_MS)
      }
    }
    if (!leases.size) {
      holdUntil = 0
    } else {
      let deadline = holdUntil > now ? holdUntil : Infinity
      for (const expiry of leases.values()) deadline = Math.min(expiry, deadline)
      leaseTimer = setTimeout(updateLeases, Math.ceil(deadline - now))
      leaseTimer.unref()
    }
    schedule()
  }

  function close(): Promise<void> {
    if (!closing) {
      closing = true
      clearTimeout(leaseTimer)
      leases.clear()
      for (const job of pending.splice(0)) job.reject(closed)
      worker?.stop(closed)
      schedule()
    }
    return idle.promise
  }

  return Object.assign(enqueue, { run, intent: updateLeases, close })
}
