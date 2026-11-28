import { isMock, mockStream } from '@/lib/upstream'
import { runUpstream } from '@/lib/upstreamPolicy'
import { ANSWER_MAX_TOKENS, geminiModel } from '@/lib/ai/models'
import type { AttemptContext } from '@/lib/upstreamPolicy'

// Google Gemini over plain HTTP (no SDK, so no new dependency). It goes through the same runUpstream
// policy as the Groq calls: deadline, stall timer, retries, retry budget, concurrency cap.
//
// GEMINI_API_KEY: required. GEMINI_MODEL: optional (default gemini-3.5-flash-lite).
// GEMINI_BASE_URL: environment only; tests point it at a local fake server.
// The key goes in a header, never in the URL, so it cannot end up in logs.
//
// Two calls: streamGemini (the third model's answer, streamed) and completeGemini (the judge: one
// non-streaming call that returns the whole text, used for the synthesis and the verdict).

const baseUrl = () => (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '')
const endpoint = (method: string) => `${baseUrl()}/v1beta/models/${encodeURIComponent(geminiModel())}:${method}`

// Sends one request and throws an error carrying `status` (and `headers`) when Gemini says no, so the
// shared policy can decide whether it is worth retrying and honour Retry-After.
async function post(ctx: AttemptContext, url: string, body: unknown): Promise<Response> {
  const apiKey = process.env.GEMINI_API_KEY
  // A status makes the policy treat this as an HTTP error that is not worth retrying.
  if (!apiKey) throw Object.assign(new Error('GEMINI_API_KEY is not set'), { status: 401 })
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal: ctx.signal,
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    throw Object.assign(new Error(`Gemini HTTP ${res.status} ${detail}`), { status: res.status, headers: res.headers })
  }
  return res
}

const textOf = (json: any): string =>
  ((json?.candidates?.[0]?.content?.parts ?? []) as { text?: string; thought?: boolean }[])
    .filter((p) => p.text && !p.thought)
    .map((p) => p.text)
    .join('')

export async function completeGemini(o: { prompt: string; maxTokens: number; signal?: AbortSignal }): Promise<string> {
  return runUpstream({ kind: 'judge', signal: o.signal, stall: false }, async (ctx) => {
    const res = await post(ctx, endpoint('generateContent'), {
      contents: [{ role: 'user', parts: [{ text: o.prompt }] }],
      // The judge prompts ask for JSON; this makes Gemini return valid JSON text.
      generationConfig: { maxOutputTokens: o.maxTokens, responseMimeType: 'application/json' },
    })
    const text = textOf(await res.json())
    if (!text) throw new Error('Gemini returned no text')
    return text
  })
}

export async function streamGemini(
  prompt: string,
  onChunk: (text: string) => void,
  signal?: AbortSignal
): Promise<{ content: string; durationMs: number }> {
  if (isMock()) return mockStream('gemini', prompt, onChunk, signal)
  const start = Date.now()
  let content = ''
  const url = `${endpoint('streamGenerateContent')}?alt=sse`

  await runUpstream({ kind: 'model', signal }, async (ctx) => {
    content = ''
    const res = await post(ctx, url, {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: ANSWER_MAX_TOKENS },
    })
    if (!res.body) throw new Error('Gemini returned no body')
    ctx.touch()

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const handleFrame = (frame: string) => {
      const line = frame.split('\n').find((l) => l.startsWith('data:'))
      if (!line) return
      let json: any
      try {
        json = JSON.parse(line.slice(5).trim())
      } catch {
        return
      }
      const text = textOf(json)
      if (text) {
        content += text
        onChunk(text)
        ctx.emit()
      }
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      ctx.touch()
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      frames.forEach(handleFrame)
    }
    if (buffer.trim()) handleFrame(buffer)
    // As with the Groq SDK: an abort can look like a normal end of stream.
    if (ctx.signal.aborted) throw new Error('aborted')
    // A stream that ends with no text at all (e.g. blocked by a safety filter) is a failure, not an empty answer.
    if (!content) throw new Error('Gemini returned no text')
  })

  return { content, durationMs: Date.now() - start }
}
