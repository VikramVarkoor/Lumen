'use client'

import { useEffect, useRef } from 'react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'

// A heading whose words rise out from behind a mask as it scrolls into view.
// parts: plain strings, { em: '...' } for the emphasised italic words, 'br' for a line break.
type Part = string | { em: string } | 'br'

export function SplitHeading({ as: Tag = 'h2', parts }: { as?: 'h1' | 'h2'; parts: Part[] }) {
  const ref = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const words = el.querySelectorAll<HTMLElement>('.sw-i')
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      gsap.set(words, { opacity: 1 })
      return
    }
    gsap.registerPlugin(ScrollTrigger)
    const tween = gsap.fromTo(
      words,
      { yPercent: 118, opacity: 1 },
      { yPercent: 0, opacity: 1, duration: 1.15, ease: 'expo.out', stagger: 0.07, scrollTrigger: { trigger: el, start: 'top 88%', once: true } }
    )
    return () => {
      tween.scrollTrigger?.kill()
      tween.kill()
    }
  }, [])

  const word = (w: string, key: string, em: boolean) => (
    <span key={key} className={`sw ${em ? 'em' : ''}`}>
      <span className="sw-i">{w}</span>
    </span>
  )

  const out: React.ReactNode[] = []
  parts.forEach((p, pi) => {
    if (p === 'br') return void out.push(<br key={`br${pi}`} />)
    const em = typeof p !== 'string'
    const text = typeof p === 'string' ? p : p.em
    text.split(' ').filter(Boolean).forEach((w, wi, arr) => {
      out.push(word(w, `${pi}-${wi}`, em))
      out.push(' ')
    })
  })

  return <Tag ref={ref}>{out}</Tag>
}
