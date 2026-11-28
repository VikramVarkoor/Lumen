import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { resetUpstream } from '@/lib/upstreamPolicy'
import { metrics } from '@/lib/metrics'
import { describeRedis, clearLumenKeys, lumenKeys, TEST_REDIS_URL } from '../helpers/redis'
import { ask, consume, ALL_MODELS } from '../helpers/route'
import { ai, resetFakeAi } from '../helpers/fakeAi'
import { db, resetFakeSupabase } from '../helpers/fakeSupabase'
import { awaitSafeWindow } from '../helpers/window'

// What happens when the browser goes away, and when the judge or the models fail. Upstream is the
// controllable fake (so we can count calls and cancellations exactly); the Groq-level proof, with the real
// SDK and real HTTP, is in route-groq.test.ts.
vi.mock('@/lib/ai/anthropic', async () => (await import('../helpers/fakeAi')).anthropicMock)
vi.mock('@/lib/ai/openai', async () => (await import('../helpers/fakeAi')).openaiMock)
vi.mock('@/lib/ai/gemini', async () => (await import('../helpers/fakeAi')).geminiMock)
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const q = (tag: string) => `${tag} ${randomUUID()}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(10)
  }
  return fn()
}

describeRedis('client disconnect, judge failure and empty runs', () => {
  beforeEach(async () => {
    delete process.env.MOCK_UPSTREAM
    process.env.TRUSTED_PROXY_HOPS = '1'
    process.env.REDIS_URL = TEST_REDIS_URL
    await resetRedis()
    await clearLumenKeys()
    resetMemoryLimiter()
    resetFakeAi()
    resetFakeSupabase()
    resetUpstream()
    metrics.reset()
    await awaitSafeWindow()
  })
  afterAll(() => resetRedis())

  describe('the browser closes the connection', () => {
    it('during the model answers: every upstream call is cancelled and the judge is never called', async () => {
      ai.chunkGapMs = 30 // each model streams for ~0.5s
      const res = await ask(POST, { query: q('disc-models') })
      const reader = res.body!.getReader()
      await reader.read() // first bytes arrived
      await reader.cancel() // tab closed
      expect(await until(() => ai.aborted === 3)).toBe(true)
      await sleep(80)
      expect(ai.judge).toBe(0)
      expect(ai.verdict).toBe(0)
      expect(metrics.value('lumen_client_disconnects_total')).toBe(1)
      expect(metrics.value('lumen_requests_total', { outcome: 'aborted' })).toBe(1)
      expect(metrics.value('lumen_inflight_streams')).toBe(0)
    })

    it('nothing is cached and nothing is written to history for a half-finished run', async () => {
      ai.chunkGapMs = 30
      const res = await ask(POST, { query: q('disc-nocache'), headers: { authorization: 'Bearer tok-alice' } })
      const reader = res.body!.getReader()
      await reader.read()
      await reader.cancel()
      await until(() => ai.aborted === 3)
      await sleep(300)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
      expect(db.saved).toHaveLength(0)
    })

    it('the same, signalled through the request (the other way Next reports a closed connection)', async () => {
      ai.chunkGapMs = 30
      const ac = new AbortController()
      const res = await ask(POST, { query: q('disc-signal'), signal: ac.signal })
      const reader = res.body!.getReader()
      await reader.read()
      ac.abort()
      expect(await until(() => ai.aborted === 3)).toBe(true)
      expect(ai.judge).toBe(0)
      expect(metrics.value('lumen_client_disconnects_total')).toBe(1) // counted once, not once per path
      reader.cancel().catch(() => {})
    })

    it('during the judging step: the judge calls are cancelled and the result is not cached or saved', async () => {
      ai.delayMs = 300 // models take 300ms; judges take 300ms
      const res = await ask(POST, { query: q('disc-judge') })
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let raw = ''
      while (!raw.includes('"type":"agreement"')) {
        const { value, done } = await reader.read()
        if (done) break
        raw += decoder.decode(value)
      }
      await reader.cancel() // models finished, judges started
      expect(await until(() => ai.judge === 1 && ai.verdict === 1)).toBe(true)
      await sleep(500)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
      expect(db.saved).toHaveLength(0)
      expect(metrics.value('lumen_requests_total', { outcome: 'aborted' })).toBe(1)
    })

    it('while the cached answer is being replayed: replay stops', async () => {
      const query = q('disc-replay')
      await consume(await ask(POST, { query })) // fills the cache
      await until(() => true)
      await sleep(150)
      process.env.CACHE_REPLAY_DELAY_MS = '40'
      const res = await ask(POST, { query })
      expect(res.headers.get('x-cache')).toBe('HIT')
      const reader = res.body!.getReader()
      await reader.read()
      await reader.cancel()
      await sleep(250)
      expect(metrics.value('lumen_requests_total', { outcome: 'aborted' })).toBe(1)
      expect(metrics.value('lumen_inflight_streams')).toBe(0)
    })

    it('a disconnect does not disturb other requests running at the same time', async () => {
      ai.chunkGapMs = 20
      const a = await ask(POST, { query: q('disc-a') })
      const b = await ask(POST, { query: q('disc-b') })
      const ra = a.body!.getReader()
      await ra.read()
      await ra.cancel()
      const done = await consume(b)
      expect(done.events.at(-1)?.type).toBe('done')
      expect(done.state.synthesis.length).toBeGreaterThan(0)
      expect(await until(() => ai.aborted === 3)).toBe(true) // only A's three calls
    })

    it('a client that stays to the end is not counted as a disconnect', async () => {
      await consume(await ask(POST, { query: q('stays') }))
      expect(metrics.value('lumen_client_disconnects_total')).toBe(0)
      expect(metrics.value('lumen_requests_total', { outcome: 'ok' })).toBe(1)
      expect(ai.aborted).toBe(0)
      expect(metrics.value('lumen_inflight_streams')).toBe(0)
    })
  })

  describe('failure of the judge or of every model', () => {
    it('judge failure: the model answers are kept, a notice explains the missing summary, the stream ends cleanly', async () => {
      ai.failJudge = true
      const { events, state } = await consume(await ask(POST, { query: q('judge-fail') }))
      const types = events.map((e) => e.type)
      expect(types.at(-1)).toBe('done')
      expect(types).toContain('notice')
      expect(state.notice).toMatch(/unavailable/i)
      expect(Object.values(state.modelStates).every((m) => m.content.length > 0)).toBe(true)
      expect(state.synthesis).toBe('')
      expect(metrics.value('lumen_requests_total', { outcome: 'error' })).toBe(1)
    })

    it('judge failure is not cached', async () => {
      ai.failJudge = true
      await consume(await ask(POST, { query: q('judge-fail-cache') }))
      await sleep(250)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
    })

    it('every model failed: no judge calls are wasted, the user is told why, and nothing is stored', async () => {
      for (const m of ALL_MODELS) ai.fail.add(m)
      const { events, state } = await consume(await ask(POST, { query: q('all-fail'), headers: { authorization: 'Bearer tok-alice' } }))
      expect(ai.judge).toBe(0)
      expect(ai.verdict).toBe(0)
      expect(events.at(-1)?.type).toBe('done')
      expect(state.notice).toMatch(/No model returned an answer/)
      expect(Object.values(state.modelStates).every((m) => m.error)).toBe(true)
      expect(db.saved).toHaveLength(0)
      expect(await lumenKeys('lumen:cache:*')).toEqual([])
    })

    it('a normal run has no notice', async () => {
      const { state } = await consume(await ask(POST, { query: q('no-notice') }))
      expect(state.notice).toBeNull()
    })
  })
})
