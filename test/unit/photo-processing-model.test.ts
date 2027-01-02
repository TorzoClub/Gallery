import { describe, expect, it } from 'vitest'
import { asPhotoID } from '../../src/server/common/ID'
import { loadEnvConfig } from '../../src/server/config/env'
import { DEFAULT_INSTANCE_CONFIG } from '../../src/server/config/instance'
import {
  allocateId,
  poolCreateEmpty,
  poolCreateGallery,
  poolCreateMember,
  poolSubmitPhotoReserved,
  poolSubmitVotes,
  poolUpdatePhoto,
} from '../../src/server/core/Pool'
import { buildPoolJsonCache } from '../../src/server/instance/pool-json-cache'
import { photoDto, publicGalleryDto, publicPhotoDto } from '../../src/server/instance/serializers'
import { toClientPhoto } from '../../src/server/instance/to-client-pool'
import { fromPhotoJson, PhotoJsonSchema, toPhotoJson } from '../../src/server/storage/codec'
import type { ClientPhotosEvent, ClientPool } from '../../src/shared/client-pool'
import { mergeGalleryPhotos } from '../../src/web/pool/merge'
import { PHOTO_PROCESSING_FAILED_TEXT } from '../../src/shared/photo-processing'

const now = new Date('2026-06-01T00:00:00.000Z')
const config = {
  env: loadEnvConfig({ APP_ENV: 'test', STORAGE_PATH: '.', ADMIN_PASSWORD: '-', JWT_SECRET: '-' }),
  instance_config: DEFAULT_INSTANCE_CONFIG,
  instance_hash: 'test',
  app_startup_time: now.getTime(),
  now,
}
const preview = { average_color: '#123abc', preview_url: '/images/thumb/preview-3-abcd.png' }
const receipt = { submission_key: 'request-id', submission_fingerprint: 'fingerprint' }

function receive() {
  const { pool, member } = poolCreateMember(poolCreateEmpty(), now, {
    name: 'A', qq_num: 12345, avatar_src: 'avatar-1.png',
  })
  const created = poolCreateGallery(pool, now, {
    name: 'Gallery', index: 0, vote_limit: 1,
    event_start: now, submission_expire: new Date(+now + 1), event_end: new Date(+now + 1000),
  })
  const allocated = allocateId(created.pool)
  return poolSubmitPhotoReserved(allocated.pool, now, created.gallery.id, member.id, {
    id: asPhotoID(allocated.id), member_id: member.id, index: 0, desc: 'photo',
    src: 'photo-2-3-deadbeef.jpg', width: 100, height: 80, has_hdr_optimized: false,
    processing_status: 'RECEIVED', processing_failures: 2, ...preview, ...receipt,
  })
}

describe('photo processing model', () => {
  it('round-trips accepted photos and treats old v2 photos as ready without relaxing the schema', () => {
    const { photo } = receive()
    const stored = JSON.parse(JSON.stringify(toPhotoJson(photo)))
    expect(fromPhotoJson(PhotoJsonSchema.parse(stored))).toEqual(photo)
    for (const invalid of [
      { processing_status: 'UNKNOWN' }, { processing_failures: -1 },
      { preview_url: 'https://example.com/preview.png' }, { unknown: true },
    ]) {
      expect(PhotoJsonSchema.safeParse({ ...stored, ...invalid }).success).toBe(false)
    }
    const legacy = fromPhotoJson(PhotoJsonSchema.parse({
      id: 3, member_id: 1, index: 0, desc: 'legacy', src: photo.src, format: 'jpg',
      width: 100, height: 80, created_at: now.toISOString(), updated_at: now.toISOString(),
    }))
    expect(legacy.processing_status).toBe('READY')
    expect(toClientPhoto(legacy)).toMatchObject({
      processing_status: 'READY', average_color: null, preview_url: null, has_hdr_optimized: false,
      processing_failed: false,
    })
  })

  it('keeps receipts off the wire and exposes failures only in the admin snapshot', () => {
    const received = receive()
    const options = { ...config, ...received }
    const cache = buildPoolJsonCache(options)
    for (const json of [
      cache.photos_json, cache.client_pool_json, JSON.stringify(toClientPhoto(received.photo)),
      JSON.stringify(publicPhotoDto(options)), JSON.stringify(publicGalleryDto(options)),
      JSON.stringify(photoDto(options)),
    ]) {
      expect(json).not.toMatch(/submission_key|submission_fingerprint|processing_failures/)
      expect(json).toContain(preview.preview_url)
      expect(json).toContain(preview.average_color)
    }
    expect(cache.admin_pool_json).not.toMatch(/submission_key|submission_fingerprint/)
    expect(JSON.parse(cache.admin_pool_json).galleries[0].photos[0]).toMatchObject({
      ...preview, processing_status: 'RECEIVED', processing_failures: 2,
      thumb: '', thumb_url: '', src_optimized: '', src_optimized_hdr: null,
    })
  })

  it.each(['RECEIVED', 'THUMB_READY', 'READY'] as const)('uses the same voting window for %s', processing_status => {
    const { pool, gallery, photo } = receive()
    const next = poolUpdatePhoto(pool, now, gallery.id, photo.id, { processing_status })
    const vote = (time: Date) => poolSubmitVotes(next.pool, time, gallery.id, photo.member_id, [photo.id])
    expect(() => vote(now)).toThrow(/投票期间/)
    expect(vote(gallery.submission_expire).votes[0]?.photo_id).toBe(photo.id)
  })

  it('retains votes across same-millisecond updates, including a skipped SSE stage', () => {
    const { pool, gallery, photo } = receive()
    const initial: ClientPool = JSON.parse(buildPoolJsonCache({ ...config, pool }).client_pool_json)
    const voting = gallery.submission_expire
    const voted = poolSubmitVotes(pool, voting, gallery.id, photo.member_id, [photo.id])
    const thumb = poolUpdatePhoto(voted.pool, voting, gallery.id, photo.id, {
      processing_status: 'THUMB_READY', processing_failures: 0,
    })
    expect(publicPhotoDto({ ...config, ...thumb })).toMatchObject({
      thumb: expect.stringContaining('/images/thumb/'), src_optimized: '', src_optimized_hdr: null,
      vote_count: 1,
    })
    const ready = poolUpdatePhoto(thumb.pool, voting, gallery.id, photo.id, {
      processing_status: 'READY', has_hdr_optimized: true,
    })
    expect(+ready.photo.updated_at).toBeGreaterThan(+thumb.photo.updated_at)
    expect(+ready.gallery.updated_at).toBeGreaterThan(+thumb.gallery.updated_at)
    expect(publicPhotoDto({ ...config, ...ready })).toMatchObject({
      src_optimized: expect.stringContaining('-sdr.avif'),
      src_optimized_hdr: expect.stringContaining('-hdr.avif'), vote_count: 1,
    })
    expect(() => poolSubmitVotes(ready.pool, voting, gallery.id, photo.member_id, [photo.id])).toThrow(/投过票/)
    const event: ClientPhotosEvent = JSON.parse(buildPoolJsonCache({ ...config, pool: ready.pool }).photos_json)
    const merged = mergeGalleryPhotos(initial, event.galleries)
    expect(merged.galleries[0]!.photos[0]).toMatchObject({ id: photo.id, processing_status: 'READY' })
  })

  it('keeps processing metadata on text edits and clears stale derivatives on synchronous replacement', () => {
    const { pool, gallery, photo } = receive()
    const edited = poolUpdatePhoto(pool, now, gallery.id, photo.id, { desc: 'edited' })
    expect(edited.photo).toMatchObject({ ...preview, processing_status: 'RECEIVED', processing_failures: 2 })
    const replaced = poolUpdatePhoto(edited.pool, now, gallery.id, photo.id, {
      src: 'replacement.png', has_hdr_optimized: true,
    })
    expect(replaced.photo).toMatchObject({
      ...receipt, desc: 'edited', format: 'png', has_hdr_optimized: true,
      processing_status: 'READY', processing_failures: 0, average_color: null, preview_url: null,
    })
  })

  it('exposes terminal failures publicly without leaking counts and keeps edit receipts internal', () => {
    const { pool, gallery, photo } = receive()
    const failed = poolUpdatePhoto(pool, now, gallery.id, photo.id, { processing_failures: 3 })
    const withEdit = poolUpdatePhoto(failed.pool, now, gallery.id, photo.id, {
      edit_key: 'edit-request-id', edit_fingerprint: 'edit-fingerprint',
    })
    expect(withEdit.photo).toMatchObject({
      edit_key: 'edit-request-id', edit_fingerprint: 'edit-fingerprint',
    })
    expect(fromPhotoJson(PhotoJsonSchema.parse(JSON.parse(JSON.stringify(toPhotoJson(withEdit.photo))))))
      .toEqual(withEdit.photo)
    const failedOptions = { ...config, pool: withEdit.pool, gallery: withEdit.gallery, photo: withEdit.photo }
    const publicPhoto = publicPhotoDto(failedOptions)
    expect(publicPhoto.processing_failed).toBe(true)
    expect(publicPhoto.processing_status).toBe('RECEIVED')
    expect(JSON.stringify(publicPhoto)).not.toContain('processing_failures')
    expect(JSON.stringify(publicPhoto)).not.toMatch(/edit_key|edit_fingerprint/)
    expect(JSON.stringify(photoDto(failedOptions))).not.toMatch(/processing_failures|edit_key|edit_fingerprint/)
    expect(JSON.parse(JSON.stringify(toClientPhoto(withEdit.photo))).processing_failed).toBe(true)
    const admin = JSON.parse(buildPoolJsonCache({ ...config, pool: withEdit.pool }).admin_pool_json)
    expect(admin.galleries[0].photos[0]).toMatchObject({
      processing_failed: true, processing_failures: 3,
    })
    expect(JSON.stringify(admin)).not.toMatch(/edit_key|edit_fingerprint/)
    expect(PHOTO_PROCESSING_FAILED_TEXT).toBe('啊哦，图片处理失败')
  })
})
