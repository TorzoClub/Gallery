import type { ClientGalleryPhotos, ClientMembersEvent, ClientPhotoBase, ClientPhotosEvent } from '../../shared/client-pool'

export type PublicPoolSseUpdate =
  | { type: 'photos'; update: ClientPhotosEvent }
  | { type: 'members'; update: ClientMembersEvent }

export type PendingPublicPoolSseUpdates = {
  photos: ClientPhotosEvent | null
  members: ClientMembersEvent | null
}

export type PublicPoolSseGate = {
  begin(): () => PendingPublicPoolSseUpdates | null
  buffer(update: PublicPoolSseUpdate): boolean
}

/**
 * 阻塞公开页的 SSE 应用，但不停掉 EventSource。
 * 阻塞期间只保留每个分类最后一份完整快照；最后一个 release 把快照交还给 store。
 */
export function createPublicPoolSseGate(): PublicPoolSseGate {
  let block_count = 0
  let pending_photos: ClientPhotosEvent | null = null
  let pending_members: ClientMembersEvent | null = null

  const take_pending = (): PendingPublicPoolSseUpdates | null => {
    if (pending_photos === null && pending_members === null) {
      return null
    }
    const pending = { photos: pending_photos, members: pending_members }
    pending_photos = null
    pending_members = null
    return pending
  }

  return {
    begin() {
      block_count += 1
      let released = false

      return () => {
        if (released) {
          return null
        }
        released = true
        block_count = Math.max(0, block_count - 1)
        return block_count === 0 ? take_pending() : null
      }
    },

    buffer(update) {
      if (block_count === 0) {
        return false
      }
      if (update.type === 'photos') {
        pending_photos = update.update
      } else {
        pending_members = update.update
      }
      return true
    },
  }
}

/**
 * 新投稿不阻塞成员、其他相册和已上墙照片。公开快照没有作者和 request_id；
 * 在响应返回前，只暂存与上传文件 CRC 相符的新照片。响应一到即以正式 ID 为准，
 * 同文件的其他投稿也立即放行。始终从原始最新快照筛选，避免释放时复活已撤回的稿件。
 */
export function createSubmissionPhotoGate(publish: (event: ClientPhotosEvent) => void) {
  const holds = new Set<(gallery_id: number, photo: ClientPhotoBase) => boolean>()
  let latest: ClientPhotosEvent | null = null

  function receive(event: ClientPhotosEvent) {
    if (holds.size === 0) {
      latest = null
      publish(event)
      return
    }
    latest = event
    const galleries = event.galleries.map(gallery => {
      const photos = gallery.photos.filter(photo => {
        for (const hold of holds) {
          if (hold(gallery.id, photo)) return false
        }
        return true
      })
      return photos.length === gallery.photos.length ? gallery : { ...gallery, photos } as ClientGalleryPhotos
    })
    publish({ galleries })
  }

  function begin(gallery_id: number, crc32: number, visible_ids: ReadonlySet<number>) {
    const crc = (crc32 >>> 0).toString(16).padStart(8, '0')
    let accepted_id: number | null = null
    function hold(id: number, photo: ClientPhotoBase) {
      if (id !== gallery_id || visible_ids.has(photo.id)) return false
      return accepted_id === null
        ? photo.src === `photo-${gallery_id}-${photo.id}-${crc}.${photo.format}`
        : photo.id === accepted_id
    }
    holds.add(hold)
    return {
      accept(photo_id: number) {
        if (!holds.has(hold) || accepted_id !== null) return
        accepted_id = photo_id
        if (latest !== null) receive(latest)
      },
      release() {
        if (holds.delete(hold) && latest !== null) receive(latest)
      },
    }
  }

  return { receive, begin }
}
