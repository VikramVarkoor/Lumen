import { ImageResponse } from 'next/og'

// The social preview card (shown when the link is shared). Generated at build time.
export const alt = 'Lumen: ask once, hear from every model'
export const size = { width: 1200, height: 630 }
export const contentType = 'image/png'

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', position: 'relative', background: '#050507', color: '#f3f3f7' }}>
        <svg width="1200" height="630" viewBox="0 0 1200 630" style={{ position: 'absolute', left: 0, top: 0 }}>
          <defs>
            <radialGradient id="glow" cx="0.8" cy="0.55" r="0.55">
              <stop offset="0" stopColor="#7d90c8" stopOpacity="0.30" />
              <stop offset="1" stopColor="#050507" stopOpacity="0" />
            </radialGradient>
          </defs>
          <rect width="1200" height="630" fill="url(#glow)" />
          <polygon points="850,215 730,455 970,455" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.75)" strokeWidth="2.5" />
          <line x1="520" y1="378" x2="790" y2="335" stroke="#ffffff" strokeWidth="4" />
          <path d="M 910 335 C 970 205, 1060 205, 1130 335" stroke="#e8a77a" strokeWidth="4" fill="none" />
          <line x1="910" y1="335" x2="1130" y2="335" stroke="#79c2b0" strokeWidth="4" />
          <path d="M 910 335 C 970 465, 1060 465, 1130 335" stroke="#86a8f0" strokeWidth="4" fill="none" />
          <circle cx="1130" cy="335" r="9" fill="#ffffff" />
          <circle cx="1130" cy="335" r="26" fill="rgba(255,255,255,0.18)" />
        </svg>

        <div style={{ position: 'absolute', left: 72, top: 64, display: 'flex', fontSize: 30, letterSpacing: 1, color: '#c9d4ff' }}>Lumen</div>
        <div style={{ position: 'absolute', left: 72, top: 150, display: 'flex', flexDirection: 'column', fontSize: 74, fontWeight: 700, letterSpacing: -2, lineHeight: 1.05 }}>
          <div style={{ display: 'flex' }}>Ask once.</div>
          <div style={{ display: 'flex', color: '#e8a77a' }}>Hear from all.</div>
        </div>
        <div style={{ position: 'absolute', left: 72, top: 470, display: 'flex', width: 470, fontSize: 28, lineHeight: 1.4, color: '#a8a8b8' }}>
          GPT-OSS, Qwen and Gemini answer side by side. A judge writes the single best answer.
        </div>
      </div>
    ),
    size
  )
}
