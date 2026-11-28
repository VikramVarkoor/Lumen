'use client'

import { useEffect, useRef } from 'react'

// Page background: a fine dot lattice that drifts slightly as you scroll, lights up in the three
// model colours around the cursor, and sends a ripple across the page when a question is asked
// (anything can trigger one with: window.dispatchEvent(new CustomEvent('lumen:pulse', {detail:{x,y}}))).
// Only the lit dots are redrawn per frame, and the loop sleeps when nothing is moving.

const COLORS: [number, number, number][] = [
  [232, 167, 122],
  [121, 194, 176],
  [134, 168, 240],
]
const GAP = 28
const GLOW_R = 190
const RIPPLE_SPEED = 560
const RIPPLE_BAND = 80
const RIPPLE_LIFE = 1.9

function spectral(angle01: number, whiten: number): string {
  const t = ((angle01 % 1) + 1) % 1 * 3
  const i = Math.floor(t)
  const f = t - i
  const a = COLORS[i % 3]
  const b = COLORS[(i + 1) % 3]
  const r = a[0] + (b[0] - a[0]) * f
  const g = a[1] + (b[1] - a[1]) * f
  const bl = a[2] + (b[2] - a[2]) * f
  return `${Math.round(r + (255 - r) * whiten)},${Math.round(g + (255 - g) * whiten)},${Math.round(bl + (255 - bl) * whiten)}`
}

export function FieldBackground() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let w = 0, h = 0, dpr = 1
    let base: HTMLCanvasElement | null = null
    let raf = 0
    let last = 0
    const ptr = { x: -9999, y: -9999, sx: -9999, sy: -9999, strength: 0, target: 0 }
    const ripples: { x: number; y: number; t0: number }[] = []

    const buildBase = () => {
      base = document.createElement('canvas')
      base.width = Math.round(w * dpr)
      base.height = Math.round((h + GAP * 2) * dpr)
      const b = base.getContext('2d')!
      b.scale(dpr, dpr)
      const cols = Math.ceil(w / GAP) + 1
      const rows = Math.ceil(h / GAP) + 3
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const x = i * GAP + GAP / 2
          const y = j * GAP + GAP / 2
          if (i % 6 === 0 && j % 6 === 0) {
            // small plus marks every few cells, like registration marks on a drawing
            b.strokeStyle = 'rgba(255,255,255,0.22)'
            b.lineWidth = 1
            b.beginPath()
            b.moveTo(x - 3, y); b.lineTo(x + 3, y)
            b.moveTo(x, y - 3); b.lineTo(x, y + 3)
            b.stroke()
          } else {
            b.fillStyle = 'rgba(255,255,255,0.17)'
            b.beginPath()
            b.arc(x, y, 0.9, 0, Math.PI * 2)
            b.fill()
          }
        }
      }
    }

    const offset = () => (window.scrollY * 0.12) % GAP

    const render = (now: number) => {
      raf = 0
      const dt = Math.min(0.05, (now - (last || now)) / 1000)
      last = now

      ptr.strength += (ptr.target - ptr.strength) * Math.min(1, dt * 8)
      ptr.sx += (ptr.x - ptr.sx) * Math.min(1, dt * 16)
      ptr.sy += (ptr.y - ptr.sy) * Math.min(1, dt * 16)

      ctx.clearRect(0, 0, w, h)
      const off = offset()
      if (base) ctx.drawImage(base, 0, -GAP - off, w, h + GAP * 2)

      const t = now / 1000
      for (let i = ripples.length - 1; i >= 0; i--) if (t - ripples[i].t0 > RIPPLE_LIFE) ripples.splice(i, 1)

      const cols = Math.ceil(w / GAP) + 1
      const rows = Math.ceil(h / GAP) + 3
      const glowOn = ptr.strength > 0.01
      if (glowOn || ripples.length) {
        for (let j = 0; j < rows; j++) {
          const y = j * GAP + GAP / 2 - GAP - off
          if (y < -GAP || y > h + GAP) continue
          for (let i = 0; i < cols; i++) {
            const x = i * GAP + GAP / 2
            let a = 0
            let angle = 0
            let whiten = 0

            if (glowOn) {
              const dx = x - ptr.sx
              const dy = y - ptr.sy
              const d = Math.hypot(dx, dy)
              if (d < GLOW_R) {
                const k = (1 - d / GLOW_R) ** 2 * ptr.strength
                if (k > a) {
                  a = k
                  angle = Math.atan2(dy, dx) / (Math.PI * 2) + t * 0.05
                  whiten = k * 0.55
                }
              }
            }
            for (const r of ripples) {
              const age = t - r.t0
              const radius = age * RIPPLE_SPEED
              const dx = x - r.x
              const dy = y - r.y
              const d = Math.hypot(dx, dy)
              const band = Math.abs(d - radius)
              if (band < RIPPLE_BAND) {
                const k = (1 - band / RIPPLE_BAND) * (1 - age / RIPPLE_LIFE) * 0.95
                if (k > a) {
                  a = k
                  angle = Math.atan2(dy, dx) / (Math.PI * 2)
                  whiten = k * 0.5
                }
              }
            }

            if (a > 0.02) {
              ctx.fillStyle = `rgba(${spectral(angle, whiten)},${Math.min(1, a + 0.13)})`
              ctx.beginPath()
              ctx.arc(x, y, 0.9 + a * 1.7, 0, Math.PI * 2)
              ctx.fill()
            }
          }
        }
      }

      const moving = Math.abs(ptr.x - ptr.sx) > 0.3 || Math.abs(ptr.y - ptr.sy) > 0.3
      if (ripples.length || ptr.strength > 0.01 && (ptr.target > 0 || moving || ptr.strength > 0.02)) wake()
    }

    function wake() {
      if (!raf && !reduce) raf = requestAnimationFrame(render)
    }

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      w = window.innerWidth
      h = window.innerHeight
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      buildBase()
      last = 0
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      raf = requestAnimationFrame(render)
    }

    const onMove = (e: PointerEvent) => {
      if (ptr.sx < -9000) { ptr.sx = e.clientX; ptr.sy = e.clientY }
      ptr.x = e.clientX
      ptr.y = e.clientY
      ptr.target = 1
      wake()
    }
    const onLeave = () => { ptr.target = 0; wake() }
    const onScroll = () => wake()
    const onPulse = (e: Event) => {
      if (reduce) return
      const d = (e as CustomEvent<{ x?: number; y?: number }>).detail
      ripples.push({ x: d?.x ?? w / 2, y: d?.y ?? h / 2, t0: performance.now() / 1000 })
      wake()
    }

    window.addEventListener('resize', resize)
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('pointermove', onMove, { passive: true })
    document.addEventListener('pointerleave', onLeave)
    window.addEventListener('lumen:pulse', onPulse)
    resize()

    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener('resize', resize)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('lumen:pulse', onPulse)
    }
  }, [])

  return <canvas ref={ref} className="bg-field" aria-hidden="true" />
}
