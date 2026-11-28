import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { reserveSpend, capacityStatus, resetDemoGuard, demoCaps, demoGuardEnabled, nextUtcMidnight, KILL_KEY } from '@/lib/demoguard'
import { resetRedis } from '@/lib/redis'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { metrics } from '@/lib/metrics'
import { describeRedis, clearLumenKeys, newClient, TEST_REDIS_URL } from '../helpers/redis'

const noon = new Date('2026-12-01T12:00:00Z')
const spend = (ip: string, at = noon) => reserveSpend(ip, at)
const denied = (r: Awaited<ReturnType<typeof reserveSpend>>) => (r.ok ? null : r)

for (const mode of ['redis', 'memory'] as const) {
  const suite = mode === 'redis' ? describeRedis : (name: string, fn: () => void) => describe(name, fn)
  suite(`demo spending guard (${mode})`, () => {
    beforeEach(async () => {
      if (mode === 'redis') process.env.REDIS_URL = TEST_REDIS_URL
      else delete process.env.REDIS_URL
      await resetRedis()
      await clearLumenKeys().catch(() => {})
      resetDemoGuard()
      resetMemoryLimiter()
      metrics.reset()
    })
    afterAll(() => resetRedis())

    it('does nothing when no cap is configured', async () => {
      expect(demoGuardEnabled()).toBe(false)
      for (let i = 0; i < 50; i++) expect((await spend('1.1.1.1')).ok).toBe(true)
    })

    describe('global daily cap', () => {
      beforeEach(() => { process.env.GLOBAL_DAILY_QUERY_CAP = '3' })

      it('allows exactly the cap, then refuses with a plain message and the time until the reset', async () => {
        for (let i = 0; i < 3; i++) expect((await spend(`10.0.0.${i}`)).ok).toBe(true)
        const d = denied(await spend('10.0.0.9'))!
        expect(d.reason).toBe('global_daily')
        expect(d.status).toBe(429)
        expect(d.message).toMatch(/free demo capacity is used up/i)
        expect(d.message).toMatch(/resets at 00:00 UTC \(in 12h 0m\)/)
        expect(d.message).toMatch(/already answered .*still load instantly/i)
        expect(d.retryAfterSec).toBe(12 * 3600)
        expect(d.resetsAt).toBe('2026-12-02T00:00:00.000Z')
        expect(metrics.value('lumen_demo_cap_total', { result: 'allowed' })).toBe(3)
        expect(metrics.value('lumen_demo_cap_total', { result: 'global_daily' })).toBe(1)
      })

      it('lets exactly the cap through when 40 requests arrive at the same instant (no overshoot)', async () => {
        process.env.GLOBAL_DAILY_QUERY_CAP = '10'
        const out = await Promise.all(Array.from({ length: 40 }, (_, i) => spend(`10.1.0.${i}`)))
        expect(out.filter((r) => r.ok)).toHaveLength(10)
      })

      it('starts again at 00:00 UTC', async () => {
        for (let i = 0; i < 3; i++) await spend('1.1.1.1')
        expect((await spend('1.1.1.1')).ok).toBe(false)
        expect((await spend('1.1.1.1', new Date('2026-12-02T00:00:01Z'))).ok).toBe(true)
        // (time never goes backwards in real life; with Redis yesterday's counter is simply still there and still full)
        if (mode === 'redis') expect((await spend('1.1.1.1', new Date('2026-12-01T23:59:59Z'))).ok).toBe(false)
      })

      it('says how long is left, in hours and minutes or just minutes', async () => {
        for (let i = 0; i < 3; i++) await spend('1.1.1.1')
        const late = denied(await spend('1.1.1.1', new Date('2026-12-01T23:20:00Z')))!
        expect(late.message).toContain('in 40 min')
      })
    })

    describe('per-address daily cap', () => {
      beforeEach(() => { process.env.IP_DAILY_QUERY_CAP = '2' })

      it('stops one address without touching anyone else', async () => {
        expect((await spend('5.5.5.5')).ok).toBe(true)
        expect((await spend('5.5.5.5')).ok).toBe(true)
        const d = denied(await spend('5.5.5.5'))!
        expect(d.reason).toBe('ip_daily')
        expect(d.message).toMatch(/used your free answers for today from this network/i)
        expect((await spend('6.6.6.6')).ok).toBe(true)
      })

      it('a refused request does not use up the global allowance', async () => {
        process.env.GLOBAL_DAILY_QUERY_CAP = '3'
        await spend('5.5.5.5')
        await spend('5.5.5.5')
        for (let i = 0; i < 5; i++) await spend('5.5.5.5') // all refused
        expect((await capacityStatus(noon)).usedToday).toBe(2)
      })

      it('addresses are not stored in the clear in Redis keys', async () => {
        await spend('203.0.113.77')
        if (mode === 'redis') {
          const raw = newClient()
          const keys = await raw.keys('lumen:cap:*')
          raw.disconnect()
          expect(keys.length).toBeGreaterThan(0)
          expect(keys.join(' ')).not.toContain('203.0.113.77')
        }
      })
    })

    describe('global per-minute cap', () => {
      it('holds back a burst and says how long to wait', async () => {
        process.env.GLOBAL_QUERIES_PER_MINUTE = '2'
        expect((await spend('1.1.1.1')).ok).toBe(true)
        expect((await spend('2.2.2.2')).ok).toBe(true)
        const d = denied(await spend('3.3.3.3'))!
        expect(d.reason).toBe('global_minute')
        expect(d.status).toBe(429)
        expect(d.message).toMatch(/busy right now.*try again in \d+ seconds/i)
        expect(d.retryAfterSec).toBeGreaterThan(0)
        expect(d.retryAfterSec).toBeLessThanOrEqual(60)
      })
    })

    describe('kill switch', () => {
      it('DEMO_DISABLED=1 refuses everything with 503 and says it is paused', async () => {
        process.env.DEMO_DISABLED = '1'
        const d = denied(await spend('1.1.1.1'))!
        expect(d.reason).toBe('kill_switch')
        expect(d.status).toBe(503)
        expect(d.message).toMatch(/paused by its owner/i)
      })

      if (mode === 'redis') {
        it('the Redis key lumen:kill does the same without a restart, and removing it turns the demo back on', async () => {
          process.env.GLOBAL_DAILY_QUERY_CAP = '100'
          const raw = newClient()
          await raw.set(KILL_KEY, '1')
          expect(denied(await spend('1.1.1.1'))?.reason).toBe('kill_switch')
          await raw.del(KILL_KEY)
          raw.disconnect()
          expect((await spend('1.1.1.1')).ok).toBe(true)
        })
      }

      it('a refused request while paused uses nothing up', async () => {
        process.env.GLOBAL_DAILY_QUERY_CAP = '5'
        process.env.DEMO_DISABLED = '1'
        await spend('1.1.1.1')
        delete process.env.DEMO_DISABLED
        expect((await capacityStatus(noon)).usedToday).toBe(0)
      })
    })

    describe('what the public capacity counter shows', () => {
      it('reports the cap, what is used, what is left and when it resets', async () => {
        process.env.GLOBAL_DAILY_QUERY_CAP = '5'
        await spend('1.1.1.1')
        await spend('2.2.2.2')
        expect(await capacityStatus(noon)).toEqual({ enabled: true, dailyCap: 5, usedToday: 2, remainingToday: 3, paused: false, resetsAt: '2026-12-02T00:00:00.000Z' })
      })
      it('says plainly when there is no daily cap', async () => {
        expect(await capacityStatus(noon)).toMatchObject({ enabled: false, dailyCap: null, usedToday: null, remainingToday: null })
      })
      it('reading never changes a counter', async () => {
        process.env.GLOBAL_DAILY_QUERY_CAP = '5'
        for (let i = 0; i < 20; i++) await capacityStatus(noon)
        expect((await capacityStatus(noon)).usedToday).toBe(0)
      })
      it('shows the demo as paused', async () => {
        process.env.DEMO_DISABLED = '1'
        expect((await capacityStatus(noon)).paused).toBe(true)
      })
    })
  })
}

describe('demo guard settings', () => {
  it('are all off by default and ignore nonsense', () => {
    expect(demoCaps()).toEqual({ globalDaily: 0, ipDaily: 0, globalPerMinute: 0 })
    process.env.GLOBAL_DAILY_QUERY_CAP = 'many'
    process.env.IP_DAILY_QUERY_CAP = '-4'
    process.env.GLOBAL_QUERIES_PER_MINUTE = '0'
    expect(demoCaps()).toEqual({ globalDaily: 0, ipDaily: 0, globalPerMinute: 0 })
  })
  it('the reset time is the next UTC midnight, also across month and year ends', () => {
    expect(nextUtcMidnight(new Date('2026-12-31T18:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(nextUtcMidnight(new Date('2026-02-28T23:59:59Z')).toISOString()).toBe('2026-03-01T00:00:00.000Z')
  })
})
