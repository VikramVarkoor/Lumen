import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { SseParser } from '@/lib/stream'
import { buildCacheKey } from '@/lib/cache'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { describeRedis, newClient, clearLumenKeys, lumenKeys, waitFor, TEST_REDIS_URL } from '../helpers/redis'
import { ask, consume, readJson, loggedEvents, redisLogs, ALL_MODELS, freshIp } from '../helpers/route'
import { db, resetFakeSupabase } from '../helpers/fakeSupabase'
import type { QueryState } from '@/lib/stream'
import { awaitSafeWindow } from '../helpers/window'

// The real route, the real Redis, and the mock upstream (so no Groq): this is the behaviour the
// benchmarks will measure. Supabase is replaced so we can prove mock mode never touches it.
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const q = (tag: string) => `${tag} ${randomUUID()}`
const cacheKeys = () => lumenKeys('lumen:cache:*')
const cached = (n = 1) => waitFor(async () => (await cacheKeys()).length >= n)

// What the user would see, minus timing.
const view = (s: QueryState) => ({
  models: Object.fromEntries(Object.entries(s.modelStates).map(([k, v]) => [k, { content: v.content, isStreaming: v.isStreaming, error: v.error }])),
  synthesis: s.synthesis,
  agreement: s.agreementScore,
  verdict: s.verdict,
  isLoading: s.isLoading,
  isSynthesizing: s.isSynthesizing,
})

describeRedis('the query route in mock mode, on a real Redis', () => {
  beforeEach(async () => {
    process.env.MOCK_UPSTREAM = '1'
    process.env.MOCK_DELAY_MS = '10'
    process.env.TRUSTED_PROXY_HOPS = '1'
    process.env.REDIS_URL = TEST_REDIS_URL
    await resetRedis()
    await clearLumenKeys()
    resetMemoryLimiter()
    resetFakeSupabase()
    await awaitSafeWindow()
  })
  afterAll(() => resetRedis())

  describe('cache: MISS, HIT, BYPASS', () => {
    it('serves the second identical question from cache, and the frontend sees exactly the same result', async () => {
      const query = q('miss-hit')
      const r1 = await ask(POST, { query, headers: { 'x-mock-user': 'alice' } })
      expect(r1.status).toBe(200)
      expect(r1.headers.get('x-cache')).toBe('MISS')
      const first = await consume(r1)
      expect(await cached()).toBe(true)

      const r2 = await ask(POST, { query, headers: { 'x-mock-user': 'bob' } })
      expect(r2.headers.get('x-cache')).toBe('HIT')
      const second = await consume(r2)

      expect(view(second.state)).toEqual(view(first.state))
      expect(second.events.at(-1)?.type).toBe('done')
      for (const m of ALL_MODELS) expect(second.state.modelStates[m].content.length).toBeGreaterThan(10)
    })

    it('replays the same frames however the bytes are cut (the browser parser, random split points)', async () => {
      const query = q('contract')
      await consume(await ask(POST, { query }))
      await cached()
      const hit = await consume(await ask(POST, { query }))
      let seed = 42
      const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
      for (let run = 0; run < 25; run++) {
        const parser = new SseParser()
        const out = []
        for (let i = 0; i < hit.raw.length; ) {
          const n = 1 + Math.floor(rnd() * 40)
          out.push(...parser.push(hit.raw.slice(i, i + n)))
          i += n
        }
        expect(out).toEqual(hit.events)
      }
    })

    it('a question that differs only by the models asked is a separate cache entry', async () => {
      const query = q('models')
      await consume(await ask(POST, { query, models: [ALL_MODELS[0]] }), [ALL_MODELS[0]])
      await cached()
      const other = await ask(POST, { query, models: [ALL_MODELS[0], ALL_MODELS[1]] })
      expect(other.headers.get('x-cache')).toBe('MISS')
      await consume(other, [ALL_MODELS[0], ALL_MODELS[1]])
    })

    it('"Cache-Control: no-cache" gives BYPASS, skips the read, and refreshes the stored entry', async () => {
      const query = q('bypass')
      await consume(await ask(POST, { query }))
      await cached()
      const key = (await cacheKeys())[0]
      const r = newClient()
      await r.pexpire(key, 3000) // pretend the entry is nearly expired
      const bypass = await ask(POST, { query, headers: { 'cache-control': 'no-cache' } })
      expect(bypass.headers.get('x-cache')).toBe('BYPASS')
      await consume(bypass)
      expect(await waitFor(async () => (await r.pttl(key)) > 10_000)).toBe(true) // TTL restarted at the full hour
      r.disconnect()
    })
  })

  describe('response headers', () => {
    it('a streamed answer carries the cache, rate-limit and request-id headers', async () => {
      const res = await ask(POST, { query: q('headers'), headers: { 'x-mock-user': 'alice' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/event-stream')
      expect(res.headers.get('cache-control')).toContain('no-cache')
      expect(res.headers.get('x-cache')).toBe('MISS')
      expect(res.headers.get('ratelimit-limit')).toBe('20') // per-user default
      expect(res.headers.get('ratelimit-remaining')).toBe('19')
      const reset = Number(res.headers.get('ratelimit-reset'))
      expect(Number.isInteger(reset)).toBe(true)
      expect(reset).toBeGreaterThanOrEqual(1)
      expect(reset).toBeLessThanOrEqual(60)
      expect(res.headers.get('x-ratelimit-mode')).toBe('redis')
      expect(res.headers.get('x-request-id')).toMatch(UUID)
      expect(res.headers.get('retry-after')).toBeNull() // only sent on a 429
      await consume(res)
    })

    it('remaining counts down by one per request, whether it was a MISS, a HIT or a BYPASS', async () => {
      const query = q('countdown')
      const headers = { 'x-mock-user': 'alice' }
      const seen: string[] = []
      const variants: Record<string, string>[] = [{}, {}, { 'cache-control': 'no-cache' }]
      for (const extra of variants) {
        const res = await ask(POST, { query, headers: { ...headers, ...extra } })
        seen.push(`${res.headers.get('x-cache')}:${res.headers.get('ratelimit-remaining')}`)
        await consume(res)
        await cached()
      }
      expect(seen).toEqual(['MISS:19', 'HIT:18', 'BYPASS:17'])
    })

    it('an anonymous caller is limited by IP, with the lower anonymous limit', async () => {
      const res = await ask(POST, { query: q('anon') })
      expect(res.headers.get('ratelimit-limit')).toBe('10')
      expect(res.headers.get('ratelimit-remaining')).toBe('9')
      await consume(res)
    })

    it('a 429 carries Retry-After, the limit headers, the request id, and a JSON body that agrees', async () => {
      process.env.RATE_LIMIT_USER = '3'
      const headers = { 'x-mock-user': 'alice' }
      const ip = freshIp()
      for (let i = 0; i < 3; i++) await consume(await ask(POST, { query: q('fill'), ip, headers }))
      const res = await ask(POST, { query: q('over'), ip, headers })
      expect(res.status).toBe(429)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(res.headers.get('ratelimit-limit')).toBe('3')
      expect(res.headers.get('ratelimit-remaining')).toBe('0')
      expect(res.headers.get('ratelimit-reset')).toMatch(/^\d+$/)
      expect(res.headers.get('x-ratelimit-mode')).toBe('redis')
      expect(res.headers.get('x-request-id')).toMatch(UUID)
      expect(res.headers.get('x-cache')).toBeNull()
      const retry = Number(res.headers.get('retry-after'))
      expect(Number.isInteger(retry)).toBe(true)
      expect(retry).toBeGreaterThanOrEqual(1)
      expect(retry).toBeLessThanOrEqual(120)
      expect(await readJson(res)).toEqual({ error: 'Rate limit exceeded', retryAfterSec: retry })
    })
  })

  describe('rate limiting through the route', () => {
    it('BYPASS requests count against the limit like any other (no-cache is not a way around it)', async () => {
      process.env.RATE_LIMIT_USER = '3'
      const query = q('bypass-limit')
      const ip = freshIp()
      const headers = { 'x-mock-user': 'alice', 'cache-control': 'no-cache' }
      const remaining: (string | null)[] = []
      for (let i = 0; i < 3; i++) {
        const res = await ask(POST, { query, ip, headers })
        expect(res.status).toBe(200)
        expect(res.headers.get('x-cache')).toBe('BYPASS')
        remaining.push(res.headers.get('ratelimit-remaining'))
        await consume(res)
      }
      expect(remaining).toEqual(['2', '1', '0'])
      expect((await ask(POST, { query, ip, headers })).status).toBe(429)
    })

    it('a mix of MISS, HIT and BYPASS spends the same budget', async () => {
      process.env.RATE_LIMIT_USER = '3'
      const query = q('mixed')
      const ip = freshIp()
      const u = { 'x-mock-user': 'alice' }
      await consume(await ask(POST, { query, ip, headers: u }))
      await cached()
      await consume(await ask(POST, { query, ip, headers: u })) // HIT
      await consume(await ask(POST, { query, ip, headers: { ...u, 'cache-control': 'no-cache' } })) // BYPASS
      expect((await ask(POST, { query, ip, headers: u })).status).toBe(429)
    })

    it('tier 1: many users behind one IP hit the coarse per-IP limit (the 429 carries tier 1\'s limit)', async () => {
      process.env.RATE_LIMIT_IP_PRE = '3'
      const ip = freshIp()
      for (const user of ['u1', 'u2', 'u3']) {
        const res = await ask(POST, { query: q('pre'), ip, headers: { 'x-mock-user': user } })
        expect(res.status).toBe(200)
        await consume(res)
      }
      const res = await ask(POST, { query: q('pre'), ip, headers: { 'x-mock-user': 'u4' } })
      expect(res.status).toBe(429)
      expect(res.headers.get('ratelimit-limit')).toBe('3')
    })

    it('tier 2: each user has their own allowance, and one user running out does not affect another', async () => {
      process.env.RATE_LIMIT_USER = '2'
      const ip = freshIp()
      const alice = { 'x-mock-user': 'alice' }
      for (let i = 0; i < 2; i++) await consume(await ask(POST, { query: q('a'), ip, headers: alice }))
      const blocked = await ask(POST, { query: q('a'), ip, headers: alice })
      expect(blocked.status).toBe(429)
      expect(blocked.headers.get('ratelimit-limit')).toBe('2')
      const bob = await ask(POST, { query: q('b'), ip, headers: { 'x-mock-user': 'bob' } }) // same IP, different user
      expect(bob.status).toBe(200)
      await consume(bob)
    })

    it('every request spends tier 1 as well, even one rejected at tier 2', async () => {
      process.env.RATE_LIMIT_IP_PRE = '5'
      process.env.RATE_LIMIT_USER = '1'
      const ip = freshIp()
      const alice = { 'x-mock-user': 'alice' }
      await consume(await ask(POST, { query: q('x'), ip, headers: alice })) // allowed
      for (let i = 0; i < 4; i++) expect((await ask(POST, { query: q('x'), ip, headers: alice })).status).toBe(429) // tier 2 rejects
      // five requests from this IP so far: tier 1 is now empty, so a brand-new user is stopped there
      const bob = await ask(POST, { query: q('y'), ip, headers: { 'x-mock-user': 'bob' } })
      expect(bob.status).toBe(429)
      expect(bob.headers.get('ratelimit-limit')).toBe('5')
    })

    it('anonymous callers are limited per IP, and two different IPs do not share an allowance', async () => {
      process.env.RATE_LIMIT_IP = '2'
      const a = freshIp()
      const modes: (string | null)[] = []
      for (let i = 0; i < 2; i++) {
        const res = await ask(POST, { query: q('anon'), ip: a })
        modes.push(res.headers.get('x-ratelimit-mode'))
        await consume(res)
      }
      const third = await ask(POST, { query: q('anon'), ip: a })
      modes.push(third.headers.get('x-ratelimit-mode'))
      expect(third.status, `limiter modes seen: ${JSON.stringify(modes)}; redis logs: ${JSON.stringify(redisLogs())}`).toBe(429)
      const b = await ask(POST, { query: q('anon'), ip: freshIp() })
      expect(b.status).toBe(200)
      await consume(b)
    })
  })

  describe('mock mode is isolated from the real thing', () => {
    it('stores results only under the mock cache prefix, never as a real entry', async () => {
      await consume(await ask(POST, { query: q('isolation') }))
      await cached()
      const keys = await cacheKeys()
      expect(keys.length).toBeGreaterThan(0)
      expect(keys.every((k) => k.startsWith('lumen:cache:mock:'))).toBe(true)
      expect(await lumenKeys('lumen:cache:[0-9a-f]*')).toEqual([]) // nothing under the real prefix
    })

    it('the same question in real mode maps to a different key, so a mock entry can never be read as real', async () => {
      const query = 'identical question'
      const mockKey = buildCacheKey(query, ALL_MODELS)
      delete process.env.MOCK_UPSTREAM
      const realKey = buildCacheKey(query, ALL_MODELS)
      expect(realKey).not.toBe(mockKey)
      expect(mockKey.startsWith('lumen:cache:mock:')).toBe(true)
      expect(realKey.startsWith('lumen:cache:mock:')).toBe(false)
    })

    it('never touches Supabase: no auth lookup, no history write, and X-Mock-User supplies the identity', async () => {
      process.env.RATE_LIMIT_USER = '7'
      process.env.RATE_LIMIT_IP = '3'
      const res = await ask(POST, { query: q('no-supabase'), headers: { authorization: 'Bearer tok-alice', 'x-mock-user': 'mock-bob' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('ratelimit-limit')).toBe('7') // the user limit, so X-Mock-User was used
      await consume(res)
      expect(db.getUserCalls).toBe(0)
      expect(db.saved).toHaveLength(0)
    })

    it('does not write history on a cache hit either', async () => {
      const query = q('no-history')
      await consume(await ask(POST, { query }))
      await cached()
      await consume(await ask(POST, { query }))
      expect(db.saved).toHaveLength(0)
    })
  })

  describe('structured logs', () => {
    it('writes one summary line per request with the observability fields, and no personal data', async () => {
      const query = q('log-test-query')
      const ip = '203.0.113.77'
      await consume(await ask(POST, { query, ip, headers: { 'x-mock-user': 'alice-secret-id' } }))
      const line = loggedEvents().find((e) => e.event === 'query')
      expect(line).toBeDefined()
      expect(line).toMatchObject({ cache: 'MISS', keyKind: 'user', limiterMode: 'redis', mock: true, models: 3 })
      expect(String(line!.requestId)).toMatch(UUID)
      expect(String(line!.keyHash)).toMatch(/^[0-9a-f]{12}$/)
      expect(typeof line!.totalMs).toBe('number')
      expect(typeof line!.ttfbMs).toBe('number')
      expect(typeof line!.remaining).toBe('number')

      const everything = JSON.stringify(loggedEvents())
      expect(everything).not.toContain(query)
      expect(everything).not.toContain('alice-secret-id')
      expect(everything).not.toContain(ip)
    })

    it('logs rejections with a reason and no body details', async () => {
      process.env.RATE_LIMIT_USER = '1'
      const ip = freshIp()
      const h = { 'x-mock-user': 'alice' }
      await consume(await ask(POST, { query: q('l'), ip, headers: h }))
      await ask(POST, { query: q('l'), ip, headers: h })
      const rej = loggedEvents().find((e) => e.event === 'query_rejected')
      expect(rej).toMatchObject({ status: 429, reason: 'user_limit', limiterMode: 'redis' })
    })
  })
})
