import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import ImageUploadingImport from 'react-images-uploading'
import { v4 as uuid } from 'uuid'

import { SubmissionLifetime, useSubmissionStore } from '.'
import {
  acceptSubmission, acceptSubmissionEdit, fetchClientPool, fetchMemberView, updateSubmission,
  type SubmissionEditRequest, type SubmissionPreview, type SubmissionRequest,
} from 'api/client-pool'
import { ApiError } from 'api/dispatch'
import { uploadImage } from 'api/upload'
import { PHOTO_PROCESSING_FAILED_TEXT } from '@shared/photo-processing'
import { beginClientPoolUpdateBlock, beginSubmissionEditDelay, beginSubmissionPhotoDelay } from 'pool/store'
import { photoViewFromDTO, submittedPhotoView, type PhotoView } from 'pool/view'
import { samplePreview } from './preview'
import { useSubmissionIntent } from './useSubmissionIntent'
import { useSubmittedPhoto } from './useSubmittedPhoto'
import UploadDrive from './UploadDrive'
import { returnToTop, startFeed } from './upload-motion'
import { createFeedTicker, playAccessGrantedSound } from 'utils/access-audio'

import s from './PhotoCreateOrEdit.module.scss'
import { LoadingMask } from 'components/LoadingMask'
import { criticalImageQueue } from 'utils/critical-image'
import { global_queue, useQueueload } from 'utils/queue-load'
import { PhotoCardPaper, photoCardBottomMin, photoCardCover, photoCardFrame } from 'components/PhotoCard'

// Vite's CJS interop for this package can expose the module exports object as
// the default import. Normalize both the CJS and ESM shapes to the component.
const ImageUploading = (
  (ImageUploadingImport as unknown as { default?: typeof ImageUploadingImport }).default
    ?? ImageUploadingImport
) as typeof ImageUploadingImport

type ImageSize = { width: number, height: number }
type SelectedImage = {
  key: number
  file: File
  url?: string
  size: ImageSize
  average_color?: string
}
const SUPPORTED_TYPES = ['webp', 'avif', 'jpeg', 'jpg', 'png', 'gif', 'heic', 'heif']

/** 还没选图时，相纸上的空位按 4:3 */
const EMPTY_COVER: ImageSize = { width: 4, height: 3 }
/** 等待服务端确认的请求；新建与换图分别保留各自的幂等 payload。 */
type PendingSubmission =
  | { kind: 'create'; crc32: number; request: SubmissionRequest }
  | { kind: 'update'; crc32: number; request: SubmissionEditRequest }

function uncertainResult(error: unknown) {
  return error instanceof ApiError && (
    error.status === 0 || error.status === 408 || error.status >= 500 || error.code === 'REQUEST_FAILED'
  )
}

type Props = { onUpdateDone(data: PhotoView, reveal: () => void): void }
export default function PhotoCreateOrEdit({ onUpdateDone }: Props) {
  const lifetime = useContext(SubmissionLifetime)
  const { photo: original, gallery_id, qq_num } = useSubmissionStore.getState()
  const photo = useSubmittedPhoto(original)
  const [phase, setPhase] = useState<'idle' | 'sending' | 'accepted'>('idle')
  const isProcessing = phase !== 'idle'
  const [progress, setProgress] = useState<number | null>(null)
  const paper = useRef<HTMLDivElement>(null)
  const [cardWidth, setCardWidth] = useState(320)
  useLayoutEffect(() => {
    const el = paper.current!
    const measure = () => {
      if (el.clientWidth > 0) setCardWidth(el.clientWidth)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const [description, setDescription] = useState(photo?.desc || '')
  const [selected, setSelected] = useState<SelectedImage | null>(null)
  const preview = useRef<SubmissionPreview | undefined>(undefined)
  const [pending, setPending] = useState<PendingSubmission | null>(null)
  // 上传也在租期内。受理成功由服务端释放，表单离开或结果不明时停止续租。
  const intent_enabled = photo === null
    ? (phase === 'sending' || pending === null)
    : (selected !== null && (phase === 'sending' || pending === null))
  useSubmissionIntent(intent_enabled, gallery_id, qq_num, photo?.id ?? null)

  async function handleSubmit() {
    if (isProcessing) return
    if (!photo && !selected) {
      alert('请选择一张图像')
      return
    }
    if (!lifetime || gallery_id === null || !qq_num) {
      alert('缺少投稿信息，请刷新页面')
      return
    }
    const { signal } = lifetime.current
    let release: (() => void) | undefined
    let released = false
    const tick = createFeedTicker()
    const feed = selected ? startFeed(window, signal, position => {
      paper.current?.style.setProperty('--fed', `${position}%`)
      setProgress(Math.floor(position))
      tick(position)
    }) : undefined
    function releaseOnce() {
      if (released) return
      released = true
      signal.removeEventListener('abort', finish)
      feed?.stop()
      release?.()
    }
    function finish() {
      releaseOnce()
    }
    function reset() {
      paper.current?.style.removeProperty('--fed')
      setPhase('idle')
      setProgress(null)
    }
    signal.addEventListener('abort', finish)
    setPhase('sending')
    try {
      let uploaded
      if (selected && !pending) {
        uploaded = await criticalImageQueue(() => uploadImage(selected.file, {
          onProgress: feed?.onProgress,
          signal,
        }))
      }
      if (signal.aborted) return
      // 无可计算长度的上传也会走到这里；手动确认复用已上传的文件。
      feed?.onProgress(100)

      let updated_photo: PhotoView
      if (photo) {
        if (selected !== null || pending !== null) {
          // 换图走快速受理；只有描述变化时才走同步 updateSubmission。
          let attempt = pending?.kind === 'update' ? pending : null
          if (!attempt) {
            if (!uploaded) throw new Error('请选择一张图像')
            attempt = {
              kind: 'update',
              crc32: uploaded.crc32,
              request: {
                photo_id: photo.id,
                qq_num: Number(qq_num),
                desc: description,
                temp_id: uploaded.temp_id,
                request_id: uuid(),
                preview: preview.current,
              },
            }
            setPending(attempt)
          }
          const delay = beginSubmissionEditDelay(gallery_id, photo.id)
          release = delay.release
          const { request } = attempt
          const accepted = await acceptSubmissionEdit(request).catch(error => {
            if (!uncertainResult(error) || signal.aborted) throw error
            return acceptSubmissionEdit(request)
          })
          updated_photo = photoViewFromDTO(accepted)
        } else {
          // 只改介绍：保留原来的同步更新和回查。
          release = beginClientPoolUpdateBlock()
          await updateSubmission({
            photo_id: photo.id,
            qq_num: Number(qq_num),
            desc: description,
          })
          const [member_view, pool] = await Promise.all([fetchMemberView(Number(qq_num)), fetchClientPool()])
          const edited = submittedPhotoView(pool, member_view)
          if (!edited) throw new Error('投稿成功，但无法读取投稿数据')
          updated_photo = edited
        }
      } else {
        let attempt = pending?.kind === 'create' ? pending : null
        if (!attempt) {
          if (!uploaded) throw new Error('请选择一张图像')
          attempt = {
            kind: 'create',
            crc32: uploaded.crc32,
            request: {
              gallery_id,
              qq_num: Number(qq_num),
              desc: description,
              temp_id: uploaded.temp_id,
              request_id: uuid(),
              preview: preview.current,
            },
          }
          setPending(attempt)
        }
        const delay = beginSubmissionPhotoDelay(gallery_id, attempt.crc32)
        release = delay.release
        const { request } = attempt
        // 只对结果不明的受理重试一次。手动确认也复用完全相同的内容，不重新上传。
        const accepted = await acceptSubmission(request).catch(error => {
          if (!uncertainResult(error) || signal.aborted) throw error
          return acceptSubmission(request)
        })
        delay.accept(accepted.id)
        updated_photo = photoViewFromDTO(accepted)
      }
      if (signal.aborted) return
      if (feed) {
        setPhase('accepted')
        await feed.finish()
        if (signal.aborted) return
        playAccessGrantedSound()
        await returnToTop(window, signal)
        if (signal.aborted) return
      }
      useSubmissionStore.setState({ photo: updated_photo })
      onUpdateDone(updated_photo, releaseOnce)
    } catch (err) {
      finish()
      reset()
      if (!uncertainResult(err)) setPending(null)
      if (!signal.aborted) {
        alert(`错误: ${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      if (signal.aborted) reset()
    }
  }

  function onPreviewLoad(image: HTMLImageElement) {
    if (!selected) return
    const sample = samplePreview(image)
    preview.current = sample?.preview
    const size = { width: image.naturalWidth, height: image.naturalHeight }
    setSelected({ ...selected, size, average_color: sample?.average_color })
  }

  const cover_size = selected?.size ?? photo ?? EMPTY_COVER
  const frame = photoCardFrame(cardWidth)
  const { cover_width, cover_height, sideways } = photoCardCover(cardWidth, cover_size)
  const image_props = {
    className: sideways ? `${s.CoverImage} ${s.CoverImageSideways}` : s.CoverImage,
    style: sideways ? { width: cover_height, height: cover_width } : undefined,
    alt: '投稿相片预览',
  }
  const locked = isProcessing || pending !== null

  return (
    <UploadDrive
      paperRef={paper}
      busy={isProcessing}
      progress={progress}
      action={pending && !isProcessing
        ? (pending.kind === 'update' ? '确认修改' : '确认投稿')
        : photo && !selected ? '保存' : '提交'}
      onUpload={handleSubmit}
    >
      <ImageUploading
        value={[]}
        maxNumber={1}
        acceptType={SUPPORTED_TYPES}
        allowNonImageType
        inputProps={{ disabled: locked }}
        onChange={([image]) => {
          if (locked || !image?.file) return
          preview.current = undefined
          setSelected({
            key: (selected?.key ?? 0) + 1,
            file: image.file,
            url: image.dataURL,
            size: EMPTY_COVER,
          })
        }}
        onError={(err) => {
          alert(err?.acceptType ? `目前只支持这些格式：${SUPPORTED_TYPES.join('|')}` : '文件上传处理出错')
        }}
      >
        {({ onImageUpload, isDragging, dragProps }) => (
          <PhotoCardPaper className={s.Card} width={cardWidth} frame={frame} has_bottom tape={false}>
            <button
              type="button"
              className={['cover-area', s.CoverButton, isDragging ? s.IsDragging : ''].join(' ')}
              style={{
                height: `${cover_height}px`,
                backgroundColor: selected ? selected.average_color : photo?.average_color ?? undefined,
              }}
              aria-label="选择或更换投稿图片"
              disabled={locked}
              onClick={onImageUpload}
              {...dragProps}
            >
              {selected ? (
                selected.url ? (
                  <img
                    key={selected.key}
                    {...image_props}
                    src={selected.url}
                    onLoad={event => onPreviewLoad(event.currentTarget)}
                    onError={() => setSelected({ ...selected, url: undefined })}
                  />
                ) : <span className={s.CoverTips}>文件已选择，提交后显示缩略图</span>
              ) : photo ? (
                <>
                  {photo.thumb_url
                    ? <ExistingCover url={photo.thumb_url} imageProps={image_props} />
                    : photo.preview_url && <img {...image_props} src={photo.preview_url} alt="" className={`${image_props.className} ${s.MiniPreview}`} />}
                  {photo.processing_failed
                    ? <span className={s.Preparing} role="status">{PHOTO_PROCESSING_FAILED_TEXT}</span>
                    : !photo.thumb_url && <span className={s.Preparing}>正在准备中</span>}
                </>
              ) : (
                <span className={s.CoverTips}>
                  {isDragging ? '对，就是这样，该放手了' : '点击此处选择作品，或者拖拽文件到此处'}
                </span>
              )}
            </button>
            <div className="bottom-area" style={{ minHeight: `${photoCardBottomMin(cardWidth)}px` }}>
              <textarea
                value={description}
                disabled={locked}
                className={s.Desc}
                rows={3}
                aria-label="相片介绍"
                onChange={e => setDescription(e.target.value)}
                placeholder="点击此处填写介绍（可不填）"
              />
            </div>
          </PhotoCardPaper>
        )}
      </ImageUploading>
    </UploadDrive>
  )
}

function ExistingCover({ url, imageProps }: { url: string; imageProps: React.ImgHTMLAttributes<HTMLImageElement> }) {
  useEffect(() => {
    global_queue.startWorking()
  }, [url])
  const [status, blob_url] = useQueueload(url, true)
  if (status === 'LOADED' && blob_url) {
    return <img {...imageProps} src={blob_url} />
  }
  return status === 'FAILURE' ? <span className={s.CoverTips}>图片读取失败</span> : <LoadingMask opacity={0.7} />
}
