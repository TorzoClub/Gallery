import { describe, expect, it } from 'vitest'
import type { PhotoProcessing } from '../../src/shared/photo-processing'
import {
  advancePaper, BACK_MS, idlePaper, syncPaper, turnPaper,
} from '../../src/web/components/Gallery/processing-motion'

type Photo = PhotoProcessing & { desc: string }
const thumb: Photo = { processing_status: 'THUMB_READY', desc: 'old' }
const ready: Photo = { processing_status: 'READY', desc: 'new' }

describe('processing photo on the wall', () => {
  it.each(['peel', 'out', 'back', 'in'])('holds the original face when READY arrives during %s', arrival => {
    let motion = turnPaper(idlePaper(thumb), thumb, false)
    let latest = thumb
    for (const phase of ['peel', 'out', 'back', 'in']) {
      if (phase === arrival) latest = ready
      expect(motion).toMatchObject({ phase, frozen: thumb, green: true })
      expect(syncPaper(motion, latest, false, false, false)).toBe(motion)
      expect(turnPaper(motion, thumb, false)).toBe(motion)
      motion = advancePaper(motion, latest, false)
    }
    expect(motion).toEqual({ phase: 'stick', green: false })
    expect(advancePaper(motion, latest, false)).toEqual(idlePaper(ready))
  })

  it('holds the back for five seconds, reattaches green, then swaps once when ready', () => {
    expect(BACK_MS).toBe(5000)
    let motion = turnPaper(idlePaper(thumb), thumb, false)
    for (let i = 0; i < 4; i++) motion = advancePaper(motion, thumb, false)
    expect(motion).toEqual({ phase: 'stick', green: true })
    expect(syncPaper(motion, ready, false, false, false)).toBe(motion)
    motion = advancePaper(motion, ready, false)
    motion = syncPaper(motion, ready, false, false, false)
    expect(motion).toEqual({ phase: 'replace', green: true })
    motion = advancePaper(motion, ready, false)
    expect(motion).toEqual({ phase: 'stick', green: false })
    motion = advancePaper(motion, ready, false)
    expect(syncPaper(motion, ready, false, false, false)).toBe(motion)
  })

  it('does not flip an empty placeholder or interrupt a download to change tape', () => {
    const received: Photo = { ...thumb, processing_status: 'RECEIVED' }
    const idle = idlePaper(received)
    expect(turnPaper(idle, received, false)).toBe(idle)
    expect(syncPaper(idle, thumb, false, false, false)).toBe(idle)
    expect(syncPaper(idle, ready, true, false, false)).toBe(idle)
    expect(syncPaper(idle, ready, false, false, false)).toEqual({ phase: 'replace', green: true })
  })

  it('does not turn a terminally failed thumbnail', () => {
    const failed = { ...thumb, processing_failed: true }
    const idle = idlePaper(failed)
    expect(idle.green).toBe(true)
    expect(turnPaper(idle, failed, false)).toBe(idle)
  })

  it('discards the frozen face on withdrawal and skips motion with reduced motion', () => {
    const idle = idlePaper(thumb)
    const back = turnPaper(idle, thumb, true)
    expect(back.phase).toBe('back')
    expect(syncPaper(back, thumb, false, true, false)).toEqual(idle)
    expect(advancePaper(back, ready, true)).toEqual(idlePaper(ready))
    expect(syncPaper(idle, ready, false, false, true)).toEqual(idlePaper(ready))
  })
})
