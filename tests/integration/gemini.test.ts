import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import { startFakeGemini, geminiFrame, type FakeGemini } from '../helpers/fakeGemini'
import { streamGemini, completeGemini } from '@/lib/ai/gemini'
import { judgeWithClaude, getJudgeVerdict, VERDICT_FALLBACK_REASON } from '@/lib/ai/anthropic'
import { SYNTHESIS_MAX_TOKENS, VERDICT_MAX_TOKENS } from '@/lib/ai/models'
import { resetUpstream, UpstreamError } from '@/lib/upstreamPolicy'
import { metrics } from '@/lib/metrics'
import { upstreamFingerprint } from '@/lib/upstream'

// lib/ai/gemini.ts (plain fetch + our own SSE parsing) against a local fake Gemini server.

let fake: FakeGemini
beforeAll(async () => {
  fake = await startFakeGemini()
})
afterAll(() => fake.close())

beforeEach(() => {
  fake.requests = 0
  fake.clientAborts = 0
  fake.bodies = []
  fake.paths = []
  fake.keys = []
  fake.behave = () => ({ kind: 'ok' })
  resetUpstream()
  metrics.reset()
  process.env.MOCK_UPSTREAM = '0'
  process.env.GEMINI_BASE_URL = fake.url
  process.env.GEMINI_API_KEY = 'AIza_test_key'
  process.env.UPSTREAM_BACKOFF_BASE_MS = '5'
  process.env.UPSTREAM_BACKOFF_CAP_MS = '20'
  process.env.UPSTREAM_DEADLINE_MS = '5000'
  process.env.UPSTREAM_STALL_MS = '500'
})

const run = (signal?: AbortSignal) => {
  const got: string[] = []
  const p = streamGemini('hi', (t) => got.push(t), signal)
  return { got, p }
}

describe('request shape', () => {
  it('streams text, uses the right path, sends the key in a header and never in the URL', async () => {
    const { got, p } = run()
    const out = await p
    expect(got.join('')).toBe('Hello from gemini.')
    expect(out.content).toBe('Hello from gemini.')
    expect(fake.paths[0]).toBe('/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse')
    expect(fake.keys[0]).toBe('AIza_test_key')
    expect(fake.paths[0]).not.toContain('AIza')
    const body = fake.bodies[0] as any
    expect(body.contents[0].parts[0].text).toBe('hi')
    expect(body.generationConfig.maxOutputTokens).toBeGreaterThan(0)
  })

  it('GEMINI_MODEL changes the model, and the cache fingerprint changes with it', async () => {
    const before = upstreamFingerprint()
    process.env.GEMINI_MODEL = 'gemini-test-model'
    await run().p
    expect(fake.paths[0]).toContain('/models/gemini-test-model:')
    expect(upstreamFingerprint()).not.toBe(before)
    expect(upstreamFingerprint()).toContain('gemini-test-model')
  })

  it('does not show thinking parts to the user', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(geminiFrame('secret reasoning', true))
      res.write(geminiFrame('The answer.'))
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const { got, p } = run()
    const out = await p
    server.close()
    expect(out.content).toBe('The answer.')
    expect(got.join('')).toBe('The answer.')
  })

  it('handles frames split across network chunks', async () => {
    const server = http.createServer(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const all = geminiFrame('Split ') + geminiFrame('across.')
      for (let i = 0; i < all.length; i += 7) {
        res.write(all.slice(i, i + 7))
        await new Promise((r) => setTimeout(r, 2))
      }
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const out = await run().p
    server.close()
    expect(out.content).toBe('Split across.')
  })
})

describe('failure handling (same policy as Groq)', () => {
  it.each([429, 500, 503])('retries a %i once and then succeeds', async (status) => {
    fake.behave = (n) => (n === 1 ? { kind: 'status', status } : { kind: 'ok' })
    const { got, p } = run()
    await p
    expect(fake.requests).toBe(2)
    expect(got.join('')).toBe('Hello from gemini.')
    expect(metrics.value('lumen_upstream_retries_total', { kind: 'model' })).toBe(1)
  })

  it('honours Retry-After on a 429', async () => {
    fake.behave = (n) => (n === 1 ? { kind: 'status', status: 429, headers: { 'retry-after': '1' } } : { kind: 'ok' })
    const t = Date.now()
    await run().p
    expect(Date.now() - t).toBeGreaterThanOrEqual(900)
  })

  it('a permanently failing provider gets exactly 1 + maxRetries requests', async () => {
    fake.behave = () => ({ kind: 'status', status: 503 })
    const err = await run().p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.status).toBe(503)
    expect(fake.requests).toBe(3)
  })

  it.each([400, 401, 403, 404])('does not retry a %i', async (status) => {
    fake.behave = () => ({ kind: 'status', status })
    const err = await run().p.catch((e) => e)
    expect(err.status).toBe(status)
    expect(fake.requests).toBe(1)
  })

  it('a missing GEMINI_API_KEY fails at once without contacting anyone', async () => {
    delete process.env.GEMINI_API_KEY
    const err = await run().p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.status).toBe(401)
    expect(fake.requests).toBe(0)
  })

  it('never retries after text was shown: a connection that breaks mid-answer is an error', async () => {
    fake.behave = () => ({ kind: 'breakAfter', chunks: ['one ', 'two ', 'three'], n: 2 })
    const { got, p } = run()
    const err = await p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(fake.requests).toBe(1)
    expect(got.join('')).toBe('one two ')
  })

  it('a stream that goes silent is cut by the stall timer', async () => {
    fake.behave = () => ({ kind: 'stallAfter', chunks: ['one ', 'two'], n: 1 })
    const err = await run().p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.kind).toBe('stalled')
  })

  it('an answer with no text at all (e.g. blocked) is an error, not an empty success', async () => {
    fake.behave = () => ({ kind: 'ok', chunks: [] })
    const err = await run().p.catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(fake.requests).toBe(1)
  })

  it('aborting closes the connection to the provider', async () => {
    fake.behave = () => ({ kind: 'ok', chunks: Array.from({ length: 300 }, (_, i) => `w${i} `), gapMs: 8 })
    const ac = new AbortController()
    const { p } = run(ac.signal)
    await new Promise((r) => setTimeout(r, 60))
    ac.abort()
    const err = await p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.kind).toBe('aborted')
    await new Promise((r) => setTimeout(r, 50))
    expect(fake.clientAborts).toBe(1)
  })
})

// ---- the judge: one non-streaming call ---------------------------------------------------------------

const judge = (signal?: AbortSignal) => completeGemini({ prompt: 'judge this', maxTokens: 500, signal })
const verdictInput = [
  { modelId: 'a', modelName: 'A', content: 'one' },
  { modelId: 'b', modelName: 'B', content: 'two' },
]

describe('completeGemini (the judge call)', () => {
  it('posts to generateContent (not the streaming path), key in a header, JSON mode, and returns the text', async () => {
    fake.behave = () => ({ kind: 'ok', text: '{"x":1}' })
    expect(await judge()).toBe('{"x":1}')
    expect(fake.paths[0]).toBe('/v1beta/models/gemini-3.5-flash-lite:generateContent')
    expect(fake.paths[0]).not.toContain('AIza')
    expect(fake.keys[0]).toBe('AIza_test_key')
    const body = fake.bodies[0] as any
    expect(body.contents[0].parts[0].text).toBe('judge this')
    expect(body.generationConfig).toEqual({ maxOutputTokens: 500, responseMimeType: 'application/json' })
  })

  it('does not return thinking parts', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: '{"ok":true}' }] } }] }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const text = await judge()
    server.close()
    expect(text).toBe('{"ok":true}')
  })

  it.each([429, 500, 503])('retries a %i and then succeeds, counted as a judge retry', async (status) => {
    fake.behave = (n) => (n === 1 ? { kind: 'status', status } : { kind: 'ok', text: 'fine' })
    expect(await judge()).toBe('fine')
    expect(fake.requests).toBe(2)
    expect(metrics.value('lumen_upstream_retries_total', { kind: 'judge' })).toBe(1)
  })

  it.each([400, 401, 403, 404])('does not retry a %i', async (status) => {
    fake.behave = () => ({ kind: 'status', status })
    const err = await judge().catch((e) => e)
    expect(err.status).toBe(status)
    expect(fake.requests).toBe(1)
  })

  it('a missing key fails at once without contacting anyone', async () => {
    delete process.env.GEMINI_API_KEY
    const err = await judge().catch((e) => e)
    expect(err.status).toBe(401)
    expect(fake.requests).toBe(0)
  })

  it('an empty answer (e.g. blocked) is an error, not an empty success', async () => {
    fake.behave = () => ({ kind: 'ok', text: '' })
    await expect(judge()).rejects.toThrow(/no text/)
  })

  it('a call that never answers is cut off at the deadline and reported as a timeout', async () => {
    process.env.UPSTREAM_DEADLINE_MS = '300'
    fake.behave = () => ({ kind: 'hang' })
    const err = await judge().catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.kind).toBe('timeout')
    await new Promise((r) => setTimeout(r, 80)) // let the cut-off request's close register before the next test
  })

  it('aborting closes the request to Gemini', async () => {
    fake.behave = () => ({ kind: 'ok', text: 'late', gapMs: 400 })
    const ac = new AbortController()
    const p = judge(ac.signal).catch((e) => e)
    await new Promise((r) => setTimeout(r, 60))
    ac.abort()
    expect(((await p) as UpstreamError).kind).toBe('aborted')
    await new Promise((r) => setTimeout(r, 60))
    expect(fake.clientAborts).toBe(1)
  })
})

describe('the judges are served by Gemini, with the new token limits', () => {
  it('synthesis: asks for SYNTHESIS_MAX_TOKENS and parses the JSON', async () => {
    fake.behave = () => ({ kind: 'ok', text: '{"synthesis":"## S","agreementScore":80}' })
    const out = await judgeWithClaude('q', [{ modelId: 'a', content: 'b' }])
    expect(out).toEqual({ synthesis: '## S', agreementScore: 80 })
    expect((fake.bodies[0] as any).generationConfig.maxOutputTokens).toBe(SYNTHESIS_MAX_TOKENS)
    expect(SYNTHESIS_MAX_TOKENS).toBe(3072)
  })

  it('the synthesis prompt names models by display name, not by their internal id', async () => {
    fake.behave = () => ({ kind: 'ok', text: '{"synthesis":"S","agreementScore":50}' })
    await judgeWithClaude('q', [
      { modelId: 'claude-sonnet-4-20250514', modelName: 'GPT-OSS 120B', content: 'one' },
      { modelId: 'gpt-4o', modelName: 'Qwen 3.8 27B', content: 'two' },
    ])
    const prompt = (fake.bodies[0] as any).contents[0].parts[0].text as string
    expect(prompt).toContain('=== GPT-OSS 120B ===')
    expect(prompt).toContain('=== Qwen 3.8 27B ===')
    expect(prompt).not.toContain('claude-sonnet')
    expect(prompt).not.toContain('gpt-4o')
  })

  it('the verdict prompt asks the judge to use display names in its text, ids only in the JSON fields', async () => {
    fake.behave = () => ({ kind: 'ok', text: '{"best":"a","reasoning":"r","scores":[]}' })
    await getJudgeVerdict('q', [
      { modelId: 'claude-sonnet-4-20250514', modelName: 'GPT-OSS 120B', content: 'one' },
      { modelId: 'gpt-4o', modelName: 'Qwen 3.8 27B', content: 'two' },
    ])
    const prompt = (fake.bodies[0] as any).contents[0].parts[0].text as string
    expect(prompt).toContain('GPT-OSS 120B (modelId: claude-sonnet-4-20250514)')
    expect(prompt).toMatch(/refer to each model by its display name/i)
  })

  it('verdict: asks for VERDICT_MAX_TOKENS, parses the JSON and repairs model ids it did not recognise', async () => {
    fake.behave = () => ({
      kind: 'ok',
      text: '{"best":"zzz","reasoning":"r","scores":[{"modelId":"a","score":8,"critique":"c"},{"modelId":"nope","score":4,"critique":"d"}]}',
    })
    const out = await getJudgeVerdict('q', verdictInput)
    expect((fake.bodies[0] as any).generationConfig.maxOutputTokens).toBe(VERDICT_MAX_TOKENS)
    expect(VERDICT_MAX_TOKENS).toBe(1536)
    expect(out.best).toBe('a') // unknown id replaced with a real one
    expect(out.scores.map((s) => s.modelId).sort()).toEqual(['a', 'b'])
  })

  it('verdict JSON that is cut off or malformed gives the fallback (which the route never caches)', async () => {
    fake.behave = () => ({ kind: 'ok', text: '{"best":"a","reasoning":"cut off mid' })
    const out = await getJudgeVerdict('q', verdictInput)
    expect(out.reasoning).toBe(VERDICT_FALLBACK_REASON)
  })

  it('a failing judge call rejects (so the route can mark it unavailable)', async () => {
    fake.behave = () => ({ kind: 'status', status: 429 })
    await expect(judgeWithClaude('q', [{ modelId: 'a', content: 'b' }])).rejects.toBeInstanceOf(UpstreamError)
    await expect(getJudgeVerdict('q', verdictInput)).rejects.toBeInstanceOf(UpstreamError)
  })
})

describe('token limits', () => {
  it('answers 2048, synthesis 3072, verdict 1536', async () => {
    await run().p
    expect((fake.bodies[0] as any).generationConfig.maxOutputTokens).toBe(2048)
  })
})
