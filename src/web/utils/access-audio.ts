/**
 * 门禁、投稿机和感谢拉炮的声音。共用用户按键时解锁的上下文，进纸完成后也能播放开锁成功音。
 * 全部用振荡器实时合成，像小喇叭孔里出来的蜂鸣器声；AudioContext 不可用时静默降级。
 */

let audioContext: AudioContext | null = null
let noiseBuffer: AudioBuffer | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') {
    return null
  }
  if (audioContext !== null) {
    return audioContext
  }
  const AudioContextConstructor = window.AudioContext
  if (AudioContextConstructor === undefined) {
    return null
  }
  try {
    audioContext = new AudioContextConstructor()
  } catch {
    return null
  }
  return audioContext
}

function getNoiseBuffer(context: AudioContext): AudioBuffer {
  if (noiseBuffer !== null) {
    return noiseBuffer
  }
  const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * 0.2), context.sampleRate)
  const data = buffer.getChannelData(0)
  for (let index = 0; index < data.length; index += 1) {
    data[index] = Math.random() * 2 - 1
  }
  noiseBuffer = buffer
  return buffer
}

/** 一个蜂鸣器音：方波过低通（去掉刺耳的高次谐波），2ms 起音，到 duration 结束时衰减完 */
function beep(
  context: AudioContext,
  destination: AudioNode,
  { at, frequency, duration, volume, cutoff }: {
    at: number
    frequency: number
    duration: number
    volume: number
    cutoff: number
  },
): void {
  const oscillator = context.createOscillator()
  const filter = context.createBiquadFilter()
  const gain = context.createGain()
  oscillator.type = 'square'
  oscillator.frequency.setValueAtTime(frequency, at)
  filter.type = 'lowpass'
  filter.frequency.setValueAtTime(cutoff, at)
  filter.Q.value = 0.7
  gain.gain.setValueAtTime(0.0001, at)
  gain.gain.linearRampToValueAtTime(volume, at + 0.002)
  gain.gain.setValueAtTime(volume, at + duration * 0.7)
  gain.gain.exponentialRampToValueAtTime(0.0001, at + duration)
  oscillator.connect(filter)
  filter.connect(gain)
  gain.connect(destination)
  oscillator.start(at)
  oscillator.stop(at + duration + 0.01)
}

function play(render: (context: AudioContext, now: number) => void): void {
  const context = getAudioContext()
  if (context === null) {
    return
  }
  const run = () => {
    try {
      if (context.state !== 'running') {
        return
      }
      render(context, context.currentTime)
    } catch {
      // 声音只是附加反馈，失败不影响登录
    }
  }
  if (context.state === 'suspended') {
    void context.resume().then(run).catch(() => undefined)
    return
  }
  run()
}

/** 进纸每走 3% 响一拍「滴滴、答答」。停纸就静音，掉帧不补播，末尾给成功音留白。 */
export function createFeedTicker() {
  let last = -1
  return (position: number) => {
    const step = Math.floor(position / 3)
    if (step <= last) return
    last = step
    if (position >= 99) return
    const high = step % 4 < 2
    play((context, now) => {
      if (last !== step) return
      beep(context, context.destination, {
        at: now,
        frequency: high ? 1480 : 988,
        duration: high ? 0.032 : 0.018,
        volume: step % 2 === 0 ? 0.023 : 0.016,
        cutoff: 2600,
      })
    })
  }
}

/** 按键：一声 1760Hz、45ms 的短“哔”，每个键都一样高，像真的门禁键盘 */
export function playAccessKeySound(): void {
  play((context, now) => {
    beep(context, context.destination, {
      at: now,
      frequency: 1760,
      duration: 0.045,
      volume: 0.07,
      cutoff: 3600,
    })
  })
}

/** 开锁成功的时长：两声上行的“哔—哔”（C6 → G6，各 110ms，中间空 40ms） */
export const ACCESS_GRANTED_SOUND_MS = 260

export function playAccessGrantedSound(): void {
  play((context, now) => {
    beep(context, context.destination, { at: now, frequency: 1046.5, duration: 0.11, volume: 0.09, cutoff: 3200 })
    beep(context, context.destination, { at: now + 0.15, frequency: 1568, duration: 0.11, volume: 0.09, cutoff: 3200 })
  })
}

/** 大感谢拉炮：一声短促的“啪”。高通白噪声的裂响叠一个下沉的三角波爆点，约 190ms。 */
export function playThanksPopperSound(): void {
  play((context, now) => {
    const noise = context.createBufferSource()
    const filter = context.createBiquadFilter()
    const noiseGain = context.createGain()
    noise.buffer = getNoiseBuffer(context)
    filter.type = 'highpass'
    filter.frequency.setValueAtTime(1800, now)
    filter.Q.value = 0.7
    noiseGain.gain.setValueAtTime(0.0001, now)
    noiseGain.gain.linearRampToValueAtTime(0.24, now + 0.002)
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.09)
    noise.connect(filter)
    filter.connect(noiseGain)
    noiseGain.connect(context.destination)
    noise.start(now, Math.random() * 0.05)
    noise.stop(now + 0.1)

    const thump = context.createOscillator()
    const thumpGain = context.createGain()
    thump.type = 'triangle'
    thump.frequency.setValueAtTime(210, now)
    thump.frequency.exponentialRampToValueAtTime(60, now + 0.14)
    thumpGain.gain.setValueAtTime(0.0001, now)
    thumpGain.gain.linearRampToValueAtTime(0.3, now + 0.004)
    thumpGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.17)
    thump.connect(thumpGain)
    thumpGain.connect(context.destination)
    thump.start(now)
    thump.stop(now + 0.19)
  })
}

/** 拒绝：两声低沉的蜂鸣“嗡、嗡”（196Hz，各 150ms，中间空 60ms），约 360ms */
export function playAccessDeniedSound(): void {
  play((context, now) => {
    beep(context, context.destination, { at: now, frequency: 196, duration: 0.15, volume: 0.12, cutoff: 1400 })
    beep(context, context.destination, { at: now + 0.21, frequency: 196, duration: 0.15, volume: 0.12, cutoff: 1400 })
  })
}

/**
 * 报警：本地 token 无效 / 过期时响。高低两音交替的警报“嘀嘟嘀嘟”，
 * 988Hz（B5）/ 740Hz（F#5）方波各 110ms、紧挨着交替 4 次，约 440ms。
 * 比拒绝的低沉蜂鸣更尖、更急：密码错是“你按错了”，token 失效是“这张卡有问题”。
 */
export function playAccessAlarmSound(): void {
  play((context, now) => {
    for (let index = 0; index < 4; index += 1) {
      beep(context, context.destination, {
        at: now + index * 0.11,
        frequency: index % 2 === 0 ? 988 : 740,
        duration: 0.1,
        volume: 0.1,
        cutoff: 3000,
      })
    }
  })
}
