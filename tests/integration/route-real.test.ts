import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { buildCacheKey } from '@/lib/cache'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { describeRedis, newClient, clearLumenKeys, lumenKeys, waitFor, TEST_REDIS_URL } from '../helpers/redis'
import { ask, consume, ALL_MODELS, freshIp } from '../helpers/route'
import { ai, resetFakeAi, totalModelCalls } from '../helpers/fakeAi'
import { db, resetFakeSupabase } from '../helpers/fakeSupabase'
import { awaitSafeWindow } from '../helpers/window'

// The REAL code path (mock mode off): auth, history writes, cache rules. The three model streamers,
// the two judges and Supabase are replaced by controllable fakes, so there are no keys and no network
// beyond Redis, and we can count exactly how many times "upstream" was called.
vi.mock('@/lib/ai/anthropic', async () => (await import('../helpers/fakeAi')).anthropicMock)
vi.mock('@/lib/ai/openai', async () => (await import('../helpers/fakeAi')).openaiMock)
vi.mock('@/lib/ai/gemini', async () => (await import('../helpers/fakeAi')).geminiMock)
vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const q = (tag: string) => `${tag} ${randomUUID()}`
const cacheKeys = () => lumenKeys('lumen:cache:*')
const bearer = (user: 'alice' | 'bob') => ({ authorization: `Bearer tok-${user}` })

describeRedis('the query route on its real code path (fake upstream), on a real Redis', () => {
  beforeEach(async () => {
    delete process.env.MOCK_UPSTREAM
    process.env.TRUSTED_PROXY_HOPS = '1'
    process.env.REDIS_URL = TEST_REDIS_URL
    await resetRedis()
    await clearLumenKeys()
    resetMemoryLimiter()
    resetFakeAi()
    resetFakeSupabase()
    await awaitSafeWindow()
  })
  afterAll(() => resetRedis())

  describe('who is calling', () => {
    it('a valid token puts the caller in their own per-user bucket and saves the history row as them, with THEIR token', async () => {
      process.env.RATE_LIMIT_USER = '7'
      process.env.RATE_LIMIT_IP = '3'
      const res = await ask(POST, { query: q('auth'), headers: bearer('alice') })
      expect(res.headers.get('ratelimit-limit')).toBe('7')
      await consume(res)
      expect(db.saved).toHaveLength(1)
      expect(db.saved[0].userId).toBe('alice')
      expect(db.saved[0].token).toBe('tok-alice') // the database call carries the caller's own token, never an admin key
    })

    it('no token means anonymous: the per-IP limit, and nothing is stored (nobody could read it back, and strangers must not fill the database)', async () => {
      process.env.RATE_LIMIT_USER = '7'
      process.env.RATE_LIMIT_IP = '3'
      const res = await ask(POST, { query: q('anon') })
      expect(res.headers.get('ratelimit-limit')).toBe('3')
      const out = await consume(res)
      expect(out.events.at(-1)?.type).toBe('done')
      expect(db.saved).toHaveLength(0)
    })

    it('an invalid token is treated as anonymous (not a 401, not a 500)', async () => {
      process.env.RATE_LIMIT_IP = '3'
      const res = await ask(POST, { query: q('bad-token'), headers: { authorization: 'Bearer garbage' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('ratelimit-limit')).toBe('3')
      await consume(res)
      expect(db.saved).toHaveLength(0)
    })

    it('if the auth service is down the request still works, as anonymous', async () => {
      process.env.RATE_LIMIT_IP = '3'
      db.authDown = true
      const res = await ask(POST, { query: q('auth-down'), headers: bearer('alice') })
      expect(res.status).toBe(200)
      expect(res.headers.get('ratelimit-limit')).toBe('3')
      await consume(res)
      expect(db.getUserCalls).toBe(1)
    })

    it('the X-Mock-User shortcut does nothing when mock mode is off (it cannot be used to pick an identity)', async () => {
      process.env.RATE_LIMIT_IP = '2'
      const ip = freshIp()
      for (const user of ['a', 'b']) await consume(await ask(POST, { query: q('spoof'), ip, headers: { 'x-mock-user': user } }))
      const third = await ask(POST, { query: q('spoof'), ip, headers: { 'x-mock-user': 'c' } })
      expect(third.status).toBe(429) // all three were the same anonymous IP
      expect(third.headers.get('ratelimit-limit')).toBe('2')
    })
  })

  describe('the IP pre-limit protects the auth call', () => {
    it('is applied BEFORE Supabase: a flood of fake tokens cannot cause more auth lookups than the pre-limit allows', async () => {
      process.env.RATE_LIMIT_IP_PRE = '3'
      const ip = freshIp()
      const statuses: number[] = []
      for (let i = 0; i < 8; i++) statuses.push((await ask(POST, { query: q('flood'), ip, headers: { authorization: `Bearer fake-${i}` } })).status)
      expect(statuses.filter((s) => s === 429).length).toBe(5)
      expect(db.getUserCalls).toBe(3) // not 8
    })

    it('real users behind that IP are stopped the same way', async () => {
      process.env.RATE_LIMIT_IP_PRE = '2'
      const ip = freshIp()
      await consume(await ask(POST, { query: q('p'), ip, headers: bearer('alice') }))
      await consume(await ask(POST, { query: q('p'), ip, headers: bearer('bob') }))
      const third = await ask(POST, { query: q('p'), ip, headers: bearer('alice') })
      expect(third.status).toBe(429)
      expect(db.getUserCalls).toBe(2)
    })
  })

  describe('client IP trust', () => {
    it('with no trusted proxy configured, everyone shares one "unknown" bucket whatever X-Forwarded-For says', async () => {
      process.env.TRUSTED_PROXY_HOPS = '0'
      process.env.RATE_LIMIT_IP = '2'
      for (let i = 0; i < 2; i++) await consume(await ask(POST, { query: q('u'), ip: freshIp() }))
      expect((await ask(POST, { query: q('u'), ip: freshIp() })).status).toBe(429)
    })

    it('behind one proxy, a fake address on the left of X-Forwarded-For does not buy a fresh allowance', async () => {
      process.env.RATE_LIMIT_IP = '2'
      const real = freshIp()
      for (const fake of ['6.6.6.1', '6.6.6.2']) await consume(await ask(POST, { query: q('s'), ip: `${fake}, ${real}` }))
      const third = await ask(POST, { query: q('s'), ip: `6.6.6.3, ${real}` })
      expect(third.status).toBe(429)
    })
  })

  describe('what the cache stores', () => {
    it('a healthy run is cached, and a repeat is served with ZERO upstream calls', async () => {
      const query = q('healthy')
      await consume(await ask(POST, { query }))
      expect(await waitFor(async () => (await cacheKeys()).length === 1)).toBe(true)
      const callsAfterFirst = { ...ai.calls }
      expect(Object.values(callsAfterFirst)).toEqual([1, 1, 1])
      expect([ai.judge, ai.verdict]).toEqual([1, 1])

      const hit = await ask(POST, { query })
      expect(hit.headers.get('x-cache')).toBe('HIT')
      await consume(hit)
      expect(ai.calls).toEqual(callsAfterFirst)
      expect([ai.judge, ai.verdict]).toEqual([1, 1])
    })

    it('a run where one model failed is NOT cached: the next request asks everyone again', async () => {
      const query = q('one-fails')
      ai.fail.add('gpt-4o')
      const first = await consume(await ask(POST, { query }))
      expect(first.state.modelStates['gpt-4o'].error).toContain('upstream down')
      expect(first.state.modelStates['claude-sonnet-4-20250514'].error).toBeUndefined()
      await new Promise((r) => setTimeout(r, 300))
      expect(await cacheKeys()).toEqual([])

      ai.fail.clear()
      const second = await ask(POST, { query })
      expect(second.headers.get('x-cache')).toBe('MISS')
      await consume(second)
      expect(ai.calls['claude-sonnet-4-20250514']).toBe(2) // asked again
    })

    it('a run where every model failed is not cached either', async () => {
      for (const m of ALL_MODELS) ai.fail.add(m)
      await consume(await ask(POST, { query: q('all-fail') }))
      await new Promise((r) => setTimeout(r, 300))
      expect(await cacheKeys()).toEqual([])
    })

    it('a fallback verdict ("could not determine") is NOT cached', async () => {
      ai.verdictFallback = true
      await consume(await ask(POST, { query: q('verdict-fallback') }))
      await new Promise((r) => setTimeout(r, 300))
      expect(await cacheKeys()).toEqual([])
    })

    it('an empty synthesis is NOT cached', async () => {
      ai.emptySynthesis = true
      await consume(await ask(POST, { query: q('empty-synthesis') }))
      await new Promise((r) => setTimeout(r, 300))
      expect(await cacheKeys()).toEqual([])
    })

    it('a single-model run that succeeds IS cached', async () => {
      const query = q('single')
      await consume(await ask(POST, { query, models: [ALL_MODELS[1]] }), [ALL_MODELS[1]])
      expect(await waitFor(async () => (await cacheKeys()).length === 1)).toBe(true)
    })

    it('BYPASS really asks upstream again, and refreshes the single stored entry', async () => {
      const query = q('bypass')
      await consume(await ask(POST, { query }))
      await waitFor(async () => (await cacheKeys()).length === 1)
      const before = totalModelCalls()
      const res = await ask(POST, { query, headers: { 'cache-control': 'no-cache' } })
      expect(res.headers.get('x-cache')).toBe('BYPASS')
      await consume(res)
      expect(totalModelCalls()).toBe(before + 3)
      expect(await cacheKeys()).toHaveLength(1)
    })
  })

  describe('cache safety: one user\'s data never reaches another', () => {
    it('stores no user id and no query id, and each requester gets their own history row on a hit', async () => {
      const query = q('privacy')
      const a = await consume(await ask(POST, { query, headers: bearer('alice') }))
      expect(await waitFor(async () => (await cacheKeys()).length === 1)).toBe(true)
      const hitRes = await ask(POST, { query, headers: bearer('bob') })
      expect(hitRes.headers.get('x-cache')).toBe('HIT')
      const b = await consume(hitRes)

      // history: one row each, attributed correctly, with different ids
      expect(db.saved.map((r) => r.userId)).toEqual(['alice', 'bob'])
      expect(a.events.at(-1)).toMatchObject({ type: 'done', queryId: db.saved[0].id })
      expect(b.events.at(-1)).toMatchObject({ type: 'done', queryId: db.saved[1].id })
      expect(db.saved[0].id).not.toBe(db.saved[1].id)

      // the stored value itself carries none of it
      const r = newClient()
      const raw = (await r.get((await cacheKeys())[0]))!
      r.disconnect()
      const parsed = JSON.parse(raw)
      expect(Object.keys(parsed).sort()).toEqual(['agreement', 'responses', 'synthesis', 'verdict'])
      expect(raw).not.toMatch(/userId|queryId|alice|bob/)
      expect(raw).not.toContain(db.saved[0].id)
      for (const resp of parsed.responses) expect(Object.keys(resp).sort()).toEqual(['content', 'durationMs', 'modelId'])
    })

    it('the history row written on a hit holds the same answer the first user got', async () => {
      const query = q('same-answer')
      await consume(await ask(POST, { query, headers: bearer('alice') }))
      await waitFor(async () => (await cacheKeys()).length === 1)
      await consume(await ask(POST, { query, headers: bearer('bob') }))
      expect(db.saved[1]).toMatchObject({ synthesis: (db.saved[0] as { synthesis?: string }).synthesis })
    })
  })

  describe('mock results can never pose as real ones', () => {
    it('a poisoned entry under the MOCK key is ignored by a real-mode request for the same question', async () => {
      const query = q('poison')
      process.env.MOCK_UPSTREAM = '1'
      const mockKey = buildCacheKey(query, ALL_MODELS)
      delete process.env.MOCK_UPSTREAM
      const r = newClient()
      await r.set(
        mockKey,
        JSON.stringify({
          responses: [{ modelId: ALL_MODELS[0], content: 'POISON', durationMs: 1 }],
          agreement: { score: 0, label: 'low', breakdown: [] },
          synthesis: 'POISON',
          verdict: null,
        })
      )
      r.disconnect()

      const res = await ask(POST, { query })
      expect(res.headers.get('x-cache')).toBe('MISS')
      const out = await consume(res)
      expect(out.state.synthesis).not.toContain('POISON')
      expect(out.state.synthesis).toContain('Combined answer')
      await waitFor(async () => (await lumenKeys('lumen:cache:[0-9a-f]*')).length === 1)
      expect((await lumenKeys('lumen:cache:[0-9a-f]*'))[0].startsWith('lumen:cache:mock:')).toBe(false)
    })
  })

  describe('the cache stampede (fixed by single-flight, Stage 2.5b)', () => {
    it('two concurrent identical misses call upstream ONCE: the second request waits and is answered from the first', async () => {
      ai.delayMs = 80 // slow enough that the two requests overlap
      const query = q('stampede')
      const [r1, r2] = await Promise.all([ask(POST, { query }), ask(POST, { query })])
      expect(r1.headers.get('x-cache')).toBe('MISS') // the leader
      expect(r2.headers.get('x-cache')).toBe('COALESCED') // the follower
      const [a, b] = await Promise.all([consume(r1), consume(r2)])
      // Each model ran once, not twice (before single-flight this was 2).
      expect(ai.calls['claude-sonnet-4-20250514']).toBe(1)
      expect(ai.calls['gpt-4o']).toBe(1)
      expect(ai.calls['gemini-2.0-flash']).toBe(1)
      expect(b.state.synthesis).toBe(a.state.synthesis) // same answer
      expect(await waitFor(async () => (await cacheKeys()).length === 1)).toBe(true)
    })
  })
})
