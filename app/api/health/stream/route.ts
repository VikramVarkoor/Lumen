import { NextRequest } from 'next/server'
import { checkLimit, clientIp } from '@/lib/ratelimit'
import { acquireStream } from '@/lib/streamcap'
import { isDraining, registerStream } from '@/lib/drain'
import { log } from '@/lib/log'
import { metrics } from '@/lib/metrics'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// A synthetic stream that calls no model and costs no quota: a tick every `intervalMs` for `seconds`, then `done`.
// It exists so that a deploy or an HTTPS front (CloudFront, a proxy) can be checked for streaming behaviour: does the
// first tick arrive at once, do ticks arrive spread out (not all at the end), and does a deploy cut a running stream
// cleanly. It obeys the same rules as a real answer: per-address rate limit, open-stream caps, graceful shutdown.
//
//   GET /api/health/stream?seconds=10&intervalMs=500       (seconds 1-60, intervalMs 100-5000)
const clamp = (raw: string | null, lo: number, hi: number, fallback: number) => {
  const n = Number(raw)
  return Number.isFinite(n) && raw !== null && raw !== '' ? Math.min(hi, Math.max(lo, Math.floor(n))) : fallback
}
const enc = new TextEncoder()
const frame = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } })

export async function GET(req: NextRequest) {
  if (isDraining()) return json(503, { error: 'The server is restarting.', retryAfterSec: 5 }, { 'Retry-After': '5' })
  const ip = clientIp(req)
  const rl = await checkLimit(`hstream:ip:${ip}`, Number(process.env.RATE_LIMIT_HEALTH_STREAM ?? 20))
  if (!rl.allowed) return json(429, { error: 'Too many requests' }, { 'Retry-After': String(rl.retryAfterSec) })
  if (process.env.HEALTH_STREAM === '0') return json(404, { error: 'Not found' })

  const slot = await acquireStream(ip)
  if (!slot.ok) return json(429, { error: 'Too many streams open', code: 'too_many_streams', retryAfterSec: 5 }, { 'Retry-After': '5' })

  const url = new URL(req.url)
  const seconds = clamp(url.searchParams.get('seconds'), 1, 60, 5)
  const interval = clamp(url.searchParams.get('intervalMs'), 100, 5000, 500)
  const startedAt = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  let drainCut = false

  metrics.gaugeAdd('lumen_inflight_streams', 1)
  let unregister = () => {}
  const stream = new ReadableStream({
    start(controller) {
      const end = (events: unknown[]) => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        unregister()
        metrics.gaugeAdd('lumen_inflight_streams', -1)
        void slot.release()
        req.signal.removeEventListener('abort', onAbort)
        try {
          for (const e of events) controller.enqueue(frame(e))
          controller.close()
        } catch {}
      }
      const onAbort = () => end([]) // the client went away: nothing to say
      req.signal.addEventListener('abort', onAbort, { once: true })
      // Graceful shutdown ends the stream the same way a real answer is ended: a notice, then a normal `done`.
      unregister = registerStream(() => {
        drainCut = true
        end([{ type: 'notice', content: 'The server is restarting, so this stream was cut short.' }, { type: 'done', cut: true }])
      })
      let i = 0
      const tick = () => {
        if (finished) return
        const elapsed = Date.now() - startedAt
        if (elapsed >= seconds * 1000) {
          log('health_stream_done', { ticks: i, ms: elapsed, drainCut })
          return end([{ type: 'done', ticks: i }])
        }
        try {
          controller.enqueue(frame({ type: 'tick', i: i++, ms: elapsed }))
        } catch {}
        timer = setTimeout(tick, interval)
      }
      tick() // the first tick is sent immediately
    },
    cancel() {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      unregister()
      metrics.gaugeAdd('lumen_inflight_streams', -1)
      void slot.release()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}
