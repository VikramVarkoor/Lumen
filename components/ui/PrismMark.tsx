import { useId } from 'react'

// The Lumen mark: a prism with a beam entering and a spectral edge.
export function PrismMark({ size = 22, className = '' }: { size?: number; className?: string }) {
  const id = useId()
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <defs>
        <linearGradient id={`${id}-edge`} x1="12" y1="3" x2="12" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#e8a77a" />
          <stop offset="0.55" stopColor="#79c2b0" />
          <stop offset="1" stopColor="#86a8f0" />
        </linearGradient>
      </defs>
      <path d="M12 3.2 21 19.5H3z" stroke={`url(#${id}-edge)`} strokeWidth="1.6" strokeLinejoin="round" fill="rgba(255,255,255,0.06)" />
      <path d="M0.5 14.5 8 12.2" stroke="#fff" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}
