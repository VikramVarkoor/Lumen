import { createHash } from 'crypto'
import { UpstreamError } from '@/lib/upstreamPolicy'
import { GROQ_SLOT_1, GROQ_SLOT_2, geminiModel, ANSWER_MAX_TOKENS, SYNTHESIS_MAX_TOKENS, VERDICT_MAX_TOKENS } from '@/lib/ai/models'

// Thin seam for benchmarking. With MOCK_UPSTREAM=1 the five Groq calls per request
// (3 models + 2 judges) are replaced by deterministic fakes with a fixed delay, so
// cache and rate limiter can be measured without LLM latency, cost or quota.

// Mock mode swaps the models for fakes AND trusts an X-Mock-User header as the caller's identity, so it must never be on
// in a real deployment by accident. In production it needs a second, explicit switch (ALLOW_MOCK_UPSTREAM=1), which
// only the load-test stack sets.
export const isMock = (): boolean =>
  process.env.MOCK_UPSTREAM === '1' && (process.env.NODE_ENV !== 'production' || process.env.ALLOW_MOCK_UPSTREAM === '1')

// Abortable, like a real upstream call: when the caller's signal fires, stop and throw.
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const aborted = () => reject(new UpstreamError('aborted', 'aborted by caller'))
    if (signal?.aborted) return aborted()
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', aborted)
      resolve()
    }, ms)
    signal?.addEventListener('abort', () => (clearTimeout(t), aborted()), { once: true })
  })
const delayMs = () => Number(process.env.MOCK_DELAY_MS ?? 300)

// Identifies "which upstream produced this answer". It is part of the cache key, so
// changing a model, max_tokens or judge prompt can never serve stale answers from the
// old setup. Bump JUDGE_PROMPT_VERSION when editing judge prompts in lib/ai/anthropic.ts.
const JUDGE_PROMPT_VERSION = 2
export const upstreamFingerprint = (): string =>
  isMock()
    ? 'mock'
    : `${GROQ_SLOT_1}|${GROQ_SLOT_2}|${geminiModel()}|max_tokens=${ANSWER_MAX_TOKENS}/${SYNTHESIS_MAX_TOKENS}/${VERDICT_MAX_TOKENS}|judge=gemini-v${JUDGE_PROMPT_VERSION}`

export async function mockStream(
  label: string,
  prompt: string,
  onChunk: (text: string) => void,
  signal?: AbortSignal
): Promise<{ content: string; durationMs: number }> {
  const start = Date.now()
  const seed = createHash('sha256').update(label + prompt).digest('hex').slice(0, 8)
  const words = `Mock answer from ${label} (seed ${seed}) to the query. `
    .repeat(8)
    .trim()
    .split(' ')
  const pieces = 8
  const per = Math.ceil(words.length / pieces)
  let content = ''
  for (let i = 0; i < words.length; i += per) {
    const text = (i === 0 ? '' : ' ') + words.slice(i, i + per).join(' ')
    content += text
    onChunk(text)
    await sleep(delayMs() / pieces, signal)
  }
  return { content, durationMs: Date.now() - start }
}

export async function mockJudge(query: string, signal?: AbortSignal): Promise<{ synthesis: string; agreementScore: number }> {
  await sleep(delayMs(), signal)
  return {
    synthesis: `## Mock synthesis\n\nSynthesised answer for a ${query.length}-character query.\n\n- Point one\n- Point two`,
    agreementScore: 50,
  }
}

export async function mockVerdict(
  responses: { modelId: string }[],
  signal?: AbortSignal
): Promise<{ best: string; reasoning: string; scores: { modelId: string; score: number; critique: string }[] }> {
  await sleep(delayMs(), signal)
  return {
    best: responses[0].modelId,
    reasoning: 'Mock verdict.',
    scores: responses.map((r) => ({ modelId: r.modelId, score: 7, critique: 'Mock critique.' })),
  }
}
