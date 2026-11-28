import { randomUUID } from 'crypto'
import { withRedis } from '@/lib/redis'
import { shortHash } from '@/lib/log'
import { metrics } from '@/lib/metrics'

// Caps on OPEN streams, so a client cannot hold hundreds of connections (each one a running answer or a waiting
// follower) and starve everyone else.
//   MAX_STREAMS_PER_IP  default 4   one address may have this many streams open at once (0 = no limit)
//   MAX_STREAMS_GLOBAL  default 60  this many in total across all addresses and all replicas (0 = no limit)
//
// Each open stream is a member of a Redis sorted set scored by its own expiry time, so a stream whose server
// died without releasing its slot disappears by itself after STREAM_SLOT_TTL_MS (default 130 s, just above the
// longest a request can run). With no Redis the same counting is done in this process only.

const num = (raw: string | undefined, fallback: number) => {
  const n = Number(raw)
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : fallback
}
export const streamCapConfig = () => ({
  perIp: num(process.env.MAX_STREAMS_PER_IP, 4),
  global: num(process.env.MAX_STREAMS_GLOBAL, 60),
  ttlMs: num(process.env.STREAM_SLOT_TTL_MS, 130_000),
})

const LUA = `
local now = tonumber(ARGV[1]); local ttl = tonumber(ARGV[2]); local id = ARGV[3]
local perIp = tonumber(ARGV[4]); local glob = tonumber(ARGV[5])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if perIp > 0 and redis.call('ZCARD', KEYS[1]) >= perIp then return 1 end
if glob > 0 and redis.call('ZCARD', KEYS[2]) >= glob then return 2 end
redis.call('ZADD', KEYS[1], now + ttl, id)
redis.call('ZADD', KEYS[2], now + ttl, id)
redis.call('PEXPIRE', KEYS[1], ttl + 1000)
redis.call('PEXPIRE', KEYS[2], ttl + 1000)
return 0`

const g = globalThis as unknown as { __lumenStreamSlots?: Map<string, Map<string, number>> }
const slots = () => (g.__lumenStreamSlots ??= new Map())

function memTake(scope: string, id: string, limit: number, now: number, ttl: number, dryRun: boolean): boolean {
  const m = slots().get(scope) ?? new Map<string, number>()
  for (const [k, exp] of m) if (exp <= now) m.delete(k)
  if (limit > 0 && m.size >= limit) {
    slots().set(scope, m)
    return false
  }
  if (!dryRun) m.set(id, now + ttl)
  slots().set(scope, m)
  return true
}

export type StreamSlot = { ok: true; release: () => Promise<void> } | { ok: false; scope: 'ip' | 'global' }

export async function acquireStream(ip: string): Promise<StreamSlot> {
  const cfg = streamCapConfig()
  if (cfg.perIp === 0 && cfg.global === 0) return { ok: true, release: async () => {} }
  const id = randomUUID()
  const ipKey = `lumen:streams:ip:${shortHash(ip)}`
  const globalKey = 'lumen:streams:all'
  const now = Date.now()

  const verdict = await withRedis((r) => r.eval(LUA, 2, ipKey, globalKey, String(now), String(cfg.ttlMs), id, String(cfg.perIp), String(cfg.global)))
  let rejected: 'ip' | 'global' | null = null
  let viaRedis = false
  if (verdict === null) {
    // Redis is unavailable: count in this process instead (a cap per replica is still a cap).
    if (!memTake(ipKey, id, cfg.perIp, now, cfg.ttlMs, true)) rejected = 'ip'
    else if (!memTake(globalKey, id, cfg.global, now, cfg.ttlMs, true)) rejected = 'global'
    else {
      memTake(ipKey, id, 0, now, cfg.ttlMs, false)
      memTake(globalKey, id, 0, now, cfg.ttlMs, false)
    }
  } else {
    viaRedis = true
    if (verdict === 1) rejected = 'ip'
    else if (verdict === 2) rejected = 'global'
  }

  if (rejected) {
    metrics.inc('lumen_stream_cap_total', { result: rejected === 'ip' ? 'rejected_ip' : 'rejected_global' })
    return { ok: false, scope: rejected }
  }
  metrics.inc('lumen_stream_cap_total', { result: 'allowed' })
  let released = false
  return {
    ok: true,
    release: async () => {
      if (released) return
      released = true
      slots().get(ipKey)?.delete(id)
      slots().get(globalKey)?.delete(id)
      if (viaRedis) await withRedis((r) => r.multi().zrem(ipKey, id).zrem(globalKey, id).exec())
    },
  }
}

// For tests.
export function resetStreamCaps(): void {
  g.__lumenStreamSlots = undefined
}
