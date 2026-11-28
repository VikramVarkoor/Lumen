import { it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { GET } from '@/app/api/health/route'
import { resetRedis } from '@/lib/redis'
import { describeRedis, TEST_REDIS_URL } from '../helpers/redis'
import { ChaosProxy } from '../helpers/proxy'

describeRedis('GET /api/health', () => {
  let proxy: ChaosProxy | null = null
  beforeEach(() => resetRedis())
  afterEach(async () => {
    await proxy?.kill()
    proxy = null
    await resetRedis()
  })
  afterAll(() => resetRedis())

  it('reports redis "up" with a real Redis', async () => {
    process.env.REDIS_URL = TEST_REDIS_URL
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok', redis: 'up' })
  })

  it('reports redis "disabled" when none is configured', async () => {
    delete process.env.REDIS_URL
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok', redis: 'disabled' })
  })

  it('reports redis "down" when it dies, but still answers 200 (Docker must not restart a healthy app)', async () => {
    proxy = ChaosProxy.fromUrl(TEST_REDIS_URL)
    await proxy.start()
    process.env.REDIS_URL = proxy.url
    expect((await (await GET()).json()).redis).toBe('up')
    await proxy.kill()
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok', redis: 'down' })
  })

  it('reports the mock flag', async () => {
    process.env.MOCK_UPSTREAM = '1'
    delete process.env.REDIS_URL
    expect((await (await GET()).json()).mock).toBe(true)
  })
})
