import { NextRequest } from 'next/server'
import { streamClaude, judgeWithClaude, getJudgeVerdict, VERDICT_FALLBACK_REASON } from '@/lib/ai/anthropic'
import { streamOpenAI } from '@/lib/ai/openai'
import { streamGemini } from '@/lib/ai/gemini'
import { computeAgreementScore } from '@/lib/utils/agreement'
import { saveQueryResult } from '@/lib/db/supabase'
import { supabase } from '@/lib/db/supabase'
import { buildCacheKey, getCached, setCached, replayEvents, type CachedResult } from '@/lib/cache'
import { checkLimit, clientIp, limits, rateLimitHeaders, type RateLimitResult } from '@/lib/ratelimit'
import { isMock } from '@/lib/upstream'
import { startFlight, follow, type Flight, type FlightStart } from '@/lib/singleflight'
import { isDraining, registerStream } from '@/lib/drain'
import { readJsonLimited } from '@/lib/security'
import { acquireStream } from '@/lib/streamcap'
import { reserveSpend, type SpendDenied } from '@/lib/demoguard'
import { log, shortHash } from '@/lib/log'
import { metrics } from '@/lib/metrics'
import { UpstreamError } from '@/lib/upstreamPolicy'
import type { ModelId, ModelResponse, StreamChunk, JudgeVerdict } from '@/types'
import { MODELS } from '@/types'

export const runtime = 'nodejs'
export const maxDuration = 120

const MODEL_STREAMERS: Record<ModelId, (prompt: string, onChunk: (t: string) => void, signal?: AbortSignal) => Promise<{ content: string; durationMs: number }>> = {
  'claude-sonnet-4-20250514': streamClaude,
  'gpt-4o': streamOpenAI,
  'gemini-2.0-flash': streamGemini,
}

const MAX_QUERY_CHARS = 8000
// A question is at most 8000 characters; even written as \uXXXX escapes that is under 50 KB. Anything bigger is not a question.
const MAX_BODY_BYTES = 64 * 1024

// Every SSE event used to be its own socket write. A real answer streams hundreds of tokens, so one request
// meant hundreds of small writes, and under load the profile showed socket writes plus the garbage they
// create as the biggest single cost. Now the high-frequency events (answer and synthesis text) are collected
// and sent together at most once per SSE_FLUSH_MS (default 30 ms). The first event and every other kind
// (agreement, verdict, notice, error, done) are sent at once. Frames are never split: a page that reads
// one chunk at a time, or many frames in one chunk, ends up with the same events. 0 = the old behaviour,
// one write per event.
const sseFlushMs = () => {
  const n = Number(process.env.SSE_FLUSH_MS)
  return process.env.SSE_FLUSH_MS !== undefined && process.env.SSE_FLUSH_MS !== '' && Number.isFinite(n) && n >= 0 ? n : 30
}
const encoder = new TextEncoder()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function encodeChunk(chunk: StreamChunk): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

// The judge's text is complete before it is replayed to the browser in small pieces. This is the pause between pieces.
// Slower means fewer words fading in at once, which keeps the page smooth. (Load tests set it back to 8.)
const synthesisPaceMs = () => Number(process.env.SYNTHESIS_PACE_MS ?? 25)

export async function POST(req: NextRequest) {
  const t0 = Date.now()
  const requestId = crypto.randomUUID()
  const ip = clientIp(req)
  const lim = limits()

  // One request, one outcome, counted exactly once.
  let settled = false
  const settle = (outcome: 'ok' | 'aborted' | 'rejected_rate_limit' | 'rejected_draining' | 'rejected_capacity' | 'rejected_streams' | 'bad_request' | 'error') => {
    if (settled) return
    settled = true
    metrics.inc('lumen_requests_total', { outcome })
    metrics.observe('lumen_request_duration_ms', Date.now() - t0)
  }
  const countLimit = (tier: 'ip_pre' | 'key', r: RateLimitResult) =>
    metrics.inc('lumen_ratelimit_total', { tier, result: r.allowed ? 'allowed' : 'rejected', mode: r.mode })

  const reject = (status: number, error: string, reason: string, rl?: RateLimitResult) => {
    settle(status === 429 ? 'rejected_rate_limit' : 'bad_request')
    log('query_rejected', { requestId, status, reason, limiterMode: rl?.mode })
    return jsonResponse(
      status,
      { error, ...(rl && !rl.allowed ? { retryAfterSec: rl.retryAfterSec } : {}) },
      { 'X-Request-Id': requestId, ...(rl ? rateLimitHeaders(rl) : {}) }
    )
  }

  // 0. Shutting down: take no new work. The load balancer should already have stopped sending traffic
  //    (/api/health says 503 while draining); this answers the requests that still arrive.
  if (isDraining()) {
    settle('rejected_draining')
    log('query_rejected', { requestId, status: 503, reason: 'draining' })
    return jsonResponse(
      503,
      { error: 'The server is restarting. Please try again in a few seconds.', retryAfterSec: 5 },
      { 'X-Request-Id': requestId, 'Retry-After': '5' }
    )
  }

  // 1. Coarse per-IP limit. Touches only Redis/memory, never Supabase, so unauthenticated
  //    floods are cut off before they can cost us a Supabase auth call or any parsing work.
  const pre = await checkLimit(`pre:ip:${ip}`, lim.prePerIp)
  countLimit('ip_pre', pre)
  if (!pre.allowed) return reject(429, 'Too many requests', 'ip_prelimit', pre)

  // 2. Validate body.
  const read = await readJsonLimited(req, MAX_BODY_BYTES)
  if (!read.ok) return reject(read.status, read.status === 413 ? 'Request too large' : 'Invalid JSON', read.reason)
  if (typeof read.value !== 'object' || read.value === null || Array.isArray(read.value)) return reject(400, 'Invalid request', 'bad_request')
  const body = read.value as { query?: unknown; selectedModels?: unknown }
  const query = typeof body.query === 'string' ? body.query : ''
  const validIds = new Set<string>(MODELS.map((m) => m.id))
  const selectedModels = Array.isArray(body.selectedModels)
    ? ([...new Set(body.selectedModels)] as unknown[])
    : []
  if (
    !query.trim() ||
    query.length > MAX_QUERY_CHARS ||
    selectedModels.length === 0 ||
    !selectedModels.every((m): m is ModelId => typeof m === 'string' && validIds.has(m))
  ) {
    return reject(400, 'Invalid request', 'bad_request')
  }

  // 3. Auth. In mock mode Supabase is never called; X-Mock-User stands in for a verified
  //    user id so per-user limiting can be benchmarked. Ignored unless MOCK_UPSTREAM=1.
  let userId: string | undefined
  let accessToken: string | undefined
  if (isMock()) {
    userId = req.headers.get('x-mock-user') || undefined
  } else {
    const authHeader = req.headers.get('authorization')
    if (authHeader?.startsWith('Bearer ') && authHeader.length < 4200) {
      try {
        const token = authHeader.slice(7).trim()
        const { data } = await supabase.auth.getUser(token)
        userId = data.user?.id
        if (userId) accessToken = token
      } catch (err) {
        // Supabase unreachable: treat as anonymous (stricter IP limit) rather than 500.
        log('auth_failed', { requestId, message: err instanceof Error ? err.message : String(err) })
      }
    }
  }

  // 4. Per-key limit: the verified user, else the IP.
  const scope = userId ? `user:${userId}` : `ip:${ip}`
  const rl = await checkLimit(scope, userId ? lim.perUser : lim.perAnonIp)
  countLimit('key', rl)
  if (!rl.allowed) return reject(429, 'Rate limit exceeded', userId ? 'user_limit' : 'ip_limit', rl)

  // 4b. Open-stream caps: one address cannot hold many streams open, and the server has a ceiling in total.
  const slot = await acquireStream(ip)
  if (!slot.ok) {
    settle('rejected_streams')
    log('query_rejected', { requestId, status: 429, reason: `streams_${slot.scope}` })
    return jsonResponse(
      429,
      { error: 'Too many answers are open right now. Wait for one to finish and try again.', code: 'too_many_streams', retryAfterSec: 5 },
      { 'X-Request-Id': requestId, 'Retry-After': '5', ...rateLimitHeaders(rl) }
    )
  }

  // 5. Cache lookup. `Cache-Control: no-cache` skips the read but still refreshes the entry.
  //    ALLOW_CACHE_BYPASS=0 (the public deployment) ignores it: otherwise anyone could force a fresh model run, burning
  //    quota and overwriting a shared cache entry, just by sending a header.
  const bypass = process.env.ALLOW_CACHE_BYPASS !== '0' && (req.headers.get('cache-control') ?? '').toLowerCase().includes('no-cache')
  const cacheKey = buildCacheKey(query, selectedModels)
  const cached = bypass ? null : await getCached(cacheKey)

  // 5b. Single-flight. A miss that arrives while an identical request is already running does not call the
  //     models again: it waits for that request's answer. BYPASS never waits (it asked for a fresh run).
  //     X-Cache: COALESCED means "this request waited for an identical in-flight one" (it is decided
  //     before the stream starts; a waiter that ends up running itself is visible in the log's `flight`).
  const flightInit: FlightStart = bypass || cached ? { role: 'none' } : await startFlight(cacheKey)
  const cacheStatus = bypass ? 'BYPASS' : cached ? 'HIT' : flightInit.role === 'follower' ? 'COALESCED' : 'MISS'
  metrics.inc('lumen_cache_total', { result: cacheStatus.toLowerCase() })
  let flightHow: string = flightInit.role === 'leader' ? 'leader' : flightInit.role === 'follower' ? 'follower' : 'none'

  // 5c. Spending guard. A request that is about to call the models counts against the daily and per-minute caps
  //     (and the kill switch). A cache hit, or a request that only waits for another one's answer, costs nothing.
  const capacityResponse = (d: SpendDenied) => {
    settle('rejected_capacity')
    log('query_rejected', { requestId, status: d.status, reason: `capacity_${d.reason}` })
    return jsonResponse(
      d.status,
      {
        error: d.message,
        code: d.reason === 'kill_switch' ? 'demo_paused' : d.reason === 'global_minute' ? 'busy' : d.reason === 'ip_daily' ? 'ip_daily_cap' : 'daily_capacity',
        retryAfterSec: d.retryAfterSec,
        ...(d.resetsAt ? { resetsAt: d.resetsAt } : {}),
      },
      { 'X-Request-Id': requestId, 'Retry-After': String(d.retryAfterSec), 'X-Demo-Cap': d.reason }
    )
  }
  if (!cached && flightInit.role !== 'follower') {
    const spend = await reserveSpend(ip)
    if (!spend.ok) {
      if (flightInit.role === 'leader') await flightInit.flight.release()
      await slot.release()
      return capacityResponse(spend)
    }
  }

  let firstByteMs: number | undefined
  const finish = (extra: Record<string, unknown> = {}) =>
    log('query', {
      requestId,
      cache: cacheStatus,
      keyKind: userId ? 'user' : 'ip',
      keyHash: shortHash(scope),
      limiterMode: rl.mode,
      remaining: rl.remaining,
      models: selectedModels.length,
      mock: isMock(),
      ttfbMs: firstByteMs,
      totalMs: Date.now() - t0,
      ...(flightHow !== 'none' ? { flight: flightHow } : {}),
      ...extra,
    })

  // Never block the user's answer on history persistence, and never let it throw.
  const persist = async (data: Parameters<typeof saveQueryResult>[0]) => {
    if (isMock()) return null
    try {
      return await saveQueryResult(data, accessToken)
    } catch (err) {
      log('persist_failed', { requestId, message: err instanceof Error ? err.message : String(err) })
      return null
    }
  }

  // Everything this request does upstream hangs off one AbortController. It fires when the client goes
  // away (the stream is cancelled, or the request signal aborts), which cancels running model calls,
  // queued calls and retry sleeps, so we stop paying for answers nobody will read.
  const ac = new AbortController()
  const clientGone = () => {
    if (ac.signal.aborted) return
    ac.abort()
    metrics.inc('lumen_client_disconnects_total')
  }
  req.signal.addEventListener('abort', clientGone, { once: true })

  // Graceful shutdown ends a still-running stream by calling this: stop the upstream work, then
  // disconnected() sends the client a notice and a normal `done` (it is not a client disconnect).
  let drainCut = false
  const cutForDrain = () => {
    if (ac.signal.aborted) return
    drainCut = true
    ac.abort()
  }
  const unregisterStream = registerStream(cutForDrain)

  metrics.gaugeAdd('lumen_inflight_streams', 1)
  let inflightReleased = false
  const releaseInflight = () => {
    if (inflightReleased) return
    inflightReleased = true
    metrics.gaugeAdd('lumen_inflight_streams', -1)
    unregisterStream()
    void slot.release()
    req.signal.removeEventListener('abort', clientGone)
  }

  const stream = new ReadableStream({
    async start(controller) {
      const flushMs = sseFlushMs()
      let pendingText = ''
      let flushTimer: ReturnType<typeof setTimeout> | undefined
      const flushNow = () => {
        if (flushTimer) clearTimeout(flushTimer)
        flushTimer = undefined
        if (!pendingText) return
        const text = pendingText
        pendingText = ''
        try {
          controller.enqueue(encoder.encode(text))
        } catch {}
      }
      const send = (chunk: StreamChunk) => {
        if (ac.signal.aborted) return
        try {
          pendingText += `data: ${JSON.stringify(chunk)}\n\n`
          const frequent = chunk.type === 'response_chunk' || chunk.type === 'synthesis_chunk'
          if (flushMs <= 0 || !frequent || firstByteMs === undefined) flushNow()
          else flushTimer ??= setTimeout(flushNow, flushMs)
          firstByteMs ??= Date.now() - t0
        } catch {}
      }
      const close = () => {
        flushNow() // whatever is still waiting goes out before the stream ends
        try {
          controller.close()
        } catch {}
      }
      // The client left: record it and end quietly. Nothing is cached or saved for a half-finished run.
      const disconnected = () => {
        settle('aborted')
        releaseInflight()
        if (drainCut) {
          // Server shutdown, not the client leaving: end the stream properly so the page shows a clear
          // message instead of a connection that just died.
          flushNow()
          try {
            controller.enqueue(
              encodeChunk({ type: 'notice', content: 'The server is restarting, so this answer was cut short. Please ask again in a few seconds.' })
            )
            controller.enqueue(encodeChunk({ type: 'done' }))
          } catch {}
          finish({ drainCut: true })
          log('drain_cut_stream', { requestId, totalMs: Date.now() - t0 })
        } else {
          pendingText = '' // nobody is reading any more
          finish({ clientDisconnected: true })
          log('client_disconnected', { requestId, totalMs: Date.now() - t0 })
        }
        close()
      }
      // An SSE comment: the page ignores it, but it keeps proxies and the browser from giving up on a
      // connection that is silent while it waits for another request's answer.
      const keepAlive = () => {
        flushNow()
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'))
        } catch {}
      }

      // Replays a stored result through the same SSE protocol. Used for a plain HIT and for a follower that
      // was answered by the leader.
      const serveCached = async (c: CachedResult) => {
        const delay = Number(process.env.CACHE_REPLAY_DELAY_MS ?? 0)
        for (const event of replayEvents(c)) {
          if (ac.signal.aborted) return disconnected()
          send(event)
          if (delay > 0) await sleep(delay)
        }
        if (ac.signal.aborted) return disconnected()
        // History is per user, so it is written fresh for THIS requester with a new id.
        const queryId = await persist({
          query,
          selectedModels,
          responses: c.responses,
          synthesis: c.synthesis,
          agreementScore: c.agreement,
          userId,
        })
        send({ type: 'done', queryId: queryId ?? undefined })
        close()
        settle('ok')
        releaseInflight()
        finish()
      }

      // ---- HIT ----
      if (cached) return serveCached(cached)

      // ---- Follower: another request is already running this exact query. Wait for its answer. ----
      let flight: Flight | null = flightInit.role === 'leader' ? flightInit.flight : null
      if (flightInit.role === 'follower') {
        keepAlive()
        let lastKeepAlive = Date.now()
        const out = await follow(cacheKey, {
          signal: ac.signal,
          onWait: () => {
            if (Date.now() - lastKeepAlive >= 10_000) {
              lastKeepAlive = Date.now()
              keepAlive()
            }
          },
        })
        if (out.kind === 'aborted') return disconnected()
        if (out.kind === 'cached') {
          flightHow = 'follower_served'
          return serveCached(out.value)
        }
        if (out.kind === 'takeover') {
          flight = out.flight
          flightHow = 'follower_takeover'
        } else {
          flightHow = `follower_independent_${out.why}`
        }
        // It is about to call the models after all, so it counts against the caps like any other request.
        const spend = await reserveSpend(ip)
        if (!spend.ok) {
          if (flight) await flight.release()
          send({ type: 'notice', content: spend.message })
          send({ type: 'done' })
          settle('rejected_capacity')
          log('query_rejected', { requestId, status: spend.status, reason: `capacity_${spend.reason}` })
          releaseInflight()
          close()
          finish({ capacity: spend.reason })
          return
        }
      }

      // What the leader needs to know when it finishes, to release the lock at the right moment.
      let cachePut: Promise<boolean> | null = null
      let producedCacheable = false

      // ---- MISS / BYPASS / leader / follower that runs alone: call the models ----
      const runLive = async () => {
        const responses: ModelResponse[] = []

        await Promise.all(
          selectedModels.map(async (modelId) => {
            try {
              let content = ''
              const { durationMs } = await MODEL_STREAMERS[modelId](
                query,
                (text) => {
                  content += text
                  send({ type: 'response_chunk', modelId, content: text })
                },
                ac.signal
              )
              responses.push({ modelId, content, durationMs })
            } catch (err) {
              // The user gets a plain sentence; the real cause goes to the server log (status, kind, a short
              // message). Without this a bad key or a retired model would be invisible.
              // Not a failure when the user left: the calls were cancelled on purpose (client_disconnected says so).
              if (!ac.signal.aborted) {
                log('model_failed', {
                  requestId,
                  modelId,
                  kind: err instanceof UpstreamError ? err.kind : 'other',
                  status: err instanceof UpstreamError ? err.status : undefined,
                  message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
                })
              }
              const error = err instanceof UpstreamError ? err.userMessage : err instanceof Error ? err.message : 'Unknown error'
              responses.push({ modelId, content: '', durationMs: 0, error })
              send({ type: 'error', modelId, content: error })
            }
          })
        )

        if (ac.signal.aborted) return disconnected()

        const agreementScore = computeAgreementScore(responses)
        send({ type: 'agreement', agreement: agreementScore })

        const validResponses = responses.filter((r) => !r.error && r.content)

        // Nothing to judge: do not spend two more upstream calls on an empty comparison.
        if (validResponses.length === 0) {
          send({ type: 'notice', content: 'No model returned an answer, so there is no summary. Try again in a moment.' })
          send({ type: 'done' })
          metrics.inc('lumen_cache_total', { result: 'uncacheable' })
          settle('error')
          releaseInflight()
          finish({ error: 'no_valid_responses' })
          return
        }

        // The two judge calls are independent: if one fails (a rate limit, say), the other still counts.
        const [synS, verS] = await Promise.allSettled([
          judgeWithClaude(
            query,
            validResponses.map(r => ({
              modelId: r.modelId,
              modelName: MODELS.find(m => m.id === r.modelId)?.name || r.modelId,
              content: r.content,
            })),
            ac.signal
          ),
          validResponses.length >= 2
            ? getJudgeVerdict(
                query,
                validResponses.map(r => ({
                  modelId: r.modelId,
                  modelName: MODELS.find(m => m.id === r.modelId)?.name || r.modelId,
                  content: r.content,
                })),
                ac.signal
              )
            : Promise.resolve(null),
        ])
        if (ac.signal.aborted) return disconnected()

        const reason = (r: PromiseRejectedResult) => (r.reason instanceof Error ? r.reason.message : String(r.reason))
        if (synS.status === 'rejected') log('judge_failed', { requestId, part: 'synthesis', message: reason(synS).slice(0, 300) })
        if (verS.status === 'rejected') log('judge_failed', { requestId, part: 'verdict', message: reason(verS).slice(0, 300) })

        const synthesisResult = synS.status === 'fulfilled' ? synS.value : null
        const verdictResult = verS.status === 'fulfilled' ? verS.value : null
        const verdictExpected = validResponses.length >= 2
        const verdictFailed = verS.status === 'rejected'

        try {
          const synthesis = synthesisResult?.synthesis ?? ''

          // Cache only complete, healthy results: every model answered, synthesis is
          // non-empty, and the verdict is neither missing nor the parse-failure fallback. A partial or
          // degraded answer must not be frozen in for an hour.
          const cacheable =
            validResponses.length === selectedModels.length &&
            synthesis.trim().length > 0 &&
            !verdictFailed &&
            (!verdictResult || verdictResult.reasoning !== VERDICT_FALLBACK_REASON)
          metrics.inc('lumen_cache_total', { result: cacheable ? 'stored' : 'uncacheable' })
          if (cacheable) {
            const entry: CachedResult = {
              responses: [...validResponses].sort((a, b) => a.modelId.localeCompare(b.modelId)),
              agreement: agreementScore,
              synthesis,
              verdict: (verdictResult as unknown as JudgeVerdict) ?? null,
            }
            cachePut = setCached(cacheKey, entry) // overlaps with the synthesis streaming below
            producedCacheable = true
          }

          for (let i = 0; i < synthesis.length; i += 15) {
            if (ac.signal.aborted) return disconnected()
            send({ type: 'synthesis_chunk', content: synthesis.slice(i, i + 15) })
            await sleep(synthesisPaceMs())
          }

          if (verdictResult) {
            send({ type: 'verdict', verdict: verdictResult as unknown as JudgeVerdict })
          }

          const synthesisFailed = synS.status === 'rejected'
          const degraded = synthesisFailed || (verdictExpected && verdictFailed)
          if (degraded) {
            send({
              type: 'notice',
              content:
                synthesisFailed && (verdictFailed || !verdictExpected)
                  ? 'The summary and verdict are unavailable right now. The individual answers above are still valid.'
                  : synthesisFailed
                  ? 'The summary is unavailable right now. The verdict and the individual answers are still valid.'
                  : 'The verdict is unavailable right now. The summary and the individual answers are still valid.',
            })
          }

          const queryId = synthesisFailed
            ? null
            : await persist({
                query,
                selectedModels,
                responses,
                synthesis,
                agreementScore,
                userId,
              })

          send({ type: 'done', queryId: queryId ?? undefined })
          settle(degraded ? 'error' : 'ok')
          finish(degraded ? { error: 'judge_failed' } : { cached: cacheable })
        } catch (err) {
          if (ac.signal.aborted) return disconnected()
          log('judge_failed', { requestId, part: 'post', message: err instanceof Error ? err.message : String(err) })
          send({
            type: 'notice',
            content: 'The summary and verdict are unavailable right now. The individual answers above are still valid.',
          })
          send({ type: 'done' })
          settle('error')
          finish({ error: 'judge_failed' })
        }

        releaseInflight()
      } // end of runLive

      try {
        await runLive()
      } finally {
        // The leader gives the lock back on EVERY way out (answer, failure, client gone, shutdown). The
        // cache write is awaited first so a follower that wins the lock the instant it frees up finds the
        // answer instead of redoing the work. If the run finished with nothing shareable, say so.
        if (flight) {
          await cachePut
          await flight.release({ uncacheable: !producedCacheable && !ac.signal.aborted })
        }
        // The stream ends only now, so a finished response means the lock is already free.
        close()
      }
    },
    cancel() {
      // The browser closed the connection (tab closed, navigated away, "stop").
      clientGone()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // stop nginx from buffering the stream
      'X-Cache': cacheStatus,
      'X-Request-Id': requestId,
      ...rateLimitHeaders(rl),
    },
  })
}
