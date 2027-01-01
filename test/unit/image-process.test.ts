import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_INSTANCE_CONFIG } from '../../src/server/config/instance'
import { CreateImageSequence, type ImageSequence, type ImageTask } from '../../src/server/instance/image-sequence'
import * as commands from '../../src/server/instance/image-command'
import { writeHdrOptimizedImage } from '../../src/server/storage/hdr'

describe('image worker', () => {
  let dir: string
  let queue: ImageSequence
  let task: ImageTask

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-worker-'))
    queue = CreateImageSequence()
    task = {
      stage: 'thumb',
      format: 'png',
      source_path: path.join(dir, 'source.png'),
      temp_dir: dir,
      output_path: path.join(dir, 'output.avif'),
      config: { ...DEFAULT_INSTANCE_CONFIG, image_processing_effort: 0, avatar_thumb_size: 16 },
    }
    await sharp({ create: { width: 64, height: 32, channels: 3, background: 'red' } })
      .png().toFile(task.source_path)
  })

  afterEach(async () => {
    await queue.close()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('returns false for non-HDR, cleans failed attempts and generates only the requested stages', async () => {
    await expect(queue.run({ ...task, stage: 'hdr' }, 2)).resolves.toBe(false)
    await expect(queue.run({ ...task, source_path: path.join(dir, 'missing.png') }, 0)).rejects.toThrow()
    expect(await fs.readdir(dir)).toEqual(['source.png'])
    for (const stage of ['thumb', 'sdr', 'avatar'] as const) {
      await expect(queue.run({ ...task, stage }, 1)).resolves.toBe(true)
      expect(await sharp(task.output_path).metadata()).toMatchObject({
        width: stage === 'avatar' ? 16 : 64, height: stage === 'avatar' ? 8 : 32,
      })
      await fs.rm(task.output_path)
    }
    expect(await fs.readdir(dir)).toEqual(['source.png'])
  })

  it('sweeps only abandoned worker directories and preserves API errors across IPC', async () => {
    await fs.mkdtemp(path.join(dir, 'image-work-gallery-'))
    await fs.mkdir(path.join(dir, 'image-work-gallery-unrelated'))
    await sharp({ create: { width: 1, height: 16385, channels: 3, background: 'blue' } })
      .png().toFile(task.source_path)
    await expect(queue.run(task, 0)).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' })
    expect((await fs.readdir(dir)).sort()).toEqual(['image-work-gallery-unrelated', 'source.png'])
  })

  it('decodes the same gain-map base that provided the HDR metadata', async () => {
    const converted: string[] = []
    let decoded: string | undefined
    vi.spyOn(commands, 'runImageCommand').mockImplementation(async (command, args) => {
      if (command === 'avifgainmaputil') converted.push(args[2]!)
      if (command === 'avifdec' && args.includes('--info')) {
        return { stdout: 'Color Primaries: 9\nTransfer Char.: 16\nMatrix Coeffs.: 9\nGain map: Present', stderr: '' }
      }
      if (command === 'avifdec') decoded = args.at(-2)
      if (command !== 'avifgainmaputil') await fs.copyFile(task.source_path, args.at(-1)!)
      return { stdout: '', stderr: '' }
    })
    await expect(writeHdrOptimizedImage({
      source_path: task.source_path, output_path: task.output_path, temp_dir: dir,
      format: 'avif', quality: 75, effort: 0, max_dimension: 256,
    })).resolves.toBe(true)
    expect(converted).toEqual([decoded])
    expect((await fs.readdir(dir)).sort()).toEqual(['output.avif', 'source.png'])
  })

  // 用可控的 HEIC 探测命令验证真实的 worker -> 子命令进程组，无须大图或固定编码耗时。
  async function blockedHdr() {
    const tool = path.join(dir, 'exiftool')
    await fs.writeFile(tool, `#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(__dirname + '/starts', process.pid + '\\n')
const timer = setInterval(() => {
  if (fs.existsSync(__dirname + '/release')) clearInterval(timer)
}, 10)
`, { mode: 0o700 })
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
    const result = queue.run({ ...task, stage: 'hdr', format: 'heic' }, 2)
    const starts = async () => (await fs.readFile(path.join(dir, 'starts'), 'utf8')).trim().split('\n')
    const pid = await vi.waitFor(async () => (await starts())[0], { timeout: 10_000 })
    const state = async () => {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
      return stat ? stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) : 'gone'
    }
    queue.intent('member', false)
    await vi.waitFor(async () => expect(await state()).toBe('T'))
    const release = async () => {
      await fs.writeFile(path.join(dir, 'release'), '')
      queue.intent('member', true)
    }
    return { result, starts, state, release }
  }

  it.runIf(process.platform === 'linux')('resumes the same stopped command if no submission arrives', async () => {
    const job = await blockedHdr()
    await job.release()
    await expect(job.result).resolves.toBe(false)
    expect(await job.starts()).toHaveLength(1)
  })

  it.runIf(process.platform === 'linux')('reclaims the group before P0, then retries only the interrupted stage', async () => {
    const job = await blockedHdr()
    const peer = queue(async () => (await job.starts()).length, 2)
    await expect(queue(async () => {
      expect(['gone', 'Z', 'X']).toContain(await job.state())
      return (await fs.readdir(dir)).filter(name => name.startsWith('image-work-'))
    }, 0)).resolves.toEqual([])
    await expect(queue.run(task, 0)).resolves.toBe(true)
    await job.release()
    await expect(job.result).resolves.toBe(false)
    await expect(peer).resolves.toBe(2)
  })

  it.runIf(process.platform === 'linux')('closes a stopped group and removes its private work directory', async () => {
    const job = await blockedHdr()
    const rejected = expect(job.result).rejects.toThrow('closed')
    await queue.close()
    await rejected
    expect(['gone', 'Z', 'X']).toContain(await job.state())
    expect((await fs.readdir(dir)).filter(name => name.startsWith('image-work-'))).toEqual([])
  })
})
