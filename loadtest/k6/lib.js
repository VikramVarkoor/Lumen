// Shared helpers for the k6 scripts. Everything here talks to the mock-model stack (loadtest/docker-compose.yml).
import http from 'k6/http'
import { Counter } from 'k6/metrics'

export const APP1 = 'http://app1:3000'
export const LB = 'http://nginx:80'
export const BASE = __ENV.LT_BASE || APP1
export const RUN = __ENV.LT_RUN_ID || String(Date.now())
export const MODELS = ['claude-sonnet-4-20250514', 'gpt-4o', 'gemini-2.0-flash']

// One counter per HTTP status, so 429s and 503s can be counted without guessing from the failure rate.
export const statuses = new Counter('lt_status')

export function ask(base, query, user, extraHeaders = {}, timeout = '60s') {
  const res = http.post(
    `${base}/api/query`,
    JSON.stringify({ query, selectedModels: MODELS }),
    { headers: { 'content-type': 'application/json', 'x-mock-user': user, ...extraHeaders }, timeout },
  )
  statuses.add(1, { status: String(res.status) })
  return res
}

// A complete answer ends with a `done` event. Anything else (cut stream, error page) is not a success.
export const isDone = (res) => res.status === 200 && typeof res.body === 'string' && res.body.indexOf('"type":"done"') !== -1

export const summaryStats = ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count']

// Written to /lt/results/<name>.k6.json when the run ends. run.sh merges it with the metrics deltas and CPU samples.
export function writeSummary(data, extra = {}) {
  const name = __ENV.LT_NAME || 'unnamed'
  const out = {
    name,
    colima: { cpus: __ENV.COLIMA_CPUS, mem_gib: __ENV.COLIMA_MEM_GIB },
    run_id: RUN,
    duration_s: data.state.testRunDurationMs / 1000,
    metrics: {},
    ...extra,
  }
  for (const [k, v] of Object.entries(data.metrics)) out.metrics[k] = v.values
  return { [`/lt/results/${name}.k6.json`]: JSON.stringify(out, null, 1) }
}
