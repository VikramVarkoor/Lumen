'use client'

import { useEffect, useRef } from 'react'
import gsap from 'gsap'
import { QueryInput } from '@/components/query/QueryInput'
import { PromptChips } from '@/components/query/PromptChips'
import { PrismScene } from '@/components/fx/PrismScene'
import { Magnetic } from '@/components/fx/Magnetic'
import { TransitionLink, usePageTransition } from '@/components/fx/PageTransition'
import { SplitHeading } from '@/components/ui/SplitHeading'
import { HowItWorks } from '@/components/landing/HowItWorks'
import { Reveal } from '@/components/ui/Reveal'
import { Ring } from '@/components/results/Ring'
import { MODELS } from '@/types'
import { ALL_MODELS, PENDING_KEY } from '@/lib/prompts'
import type { ModelId } from '@/types'

export default function LandingPage() {
  const go = usePageTransition()
  const rootRef = useRef<HTMLElement>(null)

  // Hand the question to the workspace via sessionStorage (no URL length limit, nothing in history).
  const start = (query: string, models: ModelId[]) => {
    try {
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({ query, models }))
    } catch {}
    go('/dashboard')
  }

  // Hero intro. Elements marked data-intro start hidden in CSS (so there is no flash before this
  // runs); the timeline brings them in. Reduced motion just shows everything.
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      gsap.set('[data-intro]', { opacity: 1 })
      return
    }
    const ctx = gsap.context(() => {
      const tl = gsap.timeline({ defaults: { ease: 'expo.out' } })
      tl.fromTo('.hero-scene', { opacity: 0, scale: 0.965 }, { opacity: 1, scale: 1, duration: 1.9, ease: 'power2.out' }, 0.2)
        .fromTo('.hero .eyebrow', { y: 16, opacity: 0 }, { y: 0, opacity: 1, duration: 0.9 }, 0.1)
        .fromTo('.hero-title .line-inner', { yPercent: 112, opacity: 1 }, { yPercent: 0, opacity: 1, duration: 1.3, stagger: 0.14 }, 0.2)
        .fromTo('.hero-subtitle', { y: 22, opacity: 0 }, { y: 0, opacity: 1, duration: 1 }, 0.6)
        .fromTo('.hero-input', { y: 30, opacity: 0 }, { y: 0, opacity: 1, duration: 1.05 }, 0.72)
        .set('.hero-chips', { opacity: 1 }, 0.9)
        .fromTo('.hero-chips .template-btn', { y: 14, opacity: 0 }, { y: 0, opacity: 1, duration: 0.7, stagger: 0.055 }, 0.9)
        .fromTo('.hero-note', { opacity: 0 }, { opacity: 1, duration: 1 }, 1.25)
    }, rootRef)
    return () => ctx.revert()
  }, [])

  return (
    <main id="main" className="landing" ref={rootRef}>
      {/* ---------- Hero ---------- */}
      <section className="hero">
        <div className="hero-copy">
          <span className="eyebrow" data-intro>
            <span className="spec-dots" aria-hidden="true"><i /><i /><i /></span>
            Multi-model AI, judged
          </span>
          <h1 className="hero-title" onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); e.currentTarget.style.setProperty('--gx', `${Math.round(((e.clientX - r.left) / r.width) * 100)}%`) }}>
            <span className="line"><span className="line-inner" data-intro>Ask once.</span></span>
            <span className="line"><span className="line-inner grad-text" data-intro>Hear from all.</span></span>
          </h1>
          <p className="hero-subtitle" data-intro>
            GPT-OSS, Qwen and Gemini answer your question side by side. A judge model scores them, shows where they
            disagree, and writes the single best answer.
          </p>

          <div className="hero-input" data-intro>
            <QueryInput onSubmit={start} isLoading={false} variant="hero" placeholder="What do you want to know?" />
          </div>
          <div className="hero-chips" data-intro>
            <PromptChips onPick={(p) => start(p, ALL_MODELS)} />
          </div>
          <p className="hero-note" data-intro>
            Runs on Groq <span aria-hidden="true">·</span> No account needed to ask <span aria-hidden="true">·</span> Sign in to keep your history
          </p>
        </div>

        <div className="hero-scene" data-intro>
          <PrismScene />
        </div>
      </section>

      {/* ---------- How it works ---------- */}
      <HowItWorks />

      {/* ---------- Features: a ruled spec sheet rather than a pile of cards ---------- */}
      <section className="section">
        <div className="section-intro">
          <span className="kicker">What you get</span>
          <SplitHeading parts={['More than three answers', { em: 'in a row.' }]} />
        </div>

        <Reveal>
          <div className="specs">
            <article className="spec glass tilt">
              <span className="spec-index">A1</span>
              <div className="spec-visual"><Ring value={64} size={84} stroke={6} color="#E8C880" /></div>
              <h3>Agreement score</h3>
              <p>See at a glance how much the models overlap, and which pair disagrees the most.</p>
            </article>

            <article className="spec glass tilt">
              <span className="spec-index">A2</span>
              <div className="spec-visual bars">
                {[88, 72, 54].map((w, i) => (
                  <div key={i} className="mini-bar">
                    <span style={{ width: `${w}%`, background: MODELS[i].color }} />
                  </div>
                ))}
              </div>
              <h3>Judge's verdict</h3>
              <p>Every answer is scored from 1 to 10 with a one-line critique, plus a short explanation of the winner.</p>
            </article>

            <article className="spec glass tilt">
              <span className="spec-index">A3</span>
              <div className="spec-visual stream" aria-hidden="true">
                <span /><span /><span /><span /><span />
              </div>
              <h3>Live streaming</h3>
              <p>Watch every model write in real time instead of waiting for the slowest one.</p>
            </article>

            <article className="spec glass tilt">
              <span className="spec-index">B1</span>
              <div className="spec-visual badge-row">
                <span className="mini-badge good"><span className="status-dot" />Served from cache</span>
                <span className="mini-badge mono">0.0s</span>
              </div>
              <h3>Instant repeats</h3>
              <p>Ask the same question twice and the second answer comes straight from cache, with the status shown.</p>
            </article>

            <article className="spec glass tilt">
              <span className="spec-index">B2</span>
              <div className="spec-visual badge-row">
                <span className="mini-badge mono">9 of 10 left</span>
                <span className="mini-badge">per minute</span>
              </div>
              <h3>Honest limits</h3>
              <p>The requests you have left are always visible, so a rate limit never arrives as a surprise.</p>
            </article>

            <article className="spec glass tilt">
              <span className="spec-index">B3</span>
              <div className="spec-visual badge-row">
                <span className="mini-badge">Share link</span>
                <span className="mini-badge">Export .md</span>
              </div>
              <h3>History and sharing</h3>
              <p>Signed-in users keep every query, and can share a result or export the synthesis as markdown.</p>
            </article>
          </div>
        </Reveal>
      </section>

      {/* ---------- Closing band ---------- */}
      <Reveal>
        <section className="cta">
          <div className="cta-line" aria-hidden="true" />
          <SplitHeading parts={['Ready to hear', { em: 'all of them?' }]} />
          <Magnetic>
            <TransitionLink href="/dashboard" className="btn btn-primary btn-lg">
              Open the workspace
            </TransitionLink>
          </Magnetic>
        </section>
      </Reveal>

      <footer className="site-footer">
        <span>Lumen</span>
        <span>Built with Next.js, Supabase and Groq</span>
      </footer>
    </main>
  )
}
