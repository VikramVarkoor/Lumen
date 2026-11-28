// Scenario 4: ONE user sends far more requests than their per-minute limit allows.
// Questions: how many get through, how fast are the refusals, and do refused requests cost any model work?
import exec from 'k6/execution'
import { check } from 'k6'
import { Trend } from 'k6/metrics'
import { ask, isDone, BASE, RUN, summaryStats, writeSummary } from './lib.js'

const rate = Number(__ENV.LT_RATE || 50)
const durationS = Number(__ENV.LT_DURATION_S || 20)
const user = __ENV.LT_USER || 'rl-user'
const dur = new Trend('lt_dur', true)

export const options = {
  summaryTrendStats: summaryStats,
  scenarios: { flood: { executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: `${durationS}s`, preAllocatedVUs: 100, maxVUs: 400, exec: 'hit' } },
  thresholds: Object.fromEntries(['200', '429'].flatMap((s) => [[`lt_dur{status:${s}}`, ['max>=0']], [`lt_status{status:${s}}`, ['count>=0']]])),
}

export function hit() {
  const res = ask(BASE, `s4 ${exec.scenario.iterationInTest} ${RUN}`, user)
  dur.add(res.timings.duration, { status: String(res.status) })
  if (res.status === 429) check(res, { '429 carries Retry-After': (r) => Number(r.headers['Retry-After']) > 0 })
  else check(res, { 'complete answer (done event)': isDone })
}

export function handleSummary(data) {
  return writeSummary(data, { kind: 's4-ratelimit', base: BASE, rate, duration_s: durationS, user })
}
