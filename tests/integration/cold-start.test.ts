import { it, expect, afterAll } from 'vitest'
import { randomUUID } from 'crypto'
import { checkLimit } from '@/lib/ratelimit'
import { getCached, setCached, buildCacheKey } from '@/lib/cache'
import { resetRedis } from '@/lib/redis'
import { describeRedis, TEST_REDIS_URL, clearLumenKeys } from '../helpers/redis'
import { loggedEvents } from '../helpers/route'
import type { ModelId } from '@/types'

// The very first Redis call after the app boots races the connection. Redis is configured with no
// offline queue (fail fast), so an early call used to fail, trip the circuit breaker, and push every
// request onto the fallback for the next 5 seconds even though Redis was perfectly healthy.
describeRedis('cold start', () => {
  afterAll(() => resetRedis())

  it.each([1, 2, 3])('the first call after startup is served by Redis, not the fallback (attempt %i)', async () => {
    process.env.REDIS_URL = TEST_REDIS_URL
    await resetRedis() // a brand-new client, exactly like a freshly booted server
    await clearLumenKeys()

    const limit = await checkLimit(`cold:${randomUUID()}`, 5, 3_600_000)
    expect(limit.mode, `redis log lines: ${JSON.stringify(loggedEvents().filter((e) => String(e.event).startsWith('redis')))}`).toBe('redis')

    const k = buildCacheKey(`cold ${randomUUID()}`, ['gpt-4o' as ModelId])
    expect(await setCached(k, { responses: [], agreement: { score: 0, label: 'low', breakdown: [] }, synthesis: 's', verdict: null })).toBe(true)
    expect((await getCached(k))?.synthesis).toBe('s')
  })
})
