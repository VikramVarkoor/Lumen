import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { GET } from '@/app/api/metrics/route'
import { POST } from '@/app/api/query/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { resetRedis } from '@/lib/redis'
import { metrics } from '@/lib/metrics'
import { resetDrain, startDrain } from '@/lib/drain'
import { ask, consume, freshIp } from '../helpers/route'
import { resetFakeSupabase } from '../helpers/fakeSupabase'

vi.mock('@/lib/db/supabase', async () => (await import('../helpers/fakeSupabase')).supabaseMock)

const TOKEN = 'a-long-random-token-for-tests-0123456789'
const setEnv = (k: string, v: string | undefined) => {
  if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]
  else (process.env as Record<string, string | undefined>)[k] = v
}
const scrape = (opts: { token?: string; ip?: string; path?: string; header?: string } = {}) =>
  GET(
    new NextRequest(`http://localhost/api/metrics${opts.path ?? ''}`, {
      headers: {
        'x-forwarded-for': opts.ip ?? freshIp(),
        ...(opts.header !== undefined ? { authorization: opts.header } : opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
    })
  )

beforeEach(async () => {
  delete process.env.REDIS_URL
  process.env.TRUSTED_PROXY_HOPS = '1'
  setEnv('METRICS_TOKEN', undefined)
  setEnv('NODE_ENV', 'test')
  await resetRedis()
  resetMemoryLimiter()
  resetFakeSupabase()
  resetDrain()
  metrics.reset()
})

describe('with a token configured', () => {
  beforeEach(() => setEnv('METRICS_TOKEN', TOKEN))

  it('serves the right token', async () => {
    const res = await scrape({ token: TOKEN })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.text()).toContain('# TYPE lumen_requests_total counter')
  })

  it.each([
    ['no Authorization header', undefined],
    ['an empty bearer value', 'Bearer '],
    ['the wrong token', 'Bearer not-the-token'],
    ['a token that is a prefix of the right one', `Bearer ${TOKEN.slice(0, 10)}`],
    ['the right token with something added', `Bearer ${TOKEN}x`],
    ['a much longer wrong token', `Bearer ${'z'.repeat(5000)}`],
    ['the right token without the word Bearer', TOKEN],
    ['basic auth', `Basic ${Buffer.from(`u:${TOKEN}`).toString('base64')}`],
  ])('rejects %s with 401', async (_name, header) => {
    const res = await scrape({ header: header ?? '' })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer')
    const text = await res.text()
    expect(text).not.toContain('lumen_')
    expect(text).not.toContain(TOKEN)
  })

  it('works in production too', async () => {
    setEnv('NODE_ENV', 'production')
    expect((await scrape({ token: TOKEN })).status).toBe(200)
    expect((await scrape({ token: 'nope' })).status).toBe(401)
  })
})

describe('without a token', () => {
  it('in PRODUCTION refuses to serve (503), whatever the request carries', async () => {
    setEnv('NODE_ENV', 'production')
    for (const r of [scrape(), scrape({ token: 'anything' }), scrape({ path: '?format=json' })]) {
      const res = await r
      expect(res.status).toBe(503)
      const text = await res.text()
      expect(text).toMatch(/METRICS_TOKEN/)
      expect(text).not.toContain('lumen_requests_total') // nothing leaks
    }
  })

  it('an EMPTY token counts as no token in production', async () => {
    setEnv('NODE_ENV', 'production')
    setEnv('METRICS_TOKEN', '')
    expect((await scrape()).status).toBe(503)
  })

  it('in development serves openly, so a plain curl works', async () => {
    const res = await scrape()
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('lumen_requests_total')
  })
})

describe('the rate limit', () => {
  beforeEach(() => setEnv('METRICS_TOKEN', TOKEN))

  it('allows METRICS_RATE_LIMIT scrapes a minute per IP, then 429 with Retry-After', async () => {
    process.env.METRICS_RATE_LIMIT = '3'
    const ip = freshIp()
    const codes: number[] = []
    for (let i = 0; i < 5; i++) codes.push((await scrape({ token: TOKEN, ip })).status)
    expect(codes).toEqual([200, 200, 200, 429, 429])
    const blocked = await scrape({ token: TOKEN, ip })
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('applies BEFORE the token check, so the token cannot be guessed by hammering', async () => {
    process.env.METRICS_RATE_LIMIT = '3'
    const ip = freshIp()
    const codes: number[] = []
    for (let i = 0; i < 6; i++) codes.push((await scrape({ token: `guess-${i}`, ip })).status)
    expect(codes).toEqual([401, 401, 401, 429, 429, 429])
    // And once blocked, even the RIGHT token gets no answer from this IP until the window passes.
    expect((await scrape({ token: TOKEN, ip })).status).toBe(429)
  })

  it('is per IP: one noisy address does not block another', async () => {
    process.env.METRICS_RATE_LIMIT = '2'
    const noisy = freshIp()
    for (let i = 0; i < 4; i++) await scrape({ token: TOKEN, ip: noisy })
    expect((await scrape({ token: TOKEN, ip: noisy })).status).toBe(429)
    expect((await scrape({ token: TOKEN })).status).toBe(200)
  })

  it('defaults to 30 a minute', async () => {
    const ip = freshIp()
    let last = 0
    for (let i = 0; i < 31; i++) last = (await scrape({ token: TOKEN, ip })).status
    expect(last).toBe(429)
  })

  it('is counted in its own metric label', async () => {
    await scrape({ token: TOKEN })
    expect(metrics.value('lumen_ratelimit_total', { tier: 'metrics_ip', result: 'allowed', mode: 'memory' })).toBe(1)
  })
})

describe('what it reports', () => {
  beforeEach(() => setEnv('METRICS_TOKEN', TOKEN))

  it('real traffic shows up (a query changes the counters and the histogram)', async () => {
    process.env.MOCK_UPSTREAM = '1'
    process.env.MOCK_DELAY_MS = '20'
    await consume(await ask(POST, { query: 'metrics smoke' }))
    const text = await (await scrape({ token: TOKEN })).text()
    expect(text).toContain('lumen_requests_total{outcome="ok"} 1')
    expect(text).toMatch(/lumen_request_duration_ms_count 1\n/)
    expect(text).toContain('lumen_cache_total{result="miss"} 1')
    expect(text).toContain('lumen_inflight_streams 0')
  })

  it('?format=json returns the same numbers as JSON', async () => {
    metrics.inc('lumen_cache_total', { result: 'hit' }, 4)
    const res = await scrape({ token: TOKEN, path: '?format=json' })
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = await res.json()
    expect(body.counters['lumen_cache_total{result=hit}']).toBe(4)
    expect(body).toHaveProperty('gauges')
    expect(body).toHaveProperty('histograms')
  })

  it('includes the single-flight and draining metrics with help text', async () => {
    const text = await (await scrape({ token: TOKEN })).text()
    for (const name of ['lumen_singleflight_total', 'lumen_singleflight_waiting', 'lumen_draining']) {
      expect(text).toContain(`# HELP ${name} `)
    }
  })

  it('lumen_draining is 0 normally and 1 once the server is shutting down', async () => {
    expect(await (await scrape({ token: TOKEN })).text()).toContain('\nlumen_draining 0\n')
    startDrain({ graceMs: 5000, exit: vi.fn(), pollMs: 10 })
    expect(await (await scrape({ token: TOKEN })).text()).toContain('\nlumen_draining 1\n')
  })

  it('never contains the token, an IP address or a query', async () => {
    process.env.MOCK_UPSTREAM = '1'
    process.env.MOCK_DELAY_MS = '10'
    const ip = '203.0.113.77'
    await consume(await ask(POST, { query: 'my secret question about alice@example.com', ip }))
    const text = await (await scrape({ token: TOKEN })).text()
    for (const secret of [TOKEN, ip, 'secret question', 'alice@example.com']) expect(text).not.toContain(secret)
  })
})
