#!/usr/bin/env bash
# One command runs the whole load test:      bash loadtest/run.sh all
# One scenario:                              bash loadtest/run.sh s1        (s1 s2 s3 s4 s5 s6 s7)
# Just rebuild the README results section:   bash loadtest/run.sh report
#
# Everything runs in Docker (Redis, two app replicas, nginx, k6) with MOCKED models, so it measures
# Lumen's own overhead and costs nothing. Numbers go to loadtest/results/*.json; the README tables are
# generated from those files and nowhere else.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
R=$HERE/results
DC="docker compose -f $HERE/docker-compose.yml"
mkdir -p "$R"

say() { printf '\n== %s\n' "$*"; }

# ---- environment: what the numbers were measured on -----------------------------------------------------
capture_env() {
  python3 - "$R/env.json" <<'PY'
import json, subprocess, sys, datetime, re
def sh(c):
    try: return subprocess.run(c, shell=True, capture_output=True, text=True, timeout=20).stdout.strip()
    except Exception: return ''
ncpu, mem = (sh("docker info --format '{{.NCPU}} {{.MemTotal}}'").split() + ['0', '0'])[:2]
colima_line = sh("colima list 2>/dev/null | sed -n 2p")
m = re.search(r'(\d+)\s+(\d+(?:\.\d+)?)GiB', colima_line)
env = {
  'colima': {
    'cpus': int(m.group(1)) if m else int(ncpu),
    'memory_gib': float(m.group(2)) if m else round(int(mem) / 2**30, 1),
    'docker_visible_cpus': int(ncpu),
    'docker_visible_memory_gib': round(int(mem) / 2**30, 2),
    'colima_list_line': colima_line,
  },
  'host': {'cpus': int(sh('sysctl -n hw.ncpu') or 0), 'memory_gib': round(int(sh('sysctl -n hw.memsize') or 0) / 2**30, 1), 'os': sh('uname -sr')},
  'images': {'k6': 'grafana/k6:0.54.0', 'nginx': 'nginx:1.27-alpine', 'redis': 'redis:7-alpine',
             'node': sh("docker run --rm --entrypoint node lumen-loadtest --version 2>/dev/null")},
  'docker': sh("docker version --format '{{.Server.Version}}'"),
  'measured_at': datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
  'models': 'MOCKED (MOCK_UPSTREAM=1): these results measure Lumen\'s own overhead, not model speed',
}
json.dump(env, open(sys.argv[1], 'w'), indent=1)
print(json.dumps(env['colima']))
PY
  export COLIMA_CPUS=$(python3 -c "import json;print(json.load(open('$R/env.json'))['colima']['cpus'])")
  export COLIMA_MEM_GIB=$(python3 -c "import json;print(json.load(open('$R/env.json'))['colima']['memory_gib'])")
}

# ---- the stack ------------------------------------------------------------------------------------------
wait_ready() {
  for _ in $(seq 1 90); do
    ok=1
    for u in 3401 3402; do
      [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$u/api/health)" = "200" ] || ok=0
    done
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3400/api/health)" = "200" ] || ok=0
    [ $ok = 1 ] && return 0
    sleep 1
  done
  echo "stack did not become healthy"; $DC logs --tail 30; return 1
}

# (Re)start Redis, both replicas and nginx with whatever LT_* settings are exported right now.
stack_up() {
  $DC up -d --build --force-recreate redis app1 app2 nginx >/dev/null 2>&1 || { $DC up -d --build --force-recreate redis app1 app2 nginx; return 1; }
  wait_ready
}
flush_redis() { $DC exec -T redis redis-cli FLUSHALL >/dev/null 2>&1; }
stack_down() { $DC down -v --remove-orphans >/dev/null 2>&1; }

# ---- resource sampling (docker stats once a second or so, for every container) ---------------------------
start_stats() {
  STATS_OUT=$1; STATS_STOP=$R/.stop-stats; rm -f "$STATS_STOP"; : > "$STATS_OUT"
  ( while [ ! -f "$STATS_STOP" ]; do
      ids=$(docker ps -q --filter label=com.docker.compose.project=lumen-loadtest)
      [ -n "$ids" ] && docker stats --no-stream --format "$(date +%s),{{.Name}},{{.CPUPerc}},{{.MemUsage}}" $ids >> "$STATS_OUT" 2>/dev/null
    done ) &
  STATS_PID=$!
}
stop_stats() { touch "$STATS_STOP"; wait "$STATS_PID" 2>/dev/null; rm -f "$STATS_STOP"; }

# What the host looked like during a run (a laptop with little RAM swaps, and that adds noise).
host_snapshot() { # <name> <phase>
  python3 - "$R/$1.extra.json" "$2" <<'PY'
import json, os, re, subprocess, sys
path, phase = sys.argv[1], sys.argv[2]
def sh(c):
    try: return subprocess.run(c, shell=True, capture_output=True, text=True, timeout=15).stdout
    except Exception: return ''
swap = re.search(r'used = ([\d.]+)M', sh('sysctl vm.swapusage'))
total = re.search(r'total = ([\d.]+)M', sh('sysctl vm.swapusage'))
free = re.search(r'free percentage: (\d+)%', sh('memory_pressure'))
load = sh('uptime').split('load averages:')[-1].strip().split()[:3]
d = json.load(open(path)) if os.path.exists(path) else {}
d.setdefault('host', {})[phase] = {'swap_used_mb': float(swap.group(1)) if swap else None, 'swap_total_mb': float(total.group(1)) if total else None,
                                   'memory_free_pct': int(free.group(1)) if free else None, 'load_avg_1_5_15': load}
json.dump(d, open(path, 'w'), indent=1)
PY
}

# ---- running one k6 scenario ---------------------------------------------------------------------------
# run_k6 <result-name> <script> [k6 args...]    (LT_* variables in the environment reach the script)
run_k6() {
  local name=$1 script=$2; shift 2
  rm -f "$R/$name".{k6.json,m0.json,m1.json,stats.csv,extra.json,k6.log}
  python3 "$HERE/tools/scrape.py" "$R/$name.m0.json"
  start_stats "$R/$name.stats.csv"
  host_snapshot "$name" before
  export LT_NAME=$name LT_RUN_ID=$(date +%s)
  $DC --profile tools run --rm -T k6 run "$@" /lt/k6/$script > "$R/$name.k6.log" 2>&1
  local rc=$?
  stop_stats
  host_snapshot "$name" after
  python3 "$HERE/tools/scrape.py" "$R/$name.m1.json"
  python3 "$HERE/tools/finalize.py" "$name"
  [ $rc -ne 0 ] && { echo "k6 exited $rc (see results/$name.k6.log)"; tail -n 15 "$R/$name.k6.log"; }
  return $rc
}

# Default settings every scenario starts from; scenarios override what they need.
defaults() {
  export LT_MOCK_DELAY_MS=300 LT_RL_PRE=100000000 LT_RL_USER=100000000 LT_RL_IP=100000000 LT_SINGLEFLIGHT=1 LT_DRAIN_GRACE_MS=5000
  export LT_REDIS_URL=redis://redis:6379 LT_SSE_FLUSH_MS=30 LT_REDIS_TIMEOUT_MS=1000 LT_REDIS_READY_MS=2000
}

# ---- scenarios -----------------------------------------------------------------------------------------
s1() { # name suffix from LT_PHASE (before / after the bottleneck fix), e.g. LT_PHASE=before bash run.sh s1
  local name="s1-ramp${LT_PHASE:+-$LT_PHASE}"
  say "S1: unique questions, rising request rate, one replica ($name)"
  defaults; stack_up || return 1; flush_redis
  LT_BASE=http://app1:3000 run_k6 "$name" s1-ramp.js
}

# The bottleneck fix, measured fairly. One laptop is noisy, so a single before/after pair proves little. This runs
# the SAME build with the fix off (SSE_FLUSH_MS=0, the old behaviour) and on (30), interleaved, three times each,
# at the request rates around the knee. Not part of `all` (it takes about 15 minutes); run: bash run.sh s1ab
s1ab() {
  local reps=${LT_REPS:-3} rates=${LT_AB_RATES:-400,600,800}
  for rep in $(seq 1 "$reps"); do
    for flush in 0 30; do
      say "S1 A/B rep $rep: SSE_FLUSH_MS=$flush"
      defaults; export LT_SSE_FLUSH_MS=$flush
      stack_up || return 1; flush_redis
      LT_BASE=http://app1:3000 LT_RATES=$rates run_k6 "s1ab-flush${flush}-r${rep}" s1-ramp.js
    done
  done
}

# The same fix, measured by what it saves per request instead of by how it fails: a fixed 300 requests/s, well
# below the point where the app starts dropping requests, so nothing collapses and the CPU cost of a request can be
# compared directly. Interleaved, three runs each. Run: bash run.sh s1cpu
s1cpu() {
  local reps=${LT_REPS:-5} first=${LT_REP_START:-1} rate=${LT_CPU_RATE:-300}
  for rep in $(seq "$first" "$reps"); do
    for flush in 0 30; do
      say "S1 CPU/request rep $rep: SSE_FLUSH_MS=$flush at $rate requests/s"
      defaults; export LT_SSE_FLUSH_MS=$flush
      stack_up || return 1; flush_redis
      LT_BASE=http://app1:3000 LT_RATES=$rate LT_STEP_S=60 run_k6 "s1cpu-flush${flush}-r${rep}" s1-ramp.js
    done
  done
}

# Not part of `all`: where does the app's CPU go? Runs the app with Node's CPU profiler at one request rate.
profile() {
  local rate=${LT_PROFILE_RATE:-600}
  say "profile: where does one replica's CPU go at $rate requests/s?"
  defaults
  rm -rf "$R/prof"; mkdir -p "$R/prof"; chmod 777 "$R/prof"
  export LT_NODE_OPTIONS="--cpu-prof --cpu-prof-dir=/prof"
  stack_up || return 1; flush_redis
  LT_BASE=http://app1:3000 LT_RATES=$rate LT_STEP_S=45 run_k6 "s1-profile-run${LT_PHASE:+-$LT_PHASE}" s1-ramp.js
  $DC stop -t 30 app1 >/dev/null 2>&1   # a graceful exit is what writes the profile file
  python3 "$HERE/tools/profsummary.py" "$R/prof" "$R/s1-profile${LT_PHASE:+-$LT_PHASE}.json"
  unset LT_NODE_OPTIONS
}

# ---- S2 ... S7 ----------------------------------------------------------------------------------------
redis_extra() { # <name>: how much Redis is holding after a run
  python3 - "$R/$1.extra.json" "$($DC exec -T redis redis-cli dbsize 2>/dev/null | tr -dc 0-9)" "$($DC exec -T redis redis-cli info memory 2>/dev/null | grep '^used_memory:' | tr -dc 0-9)" <<'PY'
import json, os, sys
path, keys, mem = sys.argv[1], sys.argv[2], sys.argv[3]
d = json.load(open(path)) if os.path.exists(path) else {}
d['redis_after'] = {'keys': int(keys or 0), 'used_memory_mb': round(int(mem or 0) / 2**20, 1)}
json.dump(d, open(path, 'w'), indent=1)
PY
  python3 "$HERE/tools/finalize.py" "$1" >/dev/null
}

s2() {
  say "S2: every request is a cache hit, rising rate, one replica"
  defaults; stack_up || return 1; flush_redis
  LT_BASE=http://app1:3000 run_k6 s2-cache s2-cache.js
}

s3() {
  say "S3: 20 users ask the same new question at the same instant (15 times), coalescing on and off, one replica"
  for sf in 1 0; do
    defaults; export LT_SINGLEFLIGHT=$sf
    stack_up || return 1; flush_redis
    LT_BASE=http://app1:3000 LT_VUS=20 LT_TRIALS=15 run_k6 "s3-stampede-$([ $sf = 1 ] && echo on || echo off)" s3-stampede.js
  done
  # The same herd with the production-default Redis timeout (150 ms): shows what a too-tight timeout does on this host.
  defaults; export LT_REDIS_TIMEOUT_MS=150 LT_REDIS_READY_MS=400
  stack_up || return 1; flush_redis
  LT_BASE=http://app1:3000 LT_VUS=20 LT_TRIALS=15 run_k6 s3-stampede-on-redis150ms s3-stampede.js
}

s4() {
  say "S4: one user far over the rate limit (limit 20 a minute, 50 requests/s for 20 s), Redis limiter vs in-memory limiter"
  for mode in redis memory; do
    defaults; export LT_RL_USER=20
    [ $mode = memory ] && export LT_REDIS_URL=""
    stack_up || return 1; [ $mode = redis ] && flush_redis
    LT_BASE=http://app1:3000 LT_RATE=50 LT_DURATION_S=20 LT_USER=rl-user run_k6 "s4-ratelimit-$mode" s4-ratelimit.js
  done
}

s5() {
  local rate=${LT_S5_RATE:-120}
  say "S5: 80% repeats / 20% new at $rate requests/s for 3 minutes, one replica"
  defaults; stack_up || return 1; flush_redis
  LT_BASE=http://app1:3000 LT_RATE=$rate LT_DURATION_S=${LT_S5_DURATION:-180} run_k6 s5-mixed s5-mixed.js
  redis_extra s5-mixed
}

s6() {
  say "S6a: one replica vs two replicas behind nginx, new questions at rising rates"
  defaults; stack_up || return 1; flush_redis
  LT_BASE=http://app1:3000 LT_RATES=200,400,600,800 LT_STEP_S=${LT_S6_STEP:-30} run_k6 s6-ramp-1replica s1-ramp.js
  flush_redis
  LT_BASE=http://nginx:80 LT_RATES=200,400,600,800 LT_STEP_S=${LT_S6_STEP:-30} run_k6 s6-ramp-2replicas s1-ramp.js

  say "S6b: one user over the limit through nginx: shared Redis limiter vs per-replica memory limiter (limit 30 a minute)"
  for mode in redis memory; do
    defaults; export LT_RL_USER=30
    [ $mode = memory ] && export LT_REDIS_URL=""
    stack_up || return 1; [ $mode = redis ] && flush_redis
    LT_BASE=http://nginx:80 LT_RATE=50 LT_DURATION_S=20 LT_USER=rl-shared run_k6 "s6-ratelimit-2replicas-$mode" s4-ratelimit.js
  done

  say "S6c: the thundering herd through nginx and two replicas"
  defaults; stack_up || return 1; flush_redis
  LT_BASE=http://nginx:80 LT_VUS=20 LT_TRIALS=15 run_k6 s6-stampede-2replicas s3-stampede.js

  say "S6d: closing the tab through nginx (answers take 4 s; 30 connections closed mid-stream)"
  defaults; export LT_MOCK_DELAY_MS=4000
  stack_up || return 1; flush_redis
  for v in "direct-to-app 127.0.0.1:3401" "nginx-unbuffered 127.0.0.1:3400" "nginx-buffered-default 127.0.0.1:3405"; do
    set -- $v
    echo "  -- $1 ($2)"
    rm -f "$R/s6-closetab-$1".extra.json
    python3 "$HERE/tools/closetab.py" "s6-closetab-$1" "$2" 30 >/dev/null
    python3 "$HERE/tools/finalize.py" "s6-closetab-$1"
    sleep 6   # let any answer the proxy kept alive finish before the next variant
  done
}

# Steady traffic through nginx while something underneath is stopped. $1 = result name, $2 = what to break.
chaos_run() {
  local name=$1 what=$2
  defaults; stack_up || return 1; flush_redis
  rm -f "$R/$name.raw.json" "$R/.chaos-times"
  (
    sleep ${LT_S7_STOP_AT:-25}; echo "stop=$(date +%s.%N)" >> "$R/.chaos-times"
    if [ "$what" = redis ]; then $DC stop redis >/dev/null 2>&1; else
      s=$(date +%s.%N); $DC stop app2 >/dev/null 2>&1; echo "stop_took_s=$(python3 -c "print(round($(date +%s.%N)-$s,1))")" >> "$R/.chaos-times"; fi
    sleep ${LT_S7_DOWN_FOR:-30}; echo "restart=$(date +%s.%N)" >> "$R/.chaos-times"
    if [ "$what" = redis ]; then $DC start redis >/dev/null 2>&1; else $DC start app2 >/dev/null 2>&1; fi
  ) &
  local chaos=$!
  LT_BASE=http://nginx:80 LT_RATE=60 LT_DURATION_S=${LT_S7_DURATION:-100} run_k6 "$name" s7-load.js --out json=/lt/results/$name.raw.json
  wait $chaos
  local ev=()
  while IFS== read -r k v; do case $k in stop|restart) ev+=("$k=$v");; esac; done < "$R/.chaos-times"
  python3 "$HERE/tools/timeline.py" "$name" 5 "${ev[@]}"
  python3 - "$R/$name.extra.json" "$(grep '^stop_took_s=' "$R/.chaos-times" | cut -d= -f2)" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
if sys.argv[2]:
    d['docker_stop_of_replica_took_s'] = float(sys.argv[2])
json.dump(d, open(sys.argv[1], 'w'), indent=1)
PY
  python3 "$HERE/tools/finalize.py" "$name"
}

s7() {
  say "S7a: Redis stopped for 30 s under steady traffic (60 requests/s through nginx, two replicas)"
  chaos_run s7-redis-outage redis
  say "S7b: one replica stopped for 30 s under steady traffic"
  chaos_run s7-replica-stop replica
}



cmd=${1:-help}
case $cmd in
  env)    capture_env ;;
  up)     capture_env >/dev/null; defaults; stack_up ;;
  down)   stack_down ;;
  report) python3 "$HERE/tools/report.py" ;;
  profile) capture_env >/dev/null; profile ;;
  s1ab)   capture_env >/dev/null; s1ab ;;
  s1cpu)  capture_env >/dev/null; s1cpu ;;
  s1|s2|s3|s4|s5|s6|s7)
          capture_env >/dev/null; $cmd ;;
  all)    started=$(date +%s); capture_env; LT_PHASE=after s1; for s in s1cpu s2 s3 s4 s5 s6 s7; do $s; done; stack_down; python3 -c "import json,sys,time; json.dump({'started_unix': $started, 'finished_unix': int(time.time()), 'duration_min': round((int(time.time())-$started)/60, 1)}, open('$R/run-info.json','w'))"; python3 "$HERE/tools/report.py" ;;
  *)      sed -n 2,6p "$0" ;;
esac
