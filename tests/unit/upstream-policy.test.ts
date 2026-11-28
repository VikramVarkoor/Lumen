import { describe, it, expect, beforeEach, vi } from 'vitest'
import { runUpstream, resetUpstream, upstreamState, retryAfterMs, UpstreamError, upstreamConfig } from '@/lib/upstreamPolicy'
import { metrics } from '@/lib/metrics'

// Fast settings so real timers stay short.
const FAST = { backoffBaseMs: 5, backoffCapMs: 20, deadlineMs: 2000, stallMs: 1000, maxRetries: 2, retryBudgetRatio: 0.2, maxConcurrent: 32 }

const httpErr = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { status, headers })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeEach(() => {
  resetUpstream()
  metrics.reset()
})

describe('config defaults', () => {
  it('are the documented ones', () => {
    expect(upstreamConfig()).toEqual({
      deadlineMs: 45000, stallMs: 15000, maxRetries: 2, backoffBaseMs: 500, backoffCapMs: 8000, retryBudgetRatio: 0.2, maxConcurrent: 32,
    })
  })
  it('ignore garbage values', () => {
    process.env.UPSTREAM_DEADLINE_MS = 'abc'
    process.env.UPSTREAM_MAX_CONCURRENT = '-3'
    expect(upstreamConfig().deadlineMs).toBe(45000)
    expect(upstreamConfig().maxConcurrent).toBe(32)
    delete process.env.UPSTREAM_DEADLINE_MS
    delete process.env.UPSTREAM_MAX_CONCURRENT
  })
})

describe('retries', () => {
  it('retries a 429 then succeeds, counting the retry', async () => {
    let n = 0
    const out = await runUpstream({ kind: 'model', config: FAST }, async () => {
      if (++n < 3) throw httpErr(429)
      return 'ok'
    })
    expect(out).toBe('ok')
    expect(n).toBe(3)
    expect(metrics.value('lumen_upstream_retries_total', { kind: 'model' })).toBe(2)
    expect(metrics.value('lumen_upstream_calls_total', { kind: 'model', result: 'ok' })).toBe(1)
  })

  it('stops after maxRetries and throws the last error', async () => {
    let n = 0
    const err = await runUpstream({ kind: 'model', config: FAST }, async () => {
      n++
      throw httpErr(503)
    }).catch((e) => e)
    expect(n).toBe(3)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(err.status).toBe(503)
    expect(metrics.value('lumen_upstream_calls_total', { kind: 'model', result: 'error' })).toBe(1)
  })

  it.each([400, 401, 403, 404, 422])('does not retry a %i', async (status) => {
    let n = 0
    const err = await runUpstream({ kind: 'model', config: FAST }, async () => {
      n++
      throw httpErr(status)
    }).catch((e) => e)
    expect(n).toBe(1)
    expect(err.status).toBe(status)
  })

  it.each([408, 409, 429, 500, 502, 503, 504])('does retry a %i', async (status) => {
    let n = 0
    await runUpstream({ kind: 'model', config: FAST }, async () => {
      if (++n === 1) throw httpErr(status)
      return 1
    })
    expect(n).toBe(2)
  })

  it('retries network failures but not programming errors', async () => {
    let n = 0
    await runUpstream({ kind: 'model', config: FAST }, async () => {
      if (++n === 1) throw new TypeError('terminated')
      return 1
    })
    expect(n).toBe(2)
    let m = 0
    await runUpstream({ kind: 'model', config: FAST }, async () => {
      m++
      throw new TypeError('x is not a function')
    }).catch(() => {})
    expect(m).toBe(1)
  })

  it('never retries once output has been emitted', async () => {
    let n = 0
    const err = await runUpstream({ kind: 'model', config: FAST }, async (ctx) => {
      n++
      ctx.emit()
      throw httpErr(503)
    }).catch((e) => e)
    expect(n).toBe(1)
    expect(err.status).toBe(503)
  })

  it('retries when the failure came before any output', async () => {
    let n = 0
    await runUpstream({ kind: 'model', config: FAST }, async (ctx) => {
      if (++n === 1) throw httpErr(503)
      ctx.emit()
      return 1
    })
    expect(n).toBe(2)
  })

  it('maxRetries 0 means a single attempt', async () => {
    let n = 0
    await runUpstream({ kind: 'model', config: { ...FAST, maxRetries: 0 } }, async () => {
      n++
      throw httpErr(503)
    }).catch(() => {})
    expect(n).toBe(1)
  })
})

describe('Retry-After', () => {
  it('parses seconds, milliseconds, dates and garbage', () => {
    expect(retryAfterMs({ 'retry-after': '2' })).toBe(2000)
    expect(retryAfterMs({ 'retry-after-ms': '150', 'retry-after': '9' })).toBe(150)
    expect(retryAfterMs(new Headers({ 'retry-after': '1' }))).toBe(1000)
    const d = retryAfterMs({ 'retry-after': new Date(Date.now() + 5000).toUTCString() })!
    expect(d).toBeGreaterThan(2000)
    expect(d).toBeLessThanOrEqual(5000)
    expect(retryAfterMs({ 'retry-after': 'soon' })).toBeNull()
    expect(retryAfterMs(undefined)).toBeNull()
  })

  it('waits at least the Retry-After before retrying', async () => {
    const times: number[] = []
    await runUpstream({ kind: 'model', config: FAST }, async () => {
      times.push(Date.now())
      if (times.length === 1) throw httpErr(429, { 'retry-after-ms': '120' })
      return 1
    })
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(115)
  })

  it('gives up straight away when Retry-After is longer than the time left', async () => {
    let n = 0
    const t0 = Date.now()
    const err = await runUpstream({ kind: 'model', config: { ...FAST, deadlineMs: 300 } }, async () => {
      n++
      throw httpErr(429, { 'retry-after': '60' })
    }).catch((e) => e)
    expect(n).toBe(1)
    expect(err.status).toBe(429)
    expect(Date.now() - t0).toBeLessThan(200)
  })
})

describe('backoff', () => {
  // These look at the wait the policy ASKED for, not at how long the wall clock took. Measuring wall-clock
  // time made the test fail whenever the machine was busy (a late timer is not a jitter bug).
  const requestedBackoffs = async (runs: number) => {
    const asked: number[] = []
    const real = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (typeof ms === 'number' && ms <= 40) asked.push(ms) // the deadline (2000) and stall (1000) timers are larger
      return real(fn, ms, ...rest)
    }) as typeof setTimeout)
    try {
      for (let i = 0; i < runs; i++) {
        resetUpstream()
        let n = 0
        await runUpstream({ kind: 'model', config: { ...FAST, backoffBaseMs: 40, backoffCapMs: 40 } }, async () => {
          if (++n === 1) throw httpErr(503)
          return 1
        })
      }
    } finally {
      spy.mockRestore()
    }
    return asked
  }

  it('the wait is random x ceiling: 0 at the low end, just under the ceiling at the high end', async () => {
    const rnd = vi.spyOn(Math, 'random')
    for (const [r, expected] of [[0, 0], [0.5, 20], [0.999, 39.96]] as const) {
      rnd.mockReturnValue(r)
      const asked = await requestedBackoffs(1)
      expect(asked).toHaveLength(1)
      expect(asked[0]).toBeCloseTo(expected, 5)
    }
    rnd.mockRestore()
  })

  it('uses full jitter: over many retries the waits spread across 0..ceiling and never exceed it', async () => {
    const asked = await requestedBackoffs(100)
    expect(asked).toHaveLength(100)
    expect(Math.max(...asked)).toBeLessThanOrEqual(40) // never above the ceiling
    expect(Math.min(...asked)).toBeLessThan(8) // reaches the low end
    expect(Math.max(...asked)).toBeGreaterThan(32) // and the high end: not a fixed value
    expect(new Set(asked.map((m) => Math.round(m))).size).toBeGreaterThan(12) // genuinely spread out
  })
})

describe('retry budget (a 429 storm must not multiply the load)', () => {
  it('caps total retries across many concurrent calls', async () => {
    const N = 100
    let calls = 0
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 200 } }, async () => {
          calls++
          throw httpErr(429)
        }).catch((e) => e)
      )
    )
    expect(results.every((r) => r instanceof UpstreamError && r.status === 429)).toBe(true)
    // Without the budget: N * (1 + maxRetries) = 300 calls. With it: N first attempts + initial 5 + 0.2 * N.
    const retries = calls - N
    expect(retries).toBeLessThanOrEqual(5 + Math.ceil(0.2 * N))
    expect(calls).toBeLessThan(N * 1.3)
    expect(metrics.total('lumen_upstream_retry_budget_exhausted_total')).toBeGreaterThan(0)
  })

  it('a lone failure on a quiet process can still be retried', async () => {
    let n = 0
    await runUpstream({ kind: 'model', config: FAST }, async () => {
      if (++n === 1) throw httpErr(503)
      return 1
    })
    expect(n).toBe(2)
  })

  it('refills slowly as first attempts succeed, and is capped', async () => {
    for (let i = 0; i < 500; i++) await runUpstream({ kind: 'model', config: { ...FAST, retryBudgetRatio: 1 } }, async () => 1)
    expect(upstreamState().tokens).toBe(20)
  })

  it('with a ratio of 0 only the initial tokens are ever available', async () => {
    let calls = 0
    await Promise.all(
      Array.from({ length: 50 }, () =>
        runUpstream({ kind: 'model', config: { ...FAST, retryBudgetRatio: 0, maxConcurrent: 100 } }, async () => {
          calls++
          throw httpErr(503)
        }).catch(() => {})
      )
    )
    expect(calls - 50).toBeLessThanOrEqual(5)
  })
})

describe('concurrency cap', () => {
  it('never runs more than maxConcurrent at once and queues the rest', async () => {
    let running = 0
    let peak = 0
    let sawQueue = 0
    const calls = Array.from({ length: 20 }, () =>
      runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 4 } }, async () => {
        running++
        peak = Math.max(peak, running)
        sawQueue = Math.max(sawQueue, upstreamState().queued)
        await sleep(15)
        running--
        return 1
      })
    )
    await Promise.all(calls)
    expect(peak).toBe(4)
    expect(sawQueue).toBeGreaterThanOrEqual(10)
    expect(upstreamState()).toMatchObject({ inflight: 0, queued: 0 })
  })

  it('does not hold a slot while sleeping between retries', async () => {
    // cap 1: call A fails and backs off; call B must be able to run during A's sleep.
    let bRanAt = 0
    let aSecondAt = 0
    let a = 0
    const A = runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 1 } }, async () => {
      if (++a === 1) throw httpErr(503, { 'retry-after-ms': '150' }) // a fixed delay, so the test is not at the mercy of jitter
      aSecondAt = Date.now()
      return 1
    })
    await sleep(5)
    const B = runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 1 } }, async () => {
      bRanAt = Date.now()
      return 1
    })
    await Promise.all([A, B])
    expect(bRanAt).toBeGreaterThan(0)
    expect(bRanAt).toBeLessThanOrEqual(aSecondAt)
  })

  it('a retry has to re-acquire a slot (it queues behind waiting calls)', async () => {
    const order: string[] = []
    let a = 0
    const cfg = { ...FAST, maxConcurrent: 1, backoffBaseMs: 1, backoffCapMs: 1 }
    const A = runUpstream({ kind: 'model', config: cfg }, async () => {
      order.push(`A${++a}`)
      if (a === 1) {
        await sleep(20)
        throw httpErr(503)
      }
      return 1
    })
    await sleep(2)
    const B = runUpstream({ kind: 'model', config: cfg }, async () => {
      order.push('B')
      return 1
    })
    await Promise.all([A, B])
    expect(order).toEqual(['A1', 'B', 'A2'])
  })

  it('queue time counts against the deadline and is reported as "busy"', async () => {
    const hog = runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 1 } }, () => sleep(250))
    await sleep(5)
    const err = await runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 1, deadlineMs: 60 } }, async () => 1).catch((e) => e)
    expect(err.kind).toBe('busy')
    expect(metrics.value('lumen_upstream_calls_total', { kind: 'model', result: 'busy' })).toBe(1)
    await hog
    expect(upstreamState()).toMatchObject({ inflight: 0, queued: 0 })
  })

  it('a queued call that is aborted leaves the queue and never runs', async () => {
    const ac = new AbortController()
    const hog = runUpstream({ kind: 'model', config: { ...FAST, maxConcurrent: 1 } }, () => sleep(80))
    await sleep(5)
    let ran = false
    const queued = runUpstream({ kind: 'model', signal: ac.signal, config: { ...FAST, maxConcurrent: 1 } }, async () => {
      ran = true
    }).catch((e) => e)
    await sleep(5)
    expect(upstreamState().queued).toBe(1)
    ac.abort()
    const err = await queued
    expect(err.kind).toBe('aborted')
    expect(upstreamState().queued).toBe(0)
    await hog
    expect(ran).toBe(false)
  })
})

describe('deadline and stall', () => {
  it('cuts off a call that takes too long, aborting its signal', async () => {
    let aborted = false
    const t0 = Date.now()
    const err = await runUpstream({ kind: 'model', stall: false, config: { ...FAST, deadlineMs: 80 } }, (ctx) =>
      new Promise((_, reject) => ctx.signal.addEventListener('abort', () => ((aborted = true), reject(new Error('aborted')))))
    ).catch((e) => e)
    expect((err as UpstreamError).kind).toBe('timeout')
    expect(aborted).toBe(true)
    expect(Date.now() - t0).toBeLessThan(300)
    expect(metrics.value('lumen_upstream_calls_total', { kind: 'model', result: 'timeout' })).toBe(1)
  })

  it('a timeout message says what was happening: no response at all, or the error before it', async () => {
    const hang = (ctx: { signal: AbortSignal }) =>
      new Promise<never>((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const silent = (await runUpstream({ kind: 'model', stall: false, config: { ...FAST, deadlineMs: 60 } }, hang).catch((e) => e)) as UpstreamError
    expect(silent.message).toBe('deadline of 60ms exceeded (attempt 1, no response)')

    let n = 0
    const retried = (await runUpstream({ kind: 'model', stall: false, config: { ...FAST, deadlineMs: 120 } }, (ctx) =>
      ++n === 1 ? Promise.reject(Object.assign(new Error('Gemini HTTP 503 overloaded'), { status: 503 })) : hang(ctx)
    ).catch((e) => e)) as UpstreamError
    expect(retried.message).toContain('attempt 2, previous error: Gemini HTTP 503 overloaded')
  })

  it('the deadline covers retries and backoff, not just one attempt', async () => {
    let n = 0
    const t0 = Date.now()
    const err = await runUpstream(
      { kind: 'model', config: { ...FAST, deadlineMs: 150, backoffBaseMs: 100, backoffCapMs: 100, maxRetries: 10, retryBudgetRatio: 5 } },
      async () => {
        n++
        throw httpErr(503)
      }
    ).catch((e) => e)
    expect(Date.now() - t0).toBeLessThan(400)
    expect(err).toBeInstanceOf(UpstreamError)
    expect(n).toBeGreaterThan(0)
  })

  it('a silent stream is stalled, aborted and retried; the retry can succeed', async () => {
    let n = 0
    const out = await runUpstream({ kind: 'model', config: { ...FAST, stallMs: 40 } }, (ctx) => {
      if (++n === 1) return new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted'))))
      return Promise.resolve('second')
    })
    expect(out).toBe('second')
    expect(n).toBe(2)
  })

  it('a stall after output was emitted is not retried', async () => {
    let n = 0
    const err = await runUpstream({ kind: 'model', config: { ...FAST, stallMs: 40 } }, (ctx) => {
      n++
      ctx.emit()
      return new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted'))))
    }).catch((e) => e)
    expect(n).toBe(1)
    expect((err as UpstreamError).kind).toBe('stalled')
    expect(metrics.value('lumen_upstream_calls_total', { kind: 'model', result: 'stalled' })).toBe(1)
  })

  it('touch() keeps a slow-but-alive stream from being called stalled', async () => {
    const out = await runUpstream({ kind: 'model', config: { ...FAST, stallMs: 50 } }, async (ctx) => {
      for (let i = 0; i < 6; i++) {
        await sleep(25)
        ctx.touch()
      }
      return 'done' // 150 ms total, longer than stallMs
    })
    expect(out).toBe('done')
  })

  it('stall: false (one-shot calls) is never stall-aborted', async () => {
    const out = await runUpstream({ kind: 'judge', stall: false, config: { ...FAST, stallMs: 20 } }, async () => {
      await sleep(80)
      return 'slow but fine'
    })
    expect(out).toBe('slow but fine')
  })
})

describe('caller abort', () => {
  it('aborts the running attempt and does not retry', async () => {
    const ac = new AbortController()
    let n = 0
    let sawAbort = false
    const p = runUpstream({ kind: 'model', signal: ac.signal, config: FAST }, (ctx) => {
      n++
      return new Promise((_, rej) => ctx.signal.addEventListener('abort', () => ((sawAbort = true), rej(new Error('aborted')))))
    }).catch((e) => e)
    await sleep(10)
    ac.abort()
    const err = (await p) as UpstreamError
    expect(err.kind).toBe('aborted')
    expect(sawAbort).toBe(true)
    expect(n).toBe(1)
    expect(metrics.value('lumen_upstream_calls_total', { kind: 'model', result: 'aborted' })).toBe(1)
    expect(upstreamState()).toMatchObject({ inflight: 0, queued: 0 })
  })

  it('aborts during a backoff sleep immediately', async () => {
    const ac = new AbortController()
    let n = 0
    const p = runUpstream({ kind: 'model', signal: ac.signal, config: { ...FAST, backoffBaseMs: 5000, backoffCapMs: 5000, deadlineMs: 60_000 } }, async () => {
      n++
      throw httpErr(429, { 'retry-after': '3' })
    }).catch((e) => e)
    await sleep(30)
    const t0 = Date.now()
    ac.abort()
    const err = (await p) as UpstreamError
    expect(Date.now() - t0).toBeLessThan(100)
    expect(err.kind).toBe('aborted')
    expect(n).toBe(1)
  })

  it('an already-aborted signal never starts an attempt', async () => {
    const ac = new AbortController()
    ac.abort()
    let n = 0
    const err = await runUpstream({ kind: 'model', signal: ac.signal, config: FAST }, async () => {
      n++
    }).catch((e) => e)
    expect(n).toBe(0)
    expect(err.kind).toBe('aborted')
  })
})

describe('bookkeeping', () => {
  it('releases the slot and gauges after success, failure and abort', async () => {
    await runUpstream({ kind: 'model', config: FAST }, async () => 1)
    await runUpstream({ kind: 'model', config: FAST }, async () => {
      throw httpErr(400)
    }).catch(() => {})
    expect(upstreamState()).toMatchObject({ inflight: 0, queued: 0 })
    expect(metrics.value('lumen_upstream_inflight')).toBe(0)
  })

  it('user messages contain no provider text', () => {
    const e = new UpstreamError('http', 'secret internal detail gsk_123', 500)
    expect(e.userMessage).not.toContain('gsk_')
    expect(new UpstreamError('http', 'x', 429).userMessage).toMatch(/busy/)
    expect(new UpstreamError('timeout', 'x').userMessage).toMatch(/too long/)
  })
})
