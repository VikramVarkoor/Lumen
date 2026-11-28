'use client'

import { useEffect, useRef, useState } from 'react'
import { SplitHeading } from '@/components/ui/SplitHeading'

const STEPS = [
  {
    n: '01',
    title: 'Ask once',
    body: 'Type a question and pick any mix of models. There is nothing to configure, and no sign-in is needed to try it.',
    c: '#e8a77a',
  },
  {
    n: '02',
    title: 'Compare in parallel',
    body: 'Answers stream in side by side, each with its own timing, so you can see who is fast and who is thorough.',
    c: '#79c2b0',
  },
  {
    n: '03',
    title: 'Judged and combined',
    body: 'A judge model scores every answer, flags where they disagree, and writes one synthesized response.',
    c: '#86a8f0',
  },
]

// A beam runs down the left of the steps and fills as you scroll, lighting each step in its
// model's colour when it arrives. Same idea as the hero: one line of light, three colours.
export function HowItWorks() {
  const railRef = useRef<HTMLDivElement>(null)
  const [p, setP] = useState(0)

  useEffect(() => {
    let raf = 0
    const update = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const el = railRef.current
        if (!el) return
        const r = el.getBoundingClientRect()
        const progress = (window.innerHeight * 0.62 - r.top) / r.height
        setP(Math.min(1, Math.max(0, progress)))
      })
    }
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])

  return (
    <section className="how" id="how">
      <div className="how-intro">
        <span className="kicker">How it works</span>
        <SplitHeading parts={['One question.', 'br', 'Three perspectives.', 'br', { em: 'One answer.' }]} />
      </div>

      <div className="how-rail" ref={railRef}>
        <span className="rail-line" aria-hidden="true">
          <span className="rail-fill" style={{ height: `${p * 100}%` }} />
        </span>
        {STEPS.map((s, i) => {
          const lit = p > (i + 0.15) / STEPS.length
          return (
            <div key={s.n} className={`how-step ${lit ? 'lit' : ''}`} style={{ '--c': s.c } as React.CSSProperties}>
              <span className="rail-node" aria-hidden="true" />
              <span className="step-n">{s.n}</span>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </div>
          )
        })}
      </div>
    </section>
  )
}
