'use client'

import { useEffect, useState } from 'react'
import { useAuth } from '@/lib/hooks/useAuth'
import { useRouter } from 'next/navigation'
import { Markdown } from '@/components/ui/Markdown'
import { Ring } from '@/components/results/Ring'
import { PrismMark } from '@/components/ui/PrismMark'
import { AGREEMENT_CONFIG } from '@/components/results/AgreementBadge'
import type { QueryResult } from '@/types'
import { MODELS } from '@/types'

export default function HistoryPage() {
  const { user, session, loading } = useAuth()
  const router = useRouter()
  const [history, setHistory] = useState<QueryResult[]>([])
  const [selected, setSelected] = useState<QueryResult | null>(null)
  const [fetching, setFetching] = useState(false)

  useEffect(() => {
    if (!loading && !user) router.push('/')
  }, [user, loading, router])

  useEffect(() => {
    if (!session) return
    const headers = { Authorization: `Bearer ${session.access_token}` }
    const wanted = new URLSearchParams(window.location.search).get('id')
    let cancelled = false

    setFetching(true)
    fetch('/api/history', { headers })
      .then((r) => r.json())
      .then(async (data) => {
        if (cancelled) return
        const list: QueryResult[] = Array.isArray(data) ? data : []
        setHistory(list)
        if (!wanted) return
        // Share links point at /history?id=...; open that result even if it is older than the list.
        const inList = list.find((x) => x.id === wanted)
        if (inList) return setSelected(inList)
        const one = await fetch(`/api/history?id=${encodeURIComponent(wanted)}`, { headers })
        if (one.ok && !cancelled) setSelected(await one.json())
      })
      .finally(() => !cancelled && setFetching(false))

    return () => {
      cancelled = true
    }
  }, [session])

  if (loading || !user) return null

  return (
    <div className="history-layout">
      <aside className="history-sidebar glass" data-lenis-prevent>
        <h2 className="sidebar-title">Query history</h2>
        {fetching ? (
          <div className="sidebar-loading">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="skeleton-row" style={{ animationDelay: `${i * 80}ms` }} />
            ))}
          </div>
        ) : history.length === 0 ? (
          <p className="sidebar-empty">No queries yet. Ask something in the workspace and it will show up here.</p>
        ) : (
          <ul className="history-list">
            {history.map((item) => (
              <li key={item.id}>
                <button
                  className={`history-item ${selected?.id === item.id ? 'active' : ''}`}
                  onClick={() => setSelected(item)}
                >
                  <span className="history-query">{item.query}</span>
                  <span className="history-meta">
                    <span className="history-models">
                      {item.selectedModels.map((m) => (
                        <span key={m} className="history-dot" style={{ background: MODELS.find((x) => x.id === m)?.color }} />
                      ))}
                    </span>
                    <span className="history-date">{new Date(item.createdAt).toLocaleDateString()}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <main id="main" className="history-main">
        {selected ? (
          <HistoryDetail item={selected} />
        ) : (
          <div className="history-empty-state">
            <span className="empty-icon" aria-hidden="true"><PrismMark size={40} /></span>
            <p>Select a query to view its results</p>
          </div>
        )}
      </main>
    </div>
  )
}

function HistoryDetail({ item }: { item: QueryResult }) {
  const cfg = AGREEMENT_CONFIG[item.agreementScore.label]
  return (
    <div className="history-detail">
      <header className="detail-query glass">
        <div>
          <p className="detail-query-label">Query</p>
          <h2>{item.query}</h2>
          <p className="detail-date">{new Date(item.createdAt).toLocaleString()}</p>
        </div>
        <div className="detail-agreement">
          <Ring value={item.agreementScore.score} size={64} stroke={5} color={cfg.color} />
          <span className="agreement-chip" style={{ color: cfg.color }}>{cfg.label}</span>
        </div>
      </header>

      {item.synthesis && (
        <section className="detail-synthesis glass glow">
          <div className="synthesis-title">
            <span className="synthesis-icon" aria-hidden="true"><PrismMark size={20} /></span>
            <h2>Synthesis</h2>
          </div>
          <Markdown text={item.synthesis} />
        </section>
      )}

      <div className="detail-responses">
        {item.responses.map((r) => {
          const model = MODELS.find((m) => m.id === r.modelId)
          return (
            <article
              key={r.modelId}
              className="detail-card glass"
              style={{ '--card-color': model?.color } as React.CSSProperties}
            >
              <header className="card-header">
                <div className="model-badge">
                  <span className="badge-dot" />
                  <span className="badge-name">{model?.name}</span>
                </div>
                {r.durationMs ? <span className="card-duration">{(r.durationMs / 1000).toFixed(1)}s</span> : null}
              </header>
              <div className="detail-card-body">
                {r.error ? <p className="card-error">{r.error}</p> : <Markdown text={r.content} />}
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}
