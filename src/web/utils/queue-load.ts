import { useId, useMemo } from 'react'
import useSWR from 'swr'
import { createImageQueue, type ImageLoadResult } from './image-queue'
import { triggerCriticalImageLoad } from './critical-image'

import download from './download'

export const global_queue = createImageQueue({
  load: async (src) => {
    const blob = await triggerCriticalImageLoad(() => download({ url: src }))
    return { blob, blobUrl: URL.createObjectURL(blob) }
  },
})

function blobToBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new Error('reader.result !== "string"'))
      }
    }
    reader.readAsDataURL(blob)
    reader.onerror = reject
  })
}

const __swr_cfg = {
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
}

async function loadImage(src: string): Promise<ImageLoadResult> {
  const result = await global_queue.send(src).getResult()
  if (result.scene === 'done') {
    return result.return_value
  } else if (result.scene === 'processor_failure') {
    throw result.error
  } else {
    throw new Error(`image queue: ${result.scene}`)
  }
}

export function useQueueload(loadsrc: string | undefined, need_base64_url: boolean = false) {
  const id = useId()
  const res = useSWR(loadsrc ? `${id}-${loadsrc}-${need_base64_url}` : null, async () => {
    const { blob, blobUrl } = await loadImage(loadsrc!)
    return need_base64_url ? await blobToBase64(blob) : blobUrl
  }, __swr_cfg)

  const status = useMemo(() => {
    if (res.isLoading || res.isValidating) {
      return 'LOADING'
    } else if (res.error) {
      return 'FAILURE'
    } else if (res.data) {
      return 'LOADED'
    } else {
      return 'NONE'
    }
  }, [res.data, res.error, res.isLoading, res.isValidating])

  const url = useMemo(() => res.data || '', [res.data])

  const retry = res.mutate

  return [ status, url, retry ] as const
}
