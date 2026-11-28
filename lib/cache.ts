import { createHash } from 'crypto'
import { withRedis } from '@/lib/redis'
import { isMock, upstreamFingerprint } from '@/lib/upstream'
import type { AgreementScore, JudgeVerdict, ModelId, ModelResponse, StreamChunk } from '@/types'

// What we cache: the complete, finished result of a query. It deliberately contains NO
// userId and NO queryId: the answer depends only on (query, models, upstream setup), so
// one entry can be shared across users, and per-user data (history rows, ids) is created
// fresh on every request, hit or miss.
export interface CachedResult {
  responses: ModelResponse[]
  agreement: AgreementScore
  synthesis: string
  verdict: JudgeVerdict | null
}

const KEY_VERSION = 1 // bump to invalidate everything if the CachedResult shape changes
export const cacheTtlSeconds = () => Number(process.env.CACHE_TTL_SECONDS ?? 3600)

// Key = hash of everything that influences the answer. There is no system prompt or
// chat history in Lumen today (the prompt is just `query`); if multi-turn is added, the
// full message array must go in here.
export function buildCacheKey(query: string, models: ModelId[]): string {
  const material = JSON.stringify({
    v: KEY_VERSION,
    models: [...new Set(models)].sort(), // order and duplicates must not change the key
    query: query.trim(), // trim only: case and inner whitespace can change meaning
    upstream: upstreamFingerprint(),
  })
  // Mock-upstream results live under their own prefix, so they can never be served as a real answer
  // (and can be listed or flushed on their own).
  const prefix = isMock() ? 'lumen:cache:mock:' : 'lumen:cache:'
  return `${prefix}${createHash('sha256').update(material).digest('hex')}`
}

export async function getCached(key: string): Promise<CachedResult | null> {
  const raw = await withRedis((r) => r.get(key))
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as CachedResult
    if (!Array.isArray(v.responses) || typeof v.synthesis !== 'string' || !v.agreement) return null
    return v
  } catch {
    return null // corrupt entry behaves as a miss
  }
}

// Fire-and-forget safe: never throws, returns whether it stored.
export async function setCached(key: string, value: CachedResult): Promise<boolean> {
  const ok = await withRedis((r) => r.set(key, JSON.stringify(value), 'EX', cacheTtlSeconds()))
  return ok === 'OK'
}

// Rebuilds the SSE event sequence the client already understands (same order as a live run).
export function replayEvents(c: CachedResult): StreamChunk[] {
  const events: StreamChunk[] = []
  const step = 40
  for (const r of c.responses) {
    for (let i = 0; i < r.content.length; i += step) {
      events.push({ type: 'response_chunk', modelId: r.modelId, content: r.content.slice(i, i + step) })
    }
  }
  events.push({ type: 'agreement', agreement: c.agreement })
  for (let i = 0; i < c.synthesis.length; i += step) {
    events.push({ type: 'synthesis_chunk', content: c.synthesis.slice(i, i + step) })
  }
  if (c.verdict) events.push({ type: 'verdict', verdict: c.verdict })
  return events
}
