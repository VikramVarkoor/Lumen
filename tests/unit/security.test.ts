import { describe, it, expect } from 'vitest'
import { readJsonLimited, originAllowed } from '@/lib/security'

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/query', { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers }, duplex: 'half' } as RequestInit)

describe('readJsonLimited', () => {
  it('parses a normal body', async () => {
    expect(await readJsonLimited(post('{"a":1}'), 1024)).toEqual({ ok: true, value: { a: 1 } })
  })

  it('refuses at once when Content-Length already says it is too big (nothing is read)', async () => {
    const body = new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode('x')) } })
    const req = post(body, { 'content-length': '999999' })
    expect(await readJsonLimited(req, 1024)).toEqual({ ok: false, status: 413, reason: 'too_large' })
    expect(req.bodyUsed).toBe(false) // the body was never even opened
  })

  it('stops reading a body that has no Content-Length but keeps going (chunked)', async () => {
    let chunks = 0
    const body = new ReadableStream({
      pull(c) {
        chunks++
        c.enqueue(new TextEncoder().encode('x'.repeat(512)))
        if (chunks > 10_000) c.close()
      },
    })
    const out = await readJsonLimited(post(body), 2048)
    expect(out).toEqual({ ok: false, status: 413, reason: 'too_large' })
    expect(chunks).toBeLessThan(20) // it gave up after a few KB, it did not drain an unbounded stream
  })

  it('a Content-Length that lies low is still caught by the byte count', async () => {
    const out = await readJsonLimited(post('y'.repeat(5000), { 'content-length': '10' }), 1024)
    expect(out.ok).toBe(false)
  })

  it('accepts a body exactly at the limit and refuses one byte over', async () => {
    const exact = JSON.stringify({ q: 'a'.repeat(100) })
    expect((await readJsonLimited(post(exact), exact.length)).ok).toBe(true)
    expect(await readJsonLimited(post(exact), exact.length - 1)).toMatchObject({ ok: false, status: 413 })
  })

  it.each(['{not json', '', '{"a":', 'undefined'])('reports malformed JSON %j as 400', async (b) => {
    expect(await readJsonLimited(post(b), 1024)).toEqual({ ok: false, status: 400, reason: 'bad_json' })
  })

  it('reports a request with no body as 400', async () => {
    expect(await readJsonLimited(new Request('http://localhost/api/query', { method: 'POST' }), 1024)).toMatchObject({ ok: false, status: 400 })
  })

  it('handles multi-byte characters split across chunks', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ t: '日本語😀' }))
    const body = new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 9)); c.enqueue(bytes.slice(9)); c.close() } })
    expect(await readJsonLimited(post(body), 1024)).toEqual({ ok: true, value: { t: '日本語😀' } })
  })
})

describe('originAllowed', () => {
  const req = (h: Record<string, string>) => new Request('https://app.example/api/query', { method: 'POST', headers: h })

  it('lets requests with no Origin through (curl, health checks, servers)', () => {
    expect(originAllowed(req({ host: 'app.example' }))).toBe(true)
  })
  it('lets a same-site browser request through', () => {
    expect(originAllowed(req({ host: 'app.example', origin: 'https://app.example' }))).toBe(true)
  })
  it('uses X-Forwarded-Host when a proxy rewrote Host', () => {
    expect(originAllowed(req({ host: 'internal:3000', 'x-forwarded-host': 'app.example', origin: 'https://app.example' }))).toBe(true)
  })
  it('refuses a browser request that comes from another site', () => {
    expect(originAllowed(req({ host: 'app.example', origin: 'https://evil.example' }))).toBe(false)
  })
  it.each(['null', 'not a url', 'https://app.example.evil.example', 'https://evil.example/app.example'])('refuses the odd Origin %j', (origin) => {
    expect(originAllowed(req({ host: 'app.example', origin }))).toBe(false)
  })
  it('accepts the exact origins listed in ALLOWED_ORIGINS, and only those', () => {
    process.env.ALLOWED_ORIGINS = 'https://d111.cloudfront.net, https://lumen-ten-psi.vercel.app/'
    expect(originAllowed(req({ host: 'ec2-1-2-3-4.compute.amazonaws.com', origin: 'https://d111.cloudfront.net' }))).toBe(true)
    expect(originAllowed(req({ host: 'x', origin: 'https://lumen-ten-psi.vercel.app' }))).toBe(true)
    expect(originAllowed(req({ host: 'x', origin: 'https://d222.cloudfront.net' }))).toBe(false)
  })
})
