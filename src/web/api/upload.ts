import { API_BASE, ApiError, unwrapApiResponse } from './dispatch'

export type TempUploadResult = {
  temp_id: string
  width: number
  height: number
  format: string
  size: number
  crc32: number
}

export type UploadOptions = {
  onProgress?: (percent: number) => void
  signal?: AbortSignal
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function uploadImage(
  file: File,
  options: UploadOptions = {},
): Promise<TempUploadResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new ApiError(0, 'ABORTED', '上传已取消'))
      return
    }

    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_BASE}upload-image`, true)
    xhr.timeout = 0
    const abort = () => xhr.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    const cleanup = () => {
      options.signal?.removeEventListener('abort', abort)
    }

    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0 && options.onProgress) {
        options.onProgress(Math.floor((event.loaded / event.total) * 100))
      }
    }

    xhr.onerror = () => {
      cleanup()
      reject(new ApiError(0, 'NETWORK_ERROR', '上传失败，无法连接服务器'))
    }
    xhr.onabort = () => {
      cleanup()
      reject(new ApiError(0, 'ABORTED', '上传已取消'))
    }
    xhr.onload = () => {
      cleanup()
      const data = parseJson(xhr.responseText)
      try {
        resolve(unwrapApiResponse<TempUploadResult>(xhr.status, data))
      } catch (error) {
        reject(error)
      }
    }

    const formData = new FormData()
    formData.append('file', file, file.name)
    try {
      xhr.send(formData)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
