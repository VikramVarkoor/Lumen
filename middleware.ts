import { NextRequest, NextResponse } from 'next/server'
import { API_CSP, pageCsp, securityHeaders } from '@/lib/csp'
import { originAllowed } from '@/lib/security'

// Runs before every page and API request (not static files): refuses browser requests that claim to come from
// another site, and adds the security headers. Pages get a Content-Security-Policy with a fresh random nonce, which
// Next.js copies onto its own scripts; anything else that tries to run a script in the page is blocked.
export function middleware(req: NextRequest) {
  const api = req.nextUrl.pathname.startsWith('/api/')
  const https = (req.headers.get('x-forwarded-proto') ?? req.headers.get('cloudfront-forwarded-proto') ?? req.nextUrl.protocol.replace(':', '')) === 'https'

  if (api && !originAllowed(req)) {
    return new NextResponse(JSON.stringify({ error: 'Forbidden' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', 'Content-Security-Policy': API_CSP, ...securityHeaders({ https, api: true }) },
    })
  }

  if (api) {
    const res = NextResponse.next()
    res.headers.set('Content-Security-Policy', API_CSP)
    for (const [k, v] of Object.entries(securityHeaders({ https, api: true }))) res.headers.set(k, v)
    return res
  }

  const nonce = btoa(crypto.randomUUID())
  const csp = pageCsp({ nonce, supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL, dev: process.env.NODE_ENV !== 'production', https })
  const requestHeaders = new Headers(req.headers)
  requestHeaders.set('x-nonce', nonce)
  requestHeaders.set('Content-Security-Policy', csp)
  const res = NextResponse.next({ request: { headers: requestHeaders } })
  res.headers.set('Content-Security-Policy', csp)
  for (const [k, v] of Object.entries(securityHeaders({ https }))) res.headers.set(k, v)
  return res
}

export const config = {
  // Everything except Next's static files and images (those get their headers from next.config.ts).
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icon.svg).*)'],
}
