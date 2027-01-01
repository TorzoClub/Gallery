import path from 'node:path'
import sharp from 'sharp'
import { isApiError } from '../common/error'
import { writeHdrOptimizedImage } from '../storage/hdr'
import { writeHeicSdrPng } from '../storage/heic-hdr'
import { writeAvatarThumbImage, writeOptimizedImage, writePhotoThumbImage } from '../storage/image'
import { reportImageCommands } from './image-command'
import type { ImageTask, WorkerMessage } from './image-process'

// 每次 fork 只处理一个阶段。父进程负责工作目录的回收（包括 SIGKILL 路径）。
async function convert(task: ImageTask): Promise<boolean> {
  const { stage, source_path, output_path, temp_dir, config, format } = task
  const effort = config.image_processing_effort
  const optimized = { output_path, effort, max_dimension: config.max_image_dimension, quality: config.avif_source_quality }
  if (stage === 'hdr') {
    return writeHdrOptimizedImage({ ...optimized, source_path, format, temp_dir })
  }
  let input_path = source_path
  if (format === 'heic') {
    input_path = path.join(temp_dir, 'decoded.png')
    await writeHeicSdrPng({ source_path, output_path: input_path, temp_dir })
  }
  const thumb = { input_path, output_path, effort, quality: config.image_thumb_quality }
  switch (stage) {
    case 'sdr':
      await writeOptimizedImage({ ...optimized, input_path })
      break
    case 'thumb':
      await writePhotoThumbImage({ ...thumb, size: config.image_thumb_size })
      break
    case 'avatar':
      await writeAvatarThumbImage({ ...thumb, size: config.avatar_thumb_size })
      break
  }
  return true
}

function send(message: WorkerMessage): void {
  process.send?.(message)
}

sharp.concurrency(1)
sharp.cache(false)
// 组内的外部命令也会收到 TERM；等待 execFile 收到 close 才退出，避免留下孤儿。
let terminating = false
process.on('SIGTERM', () => {
  terminating = true
})
reportImageCommands(command => {
  if (terminating && command !== null) throw new Error('image worker terminating')
  send({ type: 'command', command })
})
process.once('message', async (input: ImageTask) => {
  try {
    send({ type: 'result', written: await convert(input) })
  } catch (error) {
    send({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      api: isApiError(error) ? { status: error.status, code: error.code, details: error.details } : undefined,
    })
  }
})
