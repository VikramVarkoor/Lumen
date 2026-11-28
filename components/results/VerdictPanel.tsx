'use client'

import { MODELS } from '@/types'
import type { JudgeVerdict } from '@/types'
import { CountUp } from '@/components/ui/CountUp'

interface VerdictPanelProps {
  verdict: JudgeVerdict
}

export function VerdictPanel({ verdict }: VerdictPanelProps) {
  const best = MODELS.find((m) => m.id === verdict.best)
  const sorted = [...verdict.scores].sort((a, b) => b.score - a.score)

  return (
    <section className="verdict glass" aria-label="Judge's verdict" style={{ '--c': best?.color } as React.CSSProperties}>
      <header className="side-head">
        <h3>Judge's verdict</h3>
        <span className="winner-chip">
          <span className="chip-dot" />
          {best?.name} wins
        </span>
      </header>

      <ol className="verdict-list">
        {sorted.map((s, i) => {
          const model = MODELS.find((m) => m.id === s.modelId)
          const isWinner = s.modelId === verdict.best
          return (
            <li
              key={s.modelId}
              className={`verdict-row ${isWinner ? 'winner' : ''}`}
              style={{ '--c': model?.color } as React.CSSProperties}
            >
              <div className="verdict-line">
                <span className="verdict-rank">{i + 1}</span>
                <span className="verdict-name">
                  <span className="chip-dot" />
                  {model?.name}
                </span>
                {isWinner && <span className="best-tag">best</span>}
                <span className="verdict-score">
                  <CountUp value={s.score} duration={0.9} delay={0.1 * i} />
                  <small>/10</small>
                </span>
              </div>
              <div className="score-track">
                <div className="score-fill" style={{ width: `${(s.score / 10) * 100}%` }} />
              </div>
              <p className="verdict-critique">{s.critique}</p>
            </li>
          )
        })}
      </ol>

      <p className="verdict-why">
        <span className="why-label">Why</span>
        {verdict.reasoning}
      </p>
    </section>
  )
}
