import { fork, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apiError, type ApiError } from '../common/error'
import type { ImageFormat } from '../common/image-name'
import { DEFAULT_IMAGE_PROCESSING_TIMEOUT_MS } from '../config/env'
import type { InstanceConfig } from '../config/instance'

export type ImageTask = {
  stage: 'thumb' | 'sdr' | 'hdr' | 'avatar'
  source_path: string
  /** 调用方为本阶段独占的临时路径，不能传正式派生图路径。 */
  output_path: string
  temp_dir: string
  format: ImageFormat
  config: InstanceConfig
}

export type WorkerMessage =
  | { type: 'command'; command: string | null }
  | { type: 'result'; written: boolean }
  | { type: 'error'; message: string; api?: Pick<ApiError, 'status' | 'code' | 'details'> }

const linux = process.platform === 'linux'
const source = import.meta.url.endsWith('.ts')
// tsup 也会把 pipeline 内联到 dist/server/cli/ 下的迁移命令。
const worker = new URL(source ? './image-worker.ts'
  : import.meta.url.includes('/cli/') ? '../image-worker.js' : './image-worker.js', import.meta.url)

/** 每个命令独立计时；启动、Sharp 和命令间的处理也各有同样的超时上限。 */
export function createImageTimer(
  expired: (command: string) => void,
  timeout_ms = DEFAULT_IMAGE_PROCESSING_TIMEOUT_MS,
) {
  let timer: NodeJS.Timeout | undefined
  let command = 'image-worker'
  let remaining = timeout_ms
  let started = 0
  let paused = false

  function arm(): void {
    started = performance.now()
    timer = setTimeout(() => expired(command), remaining)
  }
  arm()
  return {
    reset(name: string | null) {
      clearTimeout(timer)
      remaining = timeout_ms
      command = name ?? 'image-worker'
      if (!paused) arm()
    },
    pause() {
      if (paused) return
      paused = true
      clearTimeout(timer)
      remaining -= performance.now() - started
    },
    resume() {
      if (!paused) return
      paused = false
      arm()
    },
    close() {
      clearTimeout(timer)
    },
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

// close 仅证明组长退出。Linux 容器里的 PID 1 不一定回收孤儿 zombie；
// 它们已释放内存，不能等到 kill(-pgid, 0) 返回 ESRCH 才继续。
async function waitForGroupExit(pid: number): Promise<void> {
  while (signalGroup(pid, 0)) {
    if (linux) {
      let alive = false
      for (const name of await fs.readdir('/proc')) {
        if (!/^\d+$/.test(name)) continue
        const stat = await fs.readFile(`/proc/${name}/stat`, 'utf8').catch(() => '')
        const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        if (Number(group) === pid && state !== 'Z' && state !== 'X') {
          alive = true
          break
        }
      }
      if (!alive) return
    }
    await delay(10)
  }
}

const workPrefix = 'image-work-gallery-'

// 只在当前实例第一次使用此 temp 根目录时执行，且此时已独占队列和 storage。
// 进程被强杀或容器重启时 finally 可能没有运行。仅认 mkdtemp 创建的专用目录。
async function removeAbandonedWork(root: string): Promise<void> {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(workPrefix) && /^[a-zA-Z0-9]{6}$/.test(entry.name.slice(workPrefix.length))) {
      await fs.rm(path.join(root, entry.name), { recursive: true, force: true })
    }
  }
}

export function startImageProcess(
  task: ImageTask,
  sweep = false,
  timeout_ms = DEFAULT_IMAGE_PROCESSING_TIMEOUT_MS,
) {
  let paused = false
  let stopped: Error | undefined
  let pid: number | undefined
  let timer: ReturnType<typeof createImageTimer> | undefined
  let runningCommand = false
  let forceKill: NodeJS.Timeout | undefined

  function stop(reason: Error): void {
    if (stopped) return
    stopped = reason
    if (pid === undefined) return
    if (linux && runningCommand) {
      // 让 worker 先回收 execFile 子进程，避免容器 PID 1 长期积累 zombie。
      // 被暂停的命令要先收到 TERM，再 CONT 才能退出。无响应时整组强杀。
      signalGroup(pid, 'SIGTERM')
      if (paused) signalGroup(pid, 'SIGCONT')
      forceKill = setTimeout(() => {
        if (pid !== undefined) signalGroup(pid, 'SIGKILL')
      }, 150)
    } else if (process.platform === 'win32') {
      process.kill(pid, 'SIGKILL')
    } else {
      signalGroup(pid, 'SIGKILL')
    }
  }

  async function execute(input: ImageTask): Promise<boolean> {
    const child = fork(worker, {
      detached: process.platform !== 'win32',
      execArgv: source ? ['--import', import.meta.resolve('tsx')] : [],
      cwd: input.temp_dir,
      env: { ...process.env, TMPDIR: input.temp_dir, OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    pid = child.pid
    let written: boolean | undefined
    let failure: Error | undefined
    const closed = new Promise<void>(resolve => {
      child.on('error', error => {
        failure = error
      })
      child.on('message', (message: WorkerMessage) => {
        if (message.type === 'command') {
          runningCommand = message.command !== null
          timer?.reset(message.command)
        }
        if (message.type === 'result') written = message.written
        if (message.type === 'error') {
          const { api } = message
          failure = api ? apiError(api.status, api.code, message.message, api.details) : new Error(message.message)
        }
      })
      child.once('close', (code, signal) => {
        if (code !== 0) failure ??= new Error(`image-worker exited: ${signal ?? code}`)
        resolve()
      })
    })
    // SIGSTOP 时 worker 自己不能响应 IPC disconnect。组外的 sh 只等管道：
    // 正常结束收到一行；主进程意外退出则收到 EOF，回收整个暂停组。
    const guard = linux && pid !== undefined
      ? spawn('/bin/sh', ['-c', 'read done || kill -KILL "-$1"', 'image-guard', String(pid)], {
          stdio: ['pipe', 'ignore', 'ignore'],
        })
      : undefined
    guard?.on('error', stop)
    guard?.stdin.on('error', stop)
    const timeout_seconds = Math.round(timeout_ms / 1000)
    timer = createImageTimer(
      command => stop(new Error(`${command} 超时（${timeout_seconds}s）`)),
      timeout_ms,
    )
    if (pid !== undefined) {
      if (paused && signalGroup(pid, 'SIGSTOP')) timer.pause()
      child.send(input, error => {
        if (error) stop(error)
      })
    }
    await closed
    clearTimeout(forceKill)
    timer.close()
    timer = undefined
    const group = pid
    pid = undefined
    guard?.stdin.end('done\n')
    if (group !== undefined && process.platform !== 'win32' && (failure || stopped || written === undefined)) {
      if (signalGroup(group, 'SIGKILL')) await waitForGroupExit(group)
    }
    if (failure) throw failure
    if (written === undefined) throw new Error('image-worker exited without result')
    return written
  }

  async function run(): Promise<boolean> {
    const source_path = path.resolve(task.source_path)
    const output_path = path.resolve(task.output_path)
    if (source_path === output_path) throw new Error('图片转换不得覆盖原图')
    if (sweep) await removeAbandonedWork(task.temp_dir)
    const temp_dir = await fs.mkdtemp(path.resolve(task.temp_dir, workPrefix))
    let written = false
    try {
      if (stopped) throw stopped
      written = await execute({ ...task, source_path, output_path, temp_dir })
    } catch (error) {
      throw stopped ?? error
    } finally {
      await fs.rm(temp_dir, { recursive: true, force: true })
      if (!written || stopped) await fs.rm(output_path, { force: true })
    }
    if (stopped) throw stopped
    return written
  }

  return {
    result: run(),
    stop,
    pause() {
      if (linux && !paused && !stopped) {
        paused = true
        if (pid !== undefined && signalGroup(pid, 'SIGSTOP')) timer?.pause()
      }
    },
    resume() {
      if (paused && !stopped) {
        if (pid !== undefined) signalGroup(pid, 'SIGCONT')
        paused = false
        timer?.resume()
      }
    },
  }
}
