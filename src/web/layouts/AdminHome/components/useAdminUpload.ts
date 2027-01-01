import { useState } from 'react'
import { uploadImage } from 'api/upload'

/** 只在传输期间替换按钮文案，后续 mutation 仍显示原来的「保存中」等状态。 */
export function useAdminUpload() {
  const [percent, setPercent] = useState<number | null>(null)
  async function upload(file: File) {
    setPercent(0)
    try {
      return await uploadImage(file, { onProgress: setPercent })
    } finally {
      setPercent(null)
    }
  }
  return { upload, uploadLabel: percent === null ? null : `上传中 ${percent}%` }
}
