import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import type Redis from 'ioredis'
import { slidingWindowRedis, memoryCheck, resetMemoryLimiter, checkLimit } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { describeRedis, newClient, clearLumenKeys, TEST_REDIS_URL } from '../helpers/redis'

const W = 60_000
const T0 = Date.parse('2026-01-01T00:00:00.000Z') // exactly on a window boundary
const key = () => `lumen:rl:t:${randomUUID()}`

// A small seeded random generator, so the "random" differential test is repeatable.
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describeRedis('sliding-window limiter: the Lua script on a real Redis', () => {
  let clients: Redis[] = []
  beforeEach(async () => {
    await clearLumenKeys()
    resetMemoryLimiter()
    clients = Array.from({ length: 5 }, () => newClient())
  })
  afterEach(() => {
    vi.useRealTimers()
    clients.forEach((c) => c.disconnect())
  })
  afterAll(() => resetRedis())

  describe('basics', () => {
    it('allows exactly `limit` requests, then blocks, and reports the remainder', async () => {
      const k = key()
      const out = []
      for (let i = 0; i < 7; i++) out.push(await slidingWindowRedis(clients[0], k, 5, W, T0))
      expect(out.map((r) => r.allowed)).toEqual([true, true, true, true, true, false, false])
      expect(out.map((r) => r.remaining)).toEqual([4, 3, 2, 1, 0, 0, 0])
      expect(out.every((r) => r.mode === 'redis')).toBe(true)
    })

    it('keeps keys isolated: one user running out does not affect another user or an IP', async () => {
      const a = `${key()}:user:alice`
      const b = `${key()}:user:bob`
      const ip = `${key()}:ip:1.2.3.4`
      for (let i = 0; i < 5; i++) await slidingWindowRedis(clients[0], a, 5, W, T0)
      expect((await slidingWindowRedis(clients[0], a, 5, W, T0)).allowed).toBe(false)
      expect((await slidingWindowRedis(clients[0], b, 5, W, T0)).allowed).toBe(true)
      expect((await slidingWindowRedis(clients[0], ip, 5, W, T0)).allowed).toBe(true)
    })
  })

  describe('atomicity (the reason this is a Lua script)', () => {
    it('several independent connections racing still allow exactly `limit` (like several app instances)', async () => {
      for (let round = 0; round < 5; round++) {
        const k = key()
        const results = await Promise.all(
          Array.from({ length: 100 }, (_, i) => slidingWindowRedis(clients[i % clients.length], k, 20, W, T0))
        )
        expect(results.filter((r) => r.allowed)).toHaveLength(20)
        expect(results.filter((r) => !r.allowed)).toHaveLength(80)
        // and the stored counter agrees: the rejected ones were not counted
        const r = newClient()
        expect(await r.get(`${k}:${Math.floor(T0 / W)}`)).toBe('20')
        r.disconnect()
      }
    })

    it('the public checkLimit() on its single shared connection also allows exactly `limit` under 100 concurrent calls', async () => {
      process.env.REDIS_URL = TEST_REDIS_URL
      await resetRedis()
      await checkLimit('warm-up', 1, 3_600_000) // let the connection come up
      const k = `atomic:${randomUUID()}`
      const results = await Promise.all(Array.from({ length: 100 }, () => checkLimit(k, 20, 3_600_000)))
      expect(results.filter((r) => r.allowed)).toHaveLength(20)
      expect(results.every((r) => r.mode === 'redis')).toBe(true)
    })
  })

  describe('windows and decay', () => {
    it('starts fresh after two whole quiet windows', async () => {
      const k = key()
      for (let i = 0; i < 5; i++) await slidingWindowRedis(clients[0], k, 5, W, T0)
      expect((await slidingWindowRedis(clients[0], k, 5, W, T0)).allowed).toBe(false)
      const r = await slidingWindowRedis(clients[0], k, 5, W, T0 + 2 * W)
      expect(r.allowed).toBe(true)
      expect(r.remaining).toBe(4)
    })

    it('weights the previous window by how much of it is still in range (the worked example)', async () => {
      const k = key()
      for (let i = 0; i < 8; i++) await slidingWindowRedis(clients[0], k, 10, W, T0)
      const t = T0 + W + 15_000 // 25% into the next window: previous counts 75%
      for (let i = 0; i < 3; i++) expect((await slidingWindowRedis(clients[0], k, 10, W, t)).allowed).toBe(true)
      expect((await slidingWindowRedis(clients[0], k, 10, W, t)).allowed).toBe(true) // 8 * 0.75 + 3 = 9
      expect((await slidingWindowRedis(clients[0], k, 10, W, t)).allowed).toBe(false)
    })

    it('does not count rejected requests', async () => {
      const k = key()
      for (let i = 0; i < 5; i++) await slidingWindowRedis(clients[0], k, 5, W, T0)
      await Promise.all(Array.from({ length: 200 }, (_, i) => slidingWindowRedis(clients[i % 5], k, 5, W, T0)))
      const r = newClient()
      expect(await r.get(`${k}:${Math.floor(T0 / W)}`)).toBe('5') // not 205
      r.disconnect()
      expect((await slidingWindowRedis(clients[0], k, 5, W, T0 + W + 1500)).allowed).toBe(true)
    })

    it('Retry-After is honest: blocked a second before it, allowed at it', async () => {
      const k = key()
      for (let i = 0; i < 5; i++) await slidingWindowRedis(clients[0], k, 5, W, T0)
      const blocked = await slidingWindowRedis(clients[0], k, 5, W, T0 + 1000)
      expect(blocked.allowed).toBe(false)
      expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1)
      const base = T0 + 1000
      expect((await slidingWindowRedis(clients[0], k, 5, W, base + (blocked.retryAfterSec - 1) * 1000)).allowed).toBe(false)
      expect((await slidingWindowRedis(clients[0], k, 5, W, base + blocked.retryAfterSec * 1000)).allowed).toBe(true)
    })
  })

  describe('expiry', () => {
    it('sets a TTL of two windows on the counter, and the counter really disappears', async () => {
      const k = key()
      const win = 300
      const now = Date.now()
      await slidingWindowRedis(clients[0], k, 5, win, now)
      const idxKey = `${k}:${Math.floor(now / win)}`
      const ttl = await clients[0].pttl(idxKey)
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(2 * win)
      await new Promise((r) => setTimeout(r, 1500)) // generous: 2 windows is 600ms
      expect(await clients[0].exists(idxKey)).toBe(0)
    })
  })

  describe('which clock does the script use?', () => {
    it('APP time: the window comes from the `now` the caller passes, Redis time is never consulted', async () => {
      const k = key()
      const longAgo = Date.now() - 3_600_000
      for (let i = 0; i < 5; i++) expect((await slidingWindowRedis(clients[0], k, 5, W, longAgo)).allowed).toBe(true)
      expect((await slidingWindowRedis(clients[0], k, 5, W, longAgo)).allowed).toBe(false)
      // The same key in a window that is "now" by the caller's clock is a different counter.
      expect((await slidingWindowRedis(clients[0], k, 5, W, Date.now())).allowed).toBe(true)
    })

    it('KNOWN LIMIT: two instances whose clocks are two windows apart do not share a quota', async () => {
      const k = key()
      for (let i = 0; i < 5; i++) await slidingWindowRedis(clients[0], k, 5, W, T0) // instance A
      expect((await slidingWindowRedis(clients[0], k, 5, W, T0)).allowed).toBe(false)
      // instance B, clock running 2 windows ahead, gets a fresh quota on the same Redis
      expect((await slidingWindowRedis(clients[1], k, 5, W, T0 + 2 * W)).allowed).toBe(true)
    })
  })

  describe('Redis script vs in-memory fallback', () => {
    // The fallback is a second copy of the algorithm. If the two ever disagree, a Redis outage
    // would silently change the limits. Feed both the same random traffic and compare every answer.
    it.each([
      { limit: 3, window: 1000, seed: 1 },
      { limit: 7, window: 1000, seed: 2 },
      { limit: 20, window: 60_000, seed: 3 },
      { limit: 1, window: 5000, seed: 4 },
    ])('gives identical decisions on random traffic (limit $limit, window $window ms, seed $seed)', async ({ limit, window, seed }) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const random = rng(seed)
      const redisKey = key()
      const memKey = `mem-${randomUUID()}`
      let t = T0
      for (let step = 0; step < 300; step++) {
        if (random() > 0.35) t += Math.floor(random() * 700) // sometimes bursts at the same instant
        vi.setSystemTime(t)
        const mem = memoryCheck(memKey, limit, window)
        const red = await slidingWindowRedis(clients[step % clients.length], redisKey, limit, window, t)
        expect({ step, allowed: red.allowed, remaining: red.remaining, resetSec: red.resetSec, retry: red.retryAfterSec }).toEqual({
          step,
          allowed: mem.allowed,
          remaining: mem.remaining,
          resetSec: mem.resetSec,
          retry: mem.retryAfterSec,
        })
      }
    })
  })
})
