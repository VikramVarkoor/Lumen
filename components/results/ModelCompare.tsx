'use client'

import { useState } from 'react'
import { MODELS } from '@/types'
import type { ModelId } from '@/types'
import type { ModelState } from '@/lib/hooks/useQuery'
import { ModelCard } from './ModelCard'

export function ModelCompare({ modelStates }: { modelStates: Record<ModelId, ModelState> }) {
  const ids = Object.keys(modelStates) as ModelId[]
  const [view, setView] = useState<'grid' | 'focus'>('grid')
  const [focus, setFocus] = useState<ModelId | null>(null)
  const active = focus && ids.includes(focus) ? focus : ids[0]

  return (
    <section className="compare" aria-label="Model answers">
      <div className="section-head">
        <h2>Model answers</h2>
        {ids.length > 1 && (
          <div className="segmented" role="tablist" aria-label="Answer layout">
            <button role="tab" aria-selected={view === 'grid'} className={view === 'grid' ? 'on' : ''} onClick={() => setView('grid')}>
              Side by side
            </button>
            <button role="tab" aria-selected={view === 'focus'} className={view === 'focus' ? 'on' : ''} onClick={() => setView('focus')}>
              One at a time
            </button>
          </div>
        )}
      </div>

      {view === 'focus' && ids.length > 1 && (
        <div className="focus-tabs" role="tablist">
          {ids.map((id) => {
            const m = MODELS.find((x) => x.id === id)
            return (
              <button
                key={id}
                role="tab"
                aria-selected={active === id}
                className={`focus-tab ${active === id ? 'on' : ''}`}
                style={{ '--c': m?.color } as React.CSSProperties}
                onClick={() => setFocus(id)}
              >
                <span className="focus-dot" />
                {m?.name}
              </button>
            )
          })}
        </div>
      )}

      {view === 'grid' || ids.length === 1 ? (
        <div className={`model-grid cols-${Math.min(ids.length, 3)}`}>
          {ids.map((id) => (
            <ModelCard key={id} modelId={id} state={modelStates[id]} />
          ))}
        </div>
      ) : (
        <ModelCard key={active} modelId={active} state={modelStates[active]} wide />
      )}
    </section>
  )
}
