import { Executor, OuterPromise } from 'vait'

/**
 * 图片相关的关键串行通道。大感谢预载和投稿上传在通道内完整执行；
 * 普通图片只在真正开始下载时触发，下载过程本身不占用通道。
 */
export const criticalImageQueue = Executor()

export function triggerCriticalImageLoad<T>(start: () => Promise<T>): Promise<T> {
  const [resolve, reject, result] = OuterPromise<T>()
  void criticalImageQueue(() => {
    try {
      start().then(resolve, reject)
    } catch (error) {
      reject(error)
    }
    return Promise.resolve()
  })
  return result
}
