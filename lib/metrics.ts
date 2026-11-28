// A tiny in-memory metrics registry: counters, gauges and histograms, no dependency.
//
// Per process (each instance keeps its own numbers and they reset on restart). GET /api/metrics
// (app/api/metrics/route.ts) exposes them; this file is the part everything else records into.
//
// Safety by construction: every metric declares the exact label values it allows. Anything else is
// recorded as "other", so a user id, an IP or a query can never become a label (which would leak data
// and blow up the number of series).

type Kind = 'counter' | 'gauge' | 'histogram'

interface Spec {
  type: Kind
  help: string
  labels?: Record<string, readonly string[]>
  buckets?: readonly number[]
}

const KINDS = ['model', 'judge'] as const
const DURATION_BUCKETS = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000] as const

export const SPECS = {
  lumen_requests_total: {
    type: 'counter',
    help: 'Query requests by how they ended',
    labels: { outcome: ['ok', 'aborted', 'rejected_rate_limit', 'rejected_draining', 'rejected_capacity', 'rejected_streams', 'rejected_origin', 'bad_request', 'error'] },
  },
  lumen_request_duration_ms: {
    type: 'histogram',
    help: 'Time from request start to the end of its stream, in milliseconds',
    buckets: DURATION_BUCKETS,
  },
  lumen_cache_total: {
    type: 'counter',
    help: 'Cache lookups by result',
    labels: { result: ['hit', 'miss', 'bypass', 'coalesced', 'stored', 'uncacheable'] },
  },
  lumen_ratelimit_total: {
    type: 'counter',
    help: 'Rate-limit decisions by tier, outcome and backend',
    labels: { tier: ['ip_pre', 'key', 'metrics_ip'], result: ['allowed', 'rejected'], mode: ['redis', 'memory'] },
  },
  lumen_client_disconnects_total: {
    type: 'counter',
    help: 'Requests whose client went away before the answer finished',
  },
  lumen_inflight_streams: { type: 'gauge', help: 'Query streams currently open' },
  lumen_upstream_calls_total: {
    type: 'counter',
    help: 'Upstream (model provider) calls by kind and result',
    labels: { kind: KINDS, result: ['ok', 'error', 'aborted', 'timeout', 'stalled', 'busy'] },
  },
  lumen_upstream_retries_total: {
    type: 'counter',
    help: 'Upstream retries by kind',
    labels: { kind: KINDS },
  },
  lumen_upstream_retry_budget_exhausted_total: {
    type: 'counter',
    help: 'Retries that were not attempted because the retry budget was empty',
    labels: { kind: KINDS },
  },
  lumen_upstream_inflight: { type: 'gauge', help: 'Upstream calls currently running' },
  lumen_upstream_queue_depth: { type: 'gauge', help: 'Upstream calls waiting for a free slot' },
  lumen_stream_cap_total: {
    type: 'counter',
    help: 'Open-stream cap decisions (per IP and global)',
    labels: { result: ['allowed', 'rejected_ip', 'rejected_global'] },
  },
  lumen_demo_cap_total: {
    type: 'counter',
    help: 'Demo spending guard decisions before the models are called',
    labels: { result: ['allowed', 'global_daily', 'ip_daily', 'global_minute', 'kill_switch'] },
  },
  lumen_singleflight_total: {
    type: 'counter',
    help: 'Duplicate-request coalescing: what each request did (leader, follower, served from the leader, takeover, ...)',
    labels: {
      result: ['leader', 'follower', 'served', 'takeover', 'timeout', 'uncacheable', 'redis_down', 'lock_lost', 'none'],
    },
  },
  lumen_singleflight_waiting: { type: 'gauge', help: 'Requests currently waiting for an identical in-flight request' },
  lumen_draining: { type: 'gauge', help: '1 while the server is shutting down and refusing new queries, else 0' },
  lumen_redis_breaker_open_total: {
    type: 'counter',
    help: 'Times the Redis circuit breaker opened',
  },
} as const satisfies Record<string, Spec>

export type MetricName = keyof typeof SPECS

type Labels = Record<string, string>

interface Store {
  counters: Map<string, number>
  gauges: Map<string, number>
  hist: Map<string, { counts: number[]; sum: number; count: number }>
}

const g = globalThis as unknown as { __lumenMetrics?: Store }
const store = (): Store => (g.__lumenMetrics ??= { counters: new Map(), gauges: new Map(), hist: new Map() })

function seriesKey(name: MetricName, labels: Labels = {}): string {
  const spec = SPECS[name] as Spec
  const allowed = spec.labels ?? {}
  const parts = Object.keys(allowed)
    .sort()
    .map((label) => {
      const v = labels[label]
      return `${label}=${v !== undefined && allowed[label].includes(v) ? v : 'other'}`
    })
  return parts.length ? `${name}{${parts.join(',')}}` : name
}

export const metrics = {
  inc(name: MetricName, labels?: Labels, by = 1): void {
    const s = store().counters
    const k = seriesKey(name, labels)
    s.set(k, (s.get(k) ?? 0) + by)
  },

  gaugeAdd(name: MetricName, delta: number): void {
    const s = store().gauges
    s.set(name, (s.get(name) ?? 0) + delta)
  },

  gaugeSet(name: MetricName, value: number): void {
    store().gauges.set(name, value)
  },

  observe(name: MetricName, value: number): void {
    const spec = SPECS[name] as Spec
    const buckets = spec.buckets ?? []
    const h = store().hist
    const cur = h.get(name) ?? { counts: new Array(buckets.length + 1).fill(0), sum: 0, count: 0 }
    let i = buckets.findIndex((b) => value <= b)
    if (i === -1) i = buckets.length
    cur.counts[i]++
    cur.sum += value
    cur.count++
    h.set(name, cur)
  },

  // Current value of one series (for tests and for the endpoint later).
  value(name: MetricName, labels?: Labels): number {
    const s = store()
    const k = seriesKey(name, labels)
    return (SPECS[name].type === 'gauge' ? s.gauges.get(name) : s.counters.get(k)) ?? 0
  },

  // Sum of a counter across all its label combinations.
  total(name: MetricName): number {
    let sum = 0
    for (const [k, v] of store().counters) if (k === name || k.startsWith(`${name}{`)) sum += v
    return sum
  },

  snapshot() {
    const s = store()
    return {
      counters: Object.fromEntries(s.counters),
      gauges: Object.fromEntries(s.gauges),
      histograms: Object.fromEntries(
        [...s.hist].map(([name, h]) => [name, { buckets: SPECS[name as MetricName] && (SPECS[name as MetricName] as Spec).buckets, counts: h.counts, sum: h.sum, count: h.count }])
      ),
    }
  },

  // Prometheus text exposition format.
  render(): string {
    const s = store()
    const lines: string[] = []
    for (const name of Object.keys(SPECS) as MetricName[]) {
      const spec = SPECS[name] as Spec
      lines.push(`# HELP ${name} ${spec.help}`, `# TYPE ${name} ${spec.type}`)
      if (spec.type === 'counter') {
        const series = [...s.counters].filter(([k]) => k === name || k.startsWith(`${name}{`))
        if (series.length === 0) lines.push(`${name} 0`)
        for (const [k, v] of series) lines.push(`${k.replace(/=([^,}]*)/g, '="$1"')} ${v}`)
      } else if (spec.type === 'gauge') {
        lines.push(`${name} ${s.gauges.get(name) ?? 0}`)
      } else {
        const buckets = spec.buckets ?? []
        const h = s.hist.get(name) ?? { counts: new Array(buckets.length + 1).fill(0), sum: 0, count: 0 }
        let cumulative = 0
        buckets.forEach((b, i) => {
          cumulative += h.counts[i]
          lines.push(`${name}_bucket{le="${b}"} ${cumulative}`)
        })
        lines.push(`${name}_bucket{le="+Inf"} ${h.count}`, `${name}_sum ${h.sum}`, `${name}_count ${h.count}`)
      }
    }
    return lines.join('\n') + '\n'
  },

  // For tests.
  reset(): void {
    g.__lumenMetrics = undefined
  },
}
