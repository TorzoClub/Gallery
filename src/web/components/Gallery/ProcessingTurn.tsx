import { useEffect, useEffectEvent, useState, type CSSProperties } from 'react'
import type { PhotoView } from 'pool/view'
import { TAPE_DONE_MS } from './usePhotoPresence'
import { advancePaper, BACK_MS, idlePaper, syncPaper, TEAR_MS, turnPaper, TURN_MS } from './processing-motion'

const duration = {
  idle: 0, peel: TEAR_MS, out: TURN_MS, back: BACK_MS, in: TURN_MS, replace: TEAR_MS, stick: TAPE_DONE_MS,
}

export function useProcessingTurn(latest: PhotoView, busy: boolean, leaving: boolean, reduce: boolean) {
  const [motion, setMotion] = useState(() => idlePaper(latest))
  const current = syncPaper(motion, latest, busy, leaving, reduce)
  if (current !== motion) setMotion(current)

  // 计时只跟阶段走；SSE、投票、窗口尺寸变化都不会重置背面的五秒钟。
  const { phase, green } = current
  const advance = useEffectEvent(() => setMotion(advancePaper(current, latest, reduce)))
  useEffect(() => {
    if (phase === 'idle') return
    const timer = setTimeout(advance, duration[phase])
    return () => clearTimeout(timer)
  }, [phase])

  return {
    phase, green,
    photo: 'frozen' in current ? current.frozen : latest,
    turn: () => setMotion(turnPaper(current, latest, reduce)),
  }
}

export const turnStyle = {
  '--turn-time': `${TURN_MS}ms`,
  '--back-time': `${BACK_MS}ms`,
} as CSSProperties

export function ProcessingBack({ counting, x, rotate }: { counting: boolean; x: number; rotate: number }) {
  return (
    <div className="photo-card photo-card-back" aria-hidden={!counting}
      style={{ transform: `rotateY(180deg) translateX(${x}px) rotate(${rotate}deg)` }}>
      <div className="photo-card-back-note" role="status">
        <span>图像正在处理中，<wbr />请稍后</span>
        <span className="photo-card-countdown" role="timer" aria-label="5 秒后翻回正面">
          <svg viewBox="0 0 40 40" aria-hidden>
            <circle cx="20" cy="20" r="18" />
            <circle cx="20" cy="20" r="18" pathLength="1" className="countdown-arc" />
          </svg>
          <span aria-hidden>{[5, 4, 3, 2, 1].map(n => <span key={n}>{n}</span>)}</span>
        </span>
      </div>
    </div>
  )
}
