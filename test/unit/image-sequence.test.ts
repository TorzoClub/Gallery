import { afterEach, describe, expect, it, vi } from 'vitest'
import { createImageTimer } from '../../src/server/instance/image-process'
import { CreateImageSequence } from '../../src/server/instance/image-sequence'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('image processing sequence', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps FIFO within priorities, holds background work until the last lease expires, and admits P0', async () => {
    vi.useFakeTimers()
    const sequence = CreateImageSequence()
    const events: string[] = []
    sequence.intent('member', false)
    const log = (label: string, priority?: number) => sequence(async () => events.push(label), priority)
    const jobs = [log('legacy'), log('hdr', 2), log('sdr1', 1), log('sdr2', 1)]
    await log('thumb', 0)
    await vi.advanceTimersByTimeAsync(20_000)
    sequence.intent('member', false)
    sequence.intent('other', false)
    sequence.intent('other', true)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(events).toEqual(['thumb'])
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all(jobs)
    expect(events).toEqual(['thumb', 'sdr1', 'sdr2', 'hdr', 'legacy'])
    await sequence.close()
  })

  it('limits a continuous hold to five minutes even with overlapping renewals', async () => {
    vi.useFakeTimers()
    const sequence = CreateImageSequence()
    sequence.intent('first', false)
    const task = vi.fn(async () => 'done')
    const work = sequence(task)
    for (let i = 1; i <= 15; i++) {
      expect(task).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20_000)
      sequence.intent(i % 2 ? 'second' : 'first', false)
    }
    await expect(work).resolves.toBe('done')
    await expect(sequence(task)).resolves.toBe('done')
    await sequence.close()
  })

  it('rejects queued and new tasks on close but drains a running non-replayable callback', async () => {
    const sequence = CreateImageSequence()
    const gate = deferred()
    const active = sequence(() => gate.promise)
    const pending = sequence(async () => 'not reached', 0)
    const closing = sequence.close()
    expect(sequence.close()).toBe(closing)
    await expect(pending).rejects.toThrow('closed')
    await expect(sequence(async () => 'not reached')).rejects.toThrow('closed')
    gate.resolve()
    await Promise.all([active, closing])
  })

  it('charges each command only for active time across pauses and command boundaries', () => {
    vi.useFakeTimers()
    const expired = vi.fn()
    const timer = createImageTimer(expired, 1_800_000)
    vi.advanceTimersByTime(500_000)
    timer.reset('avifenc')
    vi.advanceTimersByTime(1_200_000)
    timer.pause()
    vi.advanceTimersByTime(3_000_000)
    timer.resume()
    vi.advanceTimersByTime(599_999)
    expect(expired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(expired).toHaveBeenCalledWith('avifenc')
    timer.close()
  })

  it('defaults each image worker segment to 1800 seconds', () => {
    vi.useFakeTimers()
    const expired = vi.fn()
    const timer = createImageTimer(expired)
    vi.advanceTimersByTime(1_799_999)
    expect(expired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(expired).toHaveBeenCalledWith('image-worker')
    timer.close()
  })

  it('runs image tasks one at a time in FIFO order', async () => {
    const sequence = CreateImageSequence()
    const gate = deferred()
    const events: string[] = []
    let active = 0
    let max_active = 0

    const first = sequence(async () => {
      active += 1
      max_active = Math.max(max_active, active)
      events.push('first:start')
      await gate.promise
      events.push('first:end')
      active -= 1
    })
    const second = sequence(async () => {
      active += 1
      max_active = Math.max(max_active, active)
      events.push('second:start')
      events.push('second:end')
      active -= 1
    })

    await new Promise(resolve => setTimeout(resolve, 0))
    expect(events).toEqual(['first:start'])

    gate.resolve()
    await Promise.all([first, second])

    expect(max_active).toBe(1)
    expect(events).toEqual([
      'first:start',
      'first:end',
      'second:start',
      'second:end',
    ])
  })

  it('continues with the next image task after a failure', async () => {
    const sequence = CreateImageSequence()
    const failed = sequence(async () => {
      throw new Error('image failed')
    })

    await expect(failed).rejects.toThrow('image failed')
    await expect(sequence(async () => 'next')).resolves.toBe('next')
  })

  it('cancels queued and active work for one key without requeuing or failing other work', async () => {
    const sequence = CreateImageSequence()
    const gate = deferred()
    const events: string[] = []
    const active = sequence(async () => {
      events.push('active:start')
      await gate.promise
      events.push('active:end')
    }, 0, 'photo:1')
    const pending = sequence(async () => {
      events.push('pending:should-not-run')
    }, 0, 'photo:1')
    const other = sequence(async () => {
      events.push('other')
      return 'ok'
    }, 0, 'photo:2')

    await new Promise(resolve => setTimeout(resolve, 0))
    expect(events).toEqual(['active:start'])
    sequence.cancel('photo:1')
    await expect(active).rejects.toThrow('canceled')
    await expect(pending).rejects.toThrow('canceled')
    gate.resolve()
    await expect(other).resolves.toBe('ok')
    await sequence.close()
    expect(events).toEqual(['active:start', 'active:end', 'other'])
  })
})
