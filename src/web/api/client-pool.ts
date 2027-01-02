import { mutate, query } from './dispatch'
import { API_BASE, postJson, unwrapApiResponse } from './http'
import type { ClientMemberView, ClientPool } from '@shared/client-pool'
import type { PublicPhotoDTO } from '@shared/dto'

export function fetchClientPool(): Promise<ClientPool> {
  return query<ClientPool>('fetchClientPool')
}

export function fetchMemberView(qq_num: number): Promise<ClientMemberView> {
  return query<ClientMemberView>('fetchMemberView', { qq_num })
}

export function confirmMember(qq_num: number): Promise<boolean> {
  return query<{ value: boolean }>('confirmMember', { qq_num })
    .then(result => result.value)
}

export function vote(input: {
  gallery_id: number
  qq_num: number
  photo_ids: number[]
}): Promise<unknown> {
  return mutate('vote', input)
}

export function submitPhoto(input: {
  gallery_id: number
  qq_num: number
  desc: string
  temp_id: string
}): Promise<PublicPhotoDTO> {
  return mutate<PublicPhotoDTO>('submitPhoto', input)
}

export type SubmissionPreview = { width: number; height: number; rgb: string }

export type SubmissionRequest = {
  gallery_id: number
  qq_num: number
  desc: string
  temp_id: string
  request_id: string
  preview?: SubmissionPreview
}

export type SubmissionEditRequest = {
  photo_id: number
  qq_num: number
  desc?: string
  temp_id: string
  request_id: string
  preview?: SubmissionPreview
}

// 新投稿不等待编码，断线后尽快用原请求确认，不沿用同步图片操作的 360 秒超时。
export async function acceptSubmission(input: SubmissionRequest): Promise<PublicPhotoDTO> {
  const response = await postJson('mutate/acceptSubmission', { payload: input }, { timeout: 10_000 })
  return unwrapApiResponse<PublicPhotoDTO>(response.status, response.data)
}

// 换图同样不等编码；结果不明时用同一 request_id 和原请求确认。
export async function acceptSubmissionEdit(input: SubmissionEditRequest): Promise<PublicPhotoDTO> {
  const response = await postJson('mutate/acceptSubmissionEdit', { payload: input }, { timeout: 10_000 })
  return unwrapApiResponse<PublicPhotoDTO>(response.status, response.data)
}

export async function submissionIntent(input: {
  gallery_id: number
  qq_num: number
  intent_id: string
  release: boolean
  photo_id?: number
}): Promise<{ ok: boolean }> {
  const path = 'mutate/submissionIntent'
  if (input.release) {
    // pagehide 时也尽力送达；最终仍由服务端租期兜底。
    const response = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: input }),
      keepalive: true,
    })
    return unwrapApiResponse(response.status, await response.json())
  }
  const response = await postJson(path, { payload: input }, { timeout: 10_000 })
  return unwrapApiResponse(response.status, response.data)
}

export function updateSubmission(input: {
  photo_id: number
  qq_num: number
  desc?: string
  temp_id?: string
}): Promise<PublicPhotoDTO> {
  return mutate<PublicPhotoDTO>('updateSubmission', input)
}

export function cancelSubmission(input: {
  photo_id: number
  qq_num: number
}): Promise<PublicPhotoDTO> {
  return mutate<PublicPhotoDTO>('cancelSubmission', input)
}
