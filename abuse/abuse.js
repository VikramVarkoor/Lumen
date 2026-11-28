// Abuse test (k6). One phase per run, chosen with PHASE. Every request goes through the production nginx with the
// production settings. "IP" is what the X-Forwarded-For header says, because on the real deployment CloudFront puts the
// visitor's address there; here the test plays CloudFront.
//
//   PHASE=oversize   POSTs of 100 KB, 1 MB and 10 MB
//   PHASE=malformed  broken JSON, wrong types, hostile text, odd methods
//   PHASE=oneip      many simultaneous connections from ONE address, each a real question
//   PHASE=badauth    repeated sign-in attempts with invalid tokens from ONE address (query route and history route)
import http from 'k6/http'
import { check } from 'k6'
import { Counter } from 'k6/metrics'
import exec from 'k6/execution'

const BASE = __ENV.BASE || 'http://nginx:80'
const SECRET = __ENV.ORIGIN_SECRET
const PHASE = __ENV.PHASE
const status = new Counter('lt_status')
const MODELS = ['claude-sonnet-4-20250514', 'gpt-4o', 'gemini-2.0-flash']

const hdr = (ip, extra = {}) => ({ 'content-type': 'application/json', 'X-Origin-Verify': SECRET, 'X-Forwarded-For': ip, ...extra })
const post = (path, body, ip, extra, params = {}) => {
  const r = http.post(`${BASE}${path}`, body, { headers: hdr(ip, extra), timeout: '30s', ...params })
  status.add(1, { status: String(r.status), phase: PHASE })
  return r
}

const scen = {
  oversize: { executor: 'constant-arrival-rate', rate: 20, timeUnit: '1s', duration: '20s', preAllocatedVUs: 40, maxVUs: 100 },
  malformed: { executor: 'constant-arrival-rate', rate: 300, timeUnit: '1s', duration: '20s', preAllocatedVUs: 100, maxVUs: 300 },
  oneip: { executor: 'constant-vus', vus: 150, duration: '25s' },
  badauth: { executor: 'constant-arrival-rate', rate: 200, timeUnit: '1s', duration: '20s', preAllocatedVUs: 100, maxVUs: 300 },
}
export const options = { scenarios: { [PHASE]: { ...scen[PHASE], exec: PHASE } } }

const big = (n) => JSON.stringify({ query: 'x'.repeat(n), selectedModels: MODELS })

export function oversize() {
  const size = [100_000, 1_000_000, 10_000_000][exec.scenario.iterationInTest % 3]
  const r = post('/api/query', big(size), `10.1.${exec.vu.idInTest % 200}.1`)
  check(r, { 'refused with 413 (or 400), never accepted': (x) => x.status === 413 || x.status === 400 })
}

export function malformed() {
  const bodies = [
    '{ not json', '', '[1,2,3]', 'null', '"text"', '{"query": 5, "selectedModels": ["gpt-4o"]}',
    '{"query":"hi","selectedModels":"gpt-4o"}', '{"query":"hi","selectedModels":["__proto__"]}',
    JSON.stringify({ query: '<script>alert(1)</script>'.repeat(10), selectedModels: [] }),
    '{"query":"\\u0000\\u0000","selectedModels":["gpt-4o"],"__proto__":{"admin":true}}',
  ]
  const r = post('/api/query', bodies[exec.scenario.iterationInTest % bodies.length], `10.2.${exec.vu.idInTest % 200}.1`)
  check(r, { 'refused with 400': (x) => x.status === 400 })
}

export function oneip() {
  const r = post('/api/query', JSON.stringify({ query: `one address, many streams ${exec.vu.idInTest} ${exec.scenario.iterationInTest} ${Date.now()}`, selectedModels: MODELS }), '10.3.3.3')
  check(r, { 'answered or refused (429), never an error': (x) => x.status === 200 || x.status === 429 })
}

export function badauth() {
  const n = exec.scenario.iterationInTest
  const token = `eyJhbGciOiJIUzI1NiJ9.invalid.${n}`
  if (n % 2) {
    const r = http.get(`${BASE}/api/history`, { headers: { 'X-Origin-Verify': SECRET, 'X-Forwarded-For': '10.4.4.4', Authorization: `Bearer ${token}` }, timeout: '30s' })
    status.add(1, { status: String(r.status), phase: 'badauth-history' })
    check(r, { 'history: 401 or 429': (x) => x.status === 401 || x.status === 429 })
  } else {
    const r = post('/api/query', JSON.stringify({ query: `bad token ${n} ${Date.now()}`, selectedModels: ['gpt-4o'] }), '10.4.4.4', { Authorization: `Bearer ${token}` })
    check(r, { 'query: answered as anonymous or 429': (x) => x.status === 200 || x.status === 429 })
  }
}

export function handleSummary(data) {
  const out = { phase: PHASE, duration_s: data.state.testRunDurationMs / 1000, metrics: {} }
  for (const [k, v] of Object.entries(data.metrics)) out.metrics[k] = v.values
  return { [`/out/abuse-${PHASE}.k6.json`]: JSON.stringify(out, null, 1) }
}
