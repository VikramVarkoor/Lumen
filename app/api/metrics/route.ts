import { createHash, timingSafeEqual } from 'crypto'
import { NextRequest } from 'next/server'
import { metrics } from '@/lib/metrics'
import { checkLimit, clientIp } from '@/lib/ratelimit'
import { isDraining } from '@/lib/drain'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// GET /api/metrics: this instance's counters in Prometheus text format (add ?format=json for JSON).
//
// Access:
//   - METRICS_TOKEN set: the request must send  Authorization: Bearer <token>.
//   - METRICS_TOKEN not set, NODE_ENV=production: the endpoint REFUSES to serve (503). Metrics describe
//     traffic and internals; publishing them to anyone who finds the URL is not an acceptable default.
//   - METRICS_TOKEN not set, development: served openly, so you can look at it with a plain curl.
// A per-IP limit (METRICS_RATE_LIMIT per minute, default 30) runs before the token check, so the token
// cannot be guessed by hammering the endpoint.
//
// The numbers are per process and reset on restart. With several instances, scrape each one.

// Compares hashes of both values: the comparison always takes the same time and handles any length.
function sameToken(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

export async function GET(req: NextRequest) {
  const token = process.env.METRICS_TOKEN
  if (!token && process.env.NODE_ENV === 'production') {
    return json(503, { error: 'Metrics are disabled: METRICS_TOKEN is not set on this server.' })
  }

  const limit = Number(process.env.METRICS_RATE_LIMIT) > 0 ? Number(process.env.METRICS_RATE_LIMIT) : 30
  const rl = await checkLimit(`metrics:ip:${clientIp(req)}`, limit)
  metrics.inc('lumen_ratelimit_total', { tier: 'metrics_ip', result: rl.allowed ? 'allowed' : 'rejected', mode: rl.mode })
  if (!rl.allowed) return json(429, { error: 'Too many requests' }, { 'Retry-After': String(rl.retryAfterSec) })

  if (token) {
    const header = req.headers.get('authorization') ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!given || !sameToken(given, token)) {
      return json(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
    }
  }

  // The draining flag lives outside the registry; copy it in at read time.
  metrics.gaugeSet('lumen_draining', isDraining() ? 1 : 0)

  if (new URL(req.url).searchParams.get('format') === 'json') {
    return json(200, metrics.snapshot(), { 'Cache-Control': 'no-store' })
  }
  return new Response(metrics.render(), {
    status: 200,
    headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
