'use client'

import { useEffect, useRef, useState } from 'react'
import { MODELS } from '@/types'
import type { ModelId } from '@/types'
import type { ModelState } from '@/lib/hooks/useQuery'
import { Markdown } from '@/components/ui/Markdown'

interface ModelCardProps {
  modelId: ModelId
  state: ModelState
  wide?: boolean
}

export function ModelCard({ modelId, state, wide }: ModelCardProps) {
  const model = MODELS.find((m) => m.id === modelId)
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)

  // Follow the newest text while a model streams into a height-limited card, then jump back
  // to the top once it finishes so the reader starts at the beginning of the answer.
  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = state.isStreaming && !expanded ? el.scrollHeight : 0
  }, [state.content, state.isStreaming, expanded])

  if (!model) return null

  const handleCopy = () => {
    navigator.clipboard.writeText(state.content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const hasContent = !!state.content && !state.isStreaming

  return (
    <article
      className={`model-card glass tilt ${state.isStreaming ? 'streaming' : ''} ${state.error ? 'error' : ''} ${wide ? 'wide' : ''}`}
      style={{ '--card-color': model.color, '--card-accent': model.accentColor } as React.CSSProperties}
    >
      <header className="card-header">
        <div className="model-badge">
          <span className="badge-dot" />
          <span className="badge-name">{model.name}</span>
        </div>
        <div className="card-header-right">
          {state.durationMs ? <span className="card-duration">{(state.durationMs / 1000).toFixed(1)}s</span> : null}
          {state.isStreaming && <span className="streaming-indicator">streaming</span>}
          {hasContent && (
            <button className="icon-btn" onClick={handleCopy} aria-label={`Copy ${model.name} answer`}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
        </div>
      </header>

      <div ref={bodyRef} data-lenis-prevent className={`card-body ${expanded ? 'expanded' : ''}`}>
        {state.error ? (
          <p className="card-error">{state.error}</p>
        ) : state.content ? (
          <div className="card-content">
            <Markdown text={state.content} animate />
            {state.isStreaming && <span className="cursor-blink" />}
          </div>
        ) : (
          <div className="skeleton-lines" aria-label="Waiting for response">
            <span style={{ width: '90%' }} />
            <span style={{ width: '100%' }} />
            <span style={{ width: '74%' }} />
          </div>
        )}
      </div>

      {hasContent && !wide && (
        <button className="card-expand" onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show less' : 'Show full answer'}
        </button>
      )}
    </article>
  )
}
