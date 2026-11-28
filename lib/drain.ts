import { log } from '@/lib/log'
import { metrics } from '@/lib/metrics'

// Graceful shutdown. `docker stop` (and any orchestrator) sends SIGTERM and, after a grace period, SIGKILL.
// Without handling it, SIGTERM would cut every open answer stream in half. Instead:
//   1. Draining starts: new queries get 503 + Retry-After, /api/health reports 503 "draining" (so a load
//      balancer stops sending traffic), and the answers already running are allowed to finish.
//   2. After DRAIN_GRACE_MS (default 25 s) any stream still running is ended cleanly: the upstream calls
//      are cancelled and the client gets a notice and a normal `done`, never a connection cut mid-sentence.
//   3. When no streams remain (or a short hard limit after step 2) the process exits 0.
// A second signal exits immediately (the usual "press Ctrl+C twice").
//
// Keep DRAIN_GRACE_MS + 3 s below the platform's kill timeout (docker-compose sets stop_grace_period 40s).
//
// Next.js normally installs its own SIGTERM handler that exits at once. It only steps aside when
// NEXT_MANUAL_SIG_HANDLE is set (the Dockerfile does), and installSignalHandlers() is only used then.
//
// State lives on globalThis because instrumentation.ts and the route handlers are bundled separately and
// would otherwise each get their own copy of this module.

interface DrainState {
  draining: boolean
  streams: Set<() => void> // one "cut this stream cleanly" function per open stream
  timers: ReturnType<typeof setTimeout>[]
  installed: boolean
}
const g = globalThis as unknown as { __lumenDrain?: DrainState }
const state = (): DrainState => (g.__lumenDrain ??= { draining: false, streams: new Set(), timers: [], installed: false })

export const drainGraceMs = (): number => {
  const n = Number(process.env.DRAIN_GRACE_MS)
  return Number.isFinite(n) && n >= 0 && process.env.DRAIN_GRACE_MS !== undefined && process.env.DRAIN_GRACE_MS !== '' ? n : 25_000
}
const DEFAULT_HARD_LIMIT_AFTER_CUT_MS = 3_000

export const isDraining = (): boolean => state().draining
export const activeStreams = (): number => state().streams.size

// A stream registers while it is open. `cut` must end it cleanly. Returns the function that unregisters.
export function registerStream(cut: () => void): () => void {
  const s = state()
  s.streams.add(cut)
  return () => void s.streams.delete(cut)
}

export interface DrainOptions {
  graceMs?: number
  exit?: (code: number) => void
  pollMs?: number
  // How long, after streams were cut, to wait for them to finish writing before exiting anyway.
  hardLimitMs?: number
}

export function startDrain(opts: DrainOptions = {}): void {
  const s = state()
  if (s.draining) return
  s.draining = true
  metrics.gaugeSet('lumen_draining', 1)
  const graceMs = opts.graceMs ?? drainGraceMs()
  const exit = opts.exit ?? ((code: number) => process.exit(code))
  const pollMs = opts.pollMs ?? 100
  const hardLimitMs = opts.hardLimitMs ?? DEFAULT_HARD_LIMIT_AFTER_CUT_MS
  const begun = Date.now()
  let cut = false
  log('drain_start', { activeStreams: s.streams.size, graceMs })

  const finish = (why: string) => {
    for (const t of s.timers) clearTimeout(t)
    s.timers = []
    log('drain_done', { why, afterMs: Date.now() - begun, activeStreams: s.streams.size })
    exit(0)
  }

  const tick = () => {
    const elapsed = Date.now() - begun
    if (s.streams.size === 0) return finish('idle')
    if (!cut && elapsed >= graceMs) {
      cut = true
      log('drain_cut', { streams: s.streams.size })
      for (const fn of [...s.streams]) {
        try {
          fn()
        } catch {}
      }
    }
    if (cut && elapsed >= graceMs + hardLimitMs) return finish('hard_limit')
    s.timers = [setTimeout(tick, pollMs)]
  }
  tick()
}

// Called once at server start (instrumentation.ts) when NEXT_MANUAL_SIG_HANDLE is set.
export function installSignalHandlers(
  proc: Pick<NodeJS.Process, 'on'> = process,
  opts: DrainOptions = {}
): void {
  const s = state()
  if (s.installed) return
  s.installed = true
  let signals = 0
  const handler = (signal: string) => () => {
    signals++
    if (signals > 1) {
      log('drain_forced', { signal })
      return (opts.exit ?? ((c: number) => process.exit(c)))(1)
    }
    log('signal', { signal })
    startDrain(opts)
  }
  proc.on('SIGTERM', handler('SIGTERM'))
  proc.on('SIGINT', handler('SIGINT'))
}

// For tests.
export function resetDrain(): void {
  const s = g.__lumenDrain
  if (s) for (const t of s.timers) clearTimeout(t)
  g.__lumenDrain = undefined
  metrics.gaugeSet('lumen_draining', 0)
}
