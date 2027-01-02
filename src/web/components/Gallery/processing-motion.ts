import type { PhotoProcessing } from '../../../shared/photo-processing'

export const TEAR_MS = 180
export const TURN_MS = 500
export const BACK_MS = 5000

// 只在翻面期间持有那一刻的正面。新数据仍由原来的 SSE store 合并，不另建事件队列。
export type PaperMotion<T> =
  | { phase: 'idle' | 'replace' | 'stick'; green: boolean }
  | { phase: 'peel' | 'out' | 'back' | 'in'; green: true; frozen: T }

function isProcessing(photo: PhotoProcessing) {
  return photo.processing_status === 'RECEIVED' || photo.processing_status === 'THUMB_READY'
}

export function idlePaper<T extends PhotoProcessing>(photo: T): PaperMotion<T> {
  return { phase: 'idle', green: isProcessing(photo) }
}

// 在渲染前决定胶带，避免 READY 先闪一帧黄色再开始撕绿色。
export function syncPaper<T extends PhotoProcessing>(
  motion: PaperMotion<T>, photo: T, busy: boolean, leaving: boolean, reduce: boolean,
): PaperMotion<T> {
  const green = isProcessing(photo)
  if (leaving && motion.phase !== 'idle') return idlePaper(photo)
  if (motion.phase !== 'idle' || motion.green === green) return motion
  if (green || leaving || reduce) return idlePaper(photo)
  // 入场或下载动画占着胶带时先保留旧颜色，动画结束后再换。
  return busy ? motion : { phase: 'replace', green: true }
}

export function turnPaper<T extends PhotoProcessing>(motion: PaperMotion<T>, photo: T, reduce: boolean): PaperMotion<T> {
  if (motion.phase !== 'idle' || photo.processing_status !== 'THUMB_READY' || photo.processing_failed) return motion
  return { phase: reduce ? 'back' : 'peel', green: true, frozen: photo }
}

export function advancePaper<T extends PhotoProcessing>(motion: PaperMotion<T>, latest: T, reduce: boolean): PaperMotion<T> {
  switch (motion.phase) {
    case 'peel': return { ...motion, phase: 'out' }
    case 'out': return { ...motion, phase: 'back' }
    case 'back': return reduce ? idlePaper(latest) : { ...motion, phase: 'in' }
    case 'in':
    case 'replace':
      // 此时旧胶带已撕掉，直接贴最新的一截，不能再触发一次换带。
      return { phase: 'stick', green: isProcessing(latest) }
    case 'stick': return { phase: 'idle', green: motion.green }
    case 'idle': return motion
  }
}
