import type { CSSProperties, ReactNode } from 'react'
import type { PhotoProcessing } from '@shared/photo-processing'
import './index.scss'

import { useQueueload } from 'utils/queue-load'
import useHdrDisplay from 'hooks/useHdrDisplay'
import { Magnet, MagnetSlot } from 'components/Magnet'
import PhotoCover from './PhotoCover'
import PhotoCardTape, { type TapeLoose } from './Tape'
import { photoCardTapeHdr } from './hdr'
import { photoCardBottomMin, photoCardCover, photoCardHasBottom } from './scatter'

export { getPhotoCardScatter, photoCardBottomMin, photoCardCover, photoCardFrame, photoIsSideways, type PhotoCardScatter } from './scatter'
export type { TapeLoose } from './Tape'

export type PhotoCardPaperProps = {
  id?: string
  className?: string
  /** 卡片（含拍立得白边）的宽度 */
  width: number
  /** 白边宽度，photoCardFrame(width) */
  frame: number
  /** 下方有写字区时，底边的白边由写字区自己撑开 */
  has_bottom: boolean
  tilt?: { rotate: number; x: number }
  /** 纸胶带的 translateX 百分比和倾角（度）；false 表示不贴纸胶带 */
  tape?: { x: number; rotate: number } | false
  /** 有 HDR optimized 且屏幕支持 HDR：纸胶带换成淡蓝的 HDR 斜向字样 */
  tapeHdr?: boolean
  tapeProcessing?: boolean
  /** 纸胶带松动了：一端翘起，可以点；点下去就是撕下来 */
  tapeLoose?: TapeLoose
  /** 正在被复印：盖一层扫描光，见 Gallery 的 .photo-card-copying */
  copying?: boolean
  /** 正在贴纸胶带：放一只 🤚 抹胶带，动画时间由外层 class 决定，见 Gallery 的 .photo-card-hand */
  hand?: boolean
  style?: Partial<CSSProperties>
  children: ReactNode
}

/**
 * 拍立得的那张相纸：白边、阴影和倾斜。
 * PhotoCard 和投稿表单共用它，里面放 .cover-area 和 .bottom-area；纸胶带与 🤚 交给 Tape。
 */
export function PhotoCardPaper({ id, className, width, frame, has_bottom, tilt, tape, tapeHdr = false, tapeProcessing = false, tapeLoose, copying = false, hand = false, style, children }: PhotoCardPaperProps) {
  return (
    <div
      id={id}
      className={['photo-card', className].filter(Boolean).join(' ')}
      style={{
        width: `${width}px`,
        padding: `${frame}px ${frame}px ${has_bottom ? 0 : frame}px`,
        transform: tilt === undefined ? undefined : `translateX(${tilt.x}px) rotate(${tilt.rotate}deg)`,
        ...(style ?? {}),
      } as CSSProperties}
    >
      <PhotoCardTape
        width={width}
        tape={tape}
        hdr={tapeHdr}
        processing={tapeProcessing}
        loose={tapeLoose}
        hand={hand}
      />
      {children}
      {copying && <span className="photo-card-scan" aria-hidden />}
    </div>
  )
}

type PhotoCardImage = {
  width: number
  height: number
  thumb: string
  src: string
  /** 这张相片有 HDR optimized；HDR 屏上纸胶带会换成淡蓝的 HDR 字样。头像不需要 */
  has_hdr_optimized?: boolean
}

export type CoverClickEvent = {
  /** 相片（不含白边）未旋转时的矩形，以及它在屏幕上的倾角；大图从这里飞出、转正 */
  from: {
    height: number
    width: number
    top: number
    left: number
    rotate: number
  },
  thumbBlobUrl: string
}

/** 登录成员自己的那一票。`interactive` 为 false 时只显示已经放上去的磁粒，不能点 */
export type PhotoCardVote = {
  selected: boolean
  interactive: boolean
  /** 磁粒正从天而降：这时先显示空位，等它落定再换成真正的那颗 */
  landing?: boolean
  /** 🤏 正把磁粒捏回托盘（PinchMagnet 盖在上面）：这里先换成空位，也先别点 */
  lifting?: boolean
  onToggle(): void
}

export type Props = {
  id: string | number
  /**
   * 是否在卡片上挂 `id="photo-{id}"`（相片加载优先级按它找元素）。
   * 同一张相片在页面上出现第二次（投稿预览、碎纸机、掉下去的那张）时传 false，避免重复 id。
   */
  anchor?: boolean

  /** 卡片（含拍立得白边）的宽度 */
  width: number
  /** 倾角（度）和相对列中线的横向位移（px），由 getPhotoCardScatter 给出 */
  tilt?: { rotate: number; x: number }
  /** 纸胶带的 translateX 百分比和倾角（度），由 getPhotoCardScatter 给出；不给就是居中、-3°；false 是不贴 */
  tape?: { x: number; rotate: number } | false
  tapeLoose?: TapeLoose
  /** 换带时允许保留旧胶带直到撕完。 */
  tapeProcessing?: boolean
  copying?: boolean
  hand?: boolean

  style?: Partial<CSSProperties>

  hideMember: boolean

  name: string | null
  photo: PhotoCardImage & PhotoProcessing
  /** 仅新贴上墙的原件传入；从挂载到贴完胶带的时长。 */
  developAfterMs?: number
  /** 重连快照不补播、也不继续等待旧一轮的显影。 */
  snapshotId?: number
  avatar: PhotoCardImage | null
  desc: string

  vote?: PhotoCardVote

  coverOverlay?: ReactNode
  /** Admin 用带次数的红字失败提示时关闭公共失败标签，避免叠印。 */
  showFailureLabel?: boolean
  onClickCover?(clickInfo: CoverClickEvent): void
  onClickProcessing?(): void
  renderAvatar?(avatar: ReactNode): ReactNode
  renderName?(name: ReactNode): ReactNode
}

function AvatarImage({ src }: { src: string }) {
  const [status, thumb] = useQueueload(src)
  return (
    <div className="avatar-inner" style={{
      transform: status === 'LOADED' ? 'translateY(0px)' : 'translateY(-100%)',
      backgroundImage: thumb ? `url(${thumb})` : undefined,
    }} />
  )
}

const PhotoCard = (props: Props) => {
  const { width, tilt, tape, tapeLoose, photo, hideMember, avatar, desc, style, vote, anchor = true } = props

  const hdr_display = useHdrDisplay()

  const size = photoCardCover(width, photo)
  const processing = (photo.processing_status ?? 'READY') !== 'READY'
  const tape_hdr = photoCardTapeHdr(photo.has_hdr_optimized, hdr_display)

  const show_desc = Boolean(desc.trim().length)
  // 活动中的公开相片不带作者（hideMember），没有描述时就没有写字区，下方只留一道白边
  const show_member = !hideMember
  const has_bottom = photoCardHasBottom(show_member, show_desc ? 1 : 0)

  const avatar_node = (
    <div className="avatar">
      {avatar?.thumb && <AvatarImage src={avatar.thumb} />}
    </div>
  )
  const name_node = (
    <div className="member-name">
      <span className="name-label">{props.name}</span>
    </div>
  )

  return (
    <PhotoCardPaper
      id={anchor ? `photo-${props.id}` : undefined}
      width={width}
      frame={size.frame}
      has_bottom={has_bottom}
      tilt={tilt}
      tape={tape}
      tapeHdr={tape_hdr}
      tapeProcessing={props.tapeProcessing ?? processing}
      tapeLoose={tapeLoose}
      copying={props.copying}
      hand={props.hand}
      style={style}
    >
      <PhotoCover
        size={size}
        photo={photo}
        processing={processing}
        showFailureLabel={props.showFailureLabel}
        alt={[props.name, desc.trim()].filter(Boolean).join('：')}
        rotate={tilt?.rotate ?? 0}
        developAfterMs={props.developAfterMs}
        snapshotId={props.snapshotId}
        onClickCover={props.onClickCover}
        onClickProcessing={props.onClickProcessing}
        coverOverlay={props.coverOverlay}
      />

      {has_bottom && <div className={vote === undefined ? 'bottom-area' : 'bottom-area has-vote'} style={{ minHeight: `${photoCardBottomMin(width)}px` }}>
        {show_member && (
          <div className="member-info">
            <div className="avatar-wrapper">
              {props.renderAvatar === undefined ? avatar_node : props.renderAvatar(avatar_node)}
            </div>
            {props.renderName === undefined ? name_node : props.renderName(name_node)}
          </div>
        )}
        {show_desc && <pre className="desc-block">{desc}</pre>}
      </div>}

      {/* 登录成员自己的那一票：吸在整张卡片的右下角（不在 cover-area 里，32px 的磁粒放不进相片角落，也会被 overflow 裁掉） */}
      {vote !== undefined && <OwnVote vote={vote} />}
    </PhotoCardPaper>
  )
}
export default PhotoCard

/** 相片右下角的那一颗：放上去就是磁粒，拿走了（且还能投）就是一个空位 */
function OwnVote({ vote }: { vote: PhotoCardVote }) {
  // 磁粒还在半空（position: fixed 的 FallingMagnet 盖在上面）：这里先留着空位，落定后再换成磁粒
  // 磁粒正被 🤏 捏回托盘：飞着的那颗盖在这里，这里同样先留空位
  const placed = vote.selected && vote.landing !== true && vote.lifting !== true
  if (!vote.interactive) {
    return placed
      ? <span className="photo-card-vote is-static"><Magnet /></span>
      : null
  }
  return (
    <button
      type="button"
      className="photo-card-vote"
      // 磁粒还在半空：先占着位子，但先别点，等它落定
      disabled={vote.landing === true || vote.lifting === true}
      aria-pressed={vote.selected}
      aria-label={vote.selected ? '收回磁粒' : '放一颗磁粒（投一票）'}
      title={vote.selected ? '收回磁粒' : '放一颗磁粒'}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        vote.onToggle()
      }}
    >
      {placed ? <Magnet /> : <MagnetSlot />}
    </button>
  )
}
