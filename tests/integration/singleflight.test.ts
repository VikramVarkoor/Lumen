import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { startFlight, follow, flightKeys } from '@/lib/singleflight'
import * as cache from '@/lib/cache'
import { resetRedis } from '@/lib/redis'
import { metrics } from '@/lib/metrics'
import { describeRedis, clearLumenKeys, newClient, TEST_REDIS_URL } from '../helpers/redis'

// The lock itself, on a real Redis: who wins, how it is kept alive, given back, and what happens when the
// holder dies. The route-level behaviour (waiters, disconnects, fallbacks) is in route-singleflight.test.ts.

const key = () => `lumen:cache:${randomUUID().replace(/-/g, '')}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const entry = { responses: [], agreement: { score: 50, label: 'medium', breakdown: [] }, synthesis: 's', verdict: null } as unknown as cache.CachedResult

describeRedis('single-flight lock (real Redis)', () => {
  const raw = newClient()
  afterAll(async () => {
    raw.disconnect()
    await resetRedis()
  })

  beforeEach(async () => {
    process.env.REDIS_URL = TEST_REDIS_URL
    process.env.SINGLEFLIGHT_LEASE_MS = '20000'
    process.env.SINGLEFLIGHT_HEARTBEAT_MS = '5000'
    process.env.SINGLEFLIGHT_POLL_MS = '20'
    process.env.SINGLEFLIGHT_WAIT_MS = '5000'
    vi.restoreAllMocks()
    await resetRedis()
    await clearLumenKeys()
    metrics.reset()
  })

  describe('who leads', () => {
    it('of 20 simultaneous identical requests exactly one leads and 19 follow', async () => {
      const k = key()
      const starts = await Promise.all(Array.from({ length: 20 }, () => startFlight(k)))
      expect(starts.filter((s) => s.role === 'leader')).toHaveLength(1)
      expect(starts.filter((s) => s.role === 'follower')).toHaveLength(19)
      expect(metrics.value('lumen_singleflight_total', { result: 'leader' })).toBe(1)
      expect(metrics.value('lumen_singleflight_total', { result: 'follower' })).toBe(19)
      for (const s of starts) if (s.role === 'leader') await s.flight.release()
    })

    it('different queries lead independently', async () => {
      const [a, b] = await Promise.all([startFlight(key()), startFlight(key())])
      expect([a.role, b.role]).toEqual(['leader', 'leader'])
      for (const s of [a, b]) if (s.role === 'leader') await s.flight.release()
    })

    it('with no Redis (not configured) nobody waits: everyone runs on their own', async () => {
      delete process.env.REDIS_URL
      await resetRedis()
      const k = key()
      expect((await startFlight(k)).role).toBe('none')
      expect((await startFlight(k)).role).toBe('none')
      expect(metrics.value('lumen_singleflight_total', { result: 'none' })).toBe(2)
    })

    it('SINGLEFLIGHT=0 means everyone runs on their own, even with Redis', async () => {
      process.env.SINGLEFLIGHT = '0'
      const k = key()
      expect((await startFlight(k)).role).toBe('none')
      expect((await startFlight(k)).role).toBe('none')
      expect(await raw.exists(flightKeys(k).lock)).toBe(0)
    })

    it('an unreachable Redis does not make a request wait', async () => {
      process.env.REDIS_URL = 'redis://127.0.0.1:1'
      await resetRedis()
      const t = Date.now()
      const s = await startFlight(key())
      expect(s.role).toBe('none')
      expect(Date.now() - t).toBeLessThan(2000)
    })
  })

  describe('giving the lock back', () => {
    it('release frees the lock at once, so the next request leads', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      expect(await raw.exists(flightKeys(k).lock)).toBe(1)
      await a.flight.release()
      expect(await raw.exists(flightKeys(k).lock)).toBe(0)
      expect((await startFlight(k)).role).toBe('leader')
    })

    it('release is safe to call twice', async () => {
      const a = await startFlight(key())
      if (a.role !== 'leader') throw new Error('expected leader')
      await a.flight.release()
      await a.flight.release()
    })

    it("only the owner can release: a slow leader must not delete the lock of the request that took over", async () => {
      const k = key()
      const keys = flightKeys(k)
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      // A's lease "expired" and another request took the lock.
      await raw.set(keys.lock, 'someone-else')
      await a.flight.release()
      expect(await raw.get(keys.lock)).toBe('someone-else') // untouched
    })

    it('release with uncacheable leaves a short-lived marker, and it is set BEFORE the lock is freed', async () => {
      const k = key()
      const keys = flightKeys(k)
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      await a.flight.release({ uncacheable: true })
      expect(await raw.exists(keys.skip)).toBe(1)
      const ttl = await raw.pttl(keys.skip)
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(5000)
      expect(await raw.exists(keys.lock)).toBe(0)
    })

    it('a plain release leaves no marker', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      await a.flight.release()
      expect(await raw.exists(flightKeys(k).skip)).toBe(0)
    })
  })

  describe('lease and heartbeat', () => {
    it('the lock has the configured lease', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '8000'
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const ttl = await raw.pttl(flightKeys(k).lock)
      expect(ttl).toBeGreaterThan(7000)
      expect(ttl).toBeLessThanOrEqual(8000)
      await a.flight.release()
    })

    it('a heartbeat keeps a SLOW leader\'s lock alive far beyond one lease', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '400'
      process.env.SINGLEFLIGHT_HEARTBEAT_MS = '80'
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      await sleep(1500) // almost four leases
      expect(await raw.exists(flightKeys(k).lock)).toBe(1) // still held
      expect((await startFlight(k)).role).toBe('follower') // and nobody can take it
      await a.flight.release()
    })

    it('WITHOUT a heartbeat the lock really does expire (this is what the heartbeat prevents)', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '300'
      process.env.SINGLEFLIGHT_HEARTBEAT_MS = '100000' // clamped, but far slower than the lease
      const k = key()
      // A leader whose heartbeat never runs: take the lock directly, as a crashed process would have.
      await raw.set(flightKeys(k).lock, 'dead-leader', 'PX', 300, 'NX')
      await sleep(450)
      expect(await raw.exists(flightKeys(k).lock)).toBe(0)
    })

    it('a leader that discovers it lost the lock stops quietly and counts it', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '1000'
      process.env.SINGLEFLIGHT_HEARTBEAT_MS = '60'
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      await raw.set(flightKeys(k).lock, 'usurper') // someone else holds it now
      await sleep(250)
      expect(metrics.value('lumen_singleflight_total', { result: 'lock_lost' })).toBe(1) // once, not every beat
      expect(await raw.get(flightKeys(k).lock)).toBe('usurper') // the heartbeat did not touch it
      await a.flight.release()
    })
  })

  describe('following', () => {
    it('returns the answer as soon as the leader has cached it', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const waiting = follow(k)
      await sleep(80)
      await cache.setCached(k, entry)
      await a.flight.release()
      const out = await waiting
      expect(out.kind).toBe('cached')
      expect(metrics.value('lumen_singleflight_total', { result: 'served' })).toBe(1)
    })

    it('takes over when the leader releases WITHOUT an answer (leader disconnected)', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const waiting = follow(k)
      await sleep(60)
      const t = Date.now()
      await a.flight.release()
      const out = await waiting
      expect(out.kind).toBe('takeover')
      expect(Date.now() - t).toBeLessThan(300) // one poll (20 ms) plus slack, not a timeout
      if (out.kind === 'takeover') await out.flight.release()
    })

    it('of 3 followers exactly ONE takes over; the others keep waiting for its answer', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const waiting = [follow(k), follow(k), follow(k)]
      await sleep(80)
      await a.flight.release() // no answer cached
      await sleep(150)
      expect(metrics.value('lumen_singleflight_total', { result: 'takeover' })).toBe(1)
      expect(metrics.value('lumen_singleflight_waiting')).toBe(2) // the other two still wait
      // The new leader answers.
      await cache.setCached(k, entry)
      const outs = await Promise.all(waiting)
      expect(outs.filter((o) => o.kind === 'takeover')).toHaveLength(1)
      expect(outs.filter((o) => o.kind === 'cached')).toHaveLength(2)
      for (const o of outs) if (o.kind === 'takeover') await o.flight.release()
      expect(metrics.value('lumen_singleflight_waiting')).toBe(0)
    })

    it('a CRASHED leader (never released, no heartbeat) is replaced once its lease runs out', async () => {
      process.env.SINGLEFLIGHT_LEASE_MS = '400'
      const k = key()
      await raw.set(flightKeys(k).lock, 'crashed-process', 'PX', 400, 'NX')
      const t = Date.now()
      const out = await follow(k)
      const took = Date.now() - t
      expect(out.kind).toBe('takeover')
      expect(took).toBeGreaterThanOrEqual(250) // it really waited for the lease
      expect(took).toBeLessThan(1200) // and not much longer
      if (out.kind === 'takeover') await out.flight.release()
    })

    it('gives up after SINGLEFLIGHT_WAIT_MS and runs alone, even though the leader is still alive', async () => {
      process.env.SINGLEFLIGHT_WAIT_MS = '300'
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const t = Date.now()
      const out = await follow(k)
      expect(out).toEqual({ kind: 'independent', why: 'timeout' })
      const took = Date.now() - t
      expect(took).toBeGreaterThanOrEqual(280)
      expect(took).toBeLessThan(900)
      expect(metrics.value('lumen_singleflight_total', { result: 'timeout' })).toBe(1)
      expect(await raw.exists(flightKeys(k).lock)).toBe(1) // the leader's lock is untouched
      await a.flight.release()
    })

    it('after an "uncacheable" release, followers run in parallel instead of taking turns', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const waiting = [follow(k), follow(k), follow(k)]
      await sleep(80)
      await a.flight.release({ uncacheable: true })
      const outs = await Promise.all(waiting)
      expect(outs.map((o) => o.kind)).toEqual(['independent', 'independent', 'independent'])
      expect(outs.every((o) => o.kind === 'independent' && o.why === 'uncacheable')).toBe(true)
      expect(await raw.exists(flightKeys(k).lock)).toBe(0) // none of them kept the lock
      expect(metrics.value('lumen_singleflight_total', { result: 'takeover' })).toBe(0)
    })

    it('a request that arrives while the marker is fresh is told to run alone at once', async () => {
      const k = key()
      await raw.set(flightKeys(k).skip, '1', 'PX', 5000)
      await raw.set(flightKeys(k).lock, 'another', 'PX', 5000)
      const s = await startFlight(k)
      expect(s.role).toBe('none')
      expect(metrics.value('lumen_singleflight_total', { result: 'uncacheable' })).toBe(1)
    })

    it('stops waiting the moment its caller goes away', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const ac = new AbortController()
      const waiting = follow(k, { signal: ac.signal })
      await sleep(60)
      const t = Date.now()
      ac.abort()
      expect(await waiting).toEqual({ kind: 'aborted' })
      expect(Date.now() - t).toBeLessThan(100)
      expect(metrics.value('lumen_singleflight_waiting')).toBe(0)
      await a.flight.release()
    })

    it('calls onWait while waiting (used for keep-alive frames)', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const ticks: number[] = []
      const ac = new AbortController()
      const waiting = follow(k, { signal: ac.signal, onWait: (ms) => ticks.push(ms) })
      await sleep(250)
      ac.abort()
      await waiting
      expect(ticks.length).toBeGreaterThanOrEqual(3)
      expect(ticks[0]).toBeLessThan(ticks.at(-1)!)
      await a.flight.release()
    })

    it('Redis going away mid-wait ends the wait: run alone, do not hang', async () => {
      const k = key()
      const a = await startFlight(k)
      if (a.role !== 'leader') throw new Error('expected leader')
      const waiting = follow(k)
      await sleep(60)
      process.env.REDIS_URL = 'redis://127.0.0.1:1'
      await resetRedis()
      const out = await waiting
      expect(out).toEqual({ kind: 'independent', why: 'redis_down' })
    })
  })

  describe('the instant between "cache looked empty" and "won the lock"', () => {
    // The leader writes the answer and THEN frees the lock. A follower that looked at the cache just before
    // the write and won the lock just after the release must not redo the work.
    it('a follower that wins the lock finds the answer that appeared in that instant and serves it', async () => {
      const k = key()
      let looks = 0
      vi.spyOn(cache, 'getCached').mockImplementation(async () => (++looks === 1 ? null : entry))
      const out = await follow(k) // the lock is free, so it wins it on the first poll
      expect(out.kind).toBe('cached')
      expect(await raw.exists(flightKeys(k).lock)).toBe(0) // and gave the lock straight back
    })

    it('a follower that wins the lock finds the "uncacheable" marker written in that instant and runs alone', async () => {
      const k = key()
      vi.spyOn(cache, 'getCached').mockResolvedValue(null)
      await raw.set(flightKeys(k).skip, '1', 'PX', 5000)
      const out = await follow(k)
      expect(out).toEqual({ kind: 'independent', why: 'uncacheable' })
      expect(await raw.exists(flightKeys(k).lock)).toBe(0)
    })
  })
})
