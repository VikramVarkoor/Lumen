import Redis from 'ioredis'
import { log } from '@/lib/log'

// Redis is an optimisation, never a dependency: every caller must cope with `null`.
//
// Failure handling has two layers:
//  1. Per-command: short timeout + no offline queue, so a dead Redis rejects in
//     milliseconds instead of hanging a user request.
//  2. Circuit breaker: after a failure we skip Redis entirely for COOLDOWN_MS, so a
//     dead Redis does not add ~150 ms to every single request.
//
// The two timeouts are settings, not constants, because they are a trade-off that depends on the host:
//  - REDIS_COMMAND_TIMEOUT_MS (default 150): how long one command may take before it counts as a failure.
//  - REDIS_READY_WAIT_MS (default 400): how long the first call waits for a connection that is still starting.
// Too tight on a starved host (a small shared VM) and a HEALTHY Redis gets written off: the limiter
// drops to per-instance memory, whose counters start from zero, so users briefly get a fresh allowance.
// Too loose and a really dead Redis delays requests longer before the breaker takes over.
const DEFAULT_COMMAND_TIMEOUT_MS = 150
const DEFAULT_READY_WAIT_MS = 400
const COOLDOWN_MS = 5_000

const positiveMs = (raw: string | undefined, fallback: number) => {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function redisSettings() {
  const commandTimeoutMs = positiveMs(process.env.REDIS_COMMAND_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS)
  const readyWaitMs = positiveMs(process.env.REDIS_READY_WAIT_MS, DEFAULT_READY_WAIT_MS)
  return { commandTimeoutMs, readyWaitMs, connectTimeoutMs: Math.max(500, readyWaitMs), cooldownMs: COOLDOWN_MS }
}

const g = globalThis as unknown as {
  __lumenRedis?: Redis
  __lumenRedisOpenUntil?: number
}

export function redisConfigured(): boolean {
  return Boolean(process.env.REDIS_URL)
}

// Lazily created (never at import time) so `next build` does not try to connect.
function client(): Redis | null {
  const url = process.env.REDIS_URL
  if (!url) return null
  if (!g.__lumenRedis) {
    const cfg = redisSettings()
    const r = new Redis(url, {
      commandTimeout: cfg.commandTimeoutMs,
      connectTimeout: cfg.connectTimeoutMs,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false, // fail fast while disconnected instead of buffering
      retryStrategy: (times) => Math.min(times * 200, 2_000), // reconnect in background
    })
    // Without a listener, ioredis would throw on every connection error.
    r.on('error', (err) => log('redis_error', { message: err.message }))
    r.on('ready', () => log('redis_ready'))
    r.on('close', () => log('redis_closed'))
    g.__lumenRedis = r
  }
  return g.__lumenRedis
}

export function redisAvailable(): boolean {
  return redisConfigured() && Date.now() >= (g.__lumenRedisOpenUntil ?? 0)
}

// A connection that is still being established is worth a very short wait: without it, the first
// request after boot races the connection, fails, trips the breaker, and everything runs on the
// fallback for 5 seconds although Redis is healthy. A connection that is reconnecting after a
// failure is NOT waited for, so an outage never slows requests down.
//
// The wait is a trade-off. Too short, and a slow machine (CPU-starved, a remote Redis) gives up on a
// healthy connection and runs on the fallback for the 5s cooldown. Too long, and a Redis that is truly
// down at boot delays the first request. It is paid at most once: after it, the breaker takes over.
// The default (400ms, REDIS_READY_WAIT_MS) is comfortably above a loaded laptop's connect time (a 150ms
// wait was seen to fall short once in 20 full runs) and still small next to an LLM request.
function waitUntilReady(r: Redis): Promise<boolean> {
  if (r.status === 'ready') return Promise.resolve(true)
  if (r.status !== 'connecting' && r.status !== 'connect') return Promise.resolve(false)
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      r.off('ready', onReady)
      r.off('close', onClose)
      resolve(ok)
    }
    const onReady = () => finish(true)
    const onClose = () => finish(false)
    const timer = setTimeout(() => finish(r.status === 'ready'), redisSettings().readyWaitMs)
    r.once('ready', onReady)
    r.once('close', onClose)
  })
}

// Runs `fn` against Redis. Returns null if Redis is unconfigured, the breaker is
// open, or the command fails. Callers treat null as "Redis said nothing".
export async function withRedis<T>(fn: (r: Redis) => Promise<T>): Promise<T | null> {
  if (!redisAvailable()) return null
  const r = client()
  if (!r) return null
  try {
    if (!(await waitUntilReady(r))) throw new Error(`redis not ready (${r.status})`)
    return await fn(r)
  } catch (err) {
    g.__lumenRedisOpenUntil = Date.now() + COOLDOWN_MS
    log('redis_command_failed', {
      message: err instanceof Error ? err.message : String(err),
      breakerOpenMs: COOLDOWN_MS,
    })
    return null
  }
}

// For tests: drop the shared client and close the circuit breaker, so the next call reconnects
// using whatever REDIS_URL is set at that moment.
export async function resetRedis(): Promise<void> {
  const r = g.__lumenRedis
  g.__lumenRedis = undefined
  g.__lumenRedisOpenUntil = 0
  if (r) {
    r.removeAllListeners()
    r.on('error', () => {}) // a closing client may still emit; do not let it throw
    r.disconnect()
  }
}

export type RedisState = 'up' | 'down' | 'disabled'

export async function redisState(): Promise<RedisState> {
  if (!redisConfigured()) return 'disabled'
  const pong = await withRedis((r) => r.ping())
  return pong === 'PONG' ? 'up' : 'down'
}
