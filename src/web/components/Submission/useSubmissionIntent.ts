import { useEffect, useRef } from 'react'
import { v4 as uuid } from 'uuid'
import { submissionIntent } from 'api/client-pool'
import { canSubmit } from 'pool/selectors'
import { getClientPoolState } from 'pool/store'

const RENEW_MS = 20_000
const MAX_INTENT_MS = 5 * 60_000

/** 新投稿或换图上传期间按租约优先；调度提示失败不影响受理。 */
export function useSubmissionIntent(
  enabled: boolean,
  gallery_id: number | null,
  qq_num: string | null,
  photo_id: number | null = null,
) {
  const deadline = useRef<number | null>(null)
  useEffect(() => {
    if (!enabled || gallery_id === null || !qq_num) return
    const state = getClientPoolState()
    const gallery = state.status === 'ready' && state.pool.galleries.find(item => item.id === gallery_id)
    if (!gallery || !canSubmit(gallery)) return

    deadline.current ??= Date.now() + MAX_INTENT_MS
    const expires = Math.min(deadline.current, Date.parse(gallery.submission_expire))
    const member = {
      gallery_id,
      qq_num: Number(qq_num),
      ...(photo_id === null ? {} : { photo_id }),
    }
    let intent_id: string | null = null
    let timer: number | undefined

    function release(id: string) {
      void submissionIntent({ ...member, intent_id: id, release: true }).catch(() => {})
    }
    function stop() {
      window.clearInterval(timer)
      if (intent_id !== null) release(intent_id)
      intent_id = null
    }
    function renew() {
      if (document.hidden || Date.now() >= expires) {
        stop()
        return
      }
      const id = intent_id ??= uuid()
      void submissionIntent({ ...member, intent_id: id, release: false }).then(({ ok }) => {
        // 离开时的释放可能比正在途中的续租先到。
        if (ok && id !== intent_id) release(id)
        if (!ok && id === intent_id) stop()
      }).catch(() => {})
    }
    function sync() {
      if (document.hidden) {
        stop()
      } else if (intent_id === null && Date.now() < expires) {
        renew()
        timer = window.setInterval(renew, RENEW_MS)
      }
    }

    sync()
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pagehide', stop)
    window.addEventListener('pageshow', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('pageshow', sync)
      stop()
    }
  }, [enabled, gallery_id, qq_num, photo_id])
}
