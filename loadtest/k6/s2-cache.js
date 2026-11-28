// Scenario 2: every request is a question that is ALREADY cached (a cache hit), at a stepped, rising rate.
// setup() asks 50 different questions once, so they are all in the cache before the clock starts.
import exec from 'k6/execution'
import http from 'k6/http'
import { check, sleep } from 'k6'
import { ask, isDone, statuses, BASE, RUN, MODELS, summaryStats, writeSummary } from './lib.js'

const rates = (__ENV.LT_RATES || '100,200,400,800,1200').split(',').map(Number)
const stepS = Number(__ENV.LT_STEP_S || 30)
const HOT = 50

export const options = { summaryTrendStats: summaryStats, scenarios: {}, thresholds: { checks: ['rate>=0'] } }
rates.forEach((rate, i) => {
  const n = 'r' + String(rate).padStart(4, '0')
  options.scenarios[n] = {
    executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: `${stepS}s`, startTime: `${i * (stepS + 5)}s`,
    preAllocatedVUs: Math.ceil(rate * 0.3) + 20, maxVUs: Math.max(300, rate * 4), exec: 'hit',
  }
  options.thresholds[`http_req_duration{scenario:${n}}`] = ['max>=0']
  options.thresholds[`http_req_waiting{scenario:${n}}`] = ['max>=0']
  options.thresholds[`http_req_failed{scenario:${n}}`] = ['rate>=0']
  options.thresholds[`dropped_iterations{scenario:${n}}`] = ['count>=0']
  options.thresholds[`iterations{scenario:${n}}`] = ['count>=0']
  options.thresholds[`checks{scenario:${n}}`] = ['rate>=0']
})

export function setup() {
  for (let g = 0; g < HOT; g += 10) {
    const reqs = []
    for (let i = g; i < g + 10; i++) {
      reqs.push(['POST', `${BASE}/api/query`, JSON.stringify({ query: `s2 hot ${i} ${RUN}`, selectedModels: MODELS }),
        { headers: { 'content-type': 'application/json', 'x-mock-user': 'warm' }, timeout: '60s' }])
    }
    http.batch(reqs)
  }
  sleep(2) // let the last cache writes land
}

export function hit() {
  const i = Math.floor(Math.random() * HOT)
  const res = ask(BASE, `s2 hot ${i} ${RUN}`, 'u' + (exec.vu.idInTest % 500))
  check(res, { 'complete answer (done event)': isDone, 'served from the cache (X-Cache: HIT)': (r) => r.headers['X-Cache'] === 'HIT' })
}

export function handleSummary(data) {
  return writeSummary(data, { kind: 's2-cache', base: BASE, rates, step_s: stepS, hot_questions: HOT })
}
