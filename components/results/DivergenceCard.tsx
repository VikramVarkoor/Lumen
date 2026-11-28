'use client'

import { MODELS } from '@/types'
import type { ModelId, AgreementScore } from '@/types'
import type { ModelState } from '@/lib/hooks/useQuery'

interface DivergenceCardProps {
  modelStates: Record<ModelId, ModelState>
  agreementScore: AgreementScore
}

export function DivergenceCard({ modelStates, agreementScore }: DivergenceCardProps) {
  if (!agreementScore || agreementScore.breakdown.length === 0) return null

  const sorted = [...agreementScore.breakdown].sort((a, b) => a.similarity - b.similarity)
  const mostDivergent = sorted[0]
  const mostAligned = sorted[sorted.length - 1]
  const modelA = MODELS.find((m) => m.id === mostDivergent.modelA)
  const modelB = MODELS.find((m) => m.id === mostDivergent.modelB)
  const alignedA = MODELS.find((m) => m.id === mostAligned.modelA)
  const alignedB = MODELS.find((m) => m.id === mostAligned.modelB)

  const snippet = (modelId: ModelId) => {
    const clean = (modelStates[modelId]?.content || '').replace(/[#*`\-]/g, '').trim()
    const sentence = clean.split(/[.!?]/)[0]
    return (sentence.length > 130 ? sentence.slice(0, 130) + '…' : sentence + '.').trim()
  }

  return (
    <section className="divergence glass" aria-label="Where the models diverged">
      <header className="side-head">
        <h3>Where they diverged</h3>
        <span className="overlap-chip bad">{mostDivergent.similarity}% overlap</span>
      </header>

      <div className="diverge-quotes">
        {[
          { m: modelA, id: mostDivergent.modelA },
          { m: modelB, id: mostDivergent.modelB },
        ].map(({ m, id }) => (
          <blockquote key={id} style={{ '--c': m?.color } as React.CSSProperties}>
            <span className="quote-name">
              <span className="chip-dot" />
              {m?.name}
            </span>
            <p>“{snippet(id)}”</p>
          </blockquote>
        ))}
      </div>

      {mostAligned.similarity !== mostDivergent.similarity && (
        <p className="diverge-foot">
          Most aligned: <span style={{ color: alignedA?.color }}>{alignedA?.name}</span> and{' '}
          <span style={{ color: alignedB?.color }}>{alignedB?.name}</span>
          <span className="overlap-chip good">{mostAligned.similarity}%</span>
        </p>
      )}
    </section>
  )
}
