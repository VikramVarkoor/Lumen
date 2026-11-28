// Scenario 1: every request is a NEW question (a cache miss), at a stepped, rising request rate.
// Open model: k6 starts requests at the set rate whether or not the app keeps up, so a slow app shows as
// rising latency and dropped iterations instead of silently slowing the test down.
import exec from 'k6/execution'
import { check } from 'k6'
import { ask, isDone, BASE, RUN, summaryStats, writeSummary } from './lib.js'

const rates = (__ENV.LT_RATES || '100,200,400,600,800,1000,1400,2000').split(',').map(Number)
const stepS = Number(__ENV.LT_STEP_S || 30)

export const options = {
  summaryTrendStats: summaryStats,
  scenarios: {},
  thresholds: {},
}
rates.forEach((rate, i) => {
  const n = 'r' + String(rate).padStart(4, '0')
  options.scenarios[n] = {
    executor: 'constant-arrival-rate',
    rate,
    timeUnit: '1s',
    duration: `${stepS}s`,
    startTime: `${i * (stepS + 5)}s`,
    preAllocatedVUs: Math.ceil(rate * 1.2),
    maxVUs: Math.max(300, rate * 8),
    exec: 'hit',
  }
  // A threshold that always passes: its only job is to make k6 report this step's own numbers.
  options.thresholds[`http_req_duration{scenario:${n}}`] = ['max>=0']
  options.thresholds[`http_req_waiting{scenario:${n}}`] = ['max>=0']
  options.thresholds[`http_req_failed{scenario:${n}}`] = ['rate>=0']
  options.thresholds[`dropped_iterations{scenario:${n}}`] = ['count>=0']
  options.thresholds[`iterations{scenario:${n}}`] = ['count>=0']
})

export function hit() {
  const q = `s1 ${exec.scenario.name} ${exec.scenario.iterationInTest} ${RUN}`
  const res = ask(BASE, q, 'u' + (exec.vu.idInTest % 500))
  check(res, { 'complete answer (done event)': isDone })
}

export function handleSummary(data) {
  return writeSummary(data, { kind: 's1-ramp', base: BASE, rates, step_s: stepS })
}
