import type { ModelId } from '@/types'

export const ALL_MODELS: ModelId[] = ['claude-sonnet-4-20250514', 'gpt-4o', 'gemini-2.0-flash']

// Geometric glyphs rather than emoji: they inherit text colour and render the same everywhere.
export const PROMPT_TEMPLATES = [
  { label: 'Debate this', glyph: '◐', prompt: 'What are the strongest arguments both for and against universal basic income?' },
  { label: 'Explain simply', glyph: '✧', prompt: "Explain how large language models work, as if I'm a curious 15-year-old." },
  { label: 'Best stack', glyph: '△', prompt: 'What is the best tech stack to build a SaaS product in 2025, and why?' },
  { label: 'Predict', glyph: '◎', prompt: 'What will the job market look like in 10 years due to AI? Be specific.' },
  { label: 'Compare', glyph: '⇄', prompt: 'Python vs JavaScript for backend — which should a beginner learn first and why?' },
  { label: 'Contrarian', glyph: '◇', prompt: 'What is a widely held belief about productivity that is actually wrong?' },
]

// The landing page hands the question to the workspace through sessionStorage instead of the URL:
// no length limit, and the question never lands in browser history or server logs.
export const PENDING_KEY = 'lumen:pending'
