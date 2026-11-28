// Scenario 3: the thundering herd. N users ask the SAME brand-new question at the same instant, T times in a row
// (a new question each trial). With coalescing on, one of them should call the models and the rest wait for
// its answer. All VUs wake on the same wall-clock boundary, so they really do arrive together.
import exec from 'k6/execution'
import { sleep, check } from 'k6'
import { Counter, Trend } from 'k6/metrics'
import { ask, isDone, BASE, RUN, summaryStats, writeSummary } from './lib.js'

const N = Number(__ENV.LT_VUS || 20)
const T = Number(__ENV.LT_TRIALS || 15)
const PERIOD_MS = 5000

const byCache = new Counter('lt_cache')
const durByCache = new Trend('lt_dur', true)

export const options = {
  summaryTrendStats: summaryStats,
  scenarios: { herd: { executor: 'per-vu-iterations', vus: N, iterations: T, maxDuration: '600s', exec: 'trial' } },
  thresholds: Object.fromEntries(
    ['MISS', 'COALESCED', 'HIT', 'BYPASS'].flatMap((c) => [[`lt_cache{cache:${c}}`, ['count>=0']], [`lt_dur{cache:${c}}`, ['max>=0']]]),
  ),
}

export function trial() {
  const trialNo = exec.vu.iterationInScenario // this VU's own trial counter, so all VUs ask the SAME question in a trial
  sleep((PERIOD_MS - (Date.now() % PERIOD_MS)) / 1000 + 0.02) // everyone fires on the next 5 s boundary
  const res = ask(BASE, `s3 herd ${trialNo} ${RUN}`, 'u' + exec.vu.idInTest)
  const cache = res.headers['X-Cache'] || 'NONE'
  byCache.add(1, { cache })
  durByCache.add(res.timings.duration, { cache })
  check(res, { 'complete answer (done event)': isDone })
}

export function handleSummary(data) {
  return writeSummary(data, { kind: 's3-stampede', base: BASE, users_per_trial: N, trials: T })
}
