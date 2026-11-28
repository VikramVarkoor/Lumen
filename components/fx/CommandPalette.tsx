'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { useAuth } from '@/lib/hooks/useAuth'
import { usePageTransition } from '@/components/fx/PageTransition'
import { ALL_MODELS, PENDING_KEY, PROMPT_TEMPLATES } from '@/lib/prompts'

// ⌘K (or Ctrl+K, or the button in the navbar) opens a palette: jump between pages, or run one of the
// starter questions straight away. Arrow keys move, Enter runs, Escape closes.

interface Cmd {
  id: string
  group: string
  label: string
  hint?: string
  run: () => void
}

export const OPEN_PALETTE_EVENT = 'lumen:palette'

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [idx, setIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const go = usePageTransition()
  const pathname = usePathname()
  const { user, signOut } = useAuth()

  const close = useCallback(() => {
    setOpen(false)
    setQ('')
    setIdx(0)
  }, [])

  // Open with the shortcut or from the navbar button
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((v) => !v)
        setQ('')
        setIdx(0)
      }
    }
    const onOpen = () => setOpen(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen)
    }
  }, [])

  const cmds = useMemo<Cmd[]>(() => {
    const ask = (query: string) => {
      if (pathname === '/dashboard') {
        window.dispatchEvent(new CustomEvent('lumen:ask', { detail: { query, models: ALL_MODELS } }))
      } else {
        try {
          sessionStorage.setItem(PENDING_KEY, JSON.stringify({ query, models: ALL_MODELS }))
        } catch {}
        go('/dashboard')
      }
    }
    const list: Cmd[] = [
      {
        id: 'focus',
        group: 'Actions',
        label: 'Ask a new question',
        hint: 'Focus the question box',
        run: () => {
          if (pathname === '/dashboard') window.dispatchEvent(new Event('lumen:focus-input'))
          else go('/dashboard')
        },
      },
      { id: 'workspace', group: 'Go to', label: 'Open the workspace', run: () => go('/dashboard') },
      { id: 'home', group: 'Go to', label: 'Back to the landing page', run: () => go('/') },
    ]
    if (user) {
      list.push({ id: 'history', group: 'Go to', label: 'Open your history', run: () => go('/history') })
      list.push({ id: 'signout', group: 'Account', label: 'Sign out', run: () => void signOut() })
    }
    PROMPT_TEMPLATES.forEach((t) =>
      list.push({
        id: `p-${t.label}`,
        group: 'Ask a starter question',
        label: t.label,
        hint: t.prompt.length > 62 ? `${t.prompt.slice(0, 62)}…` : t.prompt,
        run: () => ask(t.prompt),
      })
    )
    return list
  }, [pathname, user, go, signOut])

  const results = useMemo(() => {
    const term = q.trim().toLowerCase()
    if (!term) return cmds
    return cmds.filter((c) => `${c.label} ${c.group} ${c.hint ?? ''}`.toLowerCase().includes(term))
  }, [cmds, q])

  // Keep the highlighted row in range and in view
  useEffect(() => {
    if (idx >= results.length) setIdx(Math.max(0, results.length - 1))
  }, [results.length, idx])
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [idx, open])

  const run = (c: Cmd | undefined) => {
    if (!c) return
    close()
    c.run()
  }

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIdx((i) => (results.length ? (i + 1) % results.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIdx((i) => (results.length ? (i - 1 + results.length) % results.length : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(results[idx])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  if (!open) return null

  let lastGroup = ''
  return (
    <div className="cmdk-overlay" onClick={close} data-lenis-prevent>
      <div className="cmdk glass" role="dialog" aria-modal="true" aria-label="Command palette" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          autoFocus
          className="cmdk-input"
          value={q}
          onChange={(e) => { setQ(e.target.value); setIdx(0) }}
          onKeyDown={onInputKey}
          placeholder="Type a command or search…"
          role="combobox"
          aria-expanded="true"
          aria-controls="cmdk-list"
          aria-activedescendant={results[idx] ? `cmdk-${results[idx].id}` : undefined}
          aria-label="Search commands"
          spellCheck={false}
          autoComplete="off"
        />
        <ul ref={listRef} id="cmdk-list" className="cmdk-list" role="listbox">
          {results.length === 0 && <li className="cmdk-empty">No matching commands</li>}
          {results.map((c, i) => {
            const header = c.group !== lastGroup ? c.group : null
            lastGroup = c.group
            return (
              <li key={c.id} role="presentation">
                {header && <div className="cmdk-group">{header}</div>}
                <div
                  id={`cmdk-${c.id}`}
                  role="option"
                  aria-selected={i === idx}
                  className={`cmdk-item ${i === idx ? 'on' : ''}`}
                  onMouseMove={() => setIdx(i)}
                  onClick={() => run(c)}
                >
                  <span className="cmdk-label">{c.label}</span>
                  {c.hint && <span className="cmdk-hint">{c.hint}</span>}
                </div>
              </li>
            )
          })}
        </ul>
        <div className="cmdk-foot" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span><kbd>↵</kbd> run</span>
          <span><kbd>esc</kbd> close</span>
        </div>
      </div>
    </div>
  )
}
