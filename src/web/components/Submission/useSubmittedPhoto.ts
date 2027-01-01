import { useClientPool } from 'pool/store'
import { memberMap } from 'pool/selectors'
import { toPhotoView, type PhotoView } from 'pool/view'

// 剧本持有进入时的快照。已有投稿、编辑和撤回确认共用后续 SSE，不让旧画面停在占位图。
export function useSubmittedPhoto(original: PhotoView | null): PhotoView | null {
  const state = useClientPool()
  if (!original || state.status !== 'ready') return original
  const gallery = state.pool.galleries.find(item => item.id === original.gallery_id)
  const latest = gallery?.photos.find(item => item.id === original.id)
  return latest && latest.updated_at > original.updated_at
    ? toPhotoView(state.pool, original.gallery_id, latest, memberMap(state.pool), null)
    : original
}
