import { NextRequest } from 'next/server'
import { capacityStatus } from '@/lib/demoguard'
import { checkLimit, clientIp } from '@/lib/ratelimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// What the page can show about today's free capacity. Public on purpose and contains nothing sensitive: whether a
// daily cap is on, its size, how much is left, and when it resets. It only reads; it never changes a counter.
export async function GET(req: NextRequest) {
  const rl = await checkLimit(`cap:ip:${clientIp(req)}`, Number(process.env.RATE_LIMIT_CAPACITY ?? 60))
  if (!rl.allowed) {
    return Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(rl.retryAfterSec) } })
  }
  return Response.json(await capacityStatus(), { headers: { 'Cache-Control': 'no-store' } })
}
