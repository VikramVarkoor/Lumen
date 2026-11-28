import { it, expect, beforeEach, afterAll } from 'vitest'
import { getCached, setCached, buildCacheKey, type CachedResult } from '@/lib/cache'
import { resetRedis } from '@/lib/redis'
import { describeRedis, newClient, clearLumenKeys, TEST_REDIS_URL } from '../helpers/redis'
import type { ModelId } from '@/types'

const LLAMA = 'claude-sonnet-4-20250514' as ModelId

const entry = (tag = 'a'): CachedResult => ({
  responses: [{ modelId: LLAMA, content: `answer ${tag} ünï ✓`, durationMs: 12 }],
  agreement: { score: 50, label: 'medium', breakdown: [] },
  synthesis: `synthesis ${tag}`,
  verdict: null,
})

describeRedis('cache store on a real Redis', () => {
  beforeEach(async () => {
    process.env.REDIS_URL = TEST_REDIS_URL
    await resetRedis()
    await clearLumenKeys()
  })
  afterAll(() => resetRedis())

  it('stores and returns an entry unchanged (including non-ASCII text)', async () => {
    const k = buildCacheKey('round trip', [LLAMA])
    expect(await setCached(k, entry())).toBe(true)
    expect(await getCached(k)).toEqual(entry())
  })

  it('misses on a key that was never set', async () => {
    expect(await getCached(buildCacheKey('never stored', [LLAMA]))).toBeNull()
  })

  it('applies the configured TTL', async () => {
    process.env.CACHE_TTL_SECONDS = '5'
    const k = buildCacheKey('ttl', [LLAMA])
    await setCached(k, entry())
    const r = newClient()
    const ttl = await r.pttl(k)
    r.disconnect()
    expect(ttl).toBeGreaterThan(3000)
    expect(ttl).toBeLessThanOrEqual(5000)
  })

  it('really expires: a miss after the TTL', async () => {
    process.env.CACHE_TTL_SECONDS = '1'
    const k = buildCacheKey('expires', [LLAMA])
    await setCached(k, entry())
    expect(await getCached(k)).not.toBeNull()
    await new Promise((r) => setTimeout(r, 1700)) // generous margin over 1s
    expect(await getCached(k)).toBeNull()
  })

  it('overwriting an entry replaces the value and restarts the TTL', async () => {
    process.env.CACHE_TTL_SECONDS = '10'
    const k = buildCacheKey('overwrite', [LLAMA])
    await setCached(k, entry('first'))
    const r = newClient()
    await r.pexpire(k, 2000) // pretend the old entry is nearly expired
    await setCached(k, entry('second'))
    expect((await getCached(k))?.synthesis).toBe('synthesis second')
    expect(await r.pttl(k)).toBeGreaterThan(5000)
    r.disconnect()
  })

  it('invalidation: deleting the key is a miss, and other entries are untouched', async () => {
    const k1 = buildCacheKey('one', [LLAMA])
    const k2 = buildCacheKey('two', [LLAMA])
    await setCached(k1, entry('1'))
    await setCached(k2, entry('2'))
    const r = newClient()
    await r.del(k1)
    r.disconnect()
    expect(await getCached(k1)).toBeNull()
    expect((await getCached(k2))?.synthesis).toBe('synthesis 2')
  })

  it('invalidation: a changed question, model set or upstream setting is a different key, so a different (empty) entry', async () => {
    const k = buildCacheKey('same question', [LLAMA])
    await setCached(k, entry())
    expect(await getCached(buildCacheKey('same question!', [LLAMA]))).toBeNull()
    expect(await getCached(buildCacheKey('same question', [LLAMA, 'gpt-4o' as ModelId]))).toBeNull()
    process.env.MOCK_UPSTREAM = '1'
    expect(await getCached(buildCacheKey('same question', [LLAMA]))).toBeNull() // different upstream fingerprint and prefix
  })

  it('treats corrupt or malformed entries as a miss instead of throwing', async () => {
    const r = newClient()
    const bad = buildCacheKey('corrupt', [LLAMA])
    const partial = buildCacheKey('partial', [LLAMA])
    await r.set(bad, '{this is not json')
    await r.set(partial, JSON.stringify({ synthesis: 'no responses array' }))
    r.disconnect()
    expect(await getCached(bad)).toBeNull()
    expect(await getCached(partial)).toBeNull()
  })

  it('without REDIS_URL it fails open: getCached misses and setCached returns false, nothing throws', async () => {
    delete process.env.REDIS_URL
    await resetRedis()
    const k = buildCacheKey('no redis', [LLAMA])
    expect(await setCached(k, entry())).toBe(false)
    expect(await getCached(k)).toBeNull()
  })
})
