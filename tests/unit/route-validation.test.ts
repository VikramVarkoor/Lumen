import { describe, it, expect, beforeEach } from 'vitest'
import { POST } from '@/app/api/query/route'
import { resetMemoryLimiter } from '@/lib/ratelimit'
import { ask, consume, readJson, makeRequest, freshIp } from '../helpers/route'
import type { ModelId } from '@/types'

// Request validation: no Redis, mock upstream, so these run anywhere.
const LLAMA = 'claude-sonnet-4-20250514' as ModelId

beforeEach(() => {
  process.env.MOCK_UPSTREAM = '1'
  process.env.MOCK_DELAY_MS = '1'
  process.env.TRUSTED_PROXY_HOPS = '1'
  delete process.env.REDIS_URL
  resetMemoryLimiter()
})

describe('POST /api/query validation', () => {
  const bad: [string, unknown][] = [
    ['empty query', { query: '', selectedModels: [LLAMA] }],
    ['whitespace-only query', { query: '   \n ', selectedModels: [LLAMA] }],
    ['non-string query', { query: 42, selectedModels: [LLAMA] }],
    ['missing query', { selectedModels: [LLAMA] }],
    ['no models', { query: 'hi', selectedModels: [] }],
    ['models not an array', { query: 'hi', selectedModels: LLAMA }],
    ['missing models', { query: 'hi' }],
    ['unknown model id', { query: 'hi', selectedModels: ['not-a-model'] }],
    ['one unknown among valid models', { query: 'hi', selectedModels: [LLAMA, 'nope'] }],
    ['non-string model entry', { query: 'hi', selectedModels: [LLAMA, 7] }],
    ['query over 8000 characters', { query: 'x'.repeat(8001), selectedModels: [LLAMA] }],
  ]

  it.each(bad)('rejects %s with 400 and a JSON body', async (_name, body) => {
    const res = await ask(POST, { body })
    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('x-request-id')).toBeTruthy()
    expect(await readJson(res)).toMatchObject({ error: 'Invalid request' })
  })

  it('rejects a body that is not JSON with 400', async () => {
    const res = await POST(makeRequest('this is not json', { 'x-forwarded-for': freshIp() }))
    expect(res.status).toBe(400)
    expect(await readJson(res)).toMatchObject({ error: 'Invalid JSON' })
  })

  it('accepts a query of exactly 8000 characters', async () => {
    const res = await ask(POST, { query: 'x'.repeat(8000), models: [LLAMA] })
    expect(res.status).toBe(200)
    await consume(res, [LLAMA])
  })

  it('treats duplicate models as one (the model is asked once)', async () => {
    const res = await ask(POST, { body: { query: 'hi', selectedModels: [LLAMA, LLAMA, LLAMA] } })
    expect(res.status).toBe(200)
    const { events } = await consume(res, [LLAMA])
    const speakers = new Set(events.filter((e) => e.type === 'response_chunk').map((e) => e.modelId))
    expect([...speakers]).toEqual([LLAMA])
  })

  it('a rejected request does not use up the rate-limit allowance of the next valid one', async () => {
    process.env.RATE_LIMIT_IP = '2'
    const ip = freshIp()
    // Validation (step 2) runs before the per-key limit (step 4), so bad bodies never reach it.
    for (let i = 0; i < 5; i++) expect((await ask(POST, { ip, body: { query: '', selectedModels: [LLAMA] } })).status).toBe(400)
    const ok = await ask(POST, { ip, models: [LLAMA] })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('ratelimit-remaining')).toBe('1')
    await consume(ok, [LLAMA])
  })
})
