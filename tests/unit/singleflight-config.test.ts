import { describe, it, expect } from 'vitest'
import { flightConfig, flightKeys } from '@/lib/singleflight'

describe('single-flight settings', () => {
  it('has the documented defaults', () => {
    expect(flightConfig()).toEqual({ enabled: true, leaseMs: 20_000, heartbeatMs: 5_000, pollMs: 200, waitMs: 50_000 })
  })

  it.each(['0', 'false', 'off', 'no', 'OFF'])('SINGLEFLIGHT=%s turns it off', (v) => {
    process.env.SINGLEFLIGHT = v
    expect(flightConfig().enabled).toBe(false)
  })

  it.each(['1', 'true', 'on', ''])('SINGLEFLIGHT=%j leaves it on', (v) => {
    process.env.SINGLEFLIGHT = v
    expect(flightConfig().enabled).toBe(true)
  })

  it('reads every setting from the environment', () => {
    process.env.SINGLEFLIGHT_LEASE_MS = '3000'
    process.env.SINGLEFLIGHT_HEARTBEAT_MS = '500'
    process.env.SINGLEFLIGHT_POLL_MS = '50'
    process.env.SINGLEFLIGHT_WAIT_MS = '9000'
    expect(flightConfig()).toEqual({ enabled: true, leaseMs: 3000, heartbeatMs: 500, pollMs: 50, waitMs: 9000 })
  })

  it('keeps the heartbeat below half the lease, so a healthy leader cannot lose its lock between beats', () => {
    process.env.SINGLEFLIGHT_LEASE_MS = '1000'
    process.env.SINGLEFLIGHT_HEARTBEAT_MS = '5000' // slower than the lease itself
    expect(flightConfig().heartbeatMs).toBeLessThan(500)
    process.env.SINGLEFLIGHT_LEASE_MS = '20000'
    process.env.SINGLEFLIGHT_HEARTBEAT_MS = '10000' // exactly half: still too slow
    expect(flightConfig().heartbeatMs).toBeLessThan(10_000)
  })

  it.each(['abc', '-5', '0', 'NaN'])('falls back to the default for the bad value %j', (v) => {
    process.env.SINGLEFLIGHT_LEASE_MS = v
    process.env.SINGLEFLIGHT_POLL_MS = v
    process.env.SINGLEFLIGHT_WAIT_MS = v
    const c = flightConfig()
    expect([c.leaseMs, c.pollMs, c.waitMs]).toEqual([20_000, 200, 50_000])
  })
})

describe('lock keys', () => {
  it('are derived from the cache key and live under their own prefix', () => {
    const k = flightKeys('lumen:cache:abc123')
    expect(k.lock).toBe('lumen:flight:lock:abc123')
    expect(k.skip).toBe('lumen:flight:skip:abc123')
  })

  it('keep mock-mode results apart from real ones', () => {
    expect(flightKeys('lumen:cache:mock:abc').lock).not.toBe(flightKeys('lumen:cache:abc').lock)
  })

  it('differ for different queries', () => {
    expect(flightKeys('lumen:cache:aaa').lock).not.toBe(flightKeys('lumen:cache:bbb').lock)
  })
})
