import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { randomUUID } from 'crypto'
import { POST } from '@/app/api/query/route'
import { getCached, setCached, buildCacheKey, type CachedResult } from '@/lib/cache'
import { checkLimit, resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis, redisState } from '@/lib/redis'
import { describeRedis, TEST_REDIS_URL, clearLumenKeys, lumenKeys, waitFor } from '../helpers/redis'
import { ChaosProxy } from '../helpers/proxy'
import { ask, consume, freshIp, loggedEvents, redisLogs, ALL_MODELS } from '../helpers/route'
import type { ModelId } from '@/types'
import { awaitSafeWindow } from '../helpers/window'

// Redis dying, hanging and coming back. The app reaches Redis through a TCP proxy we can break on demand,
// so "Redis was killed mid-request" is something we can do deterministically, with no docker involved.
const entry: CachedResult = { responses: [], agreement: { score: 0, label: 'low', breakdown: [] }, synthesis: 's', verdict: null }
const GPT = 'gpt-4o' as ModelId
const q = (tag: string) => `${tag} ${randomUUID()}`
const ms = async (fn: () => Promise<unknown>) => {
  const t = performance.now()
  await fn()
  return performance.now() - t
}

describeRedis('Redis failure and recovery', () => {
  let proxy: ChaosProxy
  const unhandled: unknown[] = []
  const onUnhandled = (e: unknown) => unhandled.push(e)

  beforeEach(async () => {
    process.env.MOCK_UPSTREAM = '1'
    process.env.MOCK_DELAY_MS = '40'
    process.env.TRUSTED_PROXY_HOPS = '1'
    await clearLumenKeys() // directly, not through the proxy
    proxy = ChaosProxy.fromUrl(TEST_REDIS_URL)
    await proxy.start()
    process.env.REDIS_URL = proxy.url
    await resetRedis()
    resetMemoryLimiter()
    unhandled.length = 0
    process.on('unhandledRejection', onUnhandled)
    await awaitSafeWindow()
  })
  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled)
    await proxy.kill()
    await resetRedis()
    expect(unhandled).toEqual([])
  })
  afterAll(() => resetRedis())

  const warmUp = async () => {
    const res = await ask(POST, { query: q('warm'), headers: { 'x-mock-user': 'warm' } })
    expect(res.headers.get('x-ratelimit-mode'), `warm-up fell back to memory; redis logs: ${JSON.stringify(redisLogs())}`).toBe('redis')
    await consume(res)
  }

  describe('Redis is down', () => {
    it('requests still succeed: the cache just misses, and the limiter says it is on the memory fallback', async () => {
      await warmUp()
      await proxy.kill()
      const res = await ask(POST, { query: q('down'), headers: { 'x-mock-user': 'alice' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-cache')).toBe('MISS')
      expect(res.headers.get('x-ratelimit-mode')).toBe('memory')
      const out = await consume(res)
      expect(out.events.at(-1)?.type).toBe('done')
      expect(out.state.synthesis.length).toBeGreaterThan(5)
    })

    it('an outage does not mean unlimited spend: the (N+1)th request still gets 429, from the memory limiter', async () => {
      process.env.RATE_LIMIT_USER = '3'
      await warmUp()
      await proxy.kill()
      const ip = freshIp()
      const headers = { 'x-mock-user': 'alice' }
      const modes: (string | null)[] = []
      for (let i = 0; i < 3; i++) {
        const res = await ask(POST, { query: q('n'), ip, headers })
        expect(res.status).toBe(200)
        modes.push(res.headers.get('x-ratelimit-mode'))
        await consume(res)
      }
      expect(modes).toEqual(['memory', 'memory', 'memory'])
      const over = await ask(POST, { query: q('n'), ip, headers })
      expect(over.status).toBe(429)
      expect(over.headers.get('x-ratelimit-mode')).toBe('memory')
      expect(Number(over.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    })

    it('the coarse per-IP tier also keeps working during an outage', async () => {
      process.env.RATE_LIMIT_IP_PRE = '3'
      await warmUp()
      await proxy.kill()
      const ip = freshIp()
      for (const u of ['a', 'b', 'c']) await consume(await ask(POST, { query: q('p'), ip, headers: { 'x-mock-user': u } }))
      const over = await ask(POST, { query: q('p'), ip, headers: { 'x-mock-user': 'd' } })
      expect(over.status).toBe(429)
      expect(over.headers.get('ratelimit-limit')).toBe('3')
      expect(over.headers.get('x-ratelimit-mode')).toBe('memory')
    })

    it('BYPASS still counts during an outage (no-cache is not a loophole when Redis is gone)', async () => {
      process.env.RATE_LIMIT_USER = '2'
      await warmUp()
      await proxy.kill()
      const ip = freshIp()
      const headers = { 'x-mock-user': 'alice', 'cache-control': 'no-cache' }
      for (let i = 0; i < 2; i++) await consume(await ask(POST, { query: q('b'), ip, headers }))
      expect((await ask(POST, { query: q('b'), ip, headers })).status).toBe(429)
    })

    it('the cache fails open: getCached misses and setCached returns false, neither throws', async () => {
      await warmUp()
      await proxy.kill()
      await expect(getCached(buildCacheKey('x', [GPT]))).resolves.toBeNull()
      await expect(setCached(buildCacheKey('x', [GPT]), entry)).resolves.toBe(false)
    })

    it('the health check reports "down" but stays a normal answer (it does not throw)', async () => {
      await warmUp()
      await proxy.kill()
      expect(await redisState()).toBe('down')
    })
  })

  describe('how fast it gives up', () => {
    it('a dead Redis costs the first caller a bounded delay, not a hang', async () => {
      await warmUp()
      await proxy.kill()
      const t = await ms(() => getCached(buildCacheKey('x', [GPT])))
      expect(t).toBeLessThan(800)
    })

    it('the circuit breaker: after one failure, the next calls skip Redis entirely and return instantly', async () => {
      await warmUp()
      await proxy.kill()
      await getCached(buildCacheKey('first', [GPT])) // this one discovers the failure
      const times: number[] = []
      for (let i = 0; i < 5; i++) times.push(await ms(() => getCached(buildCacheKey(`again ${i}`, [GPT]))))
      for (const t of times) expect(t).toBeLessThan(100)
      const failures = loggedEvents().filter((e) => e.event === 'redis_command_failed')
      expect(failures).toHaveLength(1) // six calls, one real attempt
    })

    it('a HUNG Redis (connection open, no answers) is bounded by the command timeout, then the breaker takes over', async () => {
      // This test is ABOUT the timeout, so it uses the documented default (150ms), not the generous test value.
      process.env.REDIS_COMMAND_TIMEOUT_MS = '150'
      // A 150ms command limit can be missed by a starved machine even before the hang, so warm up with retries.
      let warm = false
      for (let attempt = 0; attempt < 5 && !warm; attempt++) {
        await resetRedis()
        const res = await ask(POST, { query: q('warm'), headers: { 'x-mock-user': 'warm' } })
        warm = res.headers.get('x-ratelimit-mode') === 'redis'
        await consume(res)
      }
      expect(warm).toBe(true)
      proxy.setMode('blackhole')
      const slow = await ms(() => getCached(buildCacheKey('hung', [GPT])))
      expect(slow).toBeGreaterThanOrEqual(100) // it really waited for the 150ms timeout...
      expect(slow).toBeLessThan(1500) // ...and no longer (generous upper margin for a busy machine)
      const fast = await ms(() => getCached(buildCacheKey('hung again', [GPT])))
      expect(fast).toBeLessThan(150)
    })
  })

  describe('Redis dies in the middle of a request', () => {
    it('the stream still finishes normally; the answer is simply not cached', async () => {
      process.env.MOCK_DELAY_MS = '300'
      await warmUp()
      const query = q('mid-flight')
      const res = await ask(POST, { query, headers: { 'x-mock-user': 'alice' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-ratelimit-mode')).toBe('redis') // decided before the failure
      await proxy.kill() // the models are still streaming
      const out = await consume(res)
      expect(out.events.at(-1)?.type).toBe('done')
      expect(out.state.synthesis.length).toBeGreaterThan(5)
      for (const m of Object.values(out.state.modelStates)) expect(m.content.length).toBeGreaterThan(5)
      await new Promise((r) => setTimeout(r, 400))
      // this request's own entry was never stored (the warm-up request's entry is a different key)
      expect(await lumenKeys(buildCacheKey(query, ALL_MODELS))).toEqual([])
    })
  })

  describe('recovery', () => {
    it('when Redis comes back, the limiter and cache go back to using it', async () => {
      await warmUp()
      await proxy.kill()
      const down = await ask(POST, { query: q('r'), headers: { 'x-mock-user': 'rec' } })
      expect(down.headers.get('x-ratelimit-mode')).toBe('memory')
      await consume(down)

      await proxy.revive()
      // breaker cooldown is 5s and the client reconnects in the background: give it a generous window
      const recovered = await waitFor(
        async () => {
          const res = await ask(POST, { query: q('r'), headers: { 'x-mock-user': `rec-${randomUUID()}` } })
          const mode = res.headers.get('x-ratelimit-mode')
          await consume(res)
          return mode === 'redis'
        },
        15_000,
        500
      )
      expect(recovered).toBe(true)
      // and caching works again
      const query = q('after-recovery')
      await consume(await ask(POST, { query, headers: { 'x-mock-user': 'rec2' } }))
      expect(await waitFor(async () => (await lumenKeys('lumen:cache:*')).length >= 1)).toBe(true)
    }, 40_000)
  })

  describe('cold start', () => {
    it('is not treated as a failure: a brand-new client serves the very first request from Redis', async () => {
      for (let i = 0; i < 3; i++) {
        await resetRedis()
        const r = await checkLimit(`cold:${randomUUID()}`, 5, 3_600_000)
        expect(r.mode, `redis log lines: ${JSON.stringify(loggedEvents().filter((e) => String(e.event).startsWith('redis')))}`).toBe('redis')
      }
    })
  })
})
