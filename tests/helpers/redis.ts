import Redis from 'ioredis'
import { describe, it } from 'vitest'

// Integration tests need a real Redis. Start one with `npm run test:redis:up` (port 6390).
export const TEST_REDIS_URL = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6390'
export const REQUIRE_REDIS = process.env.REQUIRE_REDIS === '1'

async function probe(): Promise<boolean> {
  const r = new Redis(TEST_REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 800, retryStrategy: () => null })
  r.on('error', () => {})
  try {
    await r.connect()
    await r.ping()
    return true
  } catch {
    return false
  } finally {
    r.disconnect()
  }
}

export const redisReachable = await probe()

// Locally, integration suites are skipped when no Redis is reachable. With REQUIRE_REDIS=1 (CI) a
// missing Redis is a FAILURE, never a silent skip, so a green CI run really did run them.
export function describeRedis(name: string, fn: () => void) {
  if (redisReachable) return describe(name, fn)
  if (REQUIRE_REDIS) {
    return describe(name, () => {
      it('has a reachable Redis (REQUIRE_REDIS=1)', () => {
        throw new Error(`REQUIRE_REDIS=1 but no Redis reachable at ${TEST_REDIS_URL}. Run: npm run test:redis:up`)
      })
    })
  }
  return describe.skip(`${name} (skipped: no Redis at ${TEST_REDIS_URL}; run npm run test:redis:up)`, fn)
}

// An independent connection, like another app instance would have.
export function newClient(url = TEST_REDIS_URL): Redis {
  const r = new Redis(url, { maxRetriesPerRequest: 1 })
  r.on('error', () => {})
  return r
}

// Removes only keys this app creates (never FLUSHDB), so pointing the tests at a shared Redis by
// mistake cannot wipe anything else.
export async function clearLumenKeys(): Promise<void> {
  const r = newClient()
  try {
    const keys = await r.keys('lumen:*')
    if (keys.length) await r.del(...keys)
  } finally {
    r.disconnect()
  }
}

export async function lumenKeys(pattern = 'lumen:*'): Promise<string[]> {
  const r = newClient()
  try {
    return await r.keys(pattern)
  } finally {
    r.disconnect()
  }
}

export async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 4000, stepMs = 25): Promise<boolean> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await check()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return false
}
