// Scenario 5: a realistic mix held for a few minutes: 80% of requests repeat one of 150 popular questions,
// 20% are brand new. Looks for anything that creeps: memory, open streams, errors.
import exec from 'k6/execution'
import { check } from 'k6'
import { Counter } from 'k6/metrics'
import { ask, isDone, BASE, RUN, summaryStats, writeSummary } from './lib.js'

const rate = Number(__ENV.LT_RATE || 100)
const durationS = Number(__ENV.LT_DURATION_S || 180)
const HOT = 150
const byCache = new Counter('lt_cache')

export const options = {
  summaryTrendStats: summaryStats,
  scenarios: { mixed: { executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: `${durationS}s`, preAllocatedVUs: Math.ceil(rate), maxVUs: rate * 6, exec: 'hit' } },
  thresholds: Object.fromEntries(['HIT', 'MISS', 'COALESCED'].map((c) => [`lt_cache{cache:${c}}`, ['count>=0']])),
}

export function hit() {
  const repeat = Math.random() < 0.8
  const q = repeat ? `s5 hot ${Math.floor(Math.random() * HOT)} ${RUN}` : `s5 new ${exec.scenario.iterationInTest} ${RUN}`
  const res = ask(BASE, q, 'u' + (exec.vu.idInTest % 500))
  byCache.add(1, { cache: res.headers['X-Cache'] || 'NONE' })
  check(res, { 'complete answer (done event)': isDone })
}

export function handleSummary(data) {
  return writeSummary(data, { kind: 's5-mixed', base: BASE, rate, duration_s: durationS, hot_questions: HOT, repeat_share: 0.8 })
}
