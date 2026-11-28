import { NextRequest, NextResponse } from 'next/server'
import { getQueryHistory, getQueryById, isUuid, supabase } from '@/lib/db/supabase'
import { checkLimit, clientIp, rateLimitHeaders } from '@/lib/ratelimit'
import { log } from '@/lib/log'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } })

// Reading history costs a call to Supabase (to check the token) plus a database read, so it is limited like the
// query route: per address BEFORE anything is checked (a flood of bad tokens never reaches Supabase), then per user.
export async function GET(req: NextRequest) {
  const ip = clientIp(req)
  const pre = await checkLimit(`hist:ip:${ip}`, Number(process.env.RATE_LIMIT_HISTORY_IP ?? 40))
  if (!pre.allowed) return json(429, { error: 'Too many requests' }, rateLimitHeaders(pre))

  const authHeader = req.headers.get('authorization')
  if (!authHeader?.startsWith('Bearer ')) return json(401, { error: 'Unauthorized' })
  const token = authHeader.slice(7).trim()
  if (!token || token.length > 4096) return json(401, { error: 'Unauthorized' })

  let userId: string | undefined
  try {
    const { data, error } = await supabase.auth.getUser(token)
    if (!error) userId = data.user?.id
  } catch (err) {
    log('auth_failed', { route: 'history', message: err instanceof Error ? err.message : String(err) })
    return json(503, { error: 'Sign-in service unavailable' })
  }
  if (!userId) return json(401, { error: 'Unauthorized' })

  const rl = await checkLimit(`hist:user:${userId}`, Number(process.env.RATE_LIMIT_HISTORY_USER ?? 60))
  if (!rl.allowed) return json(429, { error: 'Too many requests' }, rateLimitHeaders(rl))

  const id = new URL(req.url).searchParams.get('id')
  if (id !== null) {
    if (!isUuid(id)) return json(400, { error: 'Invalid id' })
    const result = await getQueryById(id, userId, token)
    if (!result) return json(404, { error: 'Not found' })
    return json(200, result)
  }
  return json(200, await getQueryHistory(userId, token))
}
