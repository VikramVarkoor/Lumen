import { describe, it, expect } from 'vitest'
import { redisSettings } from '@/lib/redis'

describe('Redis timeout settings', () => {
  it('default to 150ms per command and 400ms to wait for a starting connection', () => {
    delete process.env.REDIS_COMMAND_TIMEOUT_MS
    delete process.env.REDIS_READY_WAIT_MS
    expect(redisSettings()).toEqual({ commandTimeoutMs: 150, readyWaitMs: 400, connectTimeoutMs: 500, cooldownMs: 5000 })
  })

  it('can be raised for a slow or shared host', () => {
    process.env.REDIS_COMMAND_TIMEOUT_MS = '600'
    process.env.REDIS_READY_WAIT_MS = '2000'
    expect(redisSettings()).toMatchObject({ commandTimeoutMs: 600, readyWaitMs: 2000, connectTimeoutMs: 2000 })
  })

  it('ignores nonsense values and uses the defaults', () => {
    for (const bad of ['', 'abc', '0', '-5', 'NaN']) {
      process.env.REDIS_COMMAND_TIMEOUT_MS = bad
      process.env.REDIS_READY_WAIT_MS = bad
      expect(redisSettings()).toMatchObject({ commandTimeoutMs: 150, readyWaitMs: 400 })
    }
  })

  it('the connect timeout never drops below 500ms', () => {
    process.env.REDIS_READY_WAIT_MS = '100'
    expect(redisSettings().connectTimeoutMs).toBe(500)
  })
})
