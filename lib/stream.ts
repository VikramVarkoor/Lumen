import type { ModelId, AgreementScore, StreamChunk, JudgeVerdict } from '@/types'

// The frontend's side of the streaming contract, as plain functions (no React), so the tests can
// run server output through exactly the code the browser runs:
//   bytes -> SseParser (data: {json}\n\n frames) -> applyChunk (state reducer) -> UI state.
// useQuery.ts is a thin wrapper around these.

export interface ModelState {
  content: string
  isStreaming: boolean
  durationMs?: number
  error?: string
}

// What the server told us about this request, read from the response headers.
export interface QueryMeta {
  cache: 'HIT' | 'MISS' | 'BYPASS' | 'COALESCED' | null
  remaining: number | null
  limit: number | null
  startedAt: number | null
  finishedAt: number | null
}

export interface QueryState {
  isLoading: boolean
  modelStates: Record<ModelId, ModelState>
  synthesis: string
  isSynthesizing: boolean
  agreementScore: AgreementScore | null
  verdict: JudgeVerdict | null
  queryId: string | null
  error: string | null
  retryAfterSec: number | null
  // A heads-up that does not fail the request (e.g. the judge was unavailable). Additive event: older
  // clients ignore the 'notice' type.
  notice: string | null
  meta: QueryMeta
}

export const emptyMeta = (): QueryMeta => ({
  cache: null,
  remaining: null,
  limit: null,
  startedAt: null,
  finishedAt: null,
})

export const emptyState = (): QueryState => ({
  isLoading: false,
  modelStates: {} as Record<ModelId, ModelState>,
  synthesis: '',
  isSynthesizing: false,
  agreementScore: null,
  verdict: null,
  queryId: null,
  error: null,
  retryAfterSec: null,
  notice: null,
  meta: emptyMeta(),
})

// Splits an incoming text stream into SSE frames. Frames are separated by a blank line; a frame
// that is not "data: <json>" or is not valid JSON is skipped. Text may arrive cut at any point.
export class SseParser {
  private buffer = ''

  push(text: string): StreamChunk[] {
    this.buffer += text
    const frames = this.buffer.split('\n\n')
    this.buffer = frames.pop() ?? ''
    const out: StreamChunk[] = []
    for (const frame of frames) {
      if (!frame.startsWith('data: ')) continue
      try {
        out.push(JSON.parse(frame.slice(6)) as StreamChunk)
      } catch {}
    }
    return out
  }
}

// Applies one server event to the UI state.
export function applyChunk(s: QueryState, chunk: StreamChunk, now: number = Date.now()): QueryState {
  switch (chunk.type) {
    case 'response_chunk':
      if (!chunk.modelId) return s
      return {
        ...s,
        modelStates: {
          ...s.modelStates,
          [chunk.modelId]: {
            ...s.modelStates[chunk.modelId],
            content: (s.modelStates[chunk.modelId]?.content ?? '') + (chunk.content ?? ''),
            isStreaming: true,
          },
        },
      }

    case 'error':
      if (!chunk.modelId) return s
      return {
        ...s,
        modelStates: {
          ...s.modelStates,
          [chunk.modelId]: {
            ...s.modelStates[chunk.modelId],
            isStreaming: false,
            error: chunk.content,
          },
        },
      }

    case 'agreement': {
      const updated = { ...s.modelStates }
      Object.keys(updated).forEach((k) => {
        updated[k as ModelId] = { ...updated[k as ModelId], isStreaming: false }
      })
      return { ...s, modelStates: updated, agreementScore: chunk.agreement ?? null, isSynthesizing: true }
    }

    case 'synthesis_chunk':
      return { ...s, synthesis: s.synthesis + (chunk.content ?? ''), isSynthesizing: true }

    case 'verdict':
      return { ...s, verdict: chunk.verdict ?? null }

    case 'notice':
      return chunk.content ? { ...s, notice: chunk.content } : s

    case 'done':
      return {
        ...s,
        isLoading: false,
        isSynthesizing: false,
        queryId: chunk.queryId ?? null,
        meta: { ...s.meta, finishedAt: now },
      }

    default:
      return s
  }
}
