export const PHOTO_PROCESSING_STATUSES = ['RECEIVED', 'THUMB_READY', 'READY'] as const
export type PhotoProcessingStatus = typeof PHOTO_PROCESSING_STATUSES[number]

export type PhotoProcessing = {
  processing_status?: PhotoProcessingStatus
  average_color?: string | null
  preview_url?: string | null
}

// 旧 v2 相片在投稿时已同步完成派生图。只投影可公开的字段，避免透传受理凭据。
export function publicPhotoProcessing(photo: PhotoProcessing & { has_hdr_optimized: boolean }) {
  const processing_status = photo.processing_status ?? 'READY'
  return {
    processing_status,
    average_color: photo.average_color ?? null,
    preview_url: photo.preview_url ?? null,
    has_hdr_optimized: processing_status === 'READY' && photo.has_hdr_optimized,
  }
}
