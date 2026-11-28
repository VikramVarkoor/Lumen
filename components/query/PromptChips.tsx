'use client'

import { PROMPT_TEMPLATES } from '@/lib/prompts'

export function PromptChips({ onPick, disabled }: { onPick: (prompt: string) => void; disabled?: boolean }) {
  return (
    <div className="prompt-templates">
      {PROMPT_TEMPLATES.map((t) => (
        <button
          key={t.label}
          className="template-btn"
          onClick={(e) => {
            // Ripple across the page background from where the chip was clicked.
            window.dispatchEvent(new CustomEvent('lumen:pulse', { detail: { x: e.clientX, y: e.clientY } }))
            onPick(t.prompt)
          }}
          disabled={disabled}
        >
          <span className="template-glyph" aria-hidden="true">{t.glyph}</span>
          {t.label}
        </button>
      ))}
    </div>
  )
}
