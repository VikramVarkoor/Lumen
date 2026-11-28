'use client'

import { useEffect, useRef } from 'react'
import gsap from 'gsap'

// Your real cursor stays as it is. Behind it, three light-points (peach, teal, blue) follow with
// different amounts of lag: move fast and they fan out into a spectrum, stop and they fade away.
// They swell when you hover something clickable. Off for touch screens and reduced motion.

const GHOSTS = [
  { c: '232,167,122', lag: 0.14 },
  { c: '121,194,176', lag: 0.3 },
  { c: '134,168,240', lag: 0.5 },
]
const INTERACTIVE = 'a, button, textarea, input, [role="tab"], .template-btn, .model-pill'

export function SpectralCursor() {
  const refs = useRef<(HTMLDivElement | null)[]>([])

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || window.matchMedia('(pointer: coarse)').matches) return
    const els = refs.current.filter(Boolean) as HTMLDivElement[]
    if (els.length !== GHOSTS.length) return

    const xs = els.map((el, i) => gsap.quickTo(el, 'x', { duration: GHOSTS[i].lag, ease: 'power3' }))
    const ys = els.map((el, i) => gsap.quickTo(el, 'y', { duration: GHOSTS[i].lag, ease: 'power3' }))
    let speed = 0
    let lx = 0, ly = 0, lt = performance.now()
    let first = true

    const onMove = (e: PointerEvent) => {
      const now = performance.now()
      if (first) {
        // Start the ghosts under the pointer instead of flying in from the corner
        els.forEach((el) => gsap.set(el, { x: e.clientX, y: e.clientY }))
        first = false
      }
      const dist = Math.hypot(e.clientX - lx, e.clientY - ly)
      speed = Math.max(speed, Math.min(3000, (dist / Math.max(1, now - lt)) * 1000))
      lx = e.clientX; ly = e.clientY; lt = now
      xs.forEach((f) => f(e.clientX))
      ys.forEach((f) => f(e.clientY))
    }

    let hovering = false
    const onOver = (e: PointerEvent) => {
      const on = !!(e.target as HTMLElement | null)?.closest?.(INTERACTIVE)
      if (on !== hovering) {
        hovering = on
        gsap.to(els, { scale: on ? 2.1 : 1, duration: 0.35, ease: 'power3.out', stagger: 0.03 })
      }
    }

    // Visibility follows speed: they only show while the pointer is moving
    const tick = () => {
      speed *= 0.9
      const o = Math.min(1, speed / 650) * 0.85
      els.forEach((el) => { el.style.opacity = String(hovering ? Math.max(o, 0.35) : o) })
    }
    gsap.ticker.add(tick)
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerover', onOver, { passive: true })

    return () => {
      gsap.ticker.remove(tick)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerover', onOver)
    }
  }, [])

  return (
    <div className="cursor-layer" aria-hidden="true">
      {GHOSTS.map((g, i) => (
        <div key={g.c} ref={(el) => { refs.current[i] = el }} className="cursor-ghost" style={{ '--c': g.c } as React.CSSProperties} />
      ))}
    </div>
  )
}
