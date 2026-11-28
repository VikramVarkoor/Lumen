import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { metrics } from '@/lib/metrics'
import { flightKeys } from '@/lib/singleflight'
import * as cache from '@/lib/cache'
import { buildCacheKey } from '@/lib/cache'
import { resetDrain, startDrain } from '@/lib/drain'
import { describeRedis, newClient, clearLumenKeys, lumenKeys, waitFor, TEST_REDIS_URL } from '../helpers/redis'
import { ask, consume, loggedEvents, ALL_MODELS } from '../helpers/route'
import { ai, resetFakeAi, totalModelCalls } from '../helpers/fakeAi'
import { resetFakeSupabase } from '../helpers/fakeSupabase'
import { awaitSafeWindow } from '../helpers/window'

// Single-flight through the whole route, on a real Redis, with a controllable fake upstream so we can
// count exactly how many times "the models" were called and make the leader slow, fail or disappear.
vi.mock('@/lib/ai/anthropic', async () => (await import('../helpers/fakeAi')).anthropicMock)
vi.mock('@/lib/ai/openai', async () => (await import('../helpers/fakeAi')).openaiMock)
vi.mock('@/lib/ai/gemini', async () => (await import('../helpers/fakeAi')).geminiMock)
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const q = (tag: string) => `${tag} ${randomUUID()}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lockOf = (query: string) => flightKeys(buildCacheKey(query, ALL_MODELS)).lock
const skipOf = (query: string) => flightKeys(buildCacheKey(query, ALL_MODELS)).skip
const cacheKeys = () => lumenKeys('lumen:cache:*')
const flightOf = (requestId: string | null) => loggedEvents().find((e) => e.event === 'query' && e.requestId === requestId)?.flight

describeRedis('single-flight through the query route', () => {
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
    resetFakeAi()
    resetFakeSupabase()
    resetDrain()
    metrics.reset()
    await awaitSafeWindow()
  })

  describe('followers share the leader\'s work', () => {
    it('a leader and 3 followers: the models run ONCE, everyone gets the same complete answer', async () => {
      ai.delayMs = 40
      ai.chunkGapMs = 15
      const query = q('herd')
      const leader = await ask(POST, { query })
      const followers = await Promise.all([1, 2, 3].map(() => ask(POST, { query })))
      expect(leader.headers.get('x-cache')).toBe('MISS')
      expect(followers.map((f) => f.headers.get('x-cache'))).toEqual(['COALESCED', 'COALESCED', 'COALESCED'])

      const [a, ...rest] = await Promise.all([leader, ...followers].map((r) => consume(r)))
      expect(totalModelCalls()).toBe(3) // 3 models, once. Four independent runs would be 12.
      expect(ai.judge).toBe(1)
      expect(ai.verdict).toBe(1)
      for (const r of rest) {
        expect(r.state.synthesis).toBe(a.state.synthesis)
        expect(Object.values(r.state.modelStates).every((m) => m.content && !m.error)).toBe(true)
        expect(r.events.at(-1)?.type).toBe('done')
      }
      expect(await cacheKeys()).toHaveLength(1) // written once
      expect(metrics.value('lumen_cache_total', { result: 'stored' })).toBe(1)
      expect(await raw.exists(lockOf(query))).toBe(0) // lock given back
      expect(metrics.value('lumen_singleflight_total', { result: 'served' })).toBe(3)
      expect(metrics.value('lumen_singleflight_waiting')).toBe(0)
    })

    it('the log says who did what (leader / follower_served)', async () => {
      ai.delayMs = 40
      const query = q('log-roles')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      await Promise.all([consume(leader), consume(follower)])
      expect(flightOf(leader.headers.get('x-request-id'))).toBe('leader')
      expect(flightOf(follower.headers.get('x-request-id'))).toBe('follower_served')
    })

    it('a follower gets a keep-alive comment at once (so the connection is not silent), and the page ignores it', async () => {
      ai.delayMs = 150
      const query = q('keepalive')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      const [, f] = await Promise.all([consume(leader), consume(follower)])
      expect(f.raw.startsWith(': keepalive\n\n')).toBe(true)
      expect(f.state.synthesis).toContain('Combined answer') // the comment did not break parsing
    })

    it('the leader frees the lock only AFTER its answer is stored, even when storing is slow (or waiters would redo the work)', async () => {
      const real = cache.setCached
      const spy = vi.spyOn(cache, 'setCached').mockImplementation(async (k, v) => {
        await sleep(400) // a slow Redis write
        return real(k, v)
      })
      ai.delayMs = 30
      const query = q('slow-store')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      let l, f
      try {
        ;[l, f] = await Promise.all([consume(leader), consume(follower)])
      } finally {
        spy.mockRestore()
      }
      expect(f.state.synthesis).toBe(l.state.synthesis)
      expect(totalModelCalls()).toBe(3) // the follower was served, it did not take over and run the models again
      expect(metrics.value('lumen_singleflight_total', { result: 'takeover' })).toBe(0)
      expect(await cacheKeys()).toHaveLength(1)
    })

    it('different queries do not wait for each other', async () => {
      ai.delayMs = 40
      const [a, b] = await Promise.all([ask(POST, { query: q('one') }), ask(POST, { query: q('two') })])
      expect([a.headers.get('x-cache'), b.headers.get('x-cache')]).toEqual(['MISS', 'MISS'])
      await Promise.all([consume(a), consume(b)])
      expect(totalModelCalls()).toBe(6)
    })

    it('a request that arrives AFTER the answer is cached is a plain HIT, not a follower', async () => {
      const query = q('after')
      await consume(await ask(POST, { query }))
      const r = await ask(POST, { query })
      expect(r.headers.get('x-cache')).toBe('HIT')
      await consume(r)
      expect(totalModelCalls()).toBe(3)
    })

    it('BYPASS neither waits nor takes the lock', async () => {
      ai.delayMs = 40
      ai.chunkGapMs = 15
      const query = q('bypass')
      const leader = await ask(POST, { query })
      const holder = await raw.get(lockOf(query))
      const bypass = await ask(POST, { query, headers: { 'cache-control': 'no-cache' } })
      expect(bypass.headers.get('x-cache')).toBe('BYPASS')
      expect(await raw.get(lockOf(query))).toBe(holder) // the leader still holds it
      await Promise.all([consume(leader), consume(bypass)])
      expect(totalModelCalls()).toBe(6) // it ran its own
      expect(metrics.value('lumen_singleflight_total', { result: 'follower' })).toBe(0)
    })
  })

  describe('the leader disappears (closes the tab)', () => {
    it('the lock is released at once, exactly ONE of 3 waiters takes over, all 3 are answered, and the work is done twice in total, not four times', async () => {
      ai.delayMs = 20
      ai.chunkGapMs = 60 // the leader is mid-answer for ~half a second
      const query = q('leader-leaves')
      const leaderAbort = new AbortController()
      const leader = await ask(POST, { query, signal: leaderAbort.signal })
      expect(await raw.exists(lockOf(query))).toBe(1)

      const followerRes = await Promise.all([1, 2, 3].map(() => ask(POST, { query })))
      expect(followerRes.map((f) => f.headers.get('x-cache'))).toEqual(['COALESCED', 'COALESCED', 'COALESCED'])
      const done = Promise.all(followerRes.map((r) => consume(r)))
      void leader.body!.getReader().read()
      await sleep(150)
      expect(totalModelCalls()).toBe(3) // only the leader has called anything so far

      const t = Date.now()
      leaderAbort.abort() // the leader's browser goes away

      // The lock is not left to expire: it is given back (and, within a poll, taken by one waiter).
      let releasedAfter = -1
      while (Date.now() - t < 3000) {
        if (await raw.exists(lockOf(query)) === 0) {
          releasedAfter = Date.now() - t
          break
        }
        await sleep(2)
        // A waiter may re-take it instantly, which also counts as "was released".
        if (metrics.value('lumen_singleflight_total', { result: 'takeover' }) > 0) {
          releasedAfter = Date.now() - t
          break
        }
      }
      expect(releasedAfter).toBeGreaterThanOrEqual(0)
      expect(releasedAfter).toBeLessThan(500) // a lease is 20 s; this is the point of releasing on disconnect

      const results = await done
      for (const r of results) {
        expect(r.events.at(-1)?.type).toBe('done')
        expect(r.state.synthesis).toContain('Combined answer')
        expect(Object.values(r.state.modelStates).every((m) => m.content && !m.error)).toBe(true)
      }
      expect(metrics.value('lumen_singleflight_total', { result: 'takeover' })).toBe(1) // exactly one
      expect(metrics.value('lumen_singleflight_total', { result: 'served' })).toBe(2) // the other two were served from its answer
      expect(ai.aborted).toBe(3) // the dead leader's three model calls were cancelled
      expect(totalModelCalls()).toBe(6) // 3 abandoned + 3 by the new leader (independent runs would be 12)
      expect(ai.judge).toBe(1)
      expect(ai.verdict).toBe(1)
      expect(await cacheKeys()).toHaveLength(1)
      expect(metrics.value('lumen_cache_total', { result: 'stored' })).toBe(1)
      expect(await raw.exists(lockOf(query))).toBe(0)
      expect(metrics.value('lumen_singleflight_waiting')).toBe(0)
      expect(metrics.value('lumen_client_disconnects_total')).toBe(1)
    })

    it('a follower that closes its own tab does not disturb the leader or the others', async () => {
      ai.delayMs = 40
      ai.chunkGapMs = 20
      const query = q('follower-leaves')
      const leader = await ask(POST, { query })
      const leaving = new AbortController()
      const f1 = await ask(POST, { query, signal: leaving.signal })
      const f2 = await ask(POST, { query })
      const done = Promise.all([consume(leader), consume(f2)])
      void f1.body!.getReader().read()
      await sleep(60)
      leaving.abort()
      const [a, b] = await done
      expect(a.events.at(-1)?.type).toBe('done')
      expect(b.state.synthesis).toBe(a.state.synthesis)
      expect(totalModelCalls()).toBe(3)
      expect(await waitFor(() => metrics.value('lumen_singleflight_waiting') === 0)).toBe(true)
      expect(await raw.exists(lockOf(query))).toBe(0)
    })
  })

  describe('a waiter never waits forever', () => {
    it('after SINGLEFLIGHT_WAIT_MS it runs its own request and still answers, while the leader carries on', async () => {
      process.env.SINGLEFLIGHT_WAIT_MS = '250'
      ai.delayMs = 20
      ai.chunkGapMs = 90 // the leader needs well over a second
      const query = q('too-slow')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      expect(follower.headers.get('x-cache')).toBe('COALESCED')
      const t = Date.now()
      const [l, f] = await Promise.all([consume(leader), consume(follower)])
      expect(f.state.synthesis).toContain('Combined answer')
      expect(l.state.synthesis).toContain('Combined answer')
      expect(totalModelCalls()).toBe(6) // it ran its own after giving up on waiting
      expect(metrics.value('lumen_singleflight_total', { result: 'timeout' })).toBe(1)
      expect(flightOf(follower.headers.get('x-request-id'))).toBe('follower_independent_timeout')
      expect(Date.now() - t).toBeGreaterThan(900) // sanity: the leader really was slow
      expect(await raw.exists(lockOf(query))).toBe(0) // the leader released at the end; the follower held nothing
    })
  })

  describe('a leader that crashed (never released, no heartbeat)', () => {
    it('is replaced once its lease runs out, and the request is still answered', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '400'
      const query = q('crashed')
      await raw.set(lockOf(query), 'process-that-died', 'PX', 400, 'NX')
      const t = Date.now()
      const res = await ask(POST, { query })
      expect(res.headers.get('x-cache')).toBe('COALESCED')
      const out = await consume(res)
      const took = Date.now() - t
      expect(out.state.synthesis).toContain('Combined answer')
      expect(took).toBeGreaterThanOrEqual(300) // it really waited out the lease
      expect(took).toBeLessThan(2000)
      expect(metrics.value('lumen_singleflight_total', { result: 'takeover' })).toBe(1)
      expect(totalModelCalls()).toBe(3)
      expect(flightOf(res.headers.get('x-request-id'))).toBe('follower_takeover')
      expect(await raw.exists(lockOf(query))).toBe(0)
    })
  })

  describe('a slow leader is not mistaken for a dead one', () => {
    it('the heartbeat keeps the lock for several lease periods, so nobody takes over', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '300'
      process.env.SINGLEFLIGHT_HEARTBEAT_MS = '80'
      ai.delayMs = 20
      ai.chunkGapMs = 100 // ~1 s of streaming = more than 3 leases
      const query = q('slow-leader')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      const t = Date.now()
      const [l, f] = await Promise.all([consume(leader), consume(follower)])
      expect(Date.now() - t).toBeGreaterThan(900)
      expect(metrics.value('lumen_singleflight_total', { result: 'takeover' })).toBe(0)
      expect(metrics.value('lumen_singleflight_total', { result: 'lock_lost' })).toBe(0)
      expect(totalModelCalls()).toBe(3) // never duplicated
      expect(f.state.synthesis).toBe(l.state.synthesis)
    })
  })

  describe('a leader with nothing worth caching', () => {
    it('followers run in PARALLEL (not one after another) and each still gets an answer', async () => {
      ai.failJudge = true // the synthesis fails, so the result is degraded and never cached
      ai.delayMs = 30
      ai.chunkGapMs = 25
      const query = q('degraded')
      const leader = await ask(POST, { query })
      const followers = await Promise.all([1, 2, 3].map(() => ask(POST, { query })))
      const results = await Promise.all([leader, ...followers].map((r) => consume(r)))
      for (const r of results) {
        expect(Object.values(r.state.modelStates).every((m) => m.content)).toBe(true)
        expect(r.state.notice).toMatch(/unavailable/i)
        expect(r.events.at(-1)?.type).toBe('done')
      }
      expect(totalModelCalls()).toBe(12) // four independent runs: nothing was cached to share
      // If they had taken turns, at most one run (3 model calls) would ever be live at once.
      expect(ai.peak).toBeGreaterThanOrEqual(6)
      expect(metrics.value('lumen_singleflight_total', { result: 'uncacheable' })).toBe(3)
      expect(await cacheKeys()).toHaveLength(0)
      expect(await raw.exists(lockOf(query))).toBe(0)
    })

    it('a leader whose models ALL failed also frees the lock and tells followers to run alone', async () => {
      for (const m of ALL_MODELS) ai.fail.add(m)
      ai.delayMs = 30
      const query = q('all-fail')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      const [l, f] = await Promise.all([consume(leader), consume(follower)])
      expect(l.state.notice).toMatch(/No model returned an answer/)
      expect(f.state.notice).toMatch(/No model returned an answer/) // it ran (and failed) on its own
      expect(totalModelCalls()).toBe(6)
      expect(await raw.exists(lockOf(query))).toBe(0)
      expect(await raw.exists(skipOf(query))).toBe(1) // the marker that sent the follower off alone
    })
  })

  describe('when single-flight cannot work', () => {
    it('with Redis unreachable, identical concurrent requests simply run independently (no waiting, no hang)', async () => {
      process.env.REDIS_URL = 'redis://127.0.0.1:1'
      await resetRedis()
      ai.delayMs = 40
      const query = q('no-redis')
      const t = Date.now()
      const [a, b] = await Promise.all([ask(POST, { query }), ask(POST, { query })])
      expect([a.headers.get('x-cache'), b.headers.get('x-cache')]).toEqual(['MISS', 'MISS'])
      await Promise.all([consume(a), consume(b)])
      expect(totalModelCalls()).toBe(6)
      expect(Date.now() - t).toBeLessThan(5000)
    })

    it('SINGLEFLIGHT=0 turns it off: identical concurrent requests both call the models', async () => {
      process.env.SINGLEFLIGHT = '0'
      ai.delayMs = 40
      const query = q('off')
      const [a, b] = await Promise.all([ask(POST, { query }), ask(POST, { query })])
      expect([a.headers.get('x-cache'), b.headers.get('x-cache')]).toEqual(['MISS', 'MISS'])
      await Promise.all([consume(a), consume(b)])
      expect(totalModelCalls()).toBe(6)
      expect(await lumenKeys('lumen:flight:*')).toEqual([])
    })
  })

  describe('shutdown while requests are waiting', () => {
    it('a leader and its follower are both ended cleanly, nothing is cached, and the lock is freed', async () => {
      ai.delayMs = 20
      ai.chunkGapMs = 100 // long enough to still be running when the grace period ends
      const query = q('drain-both')
      const leader = await ask(POST, { query })
      const follower = await ask(POST, { query })
      const done = Promise.all([consume(leader), consume(follower)])
      await sleep(80)
      const exit = vi.fn()
      startDrain({ graceMs: 100, exit, pollMs: 10, hardLimitMs: 2000 })
      const [l, f] = await done
      for (const r of [l, f]) {
        expect(r.events.at(-2)?.type).toBe('notice')
        expect(r.events.at(-1)?.type).toBe('done') // a proper end, not a dead connection
        expect(r.events.some((e) => e.type === 'error')).toBe(false)
      }
      expect(await waitFor(() => exit.mock.calls.length === 1)).toBe(true)
      expect(exit).toHaveBeenCalledWith(0)
      expect(await cacheKeys()).toHaveLength(0)
      expect(await raw.exists(lockOf(query))).toBe(0)
      expect(metrics.value('lumen_client_disconnects_total')).toBe(0) // shutdown is not a client leaving
    })
  })
})
