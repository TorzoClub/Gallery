import type { ReactNode, Ref } from 'react'
import speaker from 'components/SpeakerGrille.module.css'
import { WhitePlasticButton } from 'components/WhitePlasticButton'
import { LedIndicator } from 'layouts/AdminHome/components/LedIndicator'
import SegmentLCDProgress from 'layouts/AdminHome/components/SegmentLCDProgress'
import s from './UploadDrive.module.scss'

type Props = {
  children: ReactNode
  paperRef: Ref<HTMLDivElement>
  progress: number | null
  busy: boolean
  action: string
  onUpload(): void
}

export default function UploadDrive({ children, paperRef, progress, busy, action, onUpload }: Props) {
  const done = progress === 100
  const status = done ? '已完成' : busy ? (progress === 99 ? '确认中' : '上传中') : '待机中'

  return (
    <div className={s.Drive}>
      <div className={s.Path} data-fed={done}>
        <div ref={paperRef} className={s.Paper} data-active={busy}>
          {children}
        </div>
      </div>
      <div className={s.Machine}>
        <div className={s.Slot} aria-hidden />
        <div className={s.Readout} role="progressbar" aria-label="上传进度" aria-valuenow={progress ?? 0}>
          <SegmentLCDProgress
            progress={(status === '确认中') ? 100 : (progress ?? 0)}
            height={30}
            frameThickness={0}
            screenPadding={8}
          />
        </div>
        <div className={s.Controls}>
          <span className={`${speaker.grille} ${s.Speaker}`} aria-hidden />
          <div className={s.Status} role="status">
            {status}
            <LedIndicator color={done ? 'green' : busy ? 'amber' : null} />
          </div>
          <div className={s.Action}>
            <WhitePlasticButton className={s.Submit} press={busy && !done} disabled={busy} onClick={onUpload}>
              {action}
            </WhitePlasticButton>
          </div>
        </div>
      </div>
    </div>
  )
}
