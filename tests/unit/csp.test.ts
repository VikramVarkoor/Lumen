import { describe, it, expect } from 'vitest'
import { NextRequest } from 'next/server'
import { pageCsp, securityHeaders, API_CSP } from '@/lib/csp'
import { middleware } from '@/middleware'

const csp = (o: Partial<Parameters<typeof pageCsp>[0]> = {}) => pageCsp({ nonce: 'N0NCE', supabaseUrl: 'https://abc.supabase.co', https: true, ...o })
const dir = (c: string, name: string) => c.split('; ').find((d) => d.startsWith(name + ' '))

describe('Content-Security-Policy for pages', () => {
  it('allows scripts only from this site or with this request\'s nonce, never inline or eval', () => {
    const s = dir(csp(), 'script-src')!
    expect(s).toContain("'self'")
    expect(s).toContain("'nonce-N0NCE'")
    expect(s).not.toContain("'unsafe-inline'")
    expect(s).not.toContain("'unsafe-eval'")
  })
  it('allows eval only in development (React refresh needs it)', () => {
    expect(dir(csp({ dev: true }), 'script-src')).toContain("'unsafe-eval'")
  })
  it('lets the page talk only to itself and the Supabase project', () => {
    const c = dir(csp(), 'connect-src')!
    expect(c).toBe("connect-src 'self' https://abc.supabase.co wss://abc.supabase.co")
  })
  it('allows no external images, frames, plugins or form targets', () => {
    const c = csp()
    expect(dir(c, 'img-src')).toBe("img-src 'self' data: blob:")
    expect(dir(c, 'frame-src')).toBe("frame-src 'none'")
    expect(dir(c, 'frame-ancestors')).toBe("frame-ancestors 'none'")
    expect(dir(c, 'object-src')).toBe("object-src 'none'")
    expect(dir(c, 'base-uri')).toBe("base-uri 'self'")
    expect(dir(c, 'form-action')).toBe("form-action 'self'")
  })
  it('only the font hosts the app uses are allowed', () => {
    expect(dir(csp(), 'style-src')).toContain('https://fonts.googleapis.com')
    expect(dir(csp(), 'font-src')).toContain('https://fonts.gstatic.com')
  })
  it('upgrades insecure requests over HTTPS but not in development', () => {
    expect(csp()).toContain('upgrade-insecure-requests')
    expect(csp({ https: false })).not.toContain('upgrade-insecure-requests')
    expect(csp({ dev: true })).not.toContain('upgrade-insecure-requests')
  })
  it('survives a missing or malformed Supabase URL', () => {
    expect(dir(csp({ supabaseUrl: undefined }), 'connect-src')).toBe("connect-src 'self'")
    expect(dir(csp({ supabaseUrl: 'not a url' }), 'connect-src')).toBe("connect-src 'self'")
  })
  it('an API response may load nothing at all', () => {
    expect(API_CSP).toContain("default-src 'none'")
  })
})

describe('the other security headers', () => {
  const h = securityHeaders({ https: true })
  it.each([
    ['X-Content-Type-Options', 'nosniff'],
    ['X-Frame-Options', 'DENY'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Cross-Origin-Opener-Policy', 'same-origin'],
    ['Cross-Origin-Resource-Policy', 'same-origin'],
  ])('%s is %s', (k, v) => expect(h[k]).toBe(v))
  it('switches off camera, microphone and location', () => {
    expect(h['Permissions-Policy']).toMatch(/camera=\(\).*microphone=\(\).*geolocation=\(\)/)
  })
  it('HSTS is sent over HTTPS only', () => {
    expect(h['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains')
    expect(securityHeaders({ https: false })['Strict-Transport-Security']).toBeUndefined()
  })
  it('API responses are never cached', () => {
    expect(securityHeaders({ api: true })['Cache-Control']).toBe('no-store')
  })
})

describe('middleware', () => {
  const req = (path: string, headers: Record<string, string> = {}, method = 'GET') => new NextRequest(`https://app.example${path}`, { method, headers: { host: 'app.example', ...headers } })

  it('a page gets a CSP with a fresh nonce per request, and the same nonce is forwarded to the app', () => {
    const a = middleware(req('/'))
    const b = middleware(req('/'))
    const nonce = (r: Response) => /'nonce-([^']+)'/.exec(r.headers.get('content-security-policy')!)![1]
    expect(nonce(a)).not.toBe(nonce(b))
    expect(a.headers.get('x-middleware-request-x-nonce')).toBe(nonce(a)) // Next.js reads the nonce from here
    expect(a.headers.get('x-frame-options')).toBe('DENY')
  })
  it('an API response gets the locked-down policy and no-store', () => {
    const r = middleware(req('/api/health'))
    expect(r.headers.get('content-security-policy')).toBe(API_CSP)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
  })
  it('an API request from another origin is refused with 403 before reaching the route', async () => {
    const r = middleware(req('/api/query', { origin: 'https://evil.example' }, 'POST'))
    expect(r.status).toBe(403)
    expect(await r.json()).toEqual({ error: 'Forbidden' })
  })
  it('never sends a CORS header, so no other site can read an API response in a browser', () => {
    for (const r of [middleware(req('/')), middleware(req('/api/health')), middleware(req('/api/query', { origin: 'https://evil.example' }, 'POST'))]) {
      expect(r.headers.get('access-control-allow-origin')).toBeNull()
      expect(r.headers.get('access-control-allow-credentials')).toBeNull()
    }
  })
  it('sends HSTS when the request came in over HTTPS behind a proxy', () => {
    expect(middleware(req('/', { 'x-forwarded-proto': 'https' })).headers.get('strict-transport-security')).toContain('max-age=63072000')
    expect(middleware(req('/', { 'cloudfront-forwarded-proto': 'https' })).headers.get('strict-transport-security')).toContain('max-age=63072000')
  })
  it('does not run for static files', async () => {
    const { config } = await import('@/middleware')
    expect(config.matcher[0]).toContain('_next/static')
  })
})
