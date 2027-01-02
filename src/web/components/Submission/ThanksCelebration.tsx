import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createThanksBurst } from './thanks-celebration'
import s from './ThanksCelebration.module.scss'

/** 图片开始上滑时，从屏幕左右两侧的垂直中心喷出的拉炮特效。只画在黑幕之上，不接收点击。 */
export default function ThanksCelebration() {
  const [gone, setGone] = useState(false)
  const [particles] = useState(() => (
    typeof window === 'undefined' ? [] : createThanksBurst(window.innerWidth, window.innerHeight)
  ))
  const elements = useRef(new Map<string, Element>())

  useEffect(() => {
    const animations = particles.flatMap(particle => {
      const element = elements.current.get(particle.id)
      return element === undefined ? [] : [element.animate(particle.frames, {
        duration: particle.duration,
        easing: 'linear',
        fill: 'both',
      })]
    })
    const longest = particles.reduce((max, particle) => Math.max(max, particle.duration), 0)
    const timer = window.setTimeout(() => setGone(true), longest + 60)
    return () => {
      window.clearTimeout(timer)
      for (const animation of animations) animation.cancel()
    }
  }, [particles])

  if (gone || particles.length === 0) {
    return null
  }

  const setElement = (id: string) => (element: Element | null) => {
    if (element === null) {
      elements.current.delete(id)
    } else {
      elements.current.set(id, element)
    }
  }

  return createPortal(
    <div className={s.Burst} aria-hidden>
      {particles.map(particle => particle.kind === 'streamer' ? (
        <svg
          key={particle.id}
          ref={setElement(particle.id)}
          className={s.Particle}
          width={particle.width}
          height={particle.height}
          viewBox='0 0 14 48'
        >
          <path
            d={particle.path}
            fill='none'
            stroke={particle.color}
            strokeWidth={5}
            strokeLinecap='round'
          />
        </svg>
      ) : (
        <span
          key={particle.id}
          ref={setElement(particle.id)}
          className={particle.kind === 'star' ? `${s.Particle} ${s.Star}` : `${s.Particle} ${s.Paper}`}
          style={{ width: particle.width, height: particle.height, backgroundColor: particle.color }}
        />
      ))}
    </div>,
    document.body,
  )
}
