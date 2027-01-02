export type ConfettiKind = 'paper' | 'streamer' | 'star'

export type ConfettiFrame = {
  offset: number
  transform: string
  opacity: number
}

export type ConfettiParticle = {
  id: string
  kind: ConfettiKind
  width: number
  height: number
  color: string
  path?: string
  duration: number
  frames: ConfettiFrame[]
}

const DEG = Math.PI / 180
const FPS = 60
const FRAME_MS = 1000 / FPS
const AIR_RESISTANCE = 0.985
const GUST_PER_FRAME = 0.25
const GRAVITY_PER_FRAME = 0.07
const REFERENCE_WIDTH = 1440
const REFERENCE_HEIGHT = 900
const SIDES = ['left', 'right'] as const
const KINDS: readonly ConfettiKind[] = ['paper', 'streamer', 'star']
const COUNT: Record<ConfettiKind, number> = { paper: 22, streamer: 8, star: 4 }
const COLORS = [
  '#e85d75', '#f7b32b', '#4ea8de', '#57cc99', '#b388eb', '#ff8fab', '#ff9f1c', '#5ec8e5',
]
const STAR_COLORS = ['#ffd166', '#ffe08a', '#ffc94d']
const STREAMER_PATHS = [
  'M7 2 C1 8 13 12 7 18 C1 24 13 28 7 34 C1 40 13 44 7 46',
  'M7 2 C13 8 1 12 7 18 C13 24 1 28 7 34 C13 40 1 44 7 46',
  'M6 2 C12 7 2 12 8 18 C12 24 3 29 7 35 C10 40 5 44 8 46',
]

const round = (value: number) => Math.round(value * 100) / 100

/** 与屏幕侧边（竖直方向）的夹角：视口宽高比超过 4:3 时用 45°，否则用 30°。 */
export function launchAngleFromVertical(width: number, height: number): number {
  return width * 3 > height * 4 ? 45 : 30
}

/** 大感谢图片上滑时，从屏幕左右两侧的垂直中心同时喷出的彩纸、卷带和星形纸屑。 */
export function createThanksBurst(
  width: number,
  height: number,
  random: () => number = Math.random,
): ConfettiParticle[] {
  const particles: ConfettiParticle[] = []
  const origin_y = height / 2
  const base_elevation = 90 - launchAngleFromVertical(width, height)
  const gust = GUST_PER_FRAME * width / REFERENCE_WIDTH
  const gravity = GRAVITY_PER_FRAME * height / REFERENCE_HEIGHT

  for (const side of SIDES) {
    const inward = side === 'left' ? 1 : -1
    const origin_x = side === 'left' ? 0 : width
    for (const kind of KINDS) {
      for (let index = 0; index < COUNT[kind]; index += 1) {
        const elevation = (base_elevation + (random() * 2 - 1) * 7) * DEG
        const total_frames = Math.round(
          kind === 'paper'
            ? 132 + random() * 48
            : kind === 'streamer'
              ? 156 + random() * 48
              : 120 + random() * 36,
        )
        const duration = Math.round(total_frames * FRAME_MS)
        const reach = (0.3 + random() * 0.2) * width
        // 按 0.985/帧的阻力反推初速，让阻力走完后的水平落点正好是 reach。
        const vx_magnitude = reach * (1 - AIR_RESISTANCE) /
          (AIR_RESISTANCE * (1 - AIR_RESISTANCE ** total_frames))
        const height_px = round(
          kind === 'paper'
            ? 8 + random() * 10
            : kind === 'streamer'
              ? 32 + random() * 22
              : 11 + random() * 8,
        )
        const width_px = round(
          kind === 'paper'
            ? 4 + random() * 5
            : kind === 'streamer'
              ? height_px * (14 / 48)
              : height_px,
        )
        const palette = kind === 'star' ? STAR_COLORS : COLORS
        const color = palette[Math.floor(random() * palette.length)]!
        const start_rotation = random() * 360
        const spin = (random() * 2 - 1) * (kind === 'paper' ? 360 : kind === 'streamer' ? 200 : 180)
        const path = kind === 'streamer'
          ? STREAMER_PATHS[Math.floor(random() * STREAMER_PATHS.length)]
          : undefined

        const frames: ConfettiFrame[] = []
        let x = origin_x
        let y = origin_y
        let vx = inward * vx_magnitude
        let vy = -Math.tan(elevation) * vx_magnitude
        let rotation = start_rotation

        function record(frame: number) {
          const offset = frame / total_frames
          frames.push({
            offset,
            transform: `translate3d(${round(x - width_px / 2)}px, ${round(y - height_px / 2)}px, 0) rotate(${round(rotation)}deg)`,
            opacity: offset === 1 ? 0 : offset < 0.9 ? 1 : Math.max(0, 1 - (offset - 0.9) / 0.1),
          })
        }
        record(0)
        for (let frame = 1; frame <= total_frames; frame += 1) {
          vx += (random() * 2 - 1) * gust
          vy += (random() * 2 - 1) * gust
          vx *= AIR_RESISTANCE
          vy *= AIR_RESISTANCE
          vy += gravity
          x += vx
          y += vy
          rotation += spin / FPS
          if (frame % 2 === 0 || frame === total_frames) {
            record(frame)
          }
        }

        particles.push({
          id: `${side}-${kind}-${index}`,
          kind,
          width: width_px,
          height: height_px,
          color,
          ...(path === undefined ? {} : { path }),
          duration,
          frames,
        })
      }
    }
  }

  return particles
}
