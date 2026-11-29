'use client'

import { useEffect } from 'react'
import { tiltAngles } from '@/lib/fx/tilt'

// Pointer-driven surface effects, done with one delegated listener:
//  - .glass: feeds the cursor position in as --mx/--my (the stylesheet draws a soft highlight there)
//  - .tilt:  feeds a small rotation in as --rx/--ry, so the card leans toward the cursor
// The tilt is off for touch screens and reduced motion.
export function PointerLight() {
  useEffect(() => {
    const tiltOk =
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches && !window.matchMedia('(pointer: coarse)').matches
    let tilted: HTMLElement | null = null

    const level = (el: HTMLElement) => {
      el.style.setProperty('--rx', '0deg')
      el.style.setProperty('--ry', '0deg')
    }

    const onMove = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      const glass = target?.closest?.('.glass') as HTMLElement | null
      if (glass) {
        const r = glass.getBoundingClientRect()
        glass.style.setProperty('--mx', `${e.clientX - r.left}px`)
        glass.style.setProperty('--my', `${e.clientY - r.top}px`)
      }

      if (!tiltOk) return
      const tilt = target?.closest?.('.tilt') as HTMLElement | null
      if (tilt !== tilted) {
        if (tilted) level(tilted)
        tilted = tilt
      }
      if (tilt) {
        const r = tilt.getBoundingClientRect()
        const px = (e.clientX - r.left) / r.width - 0.5
        const py = (e.clientY - r.top) / r.height - 0.5
        const { rx, ry } = tiltAngles(px, py, r.width, r.height)
        tilt.style.setProperty('--ry', `${ry.toFixed(3)}deg`)
        tilt.style.setProperty('--rx', `${rx.toFixed(3)}deg`)
      }
    }
    const onLeave = () => {
      if (tilted) level(tilted)
      tilted = null
    }

    document.addEventListener('pointermove', onMove, { passive: true })
    document.addEventListener('pointerleave', onLeave)
    window.addEventListener('blur', onLeave)
    return () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('blur', onLeave)
    }
  }, [])
  return null
}
