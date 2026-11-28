import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/query/route'
import { GET as history } from '@/app/api/history/route'
import { GET as capacity } from '@/app/api/capacity/route'
import { GET as healthStream } from '@/app/api/health/stream/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { resetStreamCaps } from '@/lib/streamcap'
import { resetDemoGuard } from '@/lib/demoguard'
import { resetDrain, startDrain } from '@/lib/drain'
import { metrics } from '@/lib/metrics'
import { describeRedis, clearLumenKeys, newClient, TEST_REDIS_URL } from '../helpers/redis'
import { ask, consume, makeRequest, freshIp, loggedEvents, readJson, ALL_MODELS } from '../helpers/route'
import { ai, resetFakeAi, totalModelCalls } from '../helpers/fakeAi'
import { db, resetFakeSupabase } from '../helpers/fakeSupabase'
import { awaitSafeWindow } from '../helpers/window'

vi.mock('@/lib/ai/anthropic', async () => (await import('../helpers/fakeAi')).anthropicMock)
vi.mock('@/lib/ai/openai', async () => (await import('../helpers/fakeAi')).openaiMock)
vi.mock('@/lib/ai/gemini', async () => (await import('../helpers/fakeAi')).geminiMock)
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const q = (tag: string) => `${tag} ${randomUUID()}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const bearer = (u: 'alice' | 'bob') => ({ authorization: `Bearer tok-${u}` })
const get = (path: string, headers: Record<string, string> = {}) => new NextRequest(`http://localhost${path}`, { headers: { 'x-forwarded-for': freshIp(), ...headers } })

describeRedis('abuse resistance through the routes (real Redis, fake models)', () => {
  const raw = newClient()
  afterAll(async () => {
    raw.disconnect()
    await resetRedis()
  })
  beforeEach(async () => {
    delete process.env.MOCK_UPSTREAM
    process.env.TRUSTED_PROXY_HOPS = '1'
    process.env.REDIS_URL = TEST_REDIS_URL
    process.env.SINGLEFLIGHT_POLL_MS = '20'
    await resetRedis()
    await clearLumenKeys()
    resetMemoryLimiter()
    resetStreamCaps()
    resetDemoGuard()
    resetFakeAi()
    resetFakeSupabase()
    resetDrain()
    metrics.reset()
    await awaitSafeWindow()
  })

  describe('request bodies', () => {
    it('refuses a body that declares itself too large (413) without reading it or calling any model', async () => {
      const res = await POST(makeRequest('x'.repeat(100), { 'x-forwarded-for': freshIp(), 'content-length': String(5 * 1024 * 1024) }))
      expect(res.status).toBe(413)
      expect(await readJson(res)).toEqual({ error: 'Request too large' })
      expect(totalModelCalls()).toBe(0)
      expect(metrics.value('lumen_requests_total', { outcome: 'bad_request' })).toBe(1)
    })

    it('refuses an oversized body that has no Content-Length (chunked) after a few KB', async () => {
      let pulls = 0
      const body = new ReadableStream({ pull(c) { pulls++; c.enqueue(new TextEncoder().encode('x'.repeat(8192))); if (pulls > 5000) c.close() } })
      const req = new NextRequest('http://localhost/api/query', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp() }, body, duplex: 'half' } as unknown as ConstructorParameters<typeof NextRequest>[1])
      const res = await POST(req)
      expect(res.status).toBe(413)
      expect(pulls).toBeLessThan(40) // stopped at about 64 KB, did not swallow 40 MB
      expect(totalModelCalls()).toBe(0)
    })

    it.each([['not json at all'], ['{"query": '], [''], ['[1,2,3]'], ['null'], ['42'], ['"a string"']])('rejects %j with 400 and a plain message', async (body) => {
      const res = await POST(makeRequest(body, { 'x-forwarded-for': freshIp() }))
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).toMatch(/Invalid/)
      expect(text).not.toMatch(/stack|at \w+ \(|node_modules|SyntaxError|Unexpected/i) // no internals in the error
      expect(totalModelCalls()).toBe(0)
    })

    it('a question of exactly the maximum length still works; one character more is refused', async () => {
      const ok = await ask(POST, { query: 'a'.repeat(7999) + 'b' })
      expect(ok.status).toBe(200)
      await consume(ok)
      const tooLong = await ask(POST, { query: 'a'.repeat(8001) })
      expect(tooLong.status).toBe(400)
    })

    it('unknown models and extra fields cannot smuggle anything in', async () => {
      const res = await ask(POST, { body: { query: 'hi', selectedModels: ['gpt-4o', '__proto__', { a: 1 }], admin: true } })
      expect(res.status).toBe(400)
    })
  })

  describe('open streams', () => {
    beforeEach(() => {
      process.env.MAX_STREAMS_PER_IP = '2'
      process.env.MAX_STREAMS_GLOBAL = '3'
      ai.delayMs = 150
      ai.chunkGapMs = 40
    })

    it('a third stream from one address is refused with 429 and a plain code, and nothing is computed for it', async () => {
      const ip = freshIp()
      const a = await ask(POST, { query: q('s1'), ip })
      const b = await ask(POST, { query: q('s2'), ip })
      const c = await ask(POST, { query: q('s3'), ip })
      expect([a.status, b.status, c.status]).toEqual([200, 200, 429])
      expect(await readJson(c)).toMatchObject({ code: 'too_many_streams', retryAfterSec: 5 })
      expect(c.headers.get('retry-after')).toBe('5')
      expect(metrics.value('lumen_requests_total', { outcome: 'rejected_streams' })).toBe(1)
      await Promise.all([consume(a), consume(b)])
      expect(totalModelCalls()).toBe(6) // two requests' worth, none for the refused one
    })

    it('a slot comes back when an answer finishes, so the same address can ask again', async () => {
      process.env.MAX_STREAMS_PER_IP = '1'
      ai.delayMs = 10
      ai.chunkGapMs = 0
      const ip = freshIp()
      await consume(await ask(POST, { query: q('first'), ip }))
      const again = await ask(POST, { query: q('second'), ip })
      expect(again.status).toBe(200)
      await consume(again)
    })

    it('a slot also comes back when the client closes the tab', async () => {
      process.env.MAX_STREAMS_PER_IP = '1'
      const ip = freshIp()
      const abort = new AbortController()
      const first = await ask(POST, { query: q('leaves'), ip, signal: abort.signal })
      void first.body!.getReader().read()
      await sleep(60)
      abort.abort()
      await sleep(150)
      const next = await ask(POST, { query: q('after'), ip })
      expect(next.status).toBe(200)
      await consume(next)
    })

    it('there is a ceiling across all addresses too', async () => {
      const open = [await ask(POST, { query: q('g1') }), await ask(POST, { query: q('g2') }), await ask(POST, { query: q('g3') })]
      expect(open.map((r) => r.status)).toEqual([200, 200, 200])
      expect((await ask(POST, { query: q('g4') })).status).toBe(429)
      await Promise.all(open.map((r) => consume(r)))
    })

    it('with 12 requests from one address at once, only the cap runs and the rest are refused', async () => {
      process.env.MAX_STREAMS_PER_IP = '3'
      process.env.MAX_STREAMS_GLOBAL = '0'
      const ip = freshIp()
      const all = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(POST, { query: q(`burst${i}`), ip })))
      expect(all.filter((r) => r.status === 200)).toHaveLength(3)
      expect(all.filter((r) => r.status === 429)).toHaveLength(9)
      await Promise.all(all.filter((r) => r.status === 200).map((r) => consume(r)))
    })
  })

  describe('the daily spending cap', () => {
    beforeEach(() => {
      process.env.GLOBAL_DAILY_QUERY_CAP = '2'
      ai.delayMs = 5
    })
    const denial = async (res: Response) => ({ status: res.status, body: await readJson(res), res })

    it('after the cap, a new question is refused with a plain 429 telling the user when it resets', async () => {
      await consume(await ask(POST, { query: q('one') }))
      await consume(await ask(POST, { query: q('two') }))
      const callsBefore = totalModelCalls()
      const { status, body, res } = await denial(await ask(POST, { query: q('three') }))
      expect(status).toBe(429)
      expect(body.code).toBe('daily_capacity')
      expect(body.error).toMatch(/free demo capacity is used up.*resets at 00:00 UTC \(in .+\).*already answered.*still load instantly/i)
      expect(body.retryAfterSec).toBeGreaterThan(0)
      expect(body.resetsAt).toMatch(/T00:00:00\.000Z$/)
      expect(res.headers.get('retry-after')).toBe(String(body.retryAfterSec))
      expect(res.headers.get('x-demo-cap')).toBe('global_daily')
      expect(totalModelCalls()).toBe(callsBefore) // nothing was spent on it
      expect(metrics.value('lumen_requests_total', { outcome: 'rejected_capacity' })).toBe(1)
    })

    it('a question that was already answered still loads instantly after the cap is hit (cache hits cost nothing)', async () => {
      const popular = q('popular')
      await consume(await ask(POST, { query: popular }))
      await consume(await ask(POST, { query: q('filler') }))
      expect((await ask(POST, { query: q('blocked') })).status).toBe(429)
      const hit = await ask(POST, { query: popular })
      expect(hit.status).toBe(200)
      expect(hit.headers.get('x-cache')).toBe('HIT')
      const out = await consume(hit)
      expect(out.state.synthesis).toContain('Combined answer')
    })

    it('a refused request leaves no lock behind and releases its stream slot', async () => {
      await consume(await ask(POST, { query: q('one') }))
      await consume(await ask(POST, { query: q('two') }))
      process.env.MAX_STREAMS_PER_IP = '1'
      const ip = freshIp()
      const blocked = q('blocked')
      expect((await ask(POST, { query: blocked, ip })).status).toBe(429)
      expect((await ask(POST, { query: blocked, ip })).status).toBe(429) // not "too many streams": the slot was given back
      expect(await raw.keys('lumen:flight:lock:*')).toEqual([])
    })

    it('requests that only WAIT for another request\'s answer do not count: a leader and 3 followers use one unit', async () => {
      process.env.GLOBAL_DAILY_QUERY_CAP = '5'
      ai.delayMs = 40
      ai.chunkGapMs = 15
      const query = q('herd')
      const leader = await ask(POST, { query })
      const followers = await Promise.all([1, 2, 3].map(() => ask(POST, { query })))
      await Promise.all([leader, ...followers].map((r) => consume(r)))
      const status = await (await capacity(get('/api/capacity'))).json()
      expect(status.usedToday).toBe(1)
      expect(totalModelCalls()).toBe(3)
    })

    it('a follower that has to take over (the leader left) does count, once', async () => {
      process.env.GLOBAL_DAILY_QUERY_CAP = '5'
      ai.delayMs = 20
      ai.chunkGapMs = 60
      const query = q('takeover')
      const leaderAbort = new AbortController()
      const leader = await ask(POST, { query, signal: leaderAbort.signal })
      const follower = await ask(POST, { query })
      const done = consume(follower)
      void leader.body!.getReader().read()
      await sleep(120)
      leaderAbort.abort()
      await done
      expect((await (await capacity(get('/api/capacity'))).json()).usedToday).toBe(2) // the leader's run and the takeover's run
    })

    it('a follower that must run on its own after the cap is reached ends with a notice instead of calling the models', async () => {
      process.env.GLOBAL_DAILY_QUERY_CAP = '1'
      ai.delayMs = 30
      ai.chunkGapMs = 30
      const query = q('capped-follower')
      const leaderAbort = new AbortController()
      const leader = await ask(POST, { query, signal: leaderAbort.signal })
      const follower = await ask(POST, { query })
      const done = consume(follower)
      void leader.body!.getReader().read()
      await sleep(100)
      leaderAbort.abort() // the cap (1) is used up by the leader; the takeover has nothing left
      const out = await done
      expect(out.events.at(-2)).toMatchObject({ type: 'notice' })
      expect((out.events.at(-2) as { content: string }).content).toMatch(/free demo capacity is used up/i)
      expect(out.events.at(-1)?.type).toBe('done')
      expect(await raw.keys('lumen:flight:lock:*')).toEqual([])
    })

    it('the per-address daily cap stops one address and nobody else', async () => {
      delete process.env.GLOBAL_DAILY_QUERY_CAP
      process.env.IP_DAILY_QUERY_CAP = '1'
      const ip = freshIp()
      await consume(await ask(POST, { query: q('mine'), ip }))
      const second = await denial(await ask(POST, { query: q('mine again'), ip }))
      expect(second.status).toBe(429)
      expect(second.body.code).toBe('ip_daily_cap')
      expect((await ask(POST, { query: q('someone else') })).status).toBe(200)
    })

    it('the kill switch pauses the demo with a 503 and a plain message, and still serves cached answers', async () => {
      const cachedQ = q('cached')
      await consume(await ask(POST, { query: cachedQ }))
      process.env.DEMO_DISABLED = '1'
      const paused = await denial(await ask(POST, { query: q('new') }))
      expect(paused.status).toBe(503)
      expect(paused.body.code).toBe('demo_paused')
      expect(paused.body.error).toMatch(/paused by its owner/i)
      expect((await ask(POST, { query: cachedQ })).headers.get('x-cache')).toBe('HIT')
    })
  })

  describe('forcing a fresh run', () => {
    it('the no-cache header is honoured by default', async () => {
      const query = q('bypass-on')
      await consume(await ask(POST, { query }))
      const res = await ask(POST, { query, headers: { 'cache-control': 'no-cache' } })
      expect(res.headers.get('x-cache')).toBe('BYPASS')
      await consume(res)
    })

    it('ALLOW_CACHE_BYPASS=0 ignores it: a stranger cannot force model runs or rewrite a shared cache entry', async () => {
      process.env.ALLOW_CACHE_BYPASS = '0'
      const query = q('bypass-off')
      await consume(await ask(POST, { query }))
      const callsBefore = totalModelCalls()
      const res = await ask(POST, { query, headers: { 'cache-control': 'no-cache' } })
      expect(res.headers.get('x-cache')).toBe('HIT')
      await consume(res)
      expect(totalModelCalls()).toBe(callsBefore)
    })
  })

  describe('the cache cannot mix people or settings', () => {
    it('two different users asking the same question share one cached answer that contains no user data', async () => {
      const query = q('shared')
      await consume(await ask(POST, { query, headers: bearer('alice') }))
      await consume(await ask(POST, { query, headers: bearer('bob') }))
      const keys = await raw.keys('lumen:cache:*')
      expect(keys).toHaveLength(1)
      const stored = String(await raw.get(keys[0]))
      expect(stored).not.toMatch(/alice|bob|tok-/)
    })

    it('a different model selection is a different cache entry', async () => {
      const query = q('models')
      await consume(await ask(POST, { query, models: ['gpt-4o'] }, ), ['gpt-4o'])
      const res = await ask(POST, { query, models: ['gpt-4o', 'gemini-2.0-flash'] })
      expect(res.headers.get('x-cache')).toBe('MISS')
      await consume(res)
    })

    it('the key is a hash, so a question cannot inject anything into Redis key names', async () => {
      await consume(await ask(POST, { query: 'x\r\nFLUSHALL *:* lumen:cache:abc' }))
      for (const k of await raw.keys('lumen:cache:*')) expect(k).toMatch(/^lumen:cache:[0-9a-f]{64}$/)
    })
  })

  describe('history', () => {
    it('refuses a request with no token, a malformed header, or a bad token', async () => {
      expect((await history(get('/api/history'))).status).toBe(401)
      expect((await history(get('/api/history', { authorization: 'Basic abc' }))).status).toBe(401)
      expect((await history(get('/api/history', { authorization: 'Bearer nope' }))).status).toBe(401)
    })

    it('a flood of bad tokens from one address stops before it reaches the sign-in service', async () => {
      process.env.RATE_LIMIT_HISTORY_IP = '5'
      const ip = freshIp()
      const codes: number[] = []
      for (let i = 0; i < 30; i++) codes.push((await history(get('/api/history', { authorization: `Bearer bad-${i}`, 'x-forwarded-for': ip }))).status)
      expect(codes.filter((c) => c === 401)).toHaveLength(5)
      expect(codes.filter((c) => c === 429)).toHaveLength(25)
      expect(db.getUserCalls).toBe(5) // the other 25 never cost a sign-in call
    })

    it('a signed-in user gets only their own rows, and another user\'s id is a plain 404', async () => {
      await consume(await ask(POST, { query: q('alice-q'), headers: bearer('alice') }))
      await consume(await ask(POST, { query: q('bob-q'), headers: bearer('bob') }))
      const alice = await (await history(get('/api/history', bearer('alice')))).json()
      expect(alice).toHaveLength(1)
      expect(alice[0].userId).toBe('alice')
      const bobId = db.saved.find((r) => r.userId === 'bob')!.id
      const stolen = await history(get(`/api/history?id=${bobId}`, bearer('alice')))
      expect(stolen.status).toBe(404)
      expect(await readJson(stolen)).toEqual({ error: 'Not found' }) // not "forbidden": nothing reveals the row exists
      const own = await history(get(`/api/history?id=${bobId}`, bearer('bob')))
      expect(own.status).toBe(200)
    })

    it('a malformed id is refused before any lookup', async () => {
      const calls = db.getUserCalls
      const res = await history(get('/api/history?id=1%27%20or%20%271%27=%271', bearer('alice')))
      expect(res.status).toBe(400)
      expect(db.getUserCalls).toBe(calls + 1)
    })

    it('responses are never cached and never echo the token', async () => {
      const res = await history(get('/api/history', bearer('alice')))
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.text()).not.toContain('tok-alice')
    })

    it('if the sign-in service is down the answer is a generic 503, not an error dump', async () => {
      db.authDown = true
      const res = await history(get('/api/history', bearer('alice')))
      expect(res.status).toBe(503)
      expect(await readJson(res)).toEqual({ error: 'Sign-in service unavailable' })
    })
  })

  describe('capacity endpoint', () => {
    it('shows only non-sensitive facts and never changes a counter', async () => {
      process.env.GLOBAL_DAILY_QUERY_CAP = '10'
      const res = await capacity(get('/api/capacity'))
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.json()).toMatchObject({ enabled: true, dailyCap: 10, usedToday: 0, remainingToday: 10, paused: false })
      for (let i = 0; i < 5; i++) await capacity(get('/api/capacity'))
      expect((await (await capacity(get('/api/capacity'))).json()).usedToday).toBe(0)
    })
    it('is rate limited per address', async () => {
      process.env.RATE_LIMIT_CAPACITY = '3'
      const ip = freshIp()
      const codes = []
      for (let i = 0; i < 6; i++) codes.push((await capacity(get('/api/capacity', { 'x-forwarded-for': ip }))).status)
      expect(codes).toEqual([200, 200, 200, 429, 429, 429])
    })
  })

  describe('the synthetic health stream (no models, no quota)', () => {
    it('sends the first tick at once, then spread-out ticks, then done', async () => {
      const res = await healthStream(get('/api/health/stream?seconds=1&intervalMs=100'))
      expect(res.headers.get('content-type')).toBe('text/event-stream')
      expect(res.headers.get('x-accel-buffering')).toBe('no')
      const reader = res.body!.getReader()
      const t0 = performance.now()
      const times: number[] = []
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        times.push(performance.now() - t0)
        text += new TextDecoder().decode(value)
      }
      expect(times[0]).toBeLessThan(80)
      expect(times.at(-1)! - times[0]).toBeGreaterThan(700) // spread over the second, not all at the end
      expect((text.match(/"type":"tick"/g) ?? []).length).toBeGreaterThanOrEqual(8)
      expect(text).toContain('"type":"done"')
      expect(totalModelCalls()).toBe(0)
    })

    it.each([['seconds=999&intervalMs=1', 'clamped'], ['seconds=abc&intervalMs=xyz', 'defaults']])('keeps wild parameters in range (%s)', async (qs) => {
      const res = await healthStream(get(`/api/health/stream?${qs}`))
      expect(res.status).toBe(200)
      await res.body!.cancel()
    })

    it('obeys the open-stream cap like a real answer', async () => {
      process.env.MAX_STREAMS_PER_IP = '1'
      const ip = freshIp()
      const first = await healthStream(get('/api/health/stream?seconds=5', { 'x-forwarded-for': ip }))
      const second = await healthStream(get('/api/health/stream?seconds=5', { 'x-forwarded-for': ip }))
      expect([first.status, second.status]).toEqual([200, 429])
      await first.body!.cancel()
    })

    it('a graceful shutdown ends it with a notice and a normal done, never a dead connection', async () => {
      const res = await healthStream(get('/api/health/stream?seconds=30&intervalMs=100'))
      const reader = res.body!.getReader()
      await reader.read()
      startDrain({ graceMs: 50, exit: vi.fn(), pollMs: 10, hardLimitMs: 1000 })
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += new TextDecoder().decode(value)
      }
      expect(text).toContain('"type":"notice"')
      expect(text).toMatch(/"type":"done","cut":true/)
    })

    it('refuses new streams while the server is shutting down', async () => {
      startDrain({ graceMs: 5000, exit: vi.fn(), pollMs: 10 })
      const res = await healthStream(get('/api/health/stream'))
      expect(res.status).toBe(503)
    })

    it('frees its slot and the in-flight gauge when the client leaves', async () => {
      process.env.MAX_STREAMS_PER_IP = '1'
      const ip = freshIp()
      const res = await healthStream(get('/api/health/stream?seconds=30', { 'x-forwarded-for': ip }))
      await res.body!.cancel()
      await sleep(30)
      expect(metrics.value('lumen_inflight_streams')).toBe(0)
      expect((await healthStream(get('/api/health/stream?seconds=1', { 'x-forwarded-for': ip }))).status).toBe(200)
    })
  })

  describe('what is logged', () => {
    it('no request log line contains the question, a token or an address', async () => {
      const query = 'my private question about ' + randomUUID()
      await consume(await ask(POST, { query, headers: bearer('alice'), ip: '203.0.113.99' }))
      const all = loggedEvents().map((e) => JSON.stringify(e)).join('\n')
      expect(all).not.toContain('my private question')
      expect(all).not.toContain('tok-alice')
      expect(all).not.toContain('203.0.113.99')
    })
  })
})

// keep the helper import used even if a test above is skipped
void ALL_MODELS
