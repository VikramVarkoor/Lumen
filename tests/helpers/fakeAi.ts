// A controllable stand-in for the three model streamers and the two judges (lib/ai/*). Tests that
// need to count upstream calls, make a model fail, or force a bad verdict use this via vi.mock.

import { UpstreamError } from '@/lib/upstreamPolicy'

// Abortable like a real upstream call: when the signal fires, stop and throw.
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const abort = () => reject(new UpstreamError('aborted', 'aborted by caller'))
    if (signal?.aborted) return abort()
    const t = setTimeout(() => (signal?.removeEventListener('abort', abort), resolve()), ms)
    signal?.addEventListener('abort', () => (clearTimeout(t), abort()), { once: true })
  })

export const VERDICT_FALLBACK_REASON = 'Could not determine verdict.'

export const ai = {
  calls: {} as Record<string, number>, // streamer calls per model id
  judge: 0,
  verdict: 0,
  aborted: 0, // upstream calls that were cancelled by the route
  inflight: 0, // streamer calls running right now
  peak: 0, // most streamer calls ever running at once
  chunkGapMs: 0, // pause between streamed pieces (lets a test disconnect mid-stream)
  delayMs: 5,
  fail: new Set<string>(), // model ids that throw
  emptySynthesis: false,
  verdictFallback: false,
  failJudge: false, // the synthesis judge throws
}

export function resetFakeAi() {
  ai.calls = {}
  ai.judge = 0
  ai.verdict = 0
  ai.aborted = 0
  ai.inflight = 0
  ai.peak = 0
  ai.chunkGapMs = 0
  ai.delayMs = 5
  ai.fail = new Set()
  ai.emptySynthesis = false
  ai.verdictFallback = false
  ai.failJudge = false
}

export const totalModelCalls = () => Object.values(ai.calls).reduce((a, b) => a + b, 0)

function streamer(id: string) {
  return async (prompt: string, onChunk: (t: string) => void, signal?: AbortSignal) => {
    ai.calls[id] = (ai.calls[id] ?? 0) + 1
    ai.peak = Math.max(ai.peak, ++ai.inflight)
    try {
      await sleep(ai.delayMs, signal)
      if (ai.fail.has(id)) throw new Error(`upstream down: ${id}`)
      // Non-ASCII on purpose: the stream must survive multi-byte characters.
      const text = `Answer from ${id} to "${prompt}": ünïcode ✓ 日本語 😀.`
      for (let i = 0; i < text.length; i += 14) {
        onChunk(text.slice(i, i + 14))
        if (ai.chunkGapMs) await sleep(ai.chunkGapMs, signal)
      }
      await sleep(2, signal)
      return { content: text, durationMs: 5 }
    } catch (err) {
      if (err instanceof UpstreamError && err.kind === 'aborted') ai.aborted++
      throw err
    } finally {
      ai.inflight--
    }
  }
}

export const anthropicMock = {
  VERDICT_FALLBACK_REASON,
  streamClaude: streamer('claude-sonnet-4-20250514'),
  async judgeWithClaude(query: string, _r?: unknown, signal?: AbortSignal) {
    ai.judge++
    await sleep(ai.delayMs, signal)
    if (ai.failJudge) throw new Error('judge down')
    return {
      synthesis: ai.emptySynthesis ? '' : `## Synthesis\n\nCombined answer for ${query}.\n\n- Point A\n- Point B`,
      agreementScore: 50,
    }
  },
  async getJudgeVerdict(_q: string, responses: { modelId: string }[], signal?: AbortSignal) {
    ai.verdict++
    await sleep(ai.delayMs, signal)
    return {
      best: responses[0].modelId,
      reasoning: ai.verdictFallback ? VERDICT_FALLBACK_REASON : 'Fake verdict.',
      scores: responses.map((r) => ({ modelId: r.modelId, score: 7, critique: 'Fake critique.' })),
    }
  },
}
export const openaiMock = { streamOpenAI: streamer('gpt-4o') }
export const geminiMock = { streamGemini: streamer('gemini-2.0-flash') }
