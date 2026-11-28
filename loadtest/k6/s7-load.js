// Scenario 7 load generator: steady traffic through nginx while run.sh breaks something underneath
// (stops Redis, or stops one replica). Every response is tagged so the failure window can be read off a timeline.
import exec from 'k6/execution'
import { Counter, Trend } from 'k6/metrics'
import { ask, isDone, BASE, RUN, summaryStats, writeSummary } from './lib.js'

const rate = Number(__ENV.LT_RATE || 60)
const durationS = Number(__ENV.LT_DURATION_S || 90)
const resp = new Counter('lt_resp')
const dur = new Trend('lt_dur', true)

export const options = {
  summaryTrendStats: summaryStats,
  scenarios: { steady: { executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: `${durationS}s`, preAllocatedVUs: rate, maxVUs: rate * 6, exec: 'hit' } },
}

export function hit() {
  const res = ask(BASE, `s7 ${exec.scenario.iterationInTest} ${RUN}`, 'u' + (exec.vu.idInTest % 500))
  const tags = {
    status: String(res.status),
    mode: res.headers['X-Ratelimit-Mode'] || 'none',
    complete: isDone(res) ? 'yes' : 'no',
    cut: typeof res.body === 'string' && res.body.indexOf('cut short') !== -1 ? 'yes' : 'no',
  }
  resp.add(1, tags)
  dur.add(res.timings.duration, tags)
}

export function handleSummary(data) {
  return writeSummary(data, { kind: 's7-load', base: BASE, rate, duration_s: durationS })
}
