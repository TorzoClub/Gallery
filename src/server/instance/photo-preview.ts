import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import * as z from 'zod'
import type { Storage } from '../storage'
import { writeBufferAtomic } from '../storage/fs'

// 只接受定长 RGB 像素，不解析客户端提供的图片文件或 URL。
export const previewSchema = z.strictObject({
  width: z.number().int().min(1).max(16),
  height: z.number().int().min(1).max(16),
  rgb: z.string().max(1024).regex(/^[A-Za-z0-9+/]+$/),
}).refine(({ width, height, rgb }) => rgb.length === width * height * 4)

export type PreviewInput = z.infer<typeof previewSchema>
export type Preview = { average_color: string; preview_url: string }

export async function savePreview(storage: Storage, id: number, input: PreviewInput): Promise<Preview> {
  const { width, height } = input
  const pixels = Buffer.from(input.rgb, 'base64')
  const sums = [0, 0, 0]
  pixels.forEach((value, i) => { sums[i % 3]! += value })
  const color = sums.map(sum => Math.round(sum / (width * height)))
  const png = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
  const version = createHash('sha256').update(png).digest('hex').slice(0, 16)
  const name = `preview-${id}-${version}.png`
  await writeBufferAtomic(storage.imagePath('thumb', name), png)
  return { average_color: `#${Buffer.from(color).toString('hex')}`, preview_url: `/images/thumb/${name}` }
}

export async function previewFromThumb(storage: Storage, id: number, thumb: string): Promise<Preview> {
  const { data, info } = await sharp(thumb)
    .resize(16, 16, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return savePreview(storage, id, { width: info.width, height: info.height, rgb: data.toString('base64') })
}

export async function removePreview(storage: Storage, url: string): Promise<void> {
  if (/^\/images\/thumb\/preview-\d+-[a-f0-9]+\.png$/.test(url)) {
    await fs.rm(storage.imagePath('thumb', url.slice('/images/thumb/'.length)), { force: true })
  }
}
