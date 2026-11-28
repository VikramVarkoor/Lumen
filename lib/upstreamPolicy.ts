import { metrics } from '@/lib/metrics'

// How Lumen talks to the model provider when things go wrong. One function, runUpstream(), wraps every
// upstream call and decides: how long it may take, when to give up, whether to retry, and how many calls
// may be in flight at once. The SDK's own retries are switched off (maxRetries: 0) so this is the only
// place retries happen, which is what makes them countable and capped.
//
// Settings (env, defaults in parentheses):
//   UPSTREAM_DEADLINE_MS (45000)      the whole call, including queueing, retries and backoff sleeps
//   UPSTREAM_STALL_MS (15000)         no bytes for this long = the attempt is stuck (streams only)
//   UPSTREAM_MAX_RETRIES (2)          retries per call, on top of the first attempt
//   UPSTREAM_BACKOFF_BASE_MS (500)    first backoff ceiling; doubles each retry
//   UPSTREAM_BACKOFF_CAP_MS (8000)    backoff ceiling never exceeds this
//   UPSTREAM_RETRY_BUDGET_RATIO (0.2) retries allowed per first attempt, process-wide (0.2 = at most ~20% extra load)
//   UPSTREAM_MAX_CONCURRENT (32)      calls in flight at once in this process; extras queue (queue time counts against the deadline)

export type UpstreamErrorKind = 'timeout' | 'stalled' | 'aborted' | 'busy' | 'http' | 'connection' | 'budget'

export class UpstreamError extends Error {
  constructor(
    public kind: UpstreamErrorKind,
    message: string,
    public status?: number,
    public cause?: unknown
  ) {
    super(message)
    this.name = 'UpstreamError'
  }

  // A sentence that is safe to show a user (no internals, no provider text).
  get userMessage(): string {
    switch (this.kind) {
      case 'timeout':
      case 'busy':
        return 'The model took too long to respond.'
      case 'stalled':
        return 'The model stopped responding.'
      case 'aborted':
        return 'Request cancelled.'
      default:
        return this.status === 429 ? 'The model is busy right now. Try again shortly.' : 'The model is unavailable right now.'
    }
  }
}

export interface UpstreamConfig {
  deadlineMs: number
  stallMs: number
  maxRetries: number
  backoffBaseMs: number
  backoffCapMs: number
  retryBudgetRatio: number
  maxConcurrent: number
}

const num = (raw: string | undefined, fallback: number, allowZero = false) => {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback
}

export function upstreamConfig(): UpstreamConfig {
  const e = process.env
  return {
    deadlineMs: num(e.UPSTREAM_DEADLINE_MS, 45_000),
    stallMs: num(e.UPSTREAM_STALL_MS, 15_000),
    maxRetries: Math.floor(num(e.UPSTREAM_MAX_RETRIES, 2, true)),
    backoffBaseMs: num(e.UPSTREAM_BACKOFF_BASE_MS, 500),
    backoffCapMs: num(e.UPSTREAM_BACKOFF_CAP_MS, 8_000),
    retryBudgetRatio: num(e.UPSTREAM_RETRY_BUDGET_RATIO, 0.2, true),
    maxConcurrent: Math.max(1, Math.floor(num(e.UPSTREAM_MAX_CONCURRENT, 32))),
  }
}

// ---- process-wide state: retry budget + concurrency slots -------------------------------------------

// The budget starts with a few tokens so a quiet process can still retry a lone failure, and is capped
// so a long quiet period cannot bank an unlimited retry allowance for the next outage.
const BUDGET_INITIAL = 5
const BUDGET_MAX = 20

interface Waiter {
  grant: () => void
}
interface State {
  tokens: number
  inflight: number
  queue: Waiter[]
}
const g = globalThis as unknown as { __lumenUpstream?: State }
const state = (): State => (g.__lumenUpstream ??= { tokens: BUDGET_INITIAL, inflight: 0, queue: [] })

export function resetUpstream(): void {
  g.__lumenUpstream = undefined
  metrics.gaugeSet('lumen_upstream_inflight', 0)
  metrics.gaugeSet('lumen_upstream_queue_depth', 0)
}

export function upstreamState() {
  const s = state()
  return { tokens: s.tokens, inflight: s.inflight, queued: s.queue.length }
}

const syncGauges = () => {
  const s = state()
  metrics.gaugeSet('lumen_upstream_inflight', s.inflight)
  metrics.gaugeSet('lumen_upstream_queue_depth', s.queue.length)
}

function acquire(signal: AbortSignal, max: number): Promise<void> {
  const s = state()
  if (signal.aborted) return Promise.reject(new Error('aborted'))
  if (s.inflight < max) {
    s.inflight++
    syncGauges()
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const w: Waiter = {
      grant: () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
    }
    const onAbort = () => {
      const i = s.queue.indexOf(w)
      if (i >= 0) s.queue.splice(i, 1)
      syncGauges()
      reject(new Error('aborted'))
    }
    s.queue.push(w)
    signal.addEventListener('abort', onAbort, { once: true })
    syncGauges()
  })
}

function release(): void {
  const s = state()
  s.inflight--
  const next = s.queue.shift()
  if (next) {
    s.inflight++
    next.grant()
  }
  syncGauges()
}

// ---- error classification ----------------------------------------------------------------------------

const RETRYABLE_STATUS = (n: number) => n === 408 || n === 409 || n === 429 || n >= 500
const NETWORK_ERROR = /Connection error|timed out|terminated|ECONNRESET|ECONNREFUSED|EPIPE|socket|fetch failed|other side closed|network|premature close/i

function headerValue(headers: unknown, name: string): string | null {
  if (!headers) return null
  const h = headers as { get?: (n: string) => string | null } & Record<string, unknown>
  if (typeof h.get === 'function') return h.get(name)
  const v = h[name] ?? h[name.toLowerCase()]
  return typeof v === 'string' ? v : null
}

// Retry-After in milliseconds, from `retry-after-ms` or `retry-after` (seconds or an HTTP date).
export function retryAfterMs(headers: unknown): number | null {
  const ms = headerValue(headers, 'retry-after-ms')
  if (ms !== null && Number.isFinite(Number(ms))) return Math.max(0, Number(ms))
  const ra = headerValue(headers, 'retry-after')
  if (ra === null) return null
  if (Number.isFinite(Number(ra))) return Math.max(0, Number(ra) * 1000)
  const date = Date.parse(ra)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

interface Classified {
  retryable: boolean
  status?: number
  retryAfter: number | null
  kind: 'http' | 'connection'
}

function classify(err: unknown): Classified {
  const e = err as { status?: unknown; headers?: unknown; name?: string; message?: string }
  if (typeof e?.status === 'number') {
    return { retryable: RETRYABLE_STATUS(e.status), status: e.status, retryAfter: retryAfterMs(e.headers), kind: 'http' }
  }
  // The SDK wraps the real cause ("Connection error." <- fetch failed <- other side closed), so look
  // through the chain of causes, not just the outermost message.
  let text = ''
  for (let cur: unknown = err, i = 0; cur && i < 4; i++, cur = (cur as { cause?: unknown }).cause) {
    const c = cur as { name?: string; message?: string; code?: string }
    text += ` ${c.name ?? ''} ${c.message ?? ''} ${c.code ?? ''}`
  }
  return { retryable: NETWORK_ERROR.test(text), retryAfter: null, kind: 'connection' }
}

// ---- the policy --------------------------------------------------------------------------------------

export interface AttemptContext {
  // Abort this signal-aware call when it fires (pass it to fetch / the SDK).
  signal: AbortSignal
  // Call whenever bytes arrive: resets the stall timer.
  touch: () => void
  // Call when output has been handed to the user. After this, the call is never retried (a retry would
  // repeat text the user already saw).
  emit: () => void
}

export interface RunOptions {
  kind: 'model' | 'judge'
  // The caller's signal (the client went away). Aborting it cancels everything, including queued calls
  // and backoff sleeps.
  signal?: AbortSignal
  // Streams get a stall timer; one-shot calls (the judge) rely on the deadline only.
  stall?: boolean
  config?: Partial<UpstreamConfig>
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'))
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

export async function runUpstream<T>(opts: RunOptions, attemptFn: (ctx: AttemptContext) => Promise<T>): Promise<T> {
  const cfg = { ...upstreamConfig(), ...opts.config }
  const { kind } = opts
  const st = state()

  // `scope` ends when the caller aborts or the overall deadline passes.
  const scope = new AbortController()
  let deadlineHit = false
  const parent = opts.signal
  const onParentAbort = () => scope.abort()
  if (parent?.aborted) scope.abort()
  else parent?.addEventListener('abort', onParentAbort, { once: true })
  const deadlineTimer = setTimeout(() => {
    deadlineHit = true
    scope.abort()
  }, cfg.deadlineMs)
  const startedAt = Date.now()

  const finish = (result: 'ok' | 'error' | 'aborted' | 'timeout' | 'stalled' | 'busy') =>
    metrics.inc('lumen_upstream_calls_total', { kind, result })

  // Why the scope ended, as an error.
  const scopeError = (queued: boolean) => {
    if (deadlineHit && !parent?.aborted) {
      finish(queued ? 'busy' : 'timeout')
      // Say what was happening, so a log line explains a timeout: waiting for a free slot, no reply at all,
      // or retrying after a failure.
      const why = queued ? 'waiting for a free slot' : lastError ? `attempt ${attempts}, previous error: ${lastError.message.slice(0, 120)}` : `attempt ${attempts}, no response`
      return new UpstreamError(queued ? 'busy' : 'timeout', `deadline of ${cfg.deadlineMs}ms exceeded (${why})`)
    }
    finish('aborted')
    return new UpstreamError('aborted', 'aborted by caller')
  }

  let emitted = false
  let attempts = 0
  let lastError: UpstreamError | null = null

  try {
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) st.tokens = Math.min(BUDGET_MAX, st.tokens + cfg.retryBudgetRatio)

      try {
        await acquire(scope.signal, cfg.maxConcurrent)
      } catch {
        throw scopeError(true)
      }

      attempts++
      // One attempt: its own controller, tied to the scope, plus a stall timer.
      const att = new AbortController()
      const onScopeAbort = () => att.abort()
      scope.signal.addEventListener('abort', onScopeAbort, { once: true })
      let stalled = false
      let stallTimer: ReturnType<typeof setTimeout> | undefined
      const arm = () => {
        if (opts.stall === false) return
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => {
          stalled = true
          att.abort()
        }, cfg.stallMs)
      }
      arm()

      let failure: unknown
      try {
        const result = await attemptFn({
          signal: att.signal,
          touch: arm,
          emit: () => {
            emitted = true
            arm()
          },
        })
        finish('ok')
        return result
      } catch (err) {
        failure = err
      } finally {
        clearTimeout(stallTimer)
        scope.signal.removeEventListener('abort', onScopeAbort)
        release()
      }

      // ---- the attempt failed: decide whether to retry ----
      if (scope.signal.aborted) throw scopeError(false)

      let info: Classified
      if (stalled) {
        info = { retryable: true, retryAfter: null, kind: 'connection' }
        lastError = new UpstreamError('stalled', `no data for ${cfg.stallMs}ms`)
      } else {
        info = classify(failure)
        lastError = new UpstreamError(
          info.kind,
          (failure as Error)?.message ?? 'upstream error',
          info.status,
          failure
        )
      }

      const giveUp = (result: 'error' | 'stalled', err: UpstreamError): never => {
        finish(result)
        throw err
      }
      const finalResult = stalled ? 'stalled' : 'error'

      if (!info.retryable || emitted || attempt >= cfg.maxRetries) giveUp(finalResult, lastError)

      // Retry budget: a process-wide cap on extra load when the provider is struggling.
      if (st.tokens < 1) {
        metrics.inc('lumen_upstream_retry_budget_exhausted_total', { kind })
        giveUp(finalResult, lastError)
      }

      // Backoff: honour the provider's Retry-After if given, otherwise full jitter.
      const ceiling = Math.min(cfg.backoffCapMs, cfg.backoffBaseMs * 2 ** attempt)
      const delay = info.retryAfter ?? Math.random() * ceiling
      const remaining = cfg.deadlineMs - (Date.now() - startedAt)
      if (delay >= remaining) giveUp(finalResult, lastError)

      st.tokens -= 1
      metrics.inc('lumen_upstream_retries_total', { kind })
      try {
        await sleep(delay, scope.signal) // no slot is held while sleeping
      } catch {
        throw scopeError(false)
      }
    }
  } finally {
    clearTimeout(deadlineTimer)
    parent?.removeEventListener('abort', onParentAbort)
  }
}
