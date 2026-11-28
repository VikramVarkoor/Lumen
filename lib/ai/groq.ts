import Groq from 'groq-sdk'
import { runUpstream, upstreamConfig } from '@/lib/upstreamPolicy'

// The one Groq client. The two Groq-hosted models stream through here (the judge and the third model run on
// Gemini, lib/ai/gemini.ts), so every upstream call gets the same deadline, stall detection, retry policy, retry budget and
// concurrency cap (lib/upstreamPolicy.ts).
//
// The SDK's own retries are OFF (maxRetries: 0). It would otherwise retry 2x on its own, invisibly,
// on top of ours, and a 429 storm would be multiplied again with nothing able to cap it.
//
// GROQ_BASE_URL is read from the environment only (never from a request). Tests point it at a local
// fake server so the real SDK's HTTP and streaming code is exercised without the real provider.

const g = globalThis as unknown as { __lumenGroq?: { key: string; client: Groq } }

export function groq(): Groq {
  const apiKey = process.env.GROQ_API_KEY || ''
  const baseURL = process.env.GROQ_BASE_URL || undefined
  const key = `${apiKey}|${baseURL ?? ''}`
  if (g.__lumenGroq?.key !== key) {
    g.__lumenGroq = {
      key,
      client: new Groq({
        apiKey,
        baseURL,
        maxRetries: 0,
        // Our policy owns the deadline; this just keeps the SDK from cutting in earlier.
        timeout: upstreamConfig().deadlineMs + 5_000,
      }),
    }
  }
  return g.__lumenGroq.client
}

export interface StreamOptions {
  model: string
  prompt: string
  maxTokens: number
  signal?: AbortSignal
  // Called before every attempt, so a caller that keeps state while streaming (the <think> filter)
  // can reset it. Retries only happen before any output was forwarded, so nothing visible is repeated.
  onAttempt?: () => void
  // Receives each piece of text. Return false if it was swallowed rather than shown to the user
  // (e.g. inside a <think> block): such text does not count as output, so the call can still be retried.
  onDelta: (text: string) => boolean | void
}

export async function streamChat(o: StreamOptions): Promise<void> {
  await runUpstream({ kind: 'model', signal: o.signal }, async (ctx) => {
    o.onAttempt?.()
    const stream = await groq().chat.completions.create(
      {
        model: o.model,
        max_tokens: o.maxTokens,
        stream: true,
        messages: [{ role: 'user', content: o.prompt }],
      },
      { signal: ctx.signal }
    )
    ctx.touch()
    for await (const chunk of stream) {
      ctx.touch()
      const delta = chunk.choices[0]?.delta?.content
      if (delta && o.onDelta(delta) !== false) ctx.emit()
    }
    // The SDK's stream iterator swallows an abort and simply ends, which looks exactly like a normal
    // finish. Without this check, a cancelled or stalled stream would be reported as a success with
    // truncated text. (Found by the real-SDK abort test.)
    if (ctx.signal.aborted) throw new Error('aborted')
  })
}
