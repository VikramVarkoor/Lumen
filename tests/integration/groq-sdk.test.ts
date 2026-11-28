import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startFakeGroq, type FakeGroq } from '../helpers/fakeGroq'
import { streamClaude } from '@/lib/ai/anthropic'
import { streamOpenAI } from '@/lib/ai/openai'
import { resetUpstream, upstreamState, UpstreamError } from '@/lib/upstreamPolicy'
import { metrics } from '@/lib/metrics'

// The real groq-sdk, talking real HTTP to a local fake server (GROQ_BASE_URL). Our own functions
// (lib/ai/*, lib/upstreamPolicy.ts) are not mocked. This is what proves the retry/abort/stall policy
// works against the SDK's actual behaviour, not against our assumptions about it.

let fake: FakeGroq
beforeAll(async () => {
  fake = await startFakeGroq()
})
afterAll(() => fake.close())

beforeEach(() => {
  fake.requests = 0
  fake.clientAborts = 0
  fake.peak = 0
  fake.bodies = []
  fake.auth = []
  fake.paths = []
  fake.behave = () => ({ kind: 'ok' })
  resetUpstream()
  metrics.reset()
  process.env.MOCK_UPSTREAM = '0'
  process.env.GROQ_BASE_URL = fake.url
  process.env.GROQ_API_KEY = 'gsk_test_key'
  process.env.UPSTREAM_BACKOFF_BASE_MS = '5'
  process.env.UPSTREAM_BACKOFF_CAP_MS = '20'
  process.env.UPSTREAM_DEADLINE_MS = '5000'
  process.env.UPSTREAM_STALL_MS = '500'
})

const run = (signal?: AbortSignal) => {
  const got: string[] = []
  const p = streamClaude('hi', (t) => got.push(t), signal)
  return { got, p }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('plumbing: real SDK to the fake server', () => {
  it('streams text, sends the key and the right path, and goes only to GROQ_BASE_URL', async () => {
    const { got, p } = run()
    const out = await p
    expect(got.join('')).toBe('Hello from fake.')
    expect(out.content).toBe('Hello from fake.')
    expect(fake.paths[0]).toBe('/openai/v1/chat/completions')
    expect(fake.auth[0]).toBe('Bearer gsk_test_key')
    expect((fake.bodies[0] as any).model).toBe('openai/gpt-oss-120b')
    expect((fake.bodies[0] as any).stream).toBe(true)
  })

  it('both Groq streamers use the shared client (Gemini has its own client, see gemini.test.ts)', async () => {
    await streamClaude('a', () => {})
    await streamOpenAI('b', () => {})
    expect(fake.requests).toBe(2)
    expect(fake.bodies.map((b: any) => b.model)).toEqual(['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'])
  })

  it('strips <think> blocks for the qwen streamer', async () => {
    fake.behave = () => ({ kind: 'ok', chunks: ['<think>secret ', 'reasoning</think>', 'The answer.'] })
    const got: string[] = []
    const out = await streamOpenAI('q', (t) => got.push(t))
    expect(out.content).toBe('The answer.')
    expect(got.join('')).toBe('The answer.')
  })
})

describe('retries (SDK retries are off; ours are the only ones)', () => {
  it.each([429, 500, 502, 503])('retries a %i once and then succeeds', async (status) => {
    fake.behave = (n) => (n === 1 ? { kind: 'status', status } : { kind: 'ok' })
    const { got, p } = run()
    await p
    expect(fake.requests).toBe(2) // exactly 2: if the SDK retried on top, this would be 3 or more
    expect(got.join('')).toBe('Hello from fake.')
    expect(metrics.value('lumen_upstream_retries_total', { kind: 'model' })).toBe(1)
  })

  it('a permanently failing provider gets exactly 1 + maxRetries requests, not the SDK default multiplied', async () => {
    fake.behave = () => ({ kind: 'status', status: 503 })
    const err = await run().p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.status).toBe(503)
    expect(fake.requests).toBe(3) // 1 + 2 retries. With SDK retries left on it would be 9.
  })

  it.each([400, 401, 404, 422])('does not retry a %i', async (status) => {
    fake.behave = () => ({ kind: 'status', status })
    const err = await run().p.catch((e) => e)
    expect(err.status).toBe(status)
    expect(fake.requests).toBe(1)
  })

  it('honours Retry-After from a real 429 response', async () => {
    fake.behave = (n) => (n === 1 ? { kind: 'status', status: 429, headers: { 'retry-after-ms': '150' } } : { kind: 'ok' })
    const t0 = Date.now()
    await run().p
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140)
    expect(fake.requests).toBe(2)
  })

  it('a malformed stream chunk list that is empty still completes', async () => {
    fake.behave = () => ({ kind: 'ok', chunks: [] })
    const out = await run().p
    expect(out.content).toBe('')
  })
})

describe('broken and stuck streams', () => {
  it('connection dropped before any text is retried and succeeds', async () => {
    fake.behave = (n) => (n === 1 ? { kind: 'breakAfter', chunks: ['x'], n: 0 } : { kind: 'ok' })
    const { got, p } = run()
    await p
    expect(fake.requests).toBe(2)
    expect(got.join('')).toBe('Hello from fake.')
  })

  it('connection dropped after text was shown is NOT retried (no repeated text) and surfaces an error', async () => {
    fake.behave = () => ({ kind: 'breakAfter', chunks: ['Hello ', 'wor', 'ld'], n: 2 })
    const { got, p } = run()
    const err = await p.catch((e) => e)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(fake.requests).toBe(1)
    expect(got.join('')).toBe('Hello wor') // the user saw this once, never twice
  })

  it('a stream that goes silent after some text is stalled out and not retried', async () => {
    process.env.UPSTREAM_STALL_MS = '120'
    fake.behave = () => ({ kind: 'stallAfter', chunks: ['partial '], n: 1 })
    const t0 = Date.now()
    const { got, p } = run()
    const err = await p.catch((e) => e)
    expect(err.kind).toBe('stalled')
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(fake.requests).toBe(1)
    expect(got.join('')).toBe('partial ')
    await sleep(50)
    expect(fake.clientAborts).toBe(1) // the stalled request was hung up on, not left open
  })

  it('a provider that never answers is stalled, retried, and finally given up on', async () => {
    process.env.UPSTREAM_STALL_MS = '100'
    fake.behave = () => ({ kind: 'hang' })
    const err = await run().p.catch((e) => e)
    expect(err.kind).toBe('stalled')
    expect(fake.requests).toBe(3)
    await sleep(50)
    expect(fake.clientAborts).toBe(3)
  })

  it('the overall deadline bounds a provider that keeps failing slowly', async () => {
    process.env.UPSTREAM_DEADLINE_MS = '250'
    process.env.UPSTREAM_STALL_MS = '10000'
    fake.behave = () => ({ kind: 'hang' })
    const t0 = Date.now()
    const err = await run().p.catch((e) => e)
    expect(err.kind).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(900)
    await sleep(50)
    expect(fake.clientAborts).toBe(1)
  })
})

describe('abort (the client went away)', () => {
  it('aborting mid-stream closes the HTTP request to the provider', async () => {
    fake.behave = () => ({ kind: 'ok', chunks: Array.from({ length: 200 }, (_, i) => `w${i} `), gapMs: 5 })
    const ac = new AbortController()
    const { got, p } = run(ac.signal)
    await sleep(60)
    ac.abort()
    const err = await p.catch((e) => e)
    expect(err.kind).toBe('aborted')
    const seen = got.length
    await sleep(100)
    expect(got.length).toBe(seen) // nothing more delivered after abort
    expect(fake.clientAborts).toBe(1) // the provider saw the connection close: no tokens wasted
    expect(fake.requests).toBe(1)
    expect(upstreamState()).toMatchObject({ inflight: 0, queued: 0 })
  })

  it('aborting during a backoff sleep sends no further request', async () => {
    fake.behave = () => ({ kind: 'status', status: 429, headers: { 'retry-after': '5' } })
    process.env.UPSTREAM_DEADLINE_MS = '30000'
    const ac = new AbortController()
    const { p } = run(ac.signal)
    await sleep(100)
    ac.abort()
    const err = await p.catch((e) => e)
    expect(err.kind).toBe('aborted')
    await sleep(100)
    expect(fake.requests).toBe(1)
  })
})

describe('load protection against the real SDK', () => {
  it('a 429 storm does not multiply load: 60 callers produce well under the 3x a naive retry would', async () => {
    process.env.UPSTREAM_MAX_CONCURRENT = '100'
    fake.behave = () => ({ kind: 'status', status: 429 })
    const N = 60
    const results = await Promise.all(Array.from({ length: N }, () => streamClaude('hi', () => {}).catch((e) => e)))
    expect(results.every((r) => r instanceof UpstreamError && r.status === 429)).toBe(true)
    expect(fake.requests).toBeLessThanOrEqual(N + 5 + Math.ceil(0.2 * N)) // first attempts + initial budget + 20%
    expect(fake.requests).toBeLessThan(N * 3) // unbudgeted would be exactly N * 3 = 180
    expect(metrics.total('lumen_upstream_retry_budget_exhausted_total')).toBeGreaterThan(0)
  })

  it('never has more than UPSTREAM_MAX_CONCURRENT requests open at the provider', async () => {
    process.env.UPSTREAM_MAX_CONCURRENT = '3'
    fake.behave = () => ({ kind: 'ok', chunks: ['a', 'b', 'c'], gapMs: 15 })
    await Promise.all(Array.from({ length: 15 }, () => streamClaude('hi', () => {})))
    expect(fake.requests).toBe(15)
    expect(fake.peak).toBeLessThanOrEqual(3)
    expect(fake.peak).toBeGreaterThanOrEqual(2) // it did use the parallelism it was allowed
  })
})
