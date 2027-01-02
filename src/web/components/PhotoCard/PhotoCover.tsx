import { useEffect, useState, type CSSProperties } from 'react'
import { useQueueload } from 'utils/queue-load'
import { PHOTO_PROCESSING_FAILED_TEXT } from '@shared/photo-processing'
import type { Props } from './index'
import type { photoCardCover } from './scatter'
import LoadFailure from './LoadFailure'

type CoverProps = Pick<Props, 'photo' | 'developAfterMs' | 'snapshotId' | 'onClickCover' | 'onClickProcessing' | 'coverOverlay'> & {
  size: ReturnType<typeof photoCardCover>
  processing: boolean
  alt: string
  rotate: number
  showFailureLabel?: boolean
}

/** 只在有真实缩略图时挂载。队列拿到 blob 不等于浏览器已经解码成功。 */
function Thumbnail({ src, alt, className, style, onDecoded, onClear }: {
  src: string
  alt: string
  className: string
  style: CSSProperties
  onDecoded(blob: string): void
  onClear(): void
}) {
  const [status, blob, retry] = useQueueload(src)
  const [failed, setFailed] = useState(false)
  if (status === 'FAILURE' || failed) {
    return <LoadFailure onClick={() => {
      setFailed(false)
      void retry()
    }} />
  }
  if (!blob) {
    return null
  }
  return (
    <img
      className={className}
      style={style}
      alt={alt}
      src={blob}
      onLoad={async (event) => {
        const img = event.currentTarget
        try {
          await img.decode?.()
          if (img.isConnected && img.src === blob) {
            onDecoded(blob)
          }
        } catch {
          if (img.isConnected && img.src === blob) {
            setFailed(true)
          }
        }
      }}
      onError={() => setFailed(true)}
      onAnimationEnd={onClear}
    />
  )
}

export default function PhotoCover({
  photo, size, processing, alt, rotate, developAfterMs, snapshotId, onClickCover, onClickProcessing, coverOverlay,
  showFailureLabel = true,
}: CoverProps) {
  const { cover_width, cover_height, sideways } = size
  const preparing = photo.processing_status === 'RECEIVED'
  const failed = photo.processing_failed === true
  const src = preparing ? '' : photo.thumb
  const clickable = !failed && !preparing && onClickCover !== undefined
  const [decoded, setDecoded] = useState<{ src: string; blob: string } | null>(null)
  const thumb = decoded?.src === src ? decoded.blob : null
  // 只在第一次上墙记下显影资格；贴胶带结束、投票和 SSE 推进不会重置时钟。
  const [arrival, setArrival] = useState(() => developAfterMs === undefined
    ? null
    : { src: photo.src, snapshotId, delay: developAfterMs })
  const develop = arrival !== null && arrival.src === photo.src && arrival.snapshotId === snapshotId
  useEffect(() => {
    if (!develop || !window.matchMedia) {
      return
    }
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const stop = () => {
      if (media.matches) {
        setArrival(null)
      }
    }
    stop()
    media.addEventListener('change', stop)
    return () => media.removeEventListener('change', stop)
  }, [develop])

  // 横长图：真图和预览共用同一套宽高对调和旋转；文字保留竖贴后的阅读方向。
  const imageStyle = sideways ? { width: cover_height, height: cover_width } : undefined
  const imageClass = sideways ? 'cover cover-sideways' : 'cover'
  return (
    <div
      className="cover-area"
      style={{ height: cover_height, cursor: clickable ? undefined : 'default' }}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? (processing ? '查看图像处理状态' : alt || '查看相片') : undefined}
      onKeyDown={clickable ? event => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          event.currentTarget.click()
        }
      } : undefined}
      onClick={clickable ? event => {
        event.preventDefault()
        if (processing) {
          event.stopPropagation()
          onClickProcessing?.()
          return
        }
        if (!src) {
          return
        }
        const el = event.currentTarget
        const rect = el.getBoundingClientRect()
        // 外接框中心不随旋转改变。横长图的大图从躺着的原图出发，倾角多 90°。
        const w = sideways ? el.offsetHeight : el.offsetWidth
        const h = sideways ? el.offsetWidth : el.offsetHeight
        onClickCover({
          from: {
            width: w,
            height: h,
            left: rect.left + rect.width / 2 - w / 2,
            top: rect.top + rect.height / 2 - h / 2,
            rotate: rotate + (sideways ? 90 : 0),
          },
          // READY 可能直接跳过 THUMB_READY；大图无需等缩略图。Detail 对空占位不挂 src。
          thumbBlobUrl: thumb ?? '',
        })
      } : undefined}
    >
      {(!thumb || develop) && (
        <div className="cover-paper" aria-hidden>
          <div
            className={`${imageClass} cover-preview${develop ? ' is-developing' : ''}`}
            style={{
              ...imageStyle,
              backgroundColor: photo.average_color ?? '#ecebe6',
              animationDelay: develop ? `${arrival.delay}ms` : undefined,
              animationPlayState: thumb ? 'paused' : undefined,
            }}
          >
            {photo.preview_url && (
              <img
                key={photo.preview_url}
                alt=""
                src={photo.preview_url}
                loading={develop ? 'eager' : 'lazy'}
                decoding="async"
                onError={event => { event.currentTarget.hidden = true }}
              />
            )}
          </div>
        </div>
      )}
      {src && (
        <Thumbnail
          key={src}
          src={src}
          alt={alt}
          className={`${imageClass}${thumb && develop ? ' is-clearing' : ''}`}
          style={{ ...imageStyle, opacity: thumb ? 1 : 0 }}
          onDecoded={blob => setDecoded({ src, blob })}
          onClear={() => setArrival(null)}
        />
      )}
      {failed && showFailureLabel && (
        <span className="cover-preparing" role="status">{PHOTO_PROCESSING_FAILED_TEXT}</span>
      )}
      {!failed && preparing && <span className="cover-preparing">正在准备中</span>}
      {coverOverlay}
    </div>
  )
}
