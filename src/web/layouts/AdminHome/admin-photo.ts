import type { PhotoDTO } from '@shared/dto'
import { refreshThumb } from '../../admin/api/image'

export function photoReady(photo: PhotoDTO) {
  return (photo.processing_status ?? 'READY') === 'READY'
}

export function processingFailed(photo: PhotoDTO) {
  return !photoReady(photo) && (photo.processing_failures ?? 0) >= 3
}

export function processingLabel(photo: PhotoDTO) {
  if (photoReady(photo)) return undefined
  if (processingFailed(photo)) return `处理失败 ${photo.processing_failures} 次`
  return photo.processing_status === 'RECEIVED' ? '正在准备中' : '大图处理中'
}

export function photoThumb(photo: PhotoDTO) {
  return photo.processing_status === 'RECEIVED' ? '' : photo.thumb_url
}

// 批量重建、单张重试和重新打开的操作弹窗共用同一个在途请求。
const rebuilding = new Map<number, Promise<unknown>>()

export function rebuildPhoto(photo: PhotoDTO) {
  const pending = rebuilding.get(photo.id)
  if (pending) return pending
  const request = refreshThumb({ photo_id: photo.id }).finally(() => rebuilding.delete(photo.id))
  rebuilding.set(photo.id, request)
  return request
}
