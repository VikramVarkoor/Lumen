'use client'

import { useEffect, useRef } from 'react'
import { usePathname } from 'next/navigation'
import Lenis from 'lenis'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'

// Inertial smooth scrolling (Lenis), driven by GSAP's ticker so ScrollTrigger stays in sync.
// Scrollable regions inside the page opt out with data-lenis-prevent so they scroll normally.
export function SmoothScroll() {
  const lenisRef = useRef<Lenis | null>(null)
  const pathname = usePathname()

  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger)
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches

    let tick: ((time: number) => void) | null = null
    if (!reduce) {
      const lenis = new Lenis({ lerp: 0.1, smoothWheel: true })
      lenisRef.current = lenis
      lenis.on('scroll', ScrollTrigger.update)
      tick = (time: number) => lenis.raf(time * 1000)
      gsap.ticker.add(tick)
      gsap.ticker.lagSmoothing(0)
    }

    // The layout persists across routes, so the document height changes between pages:
    // keep every scroll trigger in step with it.
    let timer: ReturnType<typeof setTimeout>
    const ro = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(() => ScrollTrigger.refresh(), 150)
    })
    ro.observe(document.body)

    return () => {
      clearTimeout(timer)
      ro.disconnect()
      if (tick) gsap.ticker.remove(tick)
      lenisRef.current?.destroy()
      lenisRef.current = null
      gsap.ticker.lagSmoothing(500, 33)
    }
  }, [])

  // New page, start at the top
  useEffect(() => {
    lenisRef.current?.scrollTo(0, { immediate: true })
  }, [pathname])

  return null
}
