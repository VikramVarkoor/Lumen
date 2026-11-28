import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { memoryCheck, resetMemoryLimiter, checkLimit, rateLimitHeaders } from '@/lib/ratelimit'

// Windows are aligned to multiples of the window length, so start the fake clock exactly on one.
const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const W = 60_000

beforeEach(() => {
  resetMemoryLimiter()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})
afterEach(() => vi.useRealTimers())

const at = (ms: number) => vi.setSystemTime(T0 + ms)

describe('memory limiter: the basics', () => {
  it('allows exactly `limit` requests, then blocks', () => {
    const results = Array.from({ length: 7 }, () => memoryCheck('k', 5, W))
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false, false])
    expect(results.map((r) => r.remaining)).toEqual([4, 3, 2, 1, 0, 0, 0])
    expect(results.every((r) => r.mode === 'memory' && r.limit === 5)).toBe(true)
  })

  it('reports how long until the window ends', () => {
    at(15_000)
    expect(memoryCheck('k', 5, W).resetSec).toBe(45)
  })

  it('keeps different keys completely separate', () => {
    for (let i = 0; i < 5; i++) memoryCheck('user:alice', 5, W)
    expect(memoryCheck('user:alice', 5, W).allowed).toBe(false)
    expect(memoryCheck('user:bob', 5, W).allowed).toBe(true)
    expect(memoryCheck('ip:1.2.3.4', 5, W).allowed).toBe(true)
  })
})

describe('memory limiter: windows', () => {
  it('resets once two whole windows have passed with no traffic', () => {
    for (let i = 0; i < 5; i++) memoryCheck('k', 5, W)
    expect(memoryCheck('k', 5, W).allowed).toBe(false)
    at(2 * W)
    const r = memoryCheck('k', 5, W)
    expect(r.allowed).toBe(true)
    expect(r.remaining).toBe(4)
  })

  it('does not allow a double burst across the window boundary: a small overshoot at most, never 2x', () => {
    // A plain fixed window would allow 5 + 5 = 10 requests within two seconds here.
    at(W - 1000) // last second of window 0
    for (let i = 0; i < 5; i++) expect(memoryCheck('k', 5, W).allowed).toBe(true)
    at(W + 1000) // first second of window 1
    const extra = Array.from({ length: 5 }, () => memoryCheck('k', 5, W)).filter((r) => r.allowed).length
    // The estimate assumes the previous window was evenly spread. Here it was all bunched at the end,
    // so the estimate (5 * 59/60 = 4.92) is a hair under the limit and ONE extra request slips through.
    // That is the known approximation of this algorithm; the guarantee is "about the limit", not "exactly".
    expect(extra).toBeLessThanOrEqual(1)
    expect(5 + extra).toBeLessThan(10)
  })

  it('weights the previous window by how much of it is still in range (the worked example)', () => {
    // limit 10; 8 requests in window 0; then 25% into window 1 the estimate is 8 * 0.75 + current.
    for (let i = 0; i < 8; i++) memoryCheck('k', 10, W)
    at(W + 15_000)
    for (let i = 0; i < 3; i++) expect(memoryCheck('k', 10, W).allowed).toBe(true) // estimates 6, 7, 8
    // now 8 * 0.75 + 3 = 9: exactly one more fits
    expect(memoryCheck('k', 10, W).allowed).toBe(true)
    expect(memoryCheck('k', 10, W).allowed).toBe(false)
  })

  it('does not count rejected requests, so hammering a blocked key does not extend the block', () => {
    for (let i = 0; i < 5; i++) memoryCheck('k', 5, W)
    for (let i = 0; i < 200; i++) expect(memoryCheck('k', 5, W).allowed).toBe(false)
    at(W + 1500) // if the 200 rejections had counted, this would still be blocked
    expect(memoryCheck('k', 5, W).allowed).toBe(true)
  })
})

describe('memory limiter: the Retry-After hint', () => {
  it('is honest: blocked one second before it, allowed at it', () => {
    for (let i = 0; i < 5; i++) memoryCheck('k', 5, W)
    const blocked = memoryCheck('k', 5, W)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1)

    at((blocked.retryAfterSec - 1) * 1000)
    expect(memoryCheck('k', 5, W).allowed).toBe(false)
    at(blocked.retryAfterSec * 1000)
    expect(memoryCheck('k', 5, W).allowed).toBe(true)
  })

  it('is also honest when the previous window is still being counted', () => {
    for (let i = 0; i < 8; i++) memoryCheck('k', 10, W)
    at(W + 15_000)
    for (let i = 0; i < 4; i++) memoryCheck('k', 10, W)
    const blocked = memoryCheck('k', 10, W)
    expect(blocked.allowed).toBe(false)
    const base = W + 15_000
    at(base + (blocked.retryAfterSec - 1) * 1000)
    expect(memoryCheck('k', 10, W).allowed).toBe(false)
    at(base + blocked.retryAfterSec * 1000)
    expect(memoryCheck('k', 10, W).allowed).toBe(true)
  })
})

describe('memory limiter: memory is bounded', () => {
  it('survives a flood of distinct keys and still limits correctly afterwards', () => {
    for (let i = 0; i < 60_000; i++) memoryCheck(`flood:${i}`, 5, W)
    const results = Array.from({ length: 6 }, () => memoryCheck('after-flood', 5, W))
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false])
  })
})

describe('checkLimit without Redis configured', () => {
  it('falls back to memory and says so', async () => {
    delete process.env.REDIS_URL
    const r = await checkLimit('plain', 2, W)
    expect(r.mode).toBe('memory')
    expect((await checkLimit('plain', 2, W)).allowed).toBe(true)
    expect((await checkLimit('plain', 2, W)).allowed).toBe(false)
  })
})

describe('rateLimitHeaders', () => {
  it('maps a result to the standard headers, and adds Retry-After only when blocked', () => {
    const ok = rateLimitHeaders({ allowed: true, limit: 20, remaining: 7, resetSec: 33, retryAfterSec: 0, mode: 'redis' })
    expect(ok).toEqual({ 'RateLimit-Limit': '20', 'RateLimit-Remaining': '7', 'RateLimit-Reset': '33', 'X-RateLimit-Mode': 'redis' })
    const blocked = rateLimitHeaders({ allowed: false, limit: 20, remaining: 0, resetSec: 33, retryAfterSec: 12, mode: 'memory' })
    expect(blocked['Retry-After']).toBe('12')
    expect(blocked['X-RateLimit-Mode']).toBe('memory')
  })
})
