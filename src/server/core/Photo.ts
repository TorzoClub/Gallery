import { PHOTO_PROCESSING_STATUSES, type PhotoProcessing } from '../../shared/photo-processing'
import { type MemberID, type PhotoID } from '../common/ID'
import { badRequest } from '../common/error'
import {
  type ImageFormat,
  formatFromFilename,
  isSafeFilename,
} from '../common/image-name'

export type Format = ImageFormat

export const PHOTO_AVERAGE_COLOR = /^#[0-9a-fA-F]{6}$/
export const PHOTO_PREVIEW_URL = /^\/images\/thumb\/preview-[A-Za-z0-9_-]+\.png$/

export type Photo = PhotoDraft & {
  format: Format
  created_at: Date
  updated_at: Date
}

export type PhotoDraft = PhotoProcessing & {
  id: PhotoID
  index: number
  desc: string
  src: string
  width: number
  height: number
  has_hdr_optimized: boolean
  member_id: MemberID
  submission_key?: string
  submission_fingerprint?: string
  edit_key?: string
  edit_fingerprint?: string
  processing_failures?: number
}

function checkDate(name: string, value: Date): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`${name} 不是合法日期`)
  }
}

export function checkPhoto(photo: Photo): Photo {
  if (!Number.isSafeInteger(photo.id) || photo.id <= 0) {
    throw badRequest('相片 id 必须是正整数')
  }
  if (!Number.isSafeInteger(photo.index) || photo.index < 0) {
    throw badRequest('相片 index 必须是非负整数')
  }
  if (!isSafeFilename(photo.src)) {
    throw badRequest('相片 src 不是合法的文件名')
  }

  const format = formatFromFilename(photo.src)
  if (format === null) {
    throw badRequest('相片 src 的格式不受支持')
  }
  if (format !== photo.format) {
    throw badRequest('相片 format 与 src 扩展名不一致')
  }

  if (!Number.isSafeInteger(photo.width) || photo.width <= 0) {
    throw badRequest('相片 width 必须是正整数')
  }
  if (!Number.isSafeInteger(photo.height) || photo.height <= 0) {
    throw badRequest('相片 height 必须是正整数')
  }
  if (!Number.isSafeInteger(photo.member_id) || photo.member_id <= 0) {
    throw badRequest('相片 member_id 必须是正整数')
  }
  if (typeof photo.has_hdr_optimized !== 'boolean') {
    throw badRequest('相片 has_hdr_optimized 必须是 boolean')
  }
  if (photo.processing_status !== undefined && !PHOTO_PROCESSING_STATUSES.includes(photo.processing_status)) {
    throw badRequest('相片 processing_status 不合法')
  }
  if (photo.average_color != null && !PHOTO_AVERAGE_COLOR.test(photo.average_color)) {
    throw badRequest('相片 average_color 必须是 #RRGGBB')
  }
  if (photo.preview_url != null && !PHOTO_PREVIEW_URL.test(photo.preview_url)) {
    throw badRequest('相片 preview_url 不是合法的预览图路径')
  }
  if (photo.processing_failures !== undefined &&
      (!Number.isSafeInteger(photo.processing_failures) || photo.processing_failures < 0)) {
    throw badRequest('相片 processing_failures 必须是非负整数')
  }
  if (photo.edit_key !== undefined && typeof photo.edit_key !== 'string') {
    throw badRequest('相片 edit_key 必须是字符串')
  }
  if (photo.edit_fingerprint !== undefined && typeof photo.edit_fingerprint !== 'string') {
    throw badRequest('相片 edit_fingerprint 必须是字符串')
  }

  checkDate('created_at', photo.created_at)
  checkDate('updated_at', photo.updated_at)

  return photo
}

export function createPhoto(draft: PhotoDraft, now: Date): Photo {
  const format = formatFromFilename(draft.src)
  if (format === null) {
    throw badRequest('相片 src 的格式不受支持')
  }

  return checkPhoto({
    id: draft.id,
    index: draft.index,
    desc: draft.desc,
    src: draft.src,
    format,
    width: draft.width,
    height: draft.height,
    has_hdr_optimized: draft.has_hdr_optimized,
    processing_status: draft.processing_status ?? 'READY',
    average_color: draft.average_color,
    preview_url: draft.preview_url,
    submission_key: draft.submission_key,
    submission_fingerprint: draft.submission_fingerprint,
    edit_key: draft.edit_key,
    edit_fingerprint: draft.edit_fingerprint,
    processing_failures: draft.processing_failures,
    member_id: draft.member_id,
    created_at: now,
    updated_at: now,
  })
}
