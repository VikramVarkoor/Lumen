'use client'

import { useEffect, useRef } from 'react'
import gsap from 'gsap'

// A number that counts up from zero when it appears. Reduced motion shows the final value.
export function CountUp({ value, decimals = 0, duration = 1.1, delay = 0 }: { value: number; decimals?: number; duration?: number; delay?: number }) {
  const ref = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = value.toFixed(decimals)
      return
    }
    const o = { v: 0 }
    el.textContent = (0).toFixed(decimals)
    const tween = gsap.to(o, {
      v: value,
      duration,
      delay,
      ease: 'power3.out',
      onUpdate: () => { el.textContent = o.v.toFixed(decimals) },
    })
    return () => { tween.kill() }
  }, [value, decimals, duration, delay])

  // Server render and no-JS show the real value
  return <span ref={ref}>{value.toFixed(decimals)}</span>
}
