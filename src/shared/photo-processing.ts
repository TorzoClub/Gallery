export const PHOTO_PROCESSING_STATUSES = ['RECEIVED', 'THUMB_READY', 'READY'] as const
export type PhotoProcessingStatus = typeof PHOTO_PROCESSING_STATUSES[number]

/** 缩略图或 SDR 连续失败到这个次数后停止自动重试。 */
export const PHOTO_PROCESSING_FAILURE_LIMIT = 3
/** 公共页对终止失败相片使用的统一文案。 */
export const PHOTO_PROCESSING_FAILED_TEXT = '啊哦，图片处理失败'

export type PhotoProcessing = {
  processing_status?: PhotoProcessingStatus
  average_color?: string | null
  preview_url?: string | null
  processing_failed?: boolean
}

// 旧 v2 相片在投稿时已同步完成派生图。只投影可公开的字段，避免透传受理凭据和失败次数。
export function publicPhotoProcessing(
  photo: PhotoProcessing & { has_hdr_optimized: boolean; processing_failures?: number },
) {
  const processing_status = photo.processing_status ?? 'READY'
  return {
    processing_status,
    average_color: photo.average_color ?? null,
    preview_url: photo.preview_url ?? null,
    has_hdr_optimized: processing_status === 'READY' && photo.has_hdr_optimized,
    processing_failed: photo.processing_failed
      ?? (processing_status !== 'READY' && (photo.processing_failures ?? 0) >= PHOTO_PROCESSING_FAILURE_LIMIT),
  }
}
