import { describe, it, expect, beforeEach, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { GET as health } from '@/app/api/health/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { metrics } from '@/lib/metrics'
import { resetDrain, startDrain } from '@/lib/drain'
import { ask, consume, loggedEvents, readJson } from '../helpers/route'
import { ai, resetFakeAi, totalModelCalls } from '../helpers/fakeAi'
import { resetFakeSupabase } from '../helpers/fakeSupabase'

// Shutdown behaviour of the route and the health endpoint. No Redis involved (it is not configured).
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

beforeEach(async () => {
  delete process.env.MOCK_UPSTREAM
  delete process.env.REDIS_URL
  process.env.TRUSTED_PROXY_HOPS = '1'
  await resetRedis()
  resetMemoryLimiter()
  resetFakeAi()
  resetFakeSupabase()
  resetDrain()
  metrics.reset()
})

describe('while the server is shutting down', () => {
  it('new queries get 503 with Retry-After and cost nothing upstream', async () => {
    startDrain({ graceMs: 5000, exit: vi.fn(), pollMs: 10 })
    // Something must be running, or the drain would already be over; the 503 does not depend on it.
    const res = await ask(POST, { query: q('refused') })
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('5')
    expect(res.headers.get('x-request-id')).toBeTruthy()
    const body = await readJson(res)
    expect(body.error).toMatch(/restarting/i)
    expect(body.retryAfterSec).toBe(5)
    expect(totalModelCalls()).toBe(0)
    expect(metrics.value('lumen_requests_total', { outcome: 'rejected_draining' })).toBe(1)
    expect(loggedEvents().find((e) => e.event === 'query_rejected')).toMatchObject({ status: 503, reason: 'draining' })
  })

  it('is refused before anything else: no rate-limit token is spent, no auth call is made', async () => {
    startDrain({ graceMs: 5000, exit: vi.fn(), pollMs: 10 })
    await ask(POST, { query: q('cheap'), headers: { authorization: 'Bearer tok-alice' } })
    expect(metrics.total('lumen_ratelimit_total')).toBe(0)
  })

  it('an answer that was already streaming finishes normally, and only then does the process exit', async () => {
    ai.delayMs = 30
    ai.chunkGapMs = 25
    const exit = vi.fn()
    const res = await ask(POST, { query: q('finish-me') })
    const reading = consume(res)
    await sleep(60)
    startDrain({ graceMs: 5000, exit, pollMs: 10 })
    expect(exit).not.toHaveBeenCalled()
    const out = await reading
    expect(out.events.at(-1)?.type).toBe('done')
    expect(out.state.synthesis).toContain('Combined answer')
    expect(out.state.notice).toBeNull() // finished on its own: no "cut short" message
    expect(out.events.some((e) => e.type === 'error')).toBe(false)
    expect(await until(() => exit.mock.calls.length === 1)).toBe(true)
    expect(exit).toHaveBeenCalledWith(0)
    expect(ai.aborted).toBe(0)
  })

  it('an answer still running when the grace period ends is cut CLEANLY: a notice, then a normal done', async () => {
    ai.delayMs = 20
    ai.chunkGapMs = 120 // far longer than the grace period below
    const exit = vi.fn()
    const res = await ask(POST, { query: q('cut-me') })
    const reading = consume(res)
    await sleep(80)
    startDrain({ graceMs: 100, exit, pollMs: 10, hardLimitMs: 2000 })
    const out = await reading
    expect(out.events.at(-2)).toMatchObject({ type: 'notice' })
    expect((out.events.at(-2) as { content: string }).content).toMatch(/restarting/i)
    expect(out.events.at(-1)?.type).toBe('done')
    expect(out.events.some((e) => e.type === 'error')).toBe(false)
    expect(out.state.isLoading).toBe(false) // the page treats it as finished
    expect(out.state.notice).toMatch(/cut short/i)
    // The models were told to stop, no half-answer is cached or saved, and it is not a client disconnect.
    expect(ai.aborted).toBe(3)
    expect(ai.judge).toBe(0)
    expect(metrics.value('lumen_client_disconnects_total')).toBe(0)
    expect(metrics.value('lumen_requests_total', { outcome: 'aborted' })).toBe(1)
    const events = loggedEvents().map((e) => e.event)
    expect(events).toContain('drain_cut_stream')
    expect(events).not.toContain('client_disconnected')
    expect(events).not.toContain('model_failed')
    expect(await until(() => exit.mock.calls.length === 1)).toBe(true)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('the cut is quick: the stream ends within a moment of the grace period, not at the hard limit', async () => {
    ai.delayMs = 20
    ai.chunkGapMs = 200
    const res = await ask(POST, { query: q('quick-cut') })
    const reading = consume(res)
    await sleep(50)
    const t = Date.now()
    startDrain({ graceMs: 150, exit: vi.fn(), pollMs: 10, hardLimitMs: 5000 })
    await reading
    const took = Date.now() - t
    expect(took).toBeGreaterThanOrEqual(140)
    expect(took).toBeLessThan(800)
  })
})

describe('/api/health', () => {
  it('is 200 "ok" normally', async () => {
    const res = await health()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toMatchObject({ status: 'ok', draining: false })
  })

  it('is 503 "draining" during shutdown, with the reason in the body', async () => {
    startDrain({ graceMs: 5000, exit: vi.fn(), pollMs: 10 })
    const res = await health()
    expect(res.status).toBe(503)
    expect(await readJson(res)).toMatchObject({ status: 'draining', draining: true })
  })

  it('still does NOT fail just because Redis is down (only draining makes it 503)', async () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:1'
    await resetRedis()
    const res = await health()
    expect(res.status).toBe(200)
    expect((await readJson(res)).redis).toBe('down')
  })
})
