import { randomUUID } from 'crypto'
import { withRedis } from '@/lib/redis'
import { getCached, type CachedResult } from '@/lib/cache'
import { metrics } from '@/lib/metrics'
import { log } from '@/lib/log'

// Single-flight: when several identical requests arrive while the first is still running, only the first
// (the "leader") calls the models. The others ("followers") wait and are answered from the cache the
// leader fills. Without this, 20 people asking the same new question at once cost 20x the model calls.
//
// How it works, with Redis as the shared referee (so it also works across several app instances):
//   - The lock is one key, set with SET NX PX (only one request can create it) and a "lease": it expires
//     by itself, so a leader that crashes cannot block anyone for longer than the lease.
//   - While the leader works, a heartbeat keeps extending the lease, so a SLOW leader is not mistaken for
//     a dead one.
//   - The lock is released on EVERY way the leader can end (answer, failure, client closed the tab) by a
//     small Lua script that deletes the key only if it still holds THIS leader's id. Without that check a
//     leader that was slow past its lease could delete the lock of the request that took over.
//   - Followers poll the cache every POLL_MS. As soon as the lock is free exactly one follower wins it
//     (NX again) and becomes the new leader; the rest keep waiting for its answer.
//   - A follower never waits forever: after WAIT_MS it just runs its own request (fail open).
//   - If the leader finished but had nothing worth caching (a degraded answer), it leaves a short
//     "uncacheable" marker, so followers run in parallel instead of queueing one after another.
//   - If Redis is down or not configured, everyone runs independently, as before this feature existed.
//
// Settings (milliseconds; environment only):
//   SINGLEFLIGHT                 on by default; 0 / false / off disables it
//   SINGLEFLIGHT_LEASE_MS        20000  how long a lock lives without a heartbeat (crash recovery time)
//   SINGLEFLIGHT_HEARTBEAT_MS    5000   how often the leader extends it (always kept below half the lease)
//   SINGLEFLIGHT_POLL_MS         200    how often a follower looks again
//   SINGLEFLIGHT_WAIT_MS         50000  longest a follower waits before running its own request

const positive = (raw: string | undefined, fallback: number) => {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export interface FlightConfig {
  enabled: boolean
  leaseMs: number
  heartbeatMs: number
  pollMs: number
  waitMs: number
}

export function flightConfig(): FlightConfig {
  const raw = (process.env.SINGLEFLIGHT ?? '').trim().toLowerCase()
  const leaseMs = positive(process.env.SINGLEFLIGHT_LEASE_MS, 20_000)
  // A heartbeat slower than half the lease could let a healthy leader's lock expire between beats.
  const heartbeatMs = Math.max(1, Math.min(positive(process.env.SINGLEFLIGHT_HEARTBEAT_MS, 5_000), Math.floor(leaseMs / 2) - 1))
  return {
    enabled: !['0', 'false', 'off', 'no'].includes(raw),
    leaseMs,
    heartbeatMs,
    pollMs: positive(process.env.SINGLEFLIGHT_POLL_MS, 200),
    waitMs: positive(process.env.SINGLEFLIGHT_WAIT_MS, 50_000),
  }
}

const UNCACHEABLE_MARKER_MS = 5_000

// Both keys are derived from the cache key, so mock-mode results (own cache prefix) get their own locks too.
export function flightKeys(cacheKey: string): { lock: string; skip: string } {
  const id = cacheKey.replace(/^lumen:cache:/, '')
  return { lock: `lumen:flight:lock:${id}`, skip: `lumen:flight:skip:${id}` }
}

const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`

// One held lock. Created only by startFlight / follow.
export class Flight {
  private timer: ReturnType<typeof setInterval> | undefined
  private released = false

  constructor(
    private keys: { lock: string; skip: string },
    private owner: string,
    private cfg: FlightConfig
  ) {
    this.timer = setInterval(() => void this.beat(), cfg.heartbeatMs)
    this.timer.unref?.() // a leftover timer must never keep the process alive
  }

  private async beat() {
    if (this.released) return
    const renewed = await withRedis((r) => r.eval(RENEW, 1, this.keys.lock, this.owner, String(this.cfg.leaseMs)))
    if (renewed === 0 && !this.released) {
      // We were too slow and someone else holds the lock now. Stop pretending; do not delete theirs.
      metrics.inc('lumen_singleflight_total', { result: 'lock_lost' })
      log('singleflight_lock_lost', {})
      this.stop()
    }
  }

  private stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  // Give the lock back. Safe to call more than once and never throws.
  async release(opts: { uncacheable?: boolean } = {}): Promise<void> {
    if (this.released) return
    this.released = true
    this.stop()
    // The marker goes first: a follower that wins the lock right after the release then finds it.
    if (opts.uncacheable) await withRedis((r) => r.set(this.keys.skip, '1', 'PX', UNCACHEABLE_MARKER_MS))
    await withRedis((r) => r.eval(RELEASE, 1, this.keys.lock, this.owner))
  }
}

// 'acquired' | 'held' (someone else is leading) | null (Redis could not be asked)
async function tryAcquire(lock: string, owner: string, leaseMs: number): Promise<'acquired' | 'held' | null> {
  return withRedis(async (r) => ((await r.set(lock, owner, 'PX', leaseMs, 'NX')) === 'OK' ? ('acquired' as const) : ('held' as const)))
}

export type FlightStart = { role: 'leader'; flight: Flight } | { role: 'follower' } | { role: 'none' }

// First step for a request that missed the cache: am I the one who should call the models?
export async function startFlight(cacheKey: string): Promise<FlightStart> {
  const cfg = flightConfig()
  if (!cfg.enabled) return { role: 'none' }
  const keys = flightKeys(cacheKey)
  const owner = randomUUID()
  const got = await tryAcquire(keys.lock, owner, cfg.leaseMs)
  if (got === null) {
    metrics.inc('lumen_singleflight_total', { result: 'none' })
    return { role: 'none' }
  }
  if (got === 'held') {
    // A fresh uncacheable marker means the last leader produced nothing shareable: do not queue behind it.
    const skip = await withRedis((r) => r.exists(keys.skip))
    if (skip === 1) {
      metrics.inc('lumen_singleflight_total', { result: 'uncacheable' })
      return { role: 'none' }
    }
    metrics.inc('lumen_singleflight_total', { result: 'follower' })
    return { role: 'follower' }
  }
  metrics.inc('lumen_singleflight_total', { result: 'leader' })
  return { role: 'leader', flight: new Flight(keys, owner, cfg) }
}

export type FollowOutcome =
  | { kind: 'cached'; value: CachedResult }
  | { kind: 'takeover'; flight: Flight }
  | { kind: 'independent'; why: 'timeout' | 'uncacheable' | 'redis_down' }
  | { kind: 'aborted' }

const sleepUnlessAborted = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })

// Wait for the leader. Returns as soon as the answer is cached, the lock frees up and we win it, we
// are told to run alone, or the caller goes away. `onWait` runs on every poll (for keep-alive frames).
export async function follow(
  cacheKey: string,
  o: { signal?: AbortSignal; onWait?: (elapsedMs: number) => void } = {}
): Promise<FollowOutcome> {
  const cfg = flightConfig()
  const keys = flightKeys(cacheKey)
  const owner = randomUUID()
  const startedAt = Date.now()
  metrics.gaugeAdd('lumen_singleflight_waiting', 1)
  try {
    for (;;) {
      await sleepUnlessAborted(cfg.pollMs, o.signal)
      if (o.signal?.aborted) return { kind: 'aborted' }

      const cached = await getCached(cacheKey)
      if (cached) {
        metrics.inc('lumen_singleflight_total', { result: 'served' })
        return { kind: 'cached', value: cached }
      }

      const got = await tryAcquire(keys.lock, owner, cfg.leaseMs)
      if (got === null) {
        metrics.inc('lumen_singleflight_total', { result: 'redis_down' })
        return { kind: 'independent', why: 'redis_down' }
      }
      if (got === 'acquired') {
        const flight = new Flight(keys, owner, cfg)
        // We won the lock because the leader just released it. Two things may have been written in the
        // instant between our last look and now; check both before redoing the work.
        const late = await getCached(cacheKey)
        if (late) {
          await flight.release()
          metrics.inc('lumen_singleflight_total', { result: 'served' })
          return { kind: 'cached', value: late }
        }
        if ((await withRedis((r) => r.exists(keys.skip))) === 1) {
          await flight.release()
          metrics.inc('lumen_singleflight_total', { result: 'uncacheable' })
          return { kind: 'independent', why: 'uncacheable' }
        }
        metrics.inc('lumen_singleflight_total', { result: 'takeover' })
        return { kind: 'takeover', flight }
      }

      const elapsed = Date.now() - startedAt
      o.onWait?.(elapsed)
      if (elapsed >= cfg.waitMs) {
        metrics.inc('lumen_singleflight_total', { result: 'timeout' })
        return { kind: 'independent', why: 'timeout' }
      }
    }
  } finally {
    metrics.gaugeAdd('lumen_singleflight_waiting', -1)
  }
}
