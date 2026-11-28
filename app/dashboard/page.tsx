'use client'

import { useEffect, useRef, useState, useCallback } from 'react'
import { useQuery } from '@/lib/hooks/useQuery'
import { useAuth } from '@/lib/hooks/useAuth'
import { QueryInput } from '@/components/query/QueryInput'
import { PromptChips } from '@/components/query/PromptChips'
import { ModelCompare } from '@/components/results/ModelCompare'
import { SynthesisPanel, type Phase } from '@/components/results/SynthesisPanel'
import { DivergenceCard } from '@/components/results/DivergenceCard'
import { VerdictPanel } from '@/components/results/VerdictPanel'
import { StatusStrip, RateLimitBanner, NoticeBanner } from '@/components/results/StatusStrip'
import { SpectrumBar } from '@/components/fx/SpectrumBar'
import { LiveScene } from '@/components/results/LiveScene'
import { setCalm, setEnergy } from '@/lib/fx/energy'
import { ALL_MODELS, PENDING_KEY } from '@/lib/prompts'
import type { ModelId } from '@/types'

export default function DashboardPage() {
  const {
    isLoading,
    modelStates,
    synthesis,
    isSynthesizing,
    agreementScore,
    verdict,
    queryId,
    error,
    retryAfterSec,
    notice,
    meta,
    runQuery,
  } = useQuery()
  const { loading: authLoading } = useAuth()
  const [lastQuery, setLastQuery] = useState('')
  const startedRef = useRef(false)

  const ids = Object.keys(modelStates) as ModelId[]
  const hasResults = ids.length > 0
  const modelsDone = ids.filter((id) => !modelStates[id].isStreaming).length

  const phase: Phase = !isLoading && !isSynthesizing
    ? 'done'
    : synthesis
    ? 'writing'
    : agreementScore
    ? 'judging'
    : 'models'

  // Overall progress for the spectrum bar: models finishing, then the judge, then the synthesis.
  const progress =
    phase === 'done' ? 100 : phase === 'writing' ? 88 : phase === 'judging' ? 72 : 8 + 52 * (ids.length ? modelsDone / ids.length : 0)

  // Tell the background shader how busy the request is: calm when idle, brighter as it progresses.
  useEffect(() => {
    setEnergy(phase === 'done' ? 0 : phase === 'models' ? 0.5 : phase === 'judging' ? 0.85 : 1)
    return () => setEnergy(0)
  }, [phase])

  // Ease the background while the text is written, and for a moment after, while the verdict slides in.
  const wasWriting = useRef(false)
  useEffect(() => {
    if (phase === 'writing') {
      wasWriting.current = true
      setCalm(true)
      return
    }
    const wait = phase === 'done' && wasWriting.current ? 1500 : 0
    wasWriting.current = false
    const timer = setTimeout(() => setCalm(false), wait)
    return () => clearTimeout(timer)
  }, [phase])
  useEffect(() => () => setCalm(false), [])

  const ask = useCallback(
    (query: string, models: ModelId[]) => {
      setLastQuery(query)
      runQuery(query, models)
    },
    [runQuery]
  )

  // A question typed on the landing page arrives through sessionStorage. Wait for auth to
  // settle first so a signed-in user's token is attached to that first request.
  useEffect(() => {
    if (authLoading || startedRef.current) return
    startedRef.current = true
    try {
      const raw = sessionStorage.getItem(PENDING_KEY)
      if (!raw) return
      sessionStorage.removeItem(PENDING_KEY)
      const pending = JSON.parse(raw) as { query?: string; models?: ModelId[] }
      if (pending.query && Array.isArray(pending.models) && pending.models.length) {
        ask(pending.query, pending.models)
      }
    } catch {}
  }, [authLoading, ask])

  // Events from the command palette: run a starter question, or focus the question box
  useEffect(() => {
    const onAsk = (e: Event) => {
      const d = (e as CustomEvent<{ query?: string; models?: ModelId[] }>).detail
      if (d?.query && d.models?.length) ask(d.query, d.models)
    }
    const onFocus = () => {
      document.querySelector<HTMLTextAreaElement>('.query-textarea')?.focus()
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
    window.addEventListener('lumen:ask', onAsk)
    window.addEventListener('lumen:focus-input', onFocus)
    return () => {
      window.removeEventListener('lumen:ask', onAsk)
      window.removeEventListener('lumen:focus-input', onFocus)
    }
  }, [ask])

  return (
    <main id="main" className="workspace">
      {hasResults && <SpectrumBar progress={progress} active={isLoading || isSynthesizing} />}
      <section className={`ws-top ${hasResults ? 'compact' : ''}`}>
        {!hasResults && (
          <div className="ws-hero animate-slide-up">
            <span className="eyebrow">
              <span className="spec-dots" aria-hidden="true"><i /><i /><i /></span>
              Workspace
            </span>
            <h1>What do you want to ask?</h1>
            <p>Pick your models, ask once, and compare every answer.</p>
          </div>
        )}

        <QueryInput
          onSubmit={ask}
          isLoading={isLoading}
          variant={hasResults ? 'compact' : 'hero'}
          autoFocus={!hasResults}
          placeholder={hasResults ? 'Ask another question…' : 'Ask anything. Every model answers in parallel…'}
        />

        {!hasResults && <PromptChips onPick={(p) => ask(p, ALL_MODELS)} disabled={isLoading} />}
      </section>

      {error && retryAfterSec === null && (
        <div className="banner banner-error" role="alert">{error}</div>
      )}
      {error && retryAfterSec !== null && <RateLimitBanner retryAfterSec={retryAfterSec} />}
      {notice && <NoticeBanner message={notice} />}

      {hasResults && (
        <div className="results-layout">
          {lastQuery && (
            <div className="ws-question animate-slide-up">
              <span className="ws-question-label">You asked</span>
              <p>{lastQuery}</p>
            </div>
          )}

          <StatusStrip meta={meta} isLoading={isLoading} modelCount={ids.length} />

          <div className="ws-grid">
            <div className="ws-main">
              <SynthesisPanel
                synthesis={synthesis}
                isSynthesizing={isSynthesizing}
                agreementScore={agreementScore}
                queryId={queryId}
                phase={phase}
                modelsDone={modelsDone}
                modelsTotal={ids.length}
                scene={<LiveScene modelStates={modelStates} phase={phase} />}
              />
              <ModelCompare modelStates={modelStates} />
            </div>

            <aside className="ws-side">
              {verdict && !isLoading && (
                <div className="animate-slide-up">
                  <VerdictPanel verdict={verdict} />
                </div>
              )}
              {agreementScore && !isLoading && (
                <div className="animate-slide-up-delay-1">
                  <DivergenceCard modelStates={modelStates} agreementScore={agreementScore} />
                </div>
              )}
              {!verdict && !agreementScore && (
                <div className="side-placeholder glass">
                  <span className="side-placeholder-title">Judge's verdict</span>
                  <p>The verdict and the divergence view appear once every model has finished.</p>
                </div>
              )}
            </aside>
          </div>
        </div>
      )}

    </main>
  )
}
