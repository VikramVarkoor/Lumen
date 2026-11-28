'use client'

import { useState, useRef, useEffect } from 'react'
import { ModelSelector } from './ModelSelector'
import type { ModelId } from '@/types'

interface QueryInputProps {
  onSubmit: (query: string, models: ModelId[]) => void
  isLoading: boolean
  variant?: 'hero' | 'compact'
  autoFocus?: boolean
  placeholder?: string
}

const MAX_CHARS = 8000 // matches the server-side limit

const DEFAULT_MODELS = new Set<ModelId>([
  'claude-sonnet-4-20250514',
  'gpt-4o',
  'gemini-2.0-flash',
])

export function QueryInput({
  onSubmit,
  isLoading,
  variant = 'hero',
  autoFocus = false,
  placeholder = 'Ask anything. Every model answers in parallel…',
}: QueryInputProps) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<ModelId>>(DEFAULT_MODELS)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const el = textareaRef.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(el.scrollHeight, 220) + 'px'
    }
  }, [query])

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus()
  }, [autoFocus])

  const toggleModel = (id: ModelId) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        if (next.size === 1) return prev // keep at least one
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const handleSubmit = () => {
    if (!query.trim() || isLoading) return
    // Send a ripple across the page background from the Ask button.
    const r = btnRef.current?.getBoundingClientRect()
    window.dispatchEvent(
      new CustomEvent('lumen:pulse', { detail: r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : {} })
    )
    onSubmit(query.trim(), [...selected])
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      handleSubmit()
    }
  }

  return (
    <div className={`query-input-container q-${variant}`}>
      <div className="query-box">
        <textarea
          ref={textareaRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className="query-textarea"
          aria-label="Your question"
          rows={variant === 'hero' ? 2 : 1}
          maxLength={MAX_CHARS}
          disabled={isLoading}
        />
        <div className="query-footer">
          <ModelSelector selected={selected} onChange={toggleModel} disabled={isLoading} />
          <button
            ref={btnRef}
            onClick={handleSubmit}
            disabled={!query.trim() || isLoading || selected.size === 0}
            className="submit-btn"
          >
            {isLoading ? (
              <span className="btn-loading" aria-label="Working">
                <span className="loading-dot" />
                <span className="loading-dot" />
                <span className="loading-dot" />
              </span>
            ) : (
              <>
                <span>Ask</span>
                <kbd>⌘↵</kbd>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
