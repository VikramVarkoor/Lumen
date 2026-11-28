import type { NextRequest } from 'next/server'
import type Redis from 'ioredis'
import { withRedis } from '@/lib/redis'

// Sliding-window COUNTER limiter.
//
// Keep two fixed-window counters (current + previous) and estimate the rolling count as
//   prev * (fraction of previous window still inside the rolling window) + cur
// O(1) memory per key, no 2x boundary burst like a plain fixed window, and one atomic
// Redis round trip because the whole check-and-increment is a single Lua script.
// Rejected requests are NOT counted, so hammering a blocked key does not extend the block.

export interface RateLimitResult {
  allowed: boolean
  limit: number
  remaining: number
  resetSec: number // seconds until the current window ends
  retryAfterSec: number // only meaningful when !allowed
  mode: 'redis' | 'memory'
}

// ---- Redis implementation -------------------------------------------------------
// KEYS[1]=current window counter, KEYS[2]=previous window counter
// ARGV: limit, windowMs, nowMs.  Returns {allowed, remaining, resetMs, retryMs} (integers).
// NOTE: the retry maths mirrors evaluate() below; keep them in sync.
const LUA = `
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local prev = tonumber(redis.call('GET', KEYS[2]) or '0')
local elapsed = now % window
local resetMs = window - elapsed
local est = prev * (window - elapsed) / window + cur
if est >= limit then
  local retry
  if cur >= limit then
    retry = resetMs + math.max(0, window * (1 - limit / cur))
  else
    retry = resetMs - (limit - cur) * window / prev
  end
  return {0, 0, math.ceil(resetMs), math.ceil(retry) + 1}
end
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], window * 2) end
return {1, math.max(0, math.floor(limit - (est + 1))), math.ceil(resetMs), 0}
`

// Runs the script on a client you pass in. `now` is APP time (Date.now() on the calling server),
// not Redis time: the window index is computed here and handed to the script. Exported so the tests
// can drive several independent connections, like several app instances sharing one Redis.
export async function slidingWindowRedis(
  r: Redis,
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now()
): Promise<RateLimitResult> {
  const idx = Math.floor(now / windowMs)
  const res = await r.eval(LUA, 2, `${key}:${idx}`, `${key}:${idx - 1}`, limit, windowMs, now)
  if (!Array.isArray(res)) throw new Error('unexpected reply from rate-limit script')
  const [allowed, remaining, resetMs, retryMs] = res.map(Number)
  return {
    allowed: allowed === 1,
    limit,
    remaining,
    resetSec: Math.ceil(resetMs / 1000),
    retryAfterSec: Math.ceil(retryMs / 1000),
    mode: 'redis',
  }
}

function redisCheck(key: string, limit: number, windowMs: number): Promise<RateLimitResult | null> {
  return withRedis((r) => slidingWindowRedis(r, key, limit, windowMs))
}

// ---- In-memory fallback (same algorithm, per process) ---------------------------
interface Bucket { idx: number; cur: number; prev: number }
const buckets = new Map<string, Bucket>()
const MAX_BUCKETS = 50_000
let ops = 0

// For tests: forget every in-memory counter.
export function resetMemoryLimiter(): void {
  buckets.clear()
  ops = 0
}

function evaluate(prev: number, cur: number, elapsed: number, limit: number, window: number) {
  const resetMs = window - elapsed
  const est = (prev * resetMs) / window + cur
  if (est < limit) return { allowed: true, est, resetMs, retryMs: 0 }
  const retryMs =
    cur >= limit
      ? resetMs + Math.max(0, window * (1 - limit / cur))
      : resetMs - ((limit - cur) * window) / prev
  // +1ms: the allow check is a strict `<`, so the exact boundary instant is still blocked.
  return { allowed: false, est, resetMs, retryMs: Math.ceil(retryMs) + 1 }
}

export function memoryCheck(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now()
  const idx = Math.floor(now / windowMs)

  // Bounded memory: drop expired buckets periodically, and hard-cap the map.
  if (++ops % 1000 === 0 || buckets.size > MAX_BUCKETS) {
    for (const [k, b] of buckets) if (b.idx < idx - 1) buckets.delete(k)
    if (buckets.size > MAX_BUCKETS) buckets.clear() // pathological key flood; fail to "forget"
  }

  let b = buckets.get(key)
  if (!b) b = { idx, cur: 0, prev: 0 }
  if (idx === b.idx + 1) b = { idx, prev: b.cur, cur: 0 }
  else if (idx > b.idx + 1) b = { idx, prev: 0, cur: 0 }

  const e = evaluate(b.prev, b.cur, now % windowMs, limit, windowMs)
  if (e.allowed) b.cur += 1
  buckets.set(key, b)
  return {
    allowed: e.allowed,
    limit,
    remaining: e.allowed ? Math.max(0, Math.floor(limit - (e.est + 1))) : 0,
    resetSec: Math.ceil(e.resetMs / 1000),
    retryAfterSec: Math.ceil(e.retryMs / 1000),
    mode: 'memory',
  }
}

// Public entry point. Redis is authoritative (shared across instances); if it is
// unavailable we degrade to per-instance memory limiting rather than failing open or closed.
export async function checkLimit(key: string, limit: number, windowMs = 60_000): Promise<RateLimitResult> {
  const fromRedis = await redisCheck(`lumen:rl:${key}`, limit, windowMs)
  return fromRedis ?? memoryCheck(`lumen:rl:${key}`, limit, windowMs)
}

export function rateLimitHeaders(r: RateLimitResult): Record<string, string> {
  const h: Record<string, string> = {
    'RateLimit-Limit': String(r.limit),
    'RateLimit-Remaining': String(r.remaining),
    'RateLimit-Reset': String(r.resetSec),
    'X-RateLimit-Mode': r.mode,
  }
  if (!r.allowed) h['Retry-After'] = String(r.retryAfterSec)
  return h
}

// ---- Client identity -------------------------------------------------------------
// Next 15 route handlers do not expose the socket address, so the only source of the
// client IP is X-Forwarded-For, which clients can forge. We therefore trust it ONLY when
// TRUSTED_PROXY_HOPS says how many proxies we sit behind, and then read the entry that
// our own outermost proxy appended (counting from the right), never the client-supplied left side.
// With no proxy configured every client shares the "unknown" bucket: a safe (strict) default.
export function clientIp(req: NextRequest): string {
  const hops = Number(process.env.TRUSTED_PROXY_HOPS ?? 0)
  if (hops > 0) {
    const parts = (req.headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const ip = parts[parts.length - hops]
    if (ip) return ip
  }
  return 'unknown'
}

export const limits = () => ({
  prePerIp: Number(process.env.RATE_LIMIT_IP_PRE ?? 60),
  perUser: Number(process.env.RATE_LIMIT_USER ?? 20),
  perAnonIp: Number(process.env.RATE_LIMIT_IP ?? 10),
})
