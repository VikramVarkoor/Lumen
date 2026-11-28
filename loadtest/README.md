# Lumen load tests

These tests measure **Lumen's own overhead with mocked models**. No real model is ever called (`MOCK_UPSTREAM=1`), so
nothing here says how fast Groq or Gemini are, and nothing costs money. What they do measure: HTTP and SSE handling,
Redis (cache, rate limit, coalescing), what happens when one replica is overloaded, and what happens when Redis or a
replica disappears under traffic.

Every number in the **Results** section below is generated from the files in `results/` by `tools/report.py`.
Nothing there is typed by hand. If a number is not in a result file, it is not in this README.

## Run it

Colima settings used for every number in this file (recorded in `results/env.json` and next to each table):

```bash
colima stop
colima start --cpu 4 --memory 6        # 4 CPUs, 6 GiB RAM
```

The whole load test, one command, from the repository root:

```bash
bash loadtest/run.sh all        # or: npm run loadtest
```

That starts Redis, two app replicas, nginx and k6 in Docker (`loadtest/docker-compose.yml`), runs every scenario, writes
`results/*.json`, and rebuilds the Results section of this file. k6 runs from the Docker image `grafana/k6:0.54.0`, so
nothing is installed on your machine. The first run builds the app image and pulls the k6 and nginx images. Close heavy
programs first (see "Known limits": the host's memory matters).

Other commands:

| Command | What it does |
| --- | --- |
| `bash loadtest/run.sh s1` (`s2` ... `s7`) | One scenario. `LT_PHASE=before` / `after` adds that suffix to Scenario 1's result name |
| `bash loadtest/run.sh s1cpu` | The fix measured as CPU per request at a fixed rate (part of `all`) |
| `bash loadtest/run.sh s1ab` | The same fix under overload, interleaved (not part of `all`: about 15 minutes, inconclusive here) |
| `bash loadtest/run.sh profile` | Node CPU profile of one replica under load (not part of `all`) |
| `bash loadtest/run.sh report` | Rebuild the Results section from `results/*.json` |
| `bash loadtest/run.sh up` / `down` | Start / stop the stack |

Environment knobs for shorter trial runs: `LT_RATES`, `LT_STEP_S`, `LT_REPS`, `LT_S5_DURATION`, `LT_S6_STEP`,
`LT_S7_DURATION`, `LT_S7_STOP_AT`, `LT_S7_DOWN_FOR`. Published numbers come from the defaults.

## What each scenario does

| # | Scenario | Question |
| --- | --- | --- |
| 1 | New questions (always a cache miss) at a stepped, rising request rate, one replica | Where does a replica stop keeping up, and why? |
| 2 | Every request is a cache hit, rising rate | What does the cache buy? |
| 3 | 20 users ask the same new question at the same instant, 15 times | Does coalescing really collapse them into one computation? |
| 4 | One user far over their per-minute limit | Are refusals cheap, and do they cost any model work? |
| 5 | 80% repeats, 20% new, three minutes | Does anything creep (memory, open streams)? |
| 6 | Two replicas behind nginx | Shared rate limit, shared coalescing, and does a closed tab reach the app through the proxy? |
| 7 | Redis stopped, or one replica stopped, under steady traffic | What do users see while it is down, and how fast does it recover? |

Scenario 1 also holds the "what broke first, what I changed, what improved" story. The model delay is 300 ms per
mocked call, so a miss takes about 650 ms end to end; that floor comes from the mock, not from Lumen.

## Files

- `run.sh`: the one entry point. `docker-compose.yml`, `nginx.conf`: the stack. `k6/*.js`: the scenarios.
- `tools/`: `scrape.py` (replica metrics before and after a run), `finalize.py` (merges one run's raw files),
  `closetab.py` (the closed-tab check), `timeline.py` (per-5-second view of the outage scenarios), `profsummary.py`
  (CPU profile summary), `report.py` (writes the Results section).
- `results/*.json`: one merged file per run. Next to each: the k6 summary and log, the Docker CPU/memory samples
  (`*.stats.csv`) and the replicas' metrics before and after (`*.m0.json`, `*.m1.json`). `results/_superseded/` holds runs
  that were thrown away and why (a bug in my script, or a replaced measurement); they are kept so nothing is hidden.

## Known limits: what these tests do not prove

- **The models are mocked.** Real models have variable latency, real token streams (a real answer sends far more
  events than the mock, so the write-batching fix probably matters more in real use, but that was not measured), real
  rate limits and outages. The real upstream code (concurrency cap, queue, retries, stall detection, the Groq and Gemini
  clients) is covered by the unit and integration tests with fake servers, not by these load tests.
- **One small VM does everything.** The load generator, both replicas, Redis and nginx share the same Colima VM. They
  compete for the same CPUs, so "two replicas" does not mean twice the capacity, and a saturated k6 can distort the top
  steps of a ramp (the per-step CPU table shows when that happened). `docker stats` CPU percentages are approximate.
- **The host was under memory pressure.** The Mac has far less RAM than the VM was given plus everything else it runs,
  and it was swapping heavily during the runs (see "Conditions" in the Results). That makes overload behaviour noisy from
  run to run, which is why the fix is measured at a fixed rate below the breaking point and with repeated, interleaved runs.
  Run-to-run differences of the same size as the effects being measured are normal here. Where I have repeats I show every
  run and use medians. Most scenarios are a single run.
- **No real network latency.** Everything talks over a local Docker network. There is no internet path, no TLS, no
  mobile clients, no browser. nginx here is a plain proxy, not a production edge.
- **Redis timeouts were raised for this host.** The load-test stack uses a 1000 ms Redis command timeout instead of the
  production default of 150 ms. At 150 ms, a burst on this host made commands time out, which opened the circuit breaker
  and silently switched coalescing and the shared rate limit off for 5 s at a time; the Results show that run too. This is a
  real weakness under CPU starvation (a single timeout disables Redis for every request for 5 s), not fixed here.
- **Traffic is synthetic and short.** Unique questions, a fixed 80/20 mix, 30-second steps, a 3-minute mix. Not a
  multi-hour soak; the memory numbers are not a leak test.
- **Not covered:** sign-in and the history database (mock mode skips both), real browsers, several machines, and any
  failure other than stopping Redis or one replica.

## Results

Generated from `results/*.json`. Each table says which file it came from and what machine settings it was measured on.

<!-- RESULTS:START (generated by tools/report.py from results/*.json; do not edit by hand) -->

### Conditions the numbers were taken under

- Host: 8 CPUs, 8 GiB RAM (Darwin 25.6.0). Colima VM: 4 CPUs, 6 GiB.
- Swap in use on the host while the runs were taken: 11.2 to 12.2 GiB (of 13.0 GiB total swap). Memory reported free: 29% to 34%. Host load average at the start of runs: 2.1 to 11.0.
- Measured at 2026-11-22T20:38:19+04:00; Docker 29.5.2; grafana/k6:0.54.0, nginx:1.27-alpine, redis:7-alpine.
- The last full `bash loadtest/run.sh all` took 40.1 minutes.
- Source: `results/env.json`, `results/run-info.json` and the `host` block of each `results/*.extra.json`.

### Scenario 1: new questions at a rising rate, one replica

**The story in five lines: what broke first, why, what I changed, what improved, what did not**

**What broke first.** With the old code, one replica kept up with new questions through 400 requests/s. At 600 requests/s it started missing requests (7% not started in time or failed, p95 2,321 ms). During that step the app process used about 104% of a core while the load generator used about 52% and Redis about 5%, so the limit was the app process itself (about one core, consistent with one saturated Node event loop), not the load generator, Redis or the VM.

**Why.** A CPU profile of one replica under load showed at least 19% of its busy time in socket-write functions (`writev`, `writeUtf8String` and friends) and 18.0% in garbage collection. Every streamed event was its own socket write, and a request streams many events (and a real answer, token by token, many more).

**What I changed.** One thing: answer and synthesis text events are now collected and sent together at most once every 30 ms (`SSE_FLUSH_MS`); the first event and all other event kinds still go out at once, frames are never split, and `SSE_FLUSH_MS=0` restores the old behaviour. Because the old behaviour is one environment variable away, the comparison below runs the same build with the fix off and on.

**What improved.** CPU per request at a fixed 300 requests/s (below the breaking point): median 3.89 ms before, 3.00 ms after, 23% less over all 5 and 5 interleaved runs; 13% less (3.45 ms vs 2.98 ms) if only the runs that actually achieved the full rate are counted (2 and 4 runs). That raises the rate one core can serve by about the same share. It is a modest gain, not a breakthrough, and the runs that struggled (hence the two numbers) show how noisy this host is.

**What did not improve, or could not be shown.** Under overload the runs were too noisy to quantify a throughput gain (see the overload table below). The single full ramp with the new code came out *worse* than the single earlier ramp with the old code (p95 at 400 requests/s: 863 ms old, 1,968 ms new), but those two runs were taken at different times on a swapping host with a different Redis timeout, so they are not a fair pair. The honest conclusion is the CPU-per-request number, measured below the breaking point. Adding a second replica behind nginx (Scenario 6) was better at 1 of 4 rates (200 requests/s), so this machine did **not** show a consistent capacity gain from it: the replicas, Redis, nginx and the load generator all share one 4-CPU VM on a swapping host.

**Profile: where the CPU went**

| Where one replica's CPU went at 600 requests/s (before the fix) | Share of busy CPU time |
| --- | ---: |
| node internals (internal) | 24.9% |
| garbage collection | 18.0% |
| other: writev | 14.6% |
| Lumen app code (bundled routes + lib) | 14.4% |
| node_modules/next | 10.2% |
| other: runMicrotasks | 3.9% |
| other: writeUtf8String | 2.8% |
| native / runtime internals (program) | 1.6% |

Biggest single costs: `(garbage collector)` 18.0%; `writev` 14.6%; `runMicrotasks` 3.9%; `writeUtf8String` 2.8%. Source: `results/s1-profile-before.json` (Node `--cpu-prof`, 52.0 s of busy time).

**Full ramp, old code (one run, taken earlier, before the fix)**

| Requests/s started | Completed | Not started in time (dropped) | Failed % | p50 ms | p95 ms | p99 ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 3,000 | 0 | 0.00 | 652 | 658 | 685 |
| 200 | 5,981 | 20 | 0.00 | 654 | 1,177 | 1,350 |
| 400 | 12,001 | 0 | 0.00 | 659 | 863 | 1,009 |
| 600 | 16,820 | 1,181 | 0.00 | 1,416 | 2,321 | 14,404 |
| 800 | 19,008 | 4,887 | 6.68 | 1,744 | 13,059 | 26,777 |
| 1000 | 16,154 | 13,585 | 17.35 | 1,890 | 18,567 | 26,520 |
| 1400 | 13,983 | 27,715 | 28.51 | 2,161 | 26,985 | 52,186 |
| 2000 | 5,042 | 54,886 | 0.00 | 3,782 | 9,350 | 13,873 |

Peak CPU per container (100% = one core): redis 26%, app2 67%, app1 245%, k6 671%.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
Sources: `results/s1-ramp-before.json`.

**CPU per step, old-code ramp (is the app or the load generator the limit?)**

| Requests/s started | App CPU % | Load generator (k6) CPU % | Redis CPU % |
| ---: | ---: | ---: | ---: |
| 100 | 33 | 9 | 2 |
| 200 | 54 | 22 | 3 |
| 400 | 74 | 32 | 5 |
| 600 | 104 | 52 | 5 |
| 800 | 123 | 109 | 5 |
| 1000 | 119 | 124 | 9 |
| 1400 | 120 | 165 | 6 |
| 2000 | 118 | 257 | 7 |

Average CPU per container during each step (100% = one core). Samples are matched to steps approximately (about 5 s of slack). Source: `results/s1-ramp-before.stats.csv`.

**Full ramp, new code (one run, taken in the final full run)**

| Requests/s started | Completed | Not started in time (dropped) | Failed % | p50 ms | p95 ms | p99 ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 3,001 | 0 | 0.00 | 653 | 669 | 708 |
| 200 | 6,001 | 0 | 0.00 | 656 | 868 | 1,094 |
| 400 | 11,613 | 388 | 0.00 | 843 | 1,968 | 2,142 |
| 600 | 11,605 | 6,338 | 9.18 | 2,165 | 19,736 | 28,537 |
| 800 | 9,611 | 14,227 | 29.12 | 2,206 | 27,252 | 32,003 |
| 1000 | 2,959 | 26,809 | 6.73 | 2,818 | 13,619 | 15,889 |
| 1400 | 3,832 | 38,125 | 22.49 | 16,355 | 35,723 | 37,449 |
| 2000 | 7,103 | 44,903 | 29.73 | 3,255 | 27,688 | 30,777 |

Peak CPU per container (100% = one core): redis 61%, app2 87%, app1 224%, k6 370%.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 11.3 GiB of 12.0 GiB, load average 2.79.*
Sources: `results/s1-ramp-after.json`.

**The fix, measured by CPU per request at a fixed 300 requests/s (same build, fix off vs on, interleaved)**

| SSE_FLUSH_MS | Run | Requests/s achieved | Dropped | p95 ms | App CPU % (steady) | **CPU ms per request** | Host swap GiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 (old: one write per event) | 1 | 278.8 | 1,275 | 9,643 | 135.9 | 4.88 | 11.3 |
| 0 (old: one write per event) | 2 | 291.0 | 541 | 1,648 | 113.1 | 3.89 | 11.5 |
| 0 (old: one write per event) | 3 | 298.8 | 73 | 992 | 101.5 | 3.40 | 11.5 |
| 0 (old: one write per event) | 4 | 297.9 | 124 | 1,305 | 104.1 | 3.49 | 11.5 |
| 0 (old: one write per event) | 5 | 272.8 | 1,633 | 4,402 | 110.6 | 4.05 | 11.5 |
| 30 (new: batched writes) | 1 | 214.4 | 5,136 | 17,960 | 115.4 | 5.38 | 11.2 |
| 30 (new: batched writes) | 2 | 299.9 | 10 | 763 | 90.7 | 3.02 | 11.5 |
| 30 (new: batched writes) | 3 | 299.1 | 54 | 795 | 88.7 | 2.97 | 11.5 |
| 30 (new: batched writes) | 4 | 298.9 | 67 | 751 | 87.7 | 2.93 | 11.6 |
| 30 (new: batched writes) | 5 | 297.8 | 133 | 923 | 89.2 | 3.00 | 11.5 |

Median CPU per request, all runs: **3.89 ms** (old, 5 runs) vs **3.00 ms** (new, 5 runs), 23% lower. Counting only runs that achieved the full 300 requests/s: 3.45 ms (2 runs) vs 2.98 ms (4 runs), 13% lower. Derived: one core can serve about 257 requests/s with the old writes and about 334 with the new (1000 / CPU ms per request). This is arithmetic on the medians, not a separate measurement.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 11.3 GiB of 12.0 GiB, load average 5.62.*
Sources: `results/s1cpu-flush0-r1.json`, `results/s1cpu-flush0-r2.json`.
(all runs: `results/s1cpu-flush*-r*.json`)

**The fix under overload (same build, fix off vs on, interleaved): inconclusive**

| Requests/s | SSE_FLUSH_MS | Run 1 p95 / bad % | Run 2 | Run 3 | Median p95 ms | Median bad % |
| ---: | --- | --- | --- | --- | ---: | ---: |
| 400 | 0 | 21,455 ms / 29% | 28,291 ms / 51% | 16,175 ms / 16% | 21,455 | 29% |
| 400 | 30 | 24,453 ms / 42% | 1,764 ms / 2% | 4,167 ms / 11% | 4,167 | 11% |
| 600 | 0 | 27,824 ms / 68% | 29,968 ms / 75% | 26,143 ms / 49% | 27,824 | 68% |
| 600 | 30 | 26,217 ms / 55% | 16,155 ms / 28% | 17,049 ms / 27% | 17,049 | 28% |
| 800 | 0 | 32,882 ms / 79% | 26,282 ms / 65% | 27,008 ms / 69% | 27,008 | 69% |
| 800 | 30 | 26,101 ms / 68% | 27,307 ms / 63% | 21,489 ms / 55% | 26,101 | 63% |

"bad" = requests k6 could not start in time plus failed requests. Interleaved runs, same build. The median "bad" share was lower with the fix at every one of these rates, but individual runs overlap heavily (the best run without the fix is better than the worst run with it), so this is suggestive, not conclusive. The host was swapping (see the conditions above), which makes overload behaviour very noisy.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
Sources: `results/s1ab-flush0-r1.json`.

### Scenario 2: every request is a cache hit

**Every request is a cache hit (50 popular questions)**

| Requests/s started | Completed | Not started in time (dropped) | Failed % | p50 ms | p95 ms | p99 ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 3,001 | 0 | 0.00 | 2 | 6 | 21 |
| 200 | 6,001 | 0 | 0.00 | 1 | 6 | 73 |
| 400 | 12,001 | 0 | 0.00 | 1 | 5 | 25 |
| 800 | 23,737 | 264 | 0.00 | 1 | 69 | 684 |
| 1200 | 31,910 | 4,090 | 0.00 | 392 | 899 | 16,551 |

Peak CPU per container (100% = one core): redis 15%, app1 149%, app2 30%, k6 162%.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 11.5 GiB of 13.0 GiB, load average 7.21.*
Sources: `results/s2-cache.json`.

Of the 76,700 requests that completed, 76,650 were reported as cache hits.

### Scenario 3: the thundering herd

| Setup | Requests | Failed | Answers actually computed | Served by waiting for another request | Requests where Redis was unavailable | Median ms | p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| coalescing on, 1 replica | 300 | 0 | 15 | 285 | 0 | 684 | 717 |
| coalescing off, 1 replica | 300 | 0 | 300 | 0 | n/a (feature off) | 740 | 786 |
| coalescing on, 1 replica, Redis timeout 150 ms (the production default) | 300 | 0 | 15 | 285 | 0 | 693 | 887 |
| coalescing on, 2 replicas behind nginx | 300 | 0 | 15 | 285 | 0 | 694 | 734 |

20 users ask the same new question at the same instant, 15 times in a row (300 requests). With coalescing working, about 15 answers are computed instead of 300. "Answers actually computed" counts completed model runs that were stored. In the row with the production-default 150 ms Redis timeout, no request found Redis unavailable in this run. A burst did cause that in an earlier trial run on this host, whose result file was overwritten, so it is an observation, not a result; the load-test stack uses 1000 ms so that it does not depend on it.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 11.5 GiB of 13.0 GiB, load average 3.54.*
Sources: `results/s3-stampede-on.json`, `results/s3-stampede-off.json`, `results/s3-stampede-on-redis150ms.json`, `results/s6-stampede-2replicas.json`.

### Scenario 4: one user far over the rate limit

| Limiter | Limit | Requests sent | Allowed (200) | Refused (429) | 429 median ms | 429 p95 ms | Model runs started | 429s that carried Retry-After |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Redis (shared) | 20 a minute | 1,001 | 20 | 981 | 3.6 | 10.0 | 20 | all |
| in memory (per process) | 20 a minute | 1,001 | 20 | 981 | 3.1 | 6.4 | 20 | all |
| Redis, 2 replicas behind nginx | 30 a minute | 1,000 | 30 | 970 | 3.8 | 8.9 | 30 | all |
| in memory, 2 replicas behind nginx | 30 a minute | 1,001 | 62 | 939 | 3.3 | 6.5 | 62 | all |

One user sends 50 requests/s for 20 s. Refused requests must be cheap and must not start any model work ("Model runs started" equals "Allowed"). With two replicas, the shared Redis limiter counts both replicas together, so the total stays near one limit; the in-memory limiter keeps a separate count per replica, so the total is about the limit times the number of replicas. The limiter is a sliding-window counter, an approximation: a run that straddles a window boundary can let somewhat more than the limit through.
Per replica (from each replica's own metrics): Redis: allowed by app1 16, by app2 14; in-memory: allowed by app1 31, by app2 31.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 11.4 GiB of 13.0 GiB, load average 2.61.*
Sources: `results/s4-ratelimit-redis.json`, `results/s4-ratelimit-memory.json`, `results/s6-ratelimit-2replicas-redis.json`, `results/s6-ratelimit-2replicas-memory.json`.

### Scenario 5: 80% repeats, 20% new, three minutes

| Measure | Value |
| --- | ---: |
| Rate and duration | 120 requests/s for 180 s (21,601 requests) |
| Failed requests | 0 (0.00%) |
| Dropped by k6 | 0 |
| Responses: hit / miss / coalesced | 16,997 / 4,556 / 48 |
| Latency median / p95 / p99 | 2 / 655 / 665 ms |
| App memory, start of run to end of run | 84 MiB to 219 MiB (peak 219 MiB) |
| App CPU average / peak | 33.4% / 69.6% of one core |
| Open streams after the run | 0 |
| Redis after the run | 4799 keys, 13.3 MiB |

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 11.4 GiB of 13.0 GiB, load average 2.93.*
Sources: `results/s5-mixed.json`.

### Scenario 6: two replicas behind nginx

**One replica vs two, new questions at rising rates**

| Requests/s started | 1 replica: p95 ms | 1 replica: dropped + failed % | 2 replicas: p95 ms | 2 replicas: dropped + failed % |
| ---: | ---: | ---: | ---: | ---: |
| 200 | 1,485 | 3.0% | 815 | 0.0% |
| 400 | 1,756 | 3.0% | 4,550 | 14.9% |
| 600 | 23,024 | 47.7% | 21,003 | 54.5% |
| 800 | 27,353 | 68.4% | 26,599 | 77.3% |

Both setups share the same 4-CPU VM with the load generator, so two replicas also compete with each other and with k6 for CPU. Peak CPU, 1 replica run: redis 41%, app1 318%, app2 103%, k6 267%; 2 replicas run: redis 29%, app1 132%, app2 143%, k6 165%.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 12.0 GiB of 13.0 GiB, load average 4.12.*
Sources: `results/s6-ramp-1replica.json`, `results/s6-ramp-2replicas.json`.

**Closing the tab, through the proxy**

| Path from the client | Connections closed mid-answer | Counted by the app as gone | Time until the app noticed all of them | Open streams afterwards | Answers that ran to the end anyway |
| --- | ---: | ---: | ---: | ---: | ---: |
| straight to one replica | 30 | 30 | 33 ms | 0 | 0 |
| through nginx, streaming passthrough (proxy_buffering off) | 30 | 30 | 18 ms | 0 | 0 |
| through nginx with default buffering (proxy_buffering on) | 30 | 30 | 19 ms | 0 | 0 |

30 clients each start a query whose answer takes about 4 s, wait until it is streaming, then close all connections at once (a closed tab). "Noticed" is read from the replicas' own metrics every 25 ms.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
Sources: `results/s6-closetab-direct-to-app.json`, `results/s6-closetab-nginx-unbuffered.json`, `results/s6-closetab-nginx-buffered-default.json`.

### Scenario 7: breaking things under steady traffic (60 requests/s)

**Redis stopped for 30 s**

| Seconds into run | Requests | Complete answers | Cut short | Failed | p95 ms | Limiter used (redis / memory) | |
| ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 0–5 | 302 | 302 | 0 | 0 | 667 | 302 / 0 |  |
| 5–10 | 301 | 301 | 0 | 0 | 663 | 301 / 0 |  |
| 10–15 | 306 | 306 | 0 | 0 | 659 | 306 / 0 |  |
| 15–20 | 300 | 300 | 0 | 0 | 662 | 300 / 0 |  |
| 20–25 | 300 | 300 | 0 | 0 | 664 | 270 / 30 | Redis stopped |
| 25–30 | 300 | 300 | 0 | 0 | 678 | 0 / 300 | down |
| 30–35 | 307 | 307 | 0 | 0 | 665 | 0 / 307 | down |
| 35–40 | 299 | 299 | 0 | 0 | 663 | 0 / 299 | down |
| 40–45 | 301 | 301 | 0 | 0 | 660 | 0 / 301 | down |
| 45–50 | 299 | 299 | 0 | 0 | 660 | 0 / 299 | down |
| 50–55 | 301 | 301 | 0 | 0 | 667 | 0 / 301 | Redis restarted |
| 55–60 | 299 | 299 | 0 | 0 | 657 | 18 / 281 |  |
| 60–65 | 306 | 306 | 0 | 0 | 662 | 306 / 0 |  |
| 65–70 | 301 | 301 | 0 | 0 | 745 | 301 / 0 |  |
| 70–75 | 300 | 300 | 0 | 0 | 663 | 300 / 0 |  |
| 75–80 | 300 | 300 | 0 | 0 | 681 | 300 / 0 |  |
| 80–85 | 306 | 306 | 0 | 0 | 662 | 306 / 0 |  |
| 85–90 | 300 | 300 | 0 | 0 | 722 | 300 / 0 |  |
| 90–95 | 300 | 300 | 0 | 0 | 663 | 300 / 0 |  |
| 95–100 | 273 | 273 | 0 | 0 | 660 | 273 / 0 |  |

Totals: 6001 requests, 6001 complete, 0 cut short with a notice, 0 failed. The Redis was stopped about 23.6 s and restarted about 53.9 s into the run.

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 12.0 GiB of 13.0 GiB, load average 7.31.*
Sources: `results/s7-redis-outage.json`.

**One of the two replicas stopped for 30 s**

| Seconds into run | Requests | Complete answers | Cut short | Failed | p95 ms | Limiter used (redis / memory) | |
| ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 0–5 | 312 | 312 | 0 | 0 | 679 | 312 / 0 |  |
| 5–10 | 300 | 300 | 0 | 0 | 660 | 300 / 0 |  |
| 10–15 | 300 | 300 | 0 | 0 | 666 | 300 / 0 |  |
| 15–20 | 300 | 300 | 0 | 0 | 659 | 300 / 0 |  |
| 20–25 | 305 | 305 | 0 | 0 | 664 | 305 / 0 | replica stopped |
| 25–30 | 300 | 300 | 0 | 0 | 682 | 300 / 0 | down |
| 30–35 | 304 | 304 | 0 | 0 | 663 | 304 / 0 | down |
| 35–40 | 296 | 296 | 0 | 0 | 742 | 296 / 0 | down |
| 40–45 | 296 | 296 | 0 | 0 | 658 | 296 / 0 | down |
| 45–50 | 296 | 296 | 0 | 0 | 657 | 296 / 0 | down |
| 50–55 | 295 | 295 | 0 | 0 | 663 | 295 / 0 | replica restarted |
| 55–60 | 308 | 308 | 0 | 0 | 672 | 308 / 0 |  |
| 60–65 | 311 | 311 | 0 | 0 | 688 | 311 / 0 |  |
| 65–70 | 304 | 304 | 0 | 0 | 661 | 304 / 0 |  |
| 70–75 | 303 | 303 | 0 | 0 | 659 | 303 / 0 |  |
| 75–80 | 300 | 300 | 0 | 0 | 671 | 300 / 0 |  |
| 80–85 | 171 | 171 | 0 | 0 | 3,030 | 171 / 0 |  |
| 85–90 | 209 | 209 | 0 | 0 | 2,639 | 117 / 92 |  |
| 90–95 | 362 | 362 | 0 | 0 | 2,664 | 324 / 38 |  |
| 95–100 | 264 | 264 | 0 | 0 | 674 | 264 / 0 |  |

Totals: 5836 requests, 5836 complete, 0 cut short with a notice, 0 failed. `docker stop` of the replica took 1.1 s. The replica was stopped about 23.6 s and restarted about 54.7 s into the run. Outside the fault window these intervals were also irregular (slow answers, failures or the memory limiter): 80–85 s, 85–90 s, 90–95 s. The fault does not explain them; the cause was not investigated, and the host was under heavy memory pressure (see the conditions above).

*Colima: 4 CPUs, 6 GiB RAM (Docker sees 4 CPUs, 5.77 GiB). Models mocked: this measures Lumen's own overhead, not model speed.*
*Host at start of this run: swap in use 12.0 GiB of 13.0 GiB, load average 5.03.*
Sources: `results/s7-replica-stop.json`.

<!-- RESULTS:END -->
