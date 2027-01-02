import { describe, expect, it } from 'vitest'
import {
  createThanksBurst,
  launchAngleFromVertical,
  type ConfettiParticle,
} from '../../src/web/components/Submission/thanks-celebration'

function seeded(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
}

function translate(particle: ConfettiParticle, offset: number) {
  const frame = particle.frames.find(item => Math.abs(item.offset - offset) < 1e-9)!
  const match = /^translate3d\((-?[\d.]+)px, (-?[\d.]+)px, 0\) rotate\((-?[\d.]+)deg\)$/.exec(frame.transform)
  if (match === null) {
    throw new Error(`unexpected transform: ${frame.transform}`)
  }
  return {
    x: Number(match[1]) + particle.width / 2,
    y: Number(match[2]) + particle.height / 2,
  }
}

describe('thanks celebration', () => {
  it('uses a 30° angle from vertical unless the viewport is wider than 4:3', () => {
    expect(launchAngleFromVertical(1000, 800)).toBe(30)
    expect(launchAngleFromVertical(800, 600)).toBe(30)
    expect(launchAngleFromVertical(1440, 1080)).toBe(30)
    expect(launchAngleFromVertical(1441, 1080)).toBe(45)
    expect(launchAngleFromVertical(1600, 900)).toBe(45)
  })

  it('launches 68 pieces from both screen edges at the vertical centre', () => {
    const width = 1280
    const height = 800
    const particles = createThanksBurst(width, height, seeded(1))

    expect(particles).toHaveLength(68)
    expect(particles.filter(particle => particle.kind === 'paper')).toHaveLength(44)
    expect(particles.filter(particle => particle.kind === 'streamer')).toHaveLength(16)
    expect(particles.filter(particle => particle.kind === 'star')).toHaveLength(8)

    for (const particle of particles) {
      const first = particle.frames[0]!
      const last = particle.frames.at(-1)!
      expect(first.offset).toBe(0)
      expect(first.opacity).toBe(1)
      expect(last.offset).toBe(1)
      expect(last.opacity).toBe(0)

      const start = translate(particle, 0)
      expect(start.y).toBeCloseTo(height / 2, 1)
      if (particle.id.startsWith('left-')) {
        expect(start.x).toBeCloseTo(0, 1)
      } else {
        expect(start.x).toBeCloseTo(width, 1)
      }
    }
  })

  it('travels inward to about 30–50vw, samples a smooth path and fades out at the end', () => {
    const width = 1280
    const particles = createThanksBurst(width, 800, seeded(2))
    let total_reach = 0
    for (const particle of particles) {
      expect(particle.frames.length).toBeGreaterThan(20)
      expect(particle.duration).toBeGreaterThanOrEqual(2000)
      expect(particle.duration).toBeLessThanOrEqual(3400)
      expect(particle.frames[0]!.offset).toBe(0)
      expect(particle.frames.at(-1)!.offset).toBe(1)
      for (let index = 1; index < particle.frames.length; index += 1) {
        expect(particle.frames[index]!.offset).toBeGreaterThan(particle.frames[index - 1]!.offset)
      }
      const start = translate(particle, 0)
      const end = translate(particle, 1)
      const reach = Math.abs(end.x - start.x)
      expect(reach).toBeGreaterThan(0)
      total_reach += reach
      expect(particle.frames.at(-2)!.opacity).toBeGreaterThan(0)
    }
    const average_reach = total_reach / particles.length
    expect(average_reach).toBeGreaterThan(width * 0.3)
    expect(average_reach).toBeLessThan(width * 0.5)
  })
})
