'use client'

import { MODELS } from '@/types'
import type { AgreementScore } from '@/types'
import { Ring } from './Ring'

interface AgreementBadgeProps {
  score: AgreementScore
}

export const AGREEMENT_CONFIG = {
  low: { color: '#E88080', label: 'Low agreement' },
  medium: { color: '#E8C880', label: 'Partial agreement' },
  high: { color: '#80C880', label: 'High agreement' },
}

export function AgreementBadge({ score }: AgreementBadgeProps) {
  const config = AGREEMENT_CONFIG[score.label]

  return (
    <div className="agreement">
      <div className="agreement-top">
        <Ring value={score.score} size={76} stroke={6} color={config.color} />
        <div>
          <div className="agreement-label" style={{ color: config.color }}>{config.label}</div>
          <div className="agreement-sub">How much the answers overlap</div>
        </div>
      </div>

      {score.breakdown.length > 0 && (
        <div className="agreement-pairs">
          {score.breakdown.map((pair, i) => {
            const modelA = MODELS.find((m) => m.id === pair.modelA)
            const modelB = MODELS.find((m) => m.id === pair.modelB)
            return (
              <div key={i} className="pair-row">
                <span className="pair-names">
                  <span style={{ color: modelA?.color }}>{modelA?.name.split(' ')[0]}</span>
                  <span className="pair-sep">↔</span>
                  <span style={{ color: modelB?.color }}>{modelB?.name.split(' ')[0]}</span>
                </span>
                <span className="pair-bar">
                  <span style={{ width: `${pair.similarity}%`, background: config.color }} />
                </span>
                <span className="pair-pct">{pair.similarity}%</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
