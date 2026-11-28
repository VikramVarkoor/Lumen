'use client'

import { useState, useCallback, useRef } from 'react'
import { useAuth } from './useAuth'
import { SseParser, applyChunk, emptyMeta, emptyState, type QueryState, type ModelState } from '@/lib/stream'
import type { ModelId } from '@/types'

// Re-exported so components keep importing these types from here.
export type { ModelState, QueryMeta, QueryState } from '@/lib/stream'

const numHeader = (res: Response, name: string): number | null => {
  const v = res.headers.get(name)
  return v !== null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null
}

export function useQuery() {
  const { session } = useAuth()
  const [state, setState] = useState<QueryState>(emptyState)

  const abortRef = useRef<AbortController | null>(null)

  const runQuery = useCallback(
    async (query: string, selectedModels: ModelId[]) => {
      if (abortRef.current) abortRef.current.abort()
      abortRef.current = new AbortController()

      const initModelStates = {} as Record<ModelId, ModelState>
      selectedModels.forEach((m) => {
        initModelStates[m] = { content: '', isStreaming: true }
      })

      setState({
        ...emptyState(),
        isLoading: true,
        modelStates: initModelStates,
        meta: { ...emptyMeta(), startedAt: Date.now() },
      })

      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        }
        if (session?.access_token) {
          headers['Authorization'] = `Bearer ${session.access_token}`
        }

        const res = await fetch('/api/query', {
          method: 'POST',
          headers,
          body: JSON.stringify({ query, selectedModels }),
          signal: abortRef.current.signal,
        })

        if (res.status === 429 || res.status === 503) {
          const wait = numHeader(res, 'retry-after')
          const info = (await res.json().catch(() => null)) as { error?: string; code?: string } | null
          // A daily-capacity, busy or paused refusal carries its own plain-English message: show that, not a countdown.
          if (info?.code && ['daily_capacity', 'ip_daily_cap', 'busy', 'demo_paused', 'too_many_streams'].includes(info.code) && info.error) {
            setState((s) => ({
              ...s,
              isLoading: false,
              modelStates: {} as Record<ModelId, ModelState>,
              error: info.error as string,
              retryAfterSec: null,
              meta: { ...s.meta, finishedAt: Date.now() },
            }))
            return
          }
          if (res.status === 503) {
            // The server is restarting (graceful shutdown) or the sign-in service is down: say so plainly.
            setState((s) => ({ ...s, isLoading: false, modelStates: {} as Record<ModelId, ModelState>, error: info?.error ?? 'The service is unavailable right now. Please try again in a moment.', retryAfterSec: null, meta: { ...s.meta, finishedAt: Date.now() } }))
            return
          }
          setState((s) => ({
            ...s,
            isLoading: false,
            modelStates: {} as Record<ModelId, ModelState>,
            error: 'Rate limit reached.',
            retryAfterSec: wait,
            meta: { ...s.meta, remaining: 0, limit: numHeader(res, 'ratelimit-limit'), finishedAt: Date.now() },
          }))
          return
        }
        if (!res.ok || !res.body) throw new Error('Stream failed')

        const cacheHeader = res.headers.get('x-cache')
        setState((s) => ({
          ...s,
          meta: {
            ...s.meta,
            cache: cacheHeader === 'HIT' || cacheHeader === 'MISS' || cacheHeader === 'BYPASS' || cacheHeader === 'COALESCED' ? cacheHeader : null,
            remaining: numHeader(res, 'ratelimit-remaining'),
            limit: numHeader(res, 'ratelimit-limit'),
          },
        }))

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        const parser = new SseParser()

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          for (const chunk of parser.push(decoder.decode(value, { stream: true }))) {
            setState((s) => applyChunk(s, chunk))
          }
        }

        setState((s) => ({
          ...s,
          isLoading: false,
          isSynthesizing: false,
          meta: { ...s.meta, finishedAt: s.meta.finishedAt ?? Date.now() },
        }))
      } catch (err) {
        if ((err as Error).name === 'AbortError') return
        setState((s) => ({
          ...s,
          isLoading: false,
          error: (err as Error).message,
          meta: { ...s.meta, finishedAt: Date.now() },
        }))
      }
    },
    [session]
  )

  const reset = useCallback(() => {
    setState(emptyState())
  }, [])

  return { ...state, runQuery, reset }
}
