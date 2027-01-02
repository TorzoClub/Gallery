import { criticalImageQueue } from 'utils/critical-image'
import download from 'utils/download'
import image_big_thanks from './big_thanks.jpeg'

export const THANKS_IMAGE_FALLBACK = image_big_thanks

const PRELOAD_TIMEOUT_MS = 30_000

let cached: string | null = null
let pending: Promise<string | null> | null = null

export function getPreloadedThanksImage(): string | null {
  return cached
}

/** 下载并解码大感谢图片；成功后缓存 blob URL，失败/超时返回 null 并允许再次尝试。 */
export function preloadThanksImage(): Promise<string | null> {
  if (cached !== null) {
    return Promise.resolve(cached)
  }
  if (pending !== null) {
    return pending
  }

  pending = criticalImageQueue(async () => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), PRELOAD_TIMEOUT_MS)
    try {
      const blob = await download({ url: image_big_thanks, signal: controller.signal })
      const url = URL.createObjectURL(blob)
      try {
        const image = new Image()
        image.src = url
        await image.decode()
        return url
      } catch (error) {
        URL.revokeObjectURL(url)
        throw error
      }
    } finally {
      window.clearTimeout(timer)
    }
  }).then(
    url => {
      cached = url
      return url
    },
    () => {
      pending = null
      return null
    },
  )
  return pending
}
