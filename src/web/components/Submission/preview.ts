import type { SubmissionPreview } from 'api/client-pool'

const LONG_EDGE = 16

/** 使用表单刚解码的原图，不受拍立得展示旋转影响。取样失败时仍可上传原件。 */
export function samplePreview(image: HTMLImageElement): {
  preview: SubmissionPreview
  average_color: string
} | undefined {
  const { naturalWidth, naturalHeight } = image
  if (!naturalWidth || !naturalHeight) return
  try {
    const scale = LONG_EDGE / Math.max(naturalWidth, naturalHeight)
    const canvas = document.createElement('canvas')
    const width = canvas.width = Math.max(1, Math.round(naturalWidth * scale))
    const height = canvas.height = Math.max(1, Math.round(naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) return
    context.fillStyle = '#fff'
    context.fillRect(0, 0, width, height)
    context.drawImage(image, 0, 0, width, height)
    const { data } = context.getImageData(0, 0, width, height)
    const sums = [0, 0, 0]
    const rgb = new Uint8Array(width * height * 3)
    for (let i = 0; i < width * height; i++) {
      for (let channel = 0; channel < 3; channel++) {
        const value = data[i * 4 + channel]
        rgb[i * 3 + channel] = value
        sums[channel] += value
      }
    }
    const mean = sums.map(sum => Math.round(sum / (width * height)))
    return {
      preview: { width, height, rgb: btoa(String.fromCharCode(...rgb)) },
      average_color: `rgb(${mean.join(' ')})`,
    }
  } catch {
    return undefined
  }
}
