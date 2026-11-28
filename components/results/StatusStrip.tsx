'use client'

import { useEffect, useState } from 'react'
import type { QueryMeta } from '@/lib/hooks/useQuery'

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(id)
  }, [active])
  return now
}

// Shows what the server did with this request: cache hit or fresh, how long it took, and
// how much of the per-minute allowance is left. All of it comes from Stage 1 response headers.
export function StatusStrip({ meta, isLoading, modelCount }: { meta: QueryMeta; isLoading: boolean; modelCount: number }) {
  const now = useNow(isLoading)
  const elapsed = meta.startedAt ? ((meta.finishedAt ?? now) - meta.startedAt) / 1000 : null

  const cache =
    meta.cache === 'HIT'
      ? { label: 'Served from cache', tone: 'hit' }
      : meta.cache === 'MISS'
      ? { label: 'Fresh answer', tone: 'fresh' }
      : meta.cache === 'COALESCED'
      ? { label: 'Shared with an identical request', tone: 'hit' }
      : meta.cache === 'BYPASS'
      ? { label: 'Cache refreshed', tone: 'fresh' }
      : isLoading
      ? { label: 'Connecting', tone: 'idle' }
      : null

  return (
    <div className="status-strip" role="status" aria-live="polite">
      {cache && (
        <span className={`status-chip tone-${cache.tone}`}>
          <span className="status-dot" />
          {cache.label}
        </span>
      )}
      {elapsed !== null && <span className="status-chip mono">{elapsed.toFixed(1)}s</span>}
      <span className="status-chip">{modelCount} {modelCount === 1 ? 'model' : 'models'}</span>
      {meta.remaining !== null && meta.limit !== null && (
        <span className="status-chip">
          {meta.remaining} of {meta.limit} requests left this minute
        </span>
      )}
    </div>
  )
}

// Shown when the server answers 429. Counts down the Retry-After value.
export function RateLimitBanner({ retryAfterSec }: { retryAfterSec: number | null }) {
  const total = retryAfterSec ?? 30
  const [left, setLeft] = useState(total)

  useEffect(() => {
    setLeft(total)
    const id = setInterval(() => setLeft((n) => (n > 0 ? n - 1 : 0)), 1000)
    return () => clearInterval(id)
  }, [total])

  return (
    <div className="banner banner-warn" role="alert">
      <div className="banner-text">
        <strong>You've hit the rate limit.</strong>{' '}
        {left > 0 ? `You can ask again in ${left}s.` : 'You can ask again now.'}
      </div>
      <div className="banner-track">
        <div className="banner-fill" style={{ width: `${(left / total) * 100}%` }} />
      </div>
    </div>
  )
}

// A non-fatal heads-up from the server (for example: the judge model was unavailable, so there is no
// summary). The individual model answers above are still valid.
export function NoticeBanner({ message }: { message: string }) {
  return (
    <div className="banner banner-warn" role="status">
      <div className="banner-text">{message}</div>
    </div>
  )
}
