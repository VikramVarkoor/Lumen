import { withRedis } from '@/lib/redis'
import { checkLimit } from '@/lib/ratelimit'
import { shortHash } from '@/lib/log'
import { metrics } from '@/lib/metrics'

// Protects the free-tier quota of the model providers when the app is public. It runs only for a request that is
// about to CALL the models: cache hits and requests that wait for another request's answer cost nothing and are
// never counted.
//
//   GLOBAL_DAILY_QUERY_CAP   queries per UTC day, all users together      (0 / unset = off)
//   IP_DAILY_QUERY_CAP       queries per UTC day from one address         (0 / unset = off)
//   GLOBAL_QUERIES_PER_MINUTE  all users together, sliding minute          (0 / unset = off)
//   DEMO_DISABLED=1          or the Redis key lumen:kill: the kill switch  (everything is refused)
//
// Counters live in Redis (so a restart or a second replica cannot reset them) with an in-memory fallback.

const int = (raw: string | undefined) => {
  const n = Number(raw)
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}
export const demoCaps = () => ({
  globalDaily: int(process.env.GLOBAL_DAILY_QUERY_CAP),
  ipDaily: int(process.env.IP_DAILY_QUERY_CAP),
  globalPerMinute: int(process.env.GLOBAL_QUERIES_PER_MINUTE),
})

export const KILL_KEY = 'lumen:kill'
const utcDay = (now = new Date()) => now.toISOString().slice(0, 10)
export function nextUtcMidnight(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
}
const humanWait = (sec: number) => {
  const m = Math.max(1, Math.ceil(sec / 60))
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`
}

export type SpendDenied = {
  ok: false
  reason: 'global_daily' | 'ip_daily' | 'global_minute' | 'kill_switch'
  status: 429 | 503
  retryAfterSec: number
  resetsAt?: string
  message: string
}
export type Spend = { ok: true } | SpendDenied

// One script decides everything atomically: kill switch first, then the two daily counters, and only if both have
// room are both incremented (a refused request never uses up anyone's allowance).
const LUA = `
if redis.call('EXISTS', KEYS[3]) == 1 then return 3 end
local g = tonumber(redis.call('GET', KEYS[1]) or '0')
local i = tonumber(redis.call('GET', KEYS[2]) or '0')
local gcap = tonumber(ARGV[1]); local icap = tonumber(ARGV[2])
if gcap > 0 and g >= gcap then return 1 end
if icap > 0 and i >= icap then return 2 end
redis.call('INCR', KEYS[1]); redis.call('EXPIRE', KEYS[1], 172800)
redis.call('INCR', KEYS[2]); redis.call('EXPIRE', KEYS[2], 172800)
return 0`

const g = globalThis as unknown as { __lumenDemoMem?: Map<string, number> }
const mem = () => (g.__lumenDemoMem ??= new Map())

export function demoGuardEnabled(): boolean {
  const c = demoCaps()
  return c.globalDaily > 0 || c.ipDaily > 0 || c.globalPerMinute > 0 || process.env.DEMO_DISABLED === '1'
}

export async function reserveSpend(ip: string, now = new Date()): Promise<Spend> {
  const caps = demoCaps()
  const day = utcDay(now)
  const resets = nextUtcMidnight(now)
  const untilReset = Math.max(1, Math.ceil((resets.getTime() - now.getTime()) / 1000))
  const deny = (reason: SpendDenied['reason']): SpendDenied => {
    metrics.inc('lumen_demo_cap_total', { result: reason })
    if (reason === 'kill_switch') {
      return { ok: false, reason, status: 503, retryAfterSec: 300, message: 'The demo is paused by its owner right now. Please check back later.' }
    }
    if (reason === 'ip_daily') {
      return { ok: false, reason, status: 429, retryAfterSec: untilReset, resetsAt: resets.toISOString(), message: `You have used your free answers for today from this network. They reset at 00:00 UTC (in ${humanWait(untilReset)}).` }
    }
    return { ok: false, reason, status: 429, retryAfterSec: untilReset, resetsAt: resets.toISOString(), message: `Today's free demo capacity is used up. It resets at 00:00 UTC (in ${humanWait(untilReset)}). Questions that were already answered still load instantly.` }
  }

  if (process.env.DEMO_DISABLED === '1') return deny('kill_switch')
  if (!demoGuardEnabled()) return { ok: true }

  const gKey = `lumen:cap:global:${day}`
  const iKey = `lumen:cap:ip:${day}:${shortHash(ip)}`
  const verdict = await withRedis((r) => r.eval(LUA, 3, gKey, iKey, KILL_KEY, String(caps.globalDaily), String(caps.ipDaily)))
  if (verdict === null) {
    // No Redis: the same limits, counted in this process only.
    const m = mem()
    for (const k of m.keys()) if (!k.includes(day)) m.delete(k)
    if (caps.globalDaily > 0 && (m.get(gKey) ?? 0) >= caps.globalDaily) return deny('global_daily')
    if (caps.ipDaily > 0 && (m.get(iKey) ?? 0) >= caps.ipDaily) return deny('ip_daily')
    m.set(gKey, (m.get(gKey) ?? 0) + 1)
    m.set(iKey, (m.get(iKey) ?? 0) + 1)
  } else if (verdict === 3) return deny('kill_switch')
  else if (verdict === 1) return deny('global_daily')
  else if (verdict === 2) return deny('ip_daily')

  if (caps.globalPerMinute > 0) {
    const rl = await checkLimit('global:spend', caps.globalPerMinute, 60_000)
    if (!rl.allowed) {
      metrics.inc('lumen_demo_cap_total', { result: 'global_minute' })
      const wait = Math.max(1, rl.retryAfterSec)
      return { ok: false, reason: 'global_minute', status: 429, retryAfterSec: wait, message: `The demo is busy right now. Please try again in ${wait} seconds.` }
    }
  }
  metrics.inc('lumen_demo_cap_total', { result: 'allowed' })
  return { ok: true }
}

// What the public capacity counter shows. Reads only; never changes a counter.
export async function capacityStatus(now = new Date()) {
  const caps = demoCaps()
  const day = utcDay(now)
  let used: number | null = null
  const key = `lumen:cap:global:${day}`
  const raw = await withRedis((r) => r.get(key))
  if (raw !== null) used = Number(raw) || 0
  else used = mem().get(key) ?? 0
  const killed = process.env.DEMO_DISABLED === '1' || (await withRedis((r) => r.exists(KILL_KEY))) === 1
  return {
    enabled: caps.globalDaily > 0,
    dailyCap: caps.globalDaily || null,
    usedToday: caps.globalDaily > 0 ? used : null,
    remainingToday: caps.globalDaily > 0 ? Math.max(0, caps.globalDaily - (used ?? 0)) : null,
    paused: killed,
    resetsAt: nextUtcMidnight(now).toISOString(),
  }
}

export function resetDemoGuard(): void {
  g.__lumenDemoMem = undefined
}
