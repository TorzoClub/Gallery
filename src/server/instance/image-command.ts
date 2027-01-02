import { execFile } from 'node:child_process'

/** worker 之外的启动/探测类图片命令超时；worker 内由父进程按图片处理超时计时。 */
export const IMAGE_HELPER_COMMAND_TIMEOUT_MS = 180_000

// 只在单任务 worker 内设置。SIGSTOP 期间 worker 自己的 Wall Clock 定时器仍会过期，
// 因而由组外的父进程对每个命令单独计时；普通调用保留 execFile 的超时。
let report: ((command: string | null) => void) | undefined

export function reportImageCommands(reporter: NonNullable<typeof report>): void {
  report = reporter
}

export function runImageCommand(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    report?.(command)
    execFile(command, args, {
      timeout: report ? 0 : IMAGE_HELPER_COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      report?.(null)
      if (error !== null) {
        reject(new Error(`${command} 失败：${stderr.trim() || error.message}`))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}
