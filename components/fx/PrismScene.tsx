'use client'

import { useEffect, useRef } from 'react'
import { isLowEnd } from '@/lib/fx/quality'

// One white beam enters a glass prism and splits into three beams (one per model) that fan out
// and converge on a single "synthesis" point. Photons travel along the beams.
//
// Two modes:
//  - hero: ambient. Photons spawn on a timer and the cursor changes how far the beams fan out.
//  - live: driven by a real request. A photon leaves on a model's beam whenever that model
//    streams text, the beam dims when the model finishes, and the focal point charges while the
//    judge reads and the synthesis is written.

type V = { x: number; y: number }
interface Photon { t: number; v: number; beam: number } // beam -1 = incoming white beam

export interface BeamActivity {
  selected: boolean // was this model asked at all
  active: boolean // still streaming
  len: number // characters received so far (a photon leaves whenever this grows)
}
export type ScenePhase = 'models' | 'judging' | 'writing' | 'done'

interface Props {
  mode?: 'hero' | 'live'
  beams?: BeamActivity[]
  phase?: ScenePhase
}

const BEAMS = [
  { name: 'GPT-OSS 120B', rgb: [232, 167, 122] },
  { name: 'Qwen 3.8 27B', rgb: [121, 194, 176] },
  { name: 'Gemini Flash Lite', rgb: [134, 168, 240] },
] as const
const SAMPLES = 160

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
const mid = (a: V, b: V): V => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const rgba = (c: readonly number[], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a})`

function bezier(p0: V, p1: V, p2: V, p3: V, t: number): V {
  const u = 1 - t
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y }
}

function geometry(w: number, h: number, spread: number) {
  const cx = w * 0.33
  const cy = h * 0.5
  const s = Math.min(w * 0.19, h * 0.3)
  const T = { x: cx, y: cy - s * 0.95 }
  const BL = { x: cx - s * 0.9, y: cy + s * 0.62 }
  const BR = { x: cx + s * 0.9, y: cy + s * 0.62 }
  const M1 = mid(T, BL) // beam enters the left face here
  const M2 = mid(T, BR) // and leaves from the right face here
  const F = { x: w * 0.9, y: M2.y } // focal point where the three beams converge
  const start = { x: -w * 0.04, y: M1.y + h * 0.05 }
  const fan = h * 0.34 * spread
  const paths = [-1, 0, 1].map((k) => {
    const p1 = { x: M2.x + w * 0.14, y: M2.y + k * fan }
    const p2 = { x: F.x - w * 0.16, y: F.y + k * fan }
    const pts = new Float32Array(SAMPLES * 2)
    for (let i = 0; i < SAMPLES; i++) {
      const p = bezier(M2, p1, p2, F, i / (SAMPLES - 1))
      pts[i * 2] = p.x
      pts[i * 2 + 1] = p.y
    }
    return pts
  })
  return { T, BL, BR, M1, M2, F, start, paths }
}

function at(pts: Float32Array, t: number): V {
  const f = clamp01(t) * (SAMPLES - 1)
  const i = Math.floor(f)
  const j = Math.min(SAMPLES - 1, i + 1)
  const k = f - i
  return { x: lerp(pts[i * 2], pts[j * 2], k), y: lerp(pts[i * 2 + 1], pts[j * 2 + 1], k) }
}

export function PrismScene({ mode = 'hero', beams, phase = 'models' }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const labelRefs = useRef<(HTMLSpanElement | null)[]>([])
  const propsRef = useRef<Props>({ mode, beams, phase })
  propsRef.current = { mode, beams, phase }

  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let w = 0, h = 0
    let spread = 1, targetSpread = 1
    let flash = 0, pulse = 0, focus = 0
    let reveal = reduce ? 1 : 0 // 0 -> 1 intro: beams draw themselves in
    let spawnIn = 0, judgeIn = 0
    let raf = 0, last = 0, running = false
    let geo = geometry(1, 1, 1)
    const beamA = [1, 1, 1] // smoothed per-beam brightness
    const lastLen = [0, 0, 0]
    const cool = [0, 0, 0]
    const incoming: Photon[] = []
    const exits: Photon[] = []

    const isLive = () => propsRef.current.mode === 'live'
    const beamTarget = (k: number) => {
      if (!isLive()) return 1
      const b = propsRef.current.beams?.[k]
      if (!b) return 1
      return !b.selected ? 0 : b.active ? 1 : 0.36
    }

    const resize = () => {
      const r = wrap.getBoundingClientRect()
      w = r.width
      h = r.height
      const dpr = Math.min(window.devicePixelRatio || 1, isLowEnd() ? 1.25 : 2)
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      geo = geometry(w, h, spread)
      draw()
      placeLabels()
    }

    const placeLabels = () => {
      const rv = 1 - Math.pow(1 - reveal, 3)
      const base = clamp01((rv - 0.6) * 3)
      const [a, b, c, d] = labelRefs.current
      const set = (el: HTMLSpanElement | null, p: V, dx: number, dy: number, op: number) => {
        if (!el) return
        el.style.transform = `translate(${p.x + dx}px, ${p.y + dy}px) translate(-50%, -50%)`
        el.style.opacity = String(op)
      }
      set(a, at(geo.paths[0], 0.5), 0, -26, base * clamp01(beamA[0] * 1.6))
      set(b, at(geo.paths[1], 0.5), 0, -26, base * clamp01(beamA[1] * 1.6))
      set(c, at(geo.paths[2], 0.5), 0, 26, base * clamp01(beamA[2] * 1.6))
      set(d, geo.F, w < 420 ? -34 : 0, 44, base)
    }

    function stroke3(pts: Float32Array | V[], col: readonly number[], a: number, grad?: CanvasGradient, count = SAMPLES) {
      const trace = () => {
        ctx!.beginPath()
        if (pts instanceof Float32Array) {
          ctx!.moveTo(pts[0], pts[1])
          for (let i = 1; i < count; i++) ctx!.lineTo(pts[i * 2], pts[i * 2 + 1])
        } else {
          ctx!.moveTo(pts[0].x, pts[0].y)
          for (let i = 1; i < pts.length; i++) ctx!.lineTo(pts[i].x, pts[i].y)
        }
      }
      const passes: [number, number][] = [[24, 0.06], [7, 0.2], [1.9, 0.92]]
      for (const [lw, al] of passes) {
        trace()
        ctx!.lineWidth = lw
        ctx!.strokeStyle = grad ?? rgba(col, al * a)
        ctx!.globalAlpha = grad ? al * a : 1
        ctx!.stroke()
      }
      ctx!.globalAlpha = 1
    }

    function draw() {
      if (!w || !h) return
      const { T, BL, BR, M1, M2, F, start, paths } = geo
      const rv = 1 - Math.pow(1 - reveal, 3) // ease-out
      ctx!.clearRect(0, 0, w, h)
      ctx!.lineCap = 'round'
      ctx!.lineJoin = 'round'

      // Prism body
      ctx!.globalCompositeOperation = 'source-over'
      ctx!.globalAlpha = clamp01(rv * 3)
      const body = ctx!.createLinearGradient(T.x, T.y, BL.x, BL.y + 30)
      body.addColorStop(0, 'rgba(255,255,255,0.10)')
      body.addColorStop(1, 'rgba(255,255,255,0.015)')
      ctx!.beginPath()
      ctx!.moveTo(T.x, T.y)
      ctx!.lineTo(BR.x, BR.y)
      ctx!.lineTo(BL.x, BL.y)
      ctx!.closePath()
      ctx!.fillStyle = body
      ctx!.fill()
      const edge = ctx!.createLinearGradient(T.x, T.y, BL.x, BL.y)
      edge.addColorStop(0, 'rgba(255,255,255,0.75)')
      edge.addColorStop(1, 'rgba(255,255,255,0.16)')
      ctx!.lineWidth = 1.2
      ctx!.strokeStyle = edge
      ctx!.stroke()
      ctx!.globalAlpha = 1

      ctx!.globalCompositeOperation = 'lighter'

      // Soft volumes of light between neighbouring beams
      const wedge = (a: Float32Array, b: Float32Array, col: readonly number[], k: number) => {
        const amt = k * rv
        if (amt < 0.01) return
        const g = ctx!.createLinearGradient(M2.x, 0, F.x, 0)
        g.addColorStop(0, rgba(col, 0))
        g.addColorStop(0.45, rgba(col, 0.085 * amt))
        g.addColorStop(1, rgba(col, 0.03 * amt))
        ctx!.beginPath()
        ctx!.moveTo(a[0], a[1])
        for (let i = 1; i < SAMPLES; i++) ctx!.lineTo(a[i * 2], a[i * 2 + 1])
        for (let i = SAMPLES - 1; i >= 0; i--) ctx!.lineTo(b[i * 2], b[i * 2 + 1])
        ctx!.closePath()
        ctx!.fillStyle = g
        ctx!.fill()
      }
      wedge(paths[0], paths[1], [240, 200, 160], Math.min(beamA[0], beamA[1]))
      wedge(paths[1], paths[2], [150, 200, 230], Math.min(beamA[1], beamA[2]))

      // Incoming white beam, then the segment inside the glass
      const inA = clamp01(rv * 2.2)
      const inGrad = ctx!.createLinearGradient(start.x, start.y, M1.x, M1.y)
      inGrad.addColorStop(0, 'rgba(255,255,255,0)')
      inGrad.addColorStop(1, 'rgba(255,255,255,0.95)')
      stroke3([start, M1], [255, 255, 255], inA, inGrad)
      stroke3([M1, M2], [255, 255, 255], 0.55 * inA)

      // Right face glints in the three colours when light leaves it
      const glint = ctx!.createLinearGradient(T.x, T.y, BR.x, BR.y)
      const ga = (0.5 + flash * 0.4) * clamp01(rv * 2)
      glint.addColorStop(0, rgba(BEAMS[0].rgb, ga))
      glint.addColorStop(0.5, rgba(BEAMS[1].rgb, ga))
      glint.addColorStop(1, rgba(BEAMS[2].rgb, ga))
      ctx!.beginPath()
      ctx!.moveTo(T.x, T.y)
      ctx!.lineTo(BR.x, BR.y)
      ctx!.lineWidth = 1.6
      ctx!.strokeStyle = glint
      ctx!.stroke()

      // The three beams, drawn in progressively during the intro
      const count = Math.floor(SAMPLES * clamp01((rv - 0.28) / 0.72))
      if (count > 2) {
        paths.forEach((pts, i) => {
          if (beamA[i] < 0.01) return
          const g = ctx!.createLinearGradient(M2.x, M2.y, F.x, F.y)
          g.addColorStop(0, rgba(BEAMS[i].rgb, 0.95))
          g.addColorStop(0.5, rgba(BEAMS[i].rgb, 0.6))
          g.addColorStop(1, rgba(BEAMS[i].rgb, 0.95))
          stroke3(pts, BEAMS[i].rgb, beamA[i], g, count)
        })
      }

      // Photons
      const dot = (p: V, col: readonly number[], trailFrom: V, size: number, alpha: number) => {
        ctx!.globalAlpha = alpha
        const tg = ctx!.createLinearGradient(trailFrom.x, trailFrom.y, p.x, p.y)
        tg.addColorStop(0, rgba(col, 0))
        tg.addColorStop(1, rgba(col, 0.9))
        ctx!.beginPath()
        ctx!.moveTo(trailFrom.x, trailFrom.y)
        ctx!.lineTo(p.x, p.y)
        ctx!.lineWidth = size
        ctx!.strokeStyle = tg
        ctx!.stroke()
        ctx!.beginPath()
        ctx!.arc(p.x, p.y, size * 1.1, 0, Math.PI * 2)
        ctx!.fillStyle = rgba([255, 255, 255], 0.95)
        ctx!.fill()
        ctx!.beginPath()
        ctx!.arc(p.x, p.y, size * 3.2, 0, Math.PI * 2)
        ctx!.fillStyle = rgba(col, 0.16)
        ctx!.fill()
        ctx!.globalAlpha = 1
      }
      const inPos = (t: number): V =>
        t < 0.62
          ? { x: lerp(start.x, M1.x, t / 0.62), y: lerp(start.y, M1.y, t / 0.62) }
          : { x: lerp(M1.x, M2.x, (t - 0.62) / 0.38), y: lerp(M1.y, M2.y, (t - 0.62) / 0.38) }
      for (const p of incoming) dot(inPos(p.t), [255, 255, 255], inPos(Math.max(0, p.t - 0.12)), 2.2, 1)
      for (const p of exits) {
        if (beamA[p.beam] < 0.01) continue
        dot(at(paths[p.beam], p.t), BEAMS[p.beam].rgb, at(paths[p.beam], p.t - 0.08), 2.3, clamp01(beamA[p.beam] * 1.4))
      }

      // Focal point: bloom and a four-point sparkle. "focus" is the steady charge in live mode.
      const energy = (pulse + focus) * rv
      const R = 78 * (1 + energy * 0.45)
      const bloom = ctx!.createRadialGradient(F.x, F.y, 0, F.x, F.y, R)
      bloom.addColorStop(0, rgba([255, 255, 255], (0.38 + energy * 0.3) * rv))
      bloom.addColorStop(0.35, rgba([200, 220, 255], (0.12 + energy * 0.1) * rv))
      bloom.addColorStop(1, 'rgba(200,220,255,0)')
      ctx!.fillStyle = bloom
      ctx!.beginPath()
      ctx!.arc(F.x, F.y, R, 0, Math.PI * 2)
      ctx!.fill()
      const L = (20 + energy * 20) * rv
      ctx!.strokeStyle = rgba([255, 255, 255], 0.85)
      ctx!.lineWidth = 1.2
      ctx!.beginPath()
      ctx!.moveTo(F.x - L, F.y); ctx!.lineTo(F.x + L, F.y)
      ctx!.moveTo(F.x, F.y - L); ctx!.lineTo(F.x, F.y + L)
      ctx!.stroke()
      ctx!.strokeStyle = rgba([255, 255, 255], 0.35)
      ctx!.lineWidth = 1
      ctx!.beginPath()
      const D = L * 0.45
      ctx!.moveTo(F.x - D, F.y - D); ctx!.lineTo(F.x + D, F.y + D)
      ctx!.moveTo(F.x - D, F.y + D); ctx!.lineTo(F.x + D, F.y - D)
      ctx!.stroke()
      ctx!.globalCompositeOperation = 'source-over'
    }

    const step = (now: number) => {
      raf = requestAnimationFrame(step)
      const dt = Math.min(0.05, (now - (last || now)) / 1000)
      last = now
      const p = propsRef.current
      const live = p.mode === 'live'

      reveal = Math.min(1, reveal + dt / (live ? 0.8 : 1.8))
      for (let k = 0; k < 3; k++) beamA[k] += (beamTarget(k) - beamA[k]) * Math.min(1, dt * 6)

      if (Math.abs(spread - targetSpread) > 0.001) {
        spread += (targetSpread - spread) * Math.min(1, dt * 4)
        geo = geometry(w, h, spread)
      }

      // Steady charge at the focal point, tied to what the request is doing
      const focusTarget = !live ? 0 : p.phase === 'models' ? 0.12 : p.phase === 'judging' ? 0.5 : p.phase === 'writing' ? 0.8 : 0.3
      focus += (focusTarget - focus) * Math.min(1, dt * 3)

      // The question travels in: ambient in hero mode, only while models are working in live mode
      if (reveal > 0.85 && (!live || p.phase === 'models')) {
        spawnIn -= dt
        if (spawnIn <= 0) {
          incoming.push({ t: 0, v: 0.9 + Math.random() * 0.15, beam: -1 })
          spawnIn = live ? 0.42 + Math.random() * 0.2 : 0.55 + Math.random() * 0.3
        }
      }
      for (let i = incoming.length - 1; i >= 0; i--) {
        const ph = incoming[i]
        ph.t += ph.v * dt
        if (ph.t >= 1) {
          incoming.splice(i, 1)
          flash = Math.min(1.3, flash + 0.9)
          const base = 0.27 + Math.random() * 0.06
          for (let k = 0; k < 3; k++) {
            if (beamTarget(k) > 0) exits.push({ t: 0, v: base * (0.88 + Math.random() * 0.24), beam: k })
          }
        }
      }

      // Live mode: a photon leaves on a model's beam whenever that model streams more text
      if (live && p.beams) {
        for (let k = 0; k < 3; k++) {
          cool[k] -= dt
          const len = p.beams[k]?.len ?? 0
          if (len > lastLen[k] && cool[k] <= 0 && beamTarget(k) > 0) {
            exits.push({ t: 0, v: 0.5 + Math.random() * 0.1, beam: k })
            cool[k] = 0.14
          }
          lastLen[k] = len
        }
      }

      // Judge reading / synthesis writing: the focal point keeps pulsing
      if (live && (p.phase === 'judging' || p.phase === 'writing')) {
        judgeIn -= dt
        if (judgeIn <= 0) {
          pulse = Math.min(1.5, pulse + 0.45)
          judgeIn = p.phase === 'judging' ? 0.55 : 0.35
        }
      }

      for (let i = exits.length - 1; i >= 0; i--) {
        const ph = exits[i]
        ph.t += ph.v * dt
        if (ph.t >= 1) {
          exits.splice(i, 1)
          pulse = Math.min(1.5, pulse + 0.3)
        }
      }
      flash *= Math.exp(-dt * 3)
      pulse *= Math.exp(-dt * 2.2)

      draw()
      placeLabels()
    }

    const begin = () => {
      if (running || reduce) return
      running = true
      last = 0
      raf = requestAnimationFrame(step)
    }
    const stop = () => {
      running = false
      cancelAnimationFrame(raf)
    }

    const onMove = (e: PointerEvent) => {
      if (propsRef.current.mode === 'live') return
      const r = wrap.getBoundingClientRect()
      targetSpread = 0.78 + clamp01((e.clientX - r.left) / r.width) * 0.5
    }
    const onLeave = () => { targetSpread = 1 }

    const ro = new ResizeObserver(resize)
    ro.observe(wrap)
    const io = new IntersectionObserver(([entry]) => (entry.isIntersecting && !document.hidden ? begin() : stop()), { threshold: 0.05 })
    io.observe(wrap)
    const onVis = () => (document.hidden ? stop() : begin())
    document.addEventListener('visibilitychange', onVis)
    wrap.addEventListener('pointermove', onMove)
    wrap.addEventListener('pointerleave', onLeave)

    resize()
    if (reduce) {
      // Static frame: a few photons frozen mid-flight, no loop.
      for (let k = 0; k < 3; k++) beamA[k] = beamTarget(k)
      incoming.push({ t: 0.35, v: 0, beam: -1 })
      for (let k = 0; k < 3; k++) exits.push({ t: 0.3, v: 0, beam: k }, { t: 0.7, v: 0, beam: k })
      draw()
      placeLabels()
    }

    return () => {
      stop()
      ro.disconnect()
      io.disconnect()
      document.removeEventListener('visibilitychange', onVis)
      wrap.removeEventListener('pointermove', onMove)
      wrap.removeEventListener('pointerleave', onLeave)
    }
  }, [])

  return (
    <div ref={wrapRef} className={`prism-scene ${mode === 'live' ? 'live' : ''}`} aria-hidden="true">
      <canvas ref={canvasRef} />
      {BEAMS.map((b, i) => (
        <span
          key={b.name}
          ref={(el) => { labelRefs.current[i] = el }}
          className="beam-label"
          style={{ '--c': `rgb(${b.rgb.join(',')})`, opacity: 0 } as React.CSSProperties}
        >
          <i />
          {b.name}
        </span>
      ))}
      <span ref={(el) => { labelRefs.current[3] = el }} className="beam-label synth" style={{ '--c': '#ffffff', opacity: 0 } as React.CSSProperties}>
        <i />
        Synthesis
      </span>
      <span className="scene-corner tl" />
      <span className="scene-corner tr" />
      <span className="scene-corner bl" />
      <span className="scene-corner br" />
    </div>
  )
}
