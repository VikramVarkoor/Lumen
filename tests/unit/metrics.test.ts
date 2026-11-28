import { describe, it, expect, beforeEach } from 'vitest'
import { metrics, SPECS } from '@/lib/metrics'

beforeEach(() => metrics.reset())

describe('counters', () => {
  it('count up, per label combination', () => {
    metrics.inc('lumen_cache_total', { result: 'hit' })
    metrics.inc('lumen_cache_total', { result: 'hit' })
    metrics.inc('lumen_cache_total', { result: 'miss' })
    expect(metrics.value('lumen_cache_total', { result: 'hit' })).toBe(2)
    expect(metrics.value('lumen_cache_total', { result: 'miss' })).toBe(1)
    expect(metrics.value('lumen_cache_total', { result: 'bypass' })).toBe(0)
    expect(metrics.total('lumen_cache_total')).toBe(3)
  })

  it('support a counter with no labels, and adding more than one at a time', () => {
    metrics.inc('lumen_client_disconnects_total')
    metrics.inc('lumen_client_disconnects_total', undefined, 4)
    expect(metrics.value('lumen_client_disconnects_total')).toBe(5)
  })

  it('treat the order of labels as irrelevant', () => {
    metrics.inc('lumen_ratelimit_total', { tier: 'key', result: 'allowed', mode: 'redis' })
    metrics.inc('lumen_ratelimit_total', { mode: 'redis', result: 'allowed', tier: 'key' })
    expect(metrics.value('lumen_ratelimit_total', { tier: 'key', result: 'allowed', mode: 'redis' })).toBe(2)
  })
})

describe('label safety (no personal data, no runaway number of series)', () => {
  it('turns any value that is not on the allowed list into "other"', () => {
    for (const secret of ['alice@example.com', '203.0.113.9', 'what is my password?', 'user:42']) {
      metrics.inc('lumen_cache_total', { result: secret })
    }
    expect(metrics.value('lumen_cache_total', { result: 'other' })).toBe(4)
    const text = metrics.render()
    expect(text).not.toContain('alice')
    expect(text).not.toContain('203.0.113.9')
    expect(text).not.toContain('password')
    expect(text).not.toContain('user:42')
  })

  it('records a missing label as "other" and ignores labels the metric does not declare', () => {
    metrics.inc('lumen_cache_total', {})
    metrics.inc('lumen_cache_total', { result: 'hit', userId: 'alice' })
    expect(metrics.value('lumen_cache_total', { result: 'other' })).toBe(1)
    expect(metrics.value('lumen_cache_total', { result: 'hit' })).toBe(1)
    expect(metrics.render()).not.toContain('userId')
  })

  it('every declared label value is a short fixed word (nothing dynamic can be added by accident)', () => {
    for (const spec of Object.values(SPECS) as { labels?: Record<string, readonly string[]> }[]) {
      for (const values of Object.values(spec.labels ?? {})) for (const v of values) expect(v).toMatch(/^[a-z_]{1,24}$/)
    }
  })
})

describe('gauges', () => {
  it('go up and down and can be set', () => {
    metrics.gaugeAdd('lumen_inflight_streams', 1)
    metrics.gaugeAdd('lumen_inflight_streams', 1)
    metrics.gaugeAdd('lumen_inflight_streams', -1)
    expect(metrics.value('lumen_inflight_streams')).toBe(1)
    metrics.gaugeSet('lumen_upstream_queue_depth', 7)
    expect(metrics.value('lumen_upstream_queue_depth')).toBe(7)
  })
})

describe('histograms', () => {
  it('put each value in the right bucket and keep a sum and a count', () => {
    for (const v of [10, 60, 60, 300, 70_000]) metrics.observe('lumen_request_duration_ms', v)
    const h = metrics.snapshot().histograms.lumen_request_duration_ms
    expect(h.count).toBe(5)
    expect(h.sum).toBe(70_430)
    expect(h.counts[0]).toBe(1) // <= 50
    expect(h.counts[1]).toBe(2) // <= 100
    expect(h.counts[3]).toBe(1) // <= 500
    expect(h.counts.at(-1)).toBe(1) // beyond the last bucket
  })
})

describe('Prometheus text', () => {
  it('has HELP and TYPE lines for every metric and quoted label values', () => {
    metrics.inc('lumen_upstream_calls_total', { kind: 'model', result: 'ok' }, 3)
    const text = metrics.render()
    for (const name of Object.keys(SPECS)) {
      expect(text).toContain(`# HELP ${name} `)
      expect(text).toContain(`# TYPE ${name} `)
    }
    expect(text).toContain('lumen_upstream_calls_total{kind="model",result="ok"} 3')
  })

  it('shows zero for counters and gauges that were never touched', () => {
    const text = metrics.render()
    expect(text).toContain('\nlumen_client_disconnects_total 0\n')
    expect(text).toContain('\nlumen_inflight_streams 0\n')
  })

  it('renders cumulative histogram buckets ending in +Inf, with sum and count', () => {
    metrics.observe('lumen_request_duration_ms', 40)
    metrics.observe('lumen_request_duration_ms', 90)
    const text = metrics.render()
    expect(text).toContain('lumen_request_duration_ms_bucket{le="50"} 1')
    expect(text).toContain('lumen_request_duration_ms_bucket{le="100"} 2')
    expect(text).toContain('lumen_request_duration_ms_bucket{le="+Inf"} 2')
    expect(text).toContain('lumen_request_duration_ms_sum 130')
    expect(text).toContain('lumen_request_duration_ms_count 2')
  })

  it('every line is a comment or a valid "name{labels} number" sample', () => {
    metrics.inc('lumen_cache_total', { result: 'hit' })
    metrics.observe('lumen_request_duration_ms', 5)
    for (const line of metrics.render().trim().split('\n')) {
      expect(line).toMatch(/^(# (HELP|TYPE) \S+ .+|[a-z_]+(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? -?\d+(\.\d+)?)$/)
    }
  })
})

describe('reset', () => {
  it('clears everything', () => {
    metrics.inc('lumen_cache_total', { result: 'hit' })
    metrics.reset()
    expect(metrics.total('lumen_cache_total')).toBe(0)
  })
})
