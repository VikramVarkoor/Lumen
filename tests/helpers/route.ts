import { NextRequest } from 'next/server'
import { SseParser, applyChunk, emptyState, type QueryState } from '@/lib/stream'
import { ALL_MODELS } from '@/lib/prompts'
import type { ModelId, StreamChunk } from '@/types'
import { vi } from 'vitest'

export { ALL_MODELS }

let n = 0
// A different client IP per call so tests never share a rate-limit bucket by accident.
export const freshIp = () => `10.${Math.floor(++n / 60000) % 250}.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`

export function makeRequest(body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new NextRequest('http://localhost/api/query', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal,
  })
}

type PostFn = (req: NextRequest) => Promise<Response>

export interface AskOptions {
  query?: string
  models?: ModelId[]
  ip?: string
  headers?: Record<string, string>
  body?: unknown
  signal?: AbortSignal // aborting it simulates the HTTP connection closing
}

export function ask(POST: PostFn, o: AskOptions = {}): Promise<Response> {
  const body = o.body ?? { query: o.query ?? 'What is a prism?', selectedModels: o.models ?? ALL_MODELS }
  return POST(makeRequest(body, { 'x-forwarded-for': o.ip ?? freshIp(), ...(o.headers ?? {}) }, o.signal))
}

// Reads a whole SSE response the way the browser does (bytes -> text -> SseParser -> reducer).
export async function consume(res: Response, models: ModelId[] = ALL_MODELS) {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const parser = new SseParser()
  const events: StreamChunk[] = []
  let raw = ''
  let state: QueryState = {
    ...emptyState(),
    isLoading: true,
    modelStates: Object.fromEntries(models.map((m) => [m, { content: '', isStreaming: true }])) as QueryState['modelStates'],
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const text = decoder.decode(value, { stream: true })
    raw += text
    for (const ev of parser.push(text)) {
      events.push(ev)
      state = applyChunk(state, ev, 0)
    }
  }
  return { events, state, raw }
}

export async function readJson(res: Response) {
  return JSON.parse(await res.text())
}

// The structured log lines the app wrote during the test.
export function loggedEvents(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const call of vi.mocked(console.log).mock.calls) {
    try {
      out.push(JSON.parse(String(call[0])))
    } catch {}
  }
  return out
}

// Redis-related log lines, attached to assertion messages so a failure explains itself.
export function redisLogs() {
  return loggedEvents()
    .filter((e) => String(e.event).startsWith('redis'))
    .map((e) => ({ event: e.event, message: e.message }))
}
