import { describe, expect, it } from 'vitest'
import { createPublicPoolSseGate, createSubmissionPhotoGate } from '../../src/web/pool/sse-gate'
import type { ClientPhotoBase, ClientPhotosEvent } from '../../src/shared/client-pool'

function photosEvent(count: number) {
  return {
    galleries: [{
      id: 1,
      in_event: false as const,
      photos: Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        index,
        desc: '',
        src: '',
        format: 'jpg',
        width: 1,
        height: 1,
        has_hdr_optimized: false,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        member_id: 1,
      })),
    }],
  }
}

function membersEvent(count: number) {
  return {
    members: Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      qq_num: null,
      name: '',
      avatar_src: '',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    })),
  }
}

describe('public SSE gate', () => {
  it('buffers updates while blocked and releases the latest snapshots', () => {
    const gate = createPublicPoolSseGate()
    const release = gate.begin()

    expect(gate.buffer({ type: 'photos', update: photosEvent(1) })).toBe(true)
    expect(gate.buffer({ type: 'photos', update: photosEvent(2) })).toBe(true)
    expect(gate.buffer({ type: 'members', update: membersEvent(3) })).toBe(true)

    const pending = release()
    expect(pending?.photos?.galleries[0]?.photos).toHaveLength(2)
    expect(pending?.members?.members).toHaveLength(3)
  })

  it('does not release until the last nested block is released', () => {
    const gate = createPublicPoolSseGate()
    const release_outer = gate.begin()
    const release_inner = gate.begin()

    gate.buffer({ type: 'photos', update: photosEvent(1) })
    expect(release_inner()).toBeNull()
    const pending = release_outer()
    expect(pending?.photos?.galleries[0]?.photos).toHaveLength(1)
  })

  it('is idempotent and lets updates through after release', () => {
    const gate = createPublicPoolSseGate()
    const release = gate.begin()
    gate.buffer({ type: 'photos', update: photosEvent(1) })

    expect(release()).not.toBeNull()
    expect(release()).toBeNull()
    expect(gate.buffer({ type: 'photos', update: photosEvent(2) })).toBe(false)
  })
})

describe('new submission photo gate', () => {
  function snapshot(ids: number[], processing_status: ClientPhotoBase['processing_status'] = 'RECEIVED') {
    const gallery = photosEvent(1).galleries[0]!
    return {
      galleries: [1, 2].map(gallery_id => ({
        id: gallery_id,
        in_event: true as const,
        photos: ids.map(id => ({
          ...gallery.photos[0]!,
          id,
          src: `photo-${gallery_id}-${id}-${id === 4 ? '000000ff' : '0000000a'}.jpg`,
          member_id: null,
          processing_status,
        })),
      })),
    }
  }

  function setup() {
    let visible: ClientPhotosEvent = { galleries: [] }
    const gate = createSubmissionPhotoGate(event => { visible = event })
    return {
      gate,
      ids: (gallery = 0) => visible.galleries[gallery]?.photos.map(photo => photo.id),
      photos: () => visible.galleries[0]?.photos,
    }
  }

  it('handles SSE before the response without pausing unrelated changes, then releases the latest stage', () => {
    const { gate, ids, photos } = setup()
    const delay = gate.begin(1, 10, new Set([1]))
    gate.receive(snapshot([1, 2, 3, 4]))
    expect(ids()).toEqual([1, 4])
    expect(ids(1)).toEqual([1, 2, 3, 4])
    delay.accept(2)
    expect(ids()).toEqual([1, 3, 4])
    gate.receive(snapshot([2, 3, 4], 'READY'))
    expect(ids()).toEqual([3, 4])
    delay.release()
    expect(ids()).toEqual([2, 3, 4])
    expect(photos()?.[0]?.processing_status).toBe('READY')
  })

  it('accepts before SSE and does not resurrect a withdrawal in a newer snapshot', () => {
    const { gate, ids } = setup()
    const delay = gate.begin(1, 10, new Set())
    delay.accept(2)
    gate.receive(snapshot([1, 2, 3]))
    expect(ids()).toEqual([1, 3])
    gate.receive(snapshot([3]))
    delay.release()
    expect(ids()).toEqual([3])
  })

  it('releases on failure or departure, ignores late responses and never hides an already visible retry', () => {
    const { gate, ids } = setup()
    const delay = gate.begin(1, 10, new Set())
    gate.receive(snapshot([2]))
    delay.release()
    expect(ids()).toEqual([2])
    delay.accept(2)
    delay.release()
    const retry = gate.begin(1, 10, new Set([2]))
    retry.accept(2)
    gate.receive(snapshot([2, 4]))
    expect(ids()).toEqual([2, 4])
    retry.release()
  })

  it('keeps overlapping delays independent and allows future snapshots after both end', () => {
    const { gate, ids } = setup()
    const first = gate.begin(1, 10, new Set())
    const second = gate.begin(1, 255, new Set())
    first.accept(2)
    gate.receive(snapshot([2, 3, 4]))
    expect(ids()).toEqual([3])
    first.release()
    expect(ids()).toEqual([2, 3])
    second.release()
    expect(ids()).toEqual([2, 3, 4])
    gate.receive(snapshot([4]))
    expect(ids()).toEqual([4])
  })
})

describe('edit submission photo gate', () => {
  function photo(id: number, updated_at: string, processing_status: ClientPhotoBase['processing_status']) {
    return {
      id,
      index: id,
      desc: '',
      src: `photo-1-${id}-0000000a.jpg`,
      format: 'jpg',
      width: 1,
      height: 1,
      has_hdr_optimized: false,
      member_id: null,
      processing_status,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at,
    }
  }

  function event(photos: ReturnType<typeof photo>[]) {
    return { galleries: [{ id: 1, in_event: true as const, photos }] }
  }

  it('keeps the old photo while other photos update, then releases the latest snapshot', () => {
    let visible: ClientPhotosEvent = event([])
    const gate = createSubmissionPhotoGate(next => { visible = next })
    const old = photo(2, '2026-01-01T00:00:00.000Z', 'READY')
    const hold = gate.beginEdit(1, 2, old, 1)
    gate.receive(event([
      photo(1, '2026-01-01T00:00:01.000Z', 'RECEIVED'),
      photo(2, '2026-01-01T00:00:01.000Z', 'RECEIVED'),
    ]))
    expect(visible.galleries[0]?.photos.map(item => item.id)).toEqual([1, 2])
    expect(visible.galleries[0]?.photos[1]).toBe(old)
    expect(visible.galleries[0]?.photos[1]?.processing_status).toBe('READY')
    expect(visible.galleries[0]?.photos[0]?.processing_status).toBe('RECEIVED')

    gate.receive(event([
      photo(1, '2026-01-01T00:00:01.000Z', 'RECEIVED'),
      photo(2, '2026-01-01T00:00:02.000Z', 'THUMB_READY'),
    ]))
    expect(visible.galleries[0]?.photos[1]).toBe(old)
    hold.release()
    expect(visible.galleries[0]?.photos[1]?.processing_status).toBe('THUMB_READY')
    hold.release()
    expect(visible.galleries[0]?.photos[1]?.processing_status).toBe('THUMB_READY')
  })

  it('keeps the old photo in place even when a snapshot temporarily omits it', () => {
    let visible: ClientPhotosEvent = event([])
    const gate = createSubmissionPhotoGate(next => { visible = next })
    const old = photo(2, '2026-01-01T00:00:00.000Z', 'READY')
    const hold = gate.beginEdit(1, 2, old, 0)
    gate.receive(event([photo(1, '2026-01-01T00:00:01.000Z', 'READY')]))
    expect(visible.galleries[0]?.photos.map(item => item.id)).toEqual([2, 1])
    expect(visible.galleries[0]?.photos[0]).toBe(old)
    hold.release()
    expect(visible.galleries[0]?.photos.map(item => item.id)).toEqual([1])
  })
})
