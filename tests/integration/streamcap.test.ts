import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { acquireStream, resetStreamCaps, streamCapConfig } from '@/lib/streamcap'
import { resetRedis } from '@/lib/redis'
import { metrics } from '@/lib/metrics'
import { describeRedis, clearLumenKeys, newClient, TEST_REDIS_URL } from '../helpers/redis'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const open = async (ip: string, n: number) => Promise.all(Array.from({ length: n }, () => acquireStream(ip)))

// The same behaviour must hold with Redis (shared across replicas) and without it (this process only).
for (const mode of ['redis', 'memory'] as const) {
  const suite = mode === 'redis' ? describeRedis : (name: string, fn: () => void) => describe(name, fn)
  suite(`open-stream caps (${mode})`, () => {
    beforeEach(async () => {
      if (mode === 'redis') process.env.REDIS_URL = TEST_REDIS_URL
      else delete process.env.REDIS_URL
      process.env.MAX_STREAMS_PER_IP = '3'
      process.env.MAX_STREAMS_GLOBAL = '5'
      await resetRedis()
      await clearLumenKeys().catch(() => {})
      resetStreamCaps()
      metrics.reset()
    })
    afterAll(() => resetRedis())

    it('one address may hold only MAX_STREAMS_PER_IP streams open; the next is refused', async () => {
      const slots = await open('9.9.9.9', 3)
      expect(slots.every((s) => s.ok)).toBe(true)
      const fourth = await acquireStream('9.9.9.9')
      expect(fourth).toEqual({ ok: false, scope: 'ip' })
      expect(metrics.value('lumen_stream_cap_total', { result: 'rejected_ip' })).toBe(1)
    })

    it('another address is not affected by it', async () => {
      await open('9.9.9.9', 3)
      expect((await acquireStream('8.8.8.8')).ok).toBe(true)
    })

    it('releasing a slot makes room again, and releasing twice frees only one', async () => {
      const slots = await open('9.9.9.9', 3)
      const s = slots[0]
      if (!s.ok) throw new Error('expected a slot')
      await s.release()
      await s.release()
      expect((await acquireStream('9.9.9.9')).ok).toBe(true)
      expect((await acquireStream('9.9.9.9')).ok).toBe(false) // still only one slot was freed
    })

    it('there is also a ceiling across all addresses together', async () => {
      await open('1.1.1.1', 3)
      await open('2.2.2.2', 2)
      expect(await acquireStream('3.3.3.3')).toEqual({ ok: false, scope: 'global' })
      expect(metrics.value('lumen_stream_cap_total', { result: 'rejected_global' })).toBe(1)
    })

    it('a refused request takes no slot', async () => {
      await open('9.9.9.9', 3)
      await acquireStream('9.9.9.9')
      await acquireStream('9.9.9.9')
      const other = await open('7.7.7.7', 2) // global has room for exactly 2 more
      expect(other.every((s) => s.ok)).toBe(true)
    })

    it('exactly the limit gets through when 40 requests arrive at the same instant', async () => {
      process.env.MAX_STREAMS_PER_IP = '7'
      process.env.MAX_STREAMS_GLOBAL = '0'
      const results = await open('6.6.6.6', 40)
      expect(results.filter((r) => r.ok)).toHaveLength(7)
    })

    it('a slot whose server died without releasing it expires on its own', async () => {
      process.env.STREAM_SLOT_TTL_MS = '150'
      process.env.MAX_STREAMS_PER_IP = '1'
      expect((await acquireStream('5.5.5.5')).ok).toBe(true)
      expect((await acquireStream('5.5.5.5')).ok).toBe(false)
      await sleep(250)
      expect((await acquireStream('5.5.5.5')).ok).toBe(true)
    })

    it('a limit of 0 means no limit for that scope', async () => {
      process.env.MAX_STREAMS_PER_IP = '0'
      process.env.MAX_STREAMS_GLOBAL = '0'
      expect((await open('4.4.4.4', 50)).every((s) => s.ok)).toBe(true)
    })

    it('counts allowed streams', async () => {
      await open('9.9.9.9', 2)
      expect(metrics.value('lumen_stream_cap_total', { result: 'allowed' })).toBe(2)
    })
  })
}

describe('stream cap settings', () => {
  it('has safe defaults and ignores nonsense', () => {
    expect(streamCapConfig()).toEqual({ perIp: 4, global: 60, ttlMs: 130_000 })
    process.env.MAX_STREAMS_PER_IP = 'abc'
    process.env.MAX_STREAMS_GLOBAL = '-3'
    expect(streamCapConfig()).toMatchObject({ perIp: 4, global: 60 })
  })
})

describeRedis('open-stream caps: Redis really is the shared referee', () => {
  it('a second app instance sees the first one\'s streams', async () => {
    process.env.REDIS_URL = TEST_REDIS_URL
    process.env.MAX_STREAMS_PER_IP = '2'
    process.env.MAX_STREAMS_GLOBAL = '0'
    await resetRedis()
    await clearLumenKeys()
    resetStreamCaps()
    await open('10.0.0.1', 2)
    resetStreamCaps() // forget this process's own memory: only Redis can know about those two
    expect((await acquireStream('10.0.0.1')).ok).toBe(false)
    const raw = newClient()
    expect((await raw.keys('lumen:streams:*')).length).toBeGreaterThan(0)
    raw.disconnect()
  })
})
