import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { resetUpstream, upstreamState } from '@/lib/upstreamPolicy'
import { metrics } from '@/lib/metrics'
import { describeRedis, clearLumenKeys, lumenKeys, TEST_REDIS_URL } from '../helpers/redis'
import { ask, consume } from '../helpers/route'
import { startFakeGroq, type FakeGroq } from '../helpers/fakeGroq'
import { startFakeGemini, type FakeGemini } from '../helpers/fakeGemini'
import { resetFakeSupabase } from '../helpers/fakeSupabase'
import { awaitSafeWindow } from '../helpers/window'
import { SYNTHESIS_MAX_TOKENS } from '@/lib/ai/models'

// The whole route with NOTHING of ours replaced except Supabase: real streamers, real policy, the real
// groq-sdk, real HTTP to a local fake provider. This is the strongest check that a closed browser tab
// really closes the connections to the provider, and that provider failures reach the user sensibly.
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const q = (tag: string) => `${tag} ${randomUUID()}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (fn: () => boolean, ms = 4000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(10)
  }
  return fn()
}
const verdictJson = '{"best":"gemini-2.0-flash","reasoning":"r","scores":[]}'
// The third model's answer is streamed from Gemini; the two judge calls are plain (non-streaming) Gemini
// calls: the synthesis asks for SYNTHESIS_MAX_TOKENS, the verdict for fewer.
const isStream = (path: string) => path.includes(':streamGenerateContent')
const gemOk =
  (chunks = ['Alpha ', 'beta ', 'gamma.']) =>
  (_n: number, body: any, path: string) =>
    isStream(path)
      ? { kind: 'ok' as const, chunks }
      : { kind: 'ok' as const, text: body.generationConfig.maxOutputTokens === SYNTHESIS_MAX_TOKENS ? judgeJson : verdictJson }
const judgeJson = '{"synthesis":"## Combined\\n\\n- one\\n- two","agreementScore":70}'

let fake: FakeGroq
let gem: FakeGemini
beforeAll(async () => {
  fake = await startFakeGroq()
  gem = await startFakeGemini()
})
afterAll(async () => {
  await fake.close()
  await gem.close()
  await resetRedis()
})

describeRedis('the query route against a fake Groq, through the real SDK', () => {
  beforeEach(async () => {
    process.env.MOCK_UPSTREAM = '0'
    process.env.TRUSTED_PROXY_HOPS = '1'
    process.env.REDIS_URL = TEST_REDIS_URL
    process.env.GROQ_BASE_URL = fake.url
    process.env.GROQ_API_KEY = 'gsk_test_key'
    process.env.GEMINI_BASE_URL = gem.url
    process.env.GEMINI_API_KEY = 'AIza_test_key'
    process.env.UPSTREAM_BACKOFF_BASE_MS = '5'
    process.env.UPSTREAM_BACKOFF_CAP_MS = '20'
    fake.requests = 0
    fake.clientAborts = 0
    fake.peak = 0
    fake.bodies = []
    gem.requests = 0
    gem.clientAborts = 0
    gem.bodies = []
    // Groq serves two streaming answers; Gemini serves one streaming answer and both judge calls.
    fake.behave = () => ({ kind: 'ok', chunks: ['Alpha ', 'beta ', 'gamma.'] })
    gem.behave = gemOk()
    await resetRedis()
    await clearLumenKeys()
    resetMemoryLimiter()
    resetFakeSupabase()
    resetUpstream()
    metrics.reset()
    await awaitSafeWindow()
  })

  it('a normal request makes 5 provider calls (3 models + 2 judges) and ends with a summary', async () => {
    const { state, events } = await consume(await ask(POST, { query: q('happy') }))
    expect(fake.requests + gem.requests).toBe(5) // 2 at Groq (the two models) + 3 at Gemini (its answer + 2 judges)
    expect(fake.requests).toBe(2)
    expect(gem.requests).toBe(3)
    // Both judge prompts name the models the way the user sees them, not by the internal slot ids.
    const judgePrompts = (gem.bodies as any[]).slice(1).map((b) => b.contents[0].parts[0].text as string)
    expect(judgePrompts).toHaveLength(2)
    for (const pr of judgePrompts) {
      expect(pr).toContain('GPT-OSS 120B')
      expect(pr).toContain('Qwen 3.8 27B')
    }
    expect(judgePrompts[0] + judgePrompts[1]).not.toMatch(/=== (claude-sonnet|gpt-4o|gemini-2\.0)/)
    expect(events.at(-1)?.type).toBe('done')
    expect(state.synthesis).toContain('Combined')
    expect(state.notice).toBeNull()
  })

  it('closing the browser mid-answer closes all three provider connections and skips the judges', async () => {
    const slow = { kind: 'ok' as const, chunks: Array.from({ length: 300 }, (_, i) => `w${i} `), gapMs: 8 }
    fake.behave = () => slow
    gem.behave = () => slow
    const res = await ask(POST, { query: q('real-disc') })
    const reader = res.body!.getReader()
    await reader.read()
    await sleep(80)
    await reader.cancel()
    expect(await until(() => fake.clientAborts + gem.clientAborts === 3)).toBe(true) // provider saw all 3 connections drop
    await sleep(150)
    expect(fake.requests + gem.requests).toBe(3) // no judge call was ever made
    expect(upstreamState()).toMatchObject({ inflight: 0, queued: 0 })
    expect(await lumenKeys('lumen:cache:*')).toEqual([])
    expect(metrics.value('lumen_client_disconnects_total')).toBe(1)
    // Cancelling is not a failure: no model_failed lines, only client_disconnected.
    const events = vi.mocked(console.log).mock.calls.map((c) => String(c[0]))
    expect(events.some((l) => l.includes('"model_failed"'))).toBe(false)
    expect(events.some((l) => l.includes('"client_disconnected"'))).toBe(true)
  })

  it('a model that gets a 503 once is retried invisibly; the user sees one complete answer', async () => {
    let failedOnce = false
    fake.behave = (_n, body) => {
      if (body.model === 'qwen/qwen3.8-27b' && !failedOnce) {
        failedOnce = true
        return { kind: 'status', status: 503 }
      }
      return { kind: 'ok', chunks: ['Alpha ', 'beta ', 'gamma.'] }
    }
    const { state } = await consume(await ask(POST, { query: q('retry-invisible') }))
    expect(fake.requests + gem.requests).toBe(6) // 5 + the one retry
    expect(Object.values(state.modelStates).every((m) => m.content === 'Alpha beta gamma.' && !m.error)).toBe(true)
    expect(metrics.value('lumen_upstream_retries_total', { kind: 'model' })).toBe(1)
  })

  it('a model that keeps failing shows a plain error for that model only, and the others still get judged', async () => {
    fake.behave = (_n, body) =>
      body.model === 'qwen/qwen3.8-27b' ? { kind: 'status', status: 500 } : { kind: 'ok', chunks: ['Alpha ', 'beta.'] }
    gem.behave = gemOk(['Alpha ', 'beta.'])
    const { state, raw } = await consume(await ask(POST, { query: q('one-model-down') }))
    const errors = Object.values(state.modelStates).filter((m) => m.error)
    expect(errors).toHaveLength(1)
    expect(errors[0].error).toBe('The model is unavailable right now.')
    expect(raw).not.toContain('fake 500') // provider text never reaches the user
    expect(state.synthesis).toContain('Combined')
  })

  it('the real cause of a model failure is logged for the operator (status and kind) but never sent to the user', async () => {
    fake.behave = (_n, body) => (body.model === 'qwen/qwen3.8-27b' ? { kind: 'status', status: 401 } : { kind: 'ok', chunks: ['A.'] })
    gem.behave = gemOk(['A.'])
    const { raw } = await consume(await ask(POST, { query: q('log-cause') }))
    const lines = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"model_failed"'))
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0])
    expect(entry).toMatchObject({ modelId: 'gpt-4o', status: 401, kind: 'http' })
    expect(raw).not.toContain('401')
    expect(raw).not.toContain('gsk_')
  })

  it('Gemini failing as a model affects only its own card; the others are still judged, and the log names the slot', async () => {
    gem.behave = (n, body, path) => (isStream(path) ? { kind: 'status', status: 500 } : gemOk()(n, body, path))
    const { state, raw } = await consume(await ask(POST, { query: q('gemini-down') }))
    const errors = Object.entries(state.modelStates).filter(([, m]) => m.error)
    expect(errors.map(([id]) => id)).toEqual(['gemini-2.0-flash'])
    expect(errors[0][1].error).toBe('The model is unavailable right now.')
    expect(raw).not.toContain('fake 500')
    expect(raw).not.toContain('AIza')
    expect(state.synthesis).toContain('Combined')
    const lines = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"model_failed"'))
    expect(JSON.parse(lines[0])).toMatchObject({ modelId: 'gemini-2.0-flash', status: 500, kind: 'http' })
  })

  it('every model rate limited (429 storm): the user gets a clear notice, no judge calls, request counts stay bounded', async () => {
    fake.behave = () => ({ kind: 'status', status: 429 })
    gem.behave = () => ({ kind: 'status', status: 429 })
    const { state } = await consume(await ask(POST, { query: q('storm') }))
    expect(state.notice).toMatch(/No model returned an answer/)
    expect(fake.requests + gem.requests).toBeLessThanOrEqual(9) // 3 models x (1 + 2 retries); never the judges
    expect(Object.values(state.modelStates).every((m) => m.error === 'The model is busy right now. Try again shortly.')).toBe(true)
  })

  describe('the Gemini judge failing', () => {
    // Fail only the judge calls that match `which`; the answers (and the other judge call) work.
    const failJudge = (which: 'synthesis' | 'verdict' | 'both', status: number) => {
      gem.behave = (n, body, path) => {
        if (isStream(path)) return gemOk()(n, body, path)
        const isSynthesis = body.generationConfig.maxOutputTokens === SYNTHESIS_MAX_TOKENS
        const fail = which === 'both' || (which === 'synthesis') === isSynthesis
        return fail ? { kind: 'status', status } : gemOk()(n, body, path)
      }
    }
    const answered = (state: Awaited<ReturnType<typeof consume>>['state']) =>
      Object.values(state.modelStates).every((m) => m.content === 'Alpha beta gamma.' && !m.error)
    const loggedParts = () =>
      vi.mocked(console.log).mock.calls
        .map((c) => String(c[0]))
        .map((l) => JSON.parse(l))
        .filter((e) => e.event === 'judge_failed')
        .map((e) => e.part)
        .sort()

    it('both judge calls fail (400): all three answers are kept, a notice says summary and verdict are unavailable, nothing is cached', async () => {
      failJudge('both', 400)
      const { state, events } = await consume(await ask(POST, { query: q('judge-400') }))
      expect(answered(state)).toBe(true)
      expect(state.synthesis).toBe('')
      expect(state.verdict).toBeNull()
      expect(state.notice).toMatch(/summary and verdict are unavailable/i)
      expect(events.at(-1)?.type).toBe('done')
      expect(loggedParts()).toEqual(['synthesis', 'verdict'])
      await sleep(250)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
    })

    it('Gemini rate-limited on both judge calls (429, retried): same graceful result, no error for the request', async () => {
      failJudge('both', 429)
      const { state, events } = await consume(await ask(POST, { query: q('judge-429') }))
      expect(answered(state)).toBe(true)
      expect(state.notice).toMatch(/unavailable/i)
      expect(events.at(-1)?.type).toBe('done')
      expect(events.some((e) => e.type === 'error' && !e.modelId)).toBe(false)
      expect(metrics.value('lumen_upstream_retries_total', { kind: 'judge' })).toBe(4) // 2 calls x 2 retries
      expect(metrics.value('lumen_requests_total', { outcome: 'error' })).toBe(1)
    })

    it('only the verdict fails: the summary is still shown, the verdict is marked unavailable, nothing is cached', async () => {
      failJudge('verdict', 500)
      const { state } = await consume(await ask(POST, { query: q('verdict-down') }))
      expect(answered(state)).toBe(true)
      expect(state.synthesis).toContain('Combined')
      expect(state.verdict).toBeNull()
      expect(state.notice).toMatch(/verdict is unavailable/i)
      expect(state.notice).not.toMatch(/summary and verdict/i)
      expect(loggedParts()).toEqual(['verdict'])
      await sleep(250)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
    })

    it('only the synthesis fails: the verdict is still shown, the summary is marked unavailable, nothing is persisted or cached', async () => {
      failJudge('synthesis', 500)
      const { state } = await consume(await ask(POST, { query: q('synthesis-down') }))
      expect(answered(state)).toBe(true)
      expect(state.synthesis).toBe('')
      expect(state.verdict).not.toBeNull()
      expect(state.notice).toMatch(/summary is unavailable/i)
      expect(state.queryId).toBeNull()
      expect(loggedParts()).toEqual(['synthesis'])
      await sleep(250)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
    })

    it('a later identical request, once Gemini recovers, is a MISS that runs the judges again (a failure is never frozen in)', async () => {
      const query = q('recover')
      failJudge('both', 429)
      await consume(await ask(POST, { query }))
      gem.behave = gemOk()
      const res = await ask(POST, { query })
      expect(res.headers.get('X-Cache')).toBe('MISS')
      const { state } = await consume(res)
      expect(state.synthesis).toContain('Combined')
      expect(state.notice).toBeNull()
    })
  })
})
