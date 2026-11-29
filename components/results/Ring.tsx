'use client'

import { useEffect, useState } from 'react'
import { CountUp } from '@/components/ui/CountUp'

// Circular progress used for the agreement score. Animates from empty on mount.
export function Ring({
  value,
  size = 72,
  stroke = 6,
  color = 'var(--accent)',
}: {
  value: number
  size?: number
  stroke?: number
  color?: string
}) {
  const [shown, setShown] = useState(0)
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(value))
    return () => cancelAnimationFrame(id)
  }, [value])

  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const clamped = Math.min(100, Math.max(0, shown))

  return (
    <div className="ring" style={{ width: size, height: size }} role="img" aria-label={`${Math.round(value)} percent`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ color }}>
        <circle className="ring-track" cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} />
        <circle
          className="ring-fill"
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={stroke}
          stroke={color}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped / 100)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span className="ring-value" style={{ fontSize: size * 0.28 }}>
        <CountUp value={Math.round(value)} duration={1.2} />
        <small>%</small>
      </span>
    </div>
  )
}
