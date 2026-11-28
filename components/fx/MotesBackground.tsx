'use client'

import { useEffect, useRef } from 'react'
import gsap from 'gsap'

// A few dozen luminous specks that float and twinkle. (The rays and scroll tint that used to live
// here are now done by the WebGL shader, which does that job better.)

const MOTE_COLORS = ['232,167,122', '121,194,176', '134,168,240']
// Deterministic positions (no Math.random in render) so server and client markup match.
const MOTES = Array.from({ length: 26 }, (_, i) => ({
  left: (i * 37 + 11) % 100,
  top: (i * 53 + 7) % 100,
  size: 2 + ((i * 7) % 3),
  c: MOTE_COLORS[i % 3],
}))

export function MotesBackground() {
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const ctx = gsap.context(() => {
      gsap.utils.toArray<HTMLElement>('.mote').forEach((el) => {
        gsap.to(el, { y: -gsap.utils.random(80, 220), x: gsap.utils.random(-40, 40), duration: gsap.utils.random(9, 18), ease: 'sine.inOut', repeat: -1, yoyo: true })
        gsap.fromTo(el, { opacity: 0.08 }, { opacity: gsap.utils.random(0.45, 0.9), duration: gsap.utils.random(1.6, 4), ease: 'sine.inOut', repeat: -1, yoyo: true, delay: gsap.utils.random(0, 3) })
      })
    }, rootRef)
    return () => ctx.revert()
  }, [])

  return (
    <div ref={rootRef} className="motes" aria-hidden="true">
      {MOTES.map((m, i) => (
        <i key={i} className="mote" style={{ left: `${m.left}%`, top: `${m.top}%`, width: m.size, height: m.size, '--c': m.c } as React.CSSProperties} />
      ))}
    </div>
  )
}
