'use client'

import { useState } from 'react'
import { AgreementBadge } from './AgreementBadge'
import { Markdown } from '@/components/ui/Markdown'
import { PrismMark } from '@/components/ui/PrismMark'
import type { AgreementScore } from '@/types'

export type Phase = 'models' | 'judging' | 'writing' | 'done'

interface SynthesisPanelProps {
  synthesis: string
  isSynthesizing: boolean
  agreementScore: AgreementScore | null
  queryId: string | null
  phase: Phase
  modelsDone: number
  modelsTotal: number
  scene?: React.ReactNode // the live prism, shown while the request is in flight
}

function cleanSynthesis(raw: string): string {
  return raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .replace(/^\s*\{[\s\S]*?"synthesis"\s*:\s*["']?/m, '')
    .replace(/["']?\s*,?\s*"agreementScore"[\s\S]*/m, '')
    .replace(/^\s*[",]\s*/m, '')
    .trim()
}

const STEPS: { key: Phase; label: string }[] = [
  { key: 'models', label: 'Models are answering' },
  { key: 'judging', label: 'Judge is reading every answer' },
  { key: 'writing', label: 'Synthesis is being written' },
]
const ORDER: Phase[] = ['models', 'judging', 'writing', 'done']

export function SynthesisPanel({
  synthesis,
  isSynthesizing,
  agreementScore,
  queryId,
  phase,
  modelsDone,
  modelsTotal,
  scene,
}: SynthesisPanelProps) {
  const [copied, setCopied] = useState(false)
  const [shared, setShared] = useState(false)

  const cleaned = cleanSynthesis(synthesis)

  const handleCopy = () => {
    navigator.clipboard.writeText(cleaned)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleShare = () => {
    if (queryId) {
      navigator.clipboard.writeText(`${window.location.origin}/history?id=${queryId}`)
      setShared(true)
      setTimeout(() => setShared(false), 2000)
    }
  }

  const handleExport = () => {
    const blob = new Blob([cleaned], { type: 'text/markdown' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `lumen-synthesis-${Date.now()}.md`
    a.click()
    URL.revokeObjectURL(url)
  }

  const current = ORDER.indexOf(phase)

  return (
    <section className="synthesis-panel glass glow" id="synthesis-panel" aria-label="Synthesis">
      <header className="synthesis-header">
        <div className="synthesis-title">
          <span className="synthesis-icon" aria-hidden="true"><PrismMark size={20} /></span>
          <h2>Synthesis</h2>
          {isSynthesizing && <span className="synth-streaming">writing…</span>}
        </div>
        {!isSynthesizing && cleaned && (
          <button className="icon-btn" onClick={handleCopy} aria-label="Copy synthesis">
            {copied ? 'Copied' : 'Copy'}
          </button>
        )}
      </header>

      <div className="synth-grid">
        {/* Before the text on purpose: the box floats to the top right and the text wraps underneath it. */}
        {agreementScore && (
          <aside className="synth-side">
            <AgreementBadge score={agreementScore} />
          </aside>
        )}
        <div className="synthesis-body">
          {scene && <div className={`scene-slot ${phase === 'done' ? 'closed' : ''}`}>{scene}</div>}
          {cleaned ? (
            <div className="synthesis-content">
              <Markdown text={cleaned} animate />
              {isSynthesizing && <span className="cursor-blink" />}
            </div>
          ) : (
            <ol className="pipeline">
              {STEPS.map((s, i) => {
                const state = current > i ? 'done' : current === i ? 'active' : 'pending'
                return (
                  <li key={s.key} className={`pipe-step ${state}`}>
                    <span className="pipe-mark">{state === 'done' ? '✓' : i + 1}</span>
                    <span className="pipe-label">
                      {s.label}
                      {s.key === 'models' && state === 'active' && modelsTotal > 0 && (
                        <span className="pipe-count"> {modelsDone} of {modelsTotal} done</span>
                      )}
                    </span>
                  </li>
                )
              })}
            </ol>
          )}
          {!scene && !cleaned && phase !== 'done' && (
            <div className="skeleton-lines" aria-hidden="true">
              <span style={{ width: '92%' }} />
              <span style={{ width: '100%' }} />
              <span style={{ width: '68%' }} />
            </div>
          )}
        </div>
      </div>

      {!isSynthesizing && cleaned && (
        <footer className="synthesis-actions">
          <div className="synthesis-actions-left">
            {queryId && (
              <button className={`action-btn ${shared ? 'success' : ''}`} onClick={handleShare}>
                {shared ? 'Link copied' : 'Share link'}
              </button>
            )}
            <button className="action-btn" onClick={handleExport}>
              Export .md
            </button>
          </div>
          {queryId && (
            <a href={`/history?id=${queryId}`} className="history-link">
              View in history →
            </a>
          )}
        </footer>
      )}
    </section>
  )
}
