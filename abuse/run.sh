#!/usr/bin/env bash
# The abuse test: attacks the PRODUCTION stack configuration (the real nginx config, Redis with a password, the real
# deploy script and compose file, the same settings as the public deployment) on this machine, with fake model and
# sign-in services so nothing real is touched. Measures the effect on the app and on CPU and memory.
#   bash abuse/run.sh        (about 6 minutes; needs Docker; uses port 8082 and ~/.lumen-abuse; cleans up after itself)
# Results: abuse/results/* and docs/abuse-test.md (written from those files).
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export APP_HOME=$HOME/.lumen-abuse LUMEN_LOCAL=1 LOCAL_IMAGE_REPO=lumen-abuse NGINX_HOST_PORT=8082 HEALTH_WAIT_S=60 DRAIN_STOP_S=8
RES=$ROOT/abuse/results
mkdir -p "${RES:?}"
find "${RES:?}" -maxdepth 1 -type f \( -name '*.json' -o -name '*.csv' -o -name '*.txt' -o -name '*.log' \) -delete
SECRET=$(python3 -c 'import secrets;print(secrets.token_hex(16))')
NET=lumen-prod_lumen
say() { printf '\n== %s\n' "$*"; }
cleanup() {
  docker rm -f fake-upstreams >/dev/null 2>&1
  docker compose -p lumen-prod -f "$ROOT/deploy/docker-compose.prod.yml" --env-file "${APP_HOME:?}/compose.env" --profile blue --profile green down -v --remove-orphans >/dev/null 2>&1
  docker rm -f app-blue app-green nginx >/dev/null 2>&1
  docker rmi lumen-abuse:test >/dev/null 2>&1
  rm -rf "${APP_HOME:?}"
}
trap cleanup EXIT
cleanup 2>/dev/null; mkdir -p "${APP_HOME:?}"

say "building the image (the Dockerfile CI uses; sign-in pointed at the fake service)"
docker build -q -t lumen-abuse:test --build-arg NEXT_PUBLIC_SUPABASE_URL=http://fake-upstreams:4010 --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=dummy-anon-key "$ROOT" >/dev/null || { echo "build failed"; exit 1; }
cat > "$APP_HOME/local-secrets.env" <<EOT
ORIGIN_VERIFY_SECRET=$SECRET
REDIS_PASSWORD=abuse-$SECRET
METRICS_TOKEN=abuse-metrics-token-0123456789
GROQ_API_KEY=dummy-groq-key-0000000000
GEMINI_API_KEY=dummy-gemini-key-000000000
GROQ_BASE_URL=http://fake-upstreams:4010
GEMINI_BASE_URL=http://fake-upstreams:4010
EOT
say "starting the production stack (real nginx, Redis with a password, the public-deployment settings)"
bash "$ROOT/deploy/deploy.sh" deploy test > "$RES/deploy.log" 2>&1 || { cat "$RES/deploy.log"; exit 1; }
docker run -d --name fake-upstreams --network $NET -v "$ROOT/abuse:/t:ro" node:22-alpine node /t/fake_upstreams.js >/dev/null
sleep 2

curl_o() { curl -s -m 10 -H "X-Origin-Verify: $SECRET" "$@"; }
metrics() { curl_o -H 'Authorization: Bearer abuse-metrics-token-0123456789' http://127.0.0.1:8082/api/metrics; }   # gitleaks:allow (made-up token for the local test stack)
fake() { docker exec fake-upstreams wget -q -O- "http://127.0.0.1:4010/$1"; }
sample() { # <csv> : docker stats every second until the stop file exists
  : > "$1"; rm -f "$APP_HOME/stop"
  # Only the containers that exist right now (one colour runs at a time; naming a missing one makes docker stats fail
  # for ALL of them), and a fresh timestamp on every line.
  ( while [ ! -f "$APP_HOME/stop" ]; do
      names=$(docker ps --format '{{.Names}}' | grep -E '^(app-blue|app-green|nginx|lumen-prod-redis-1)$' | tr '\n' ' ')
      # shellcheck disable=SC2086
      [ -n "$names" ] && docker stats --no-stream --format "{{.Name}},{{.CPUPerc}},{{.MemUsage}}" $names 2>/dev/null | while IFS= read -r l; do echo "$(date +%s),$l" >> "$1"; done
    done ) &
  SAMPLER=$!
}
stop_sample() { touch "$APP_HOME/stop"; wait $SAMPLER 2>/dev/null; }
runphase() { # <phase>
  local p=$1
  say "phase: $p"
  fake _reset >/dev/null; metrics > "$RES/$p.m0.txt"
  sample "$RES/$p.stats.csv"
  docker run --rm --network $NET -v "$ROOT/abuse:/abuse:ro" -v "$RES:/out" -e PHASE=$p -e ORIGIN_SECRET=$SECRET -e BASE=http://nginx:80 \
    grafana/k6:0.54.0 run --quiet /abuse/abuse.js > "$RES/$p.k6.log" 2>&1
  sleep 3
  stop_sample
  metrics > "$RES/$p.m1.txt"; fake _stats > "$RES/$p.fake.json"
  if docker ps --format '{{.Names}}' | grep -qE '^app-(blue|green)$'; then echo "  app still running"; else echo "  APP IS NOT RUNNING"; fi
  if [ "$(curl_o -o /dev/null -w '%{http_code}' http://127.0.0.1:8082/api/health)" = 200 ]; then echo "  /api/health still answers 200"; else echo "  HEALTH FAILED AFTER THE PHASE"; fi
}

say "idle baseline (15 s)"
sample "$RES/idle.stats.csv"; sleep 15; stop_sample
for p in oversize malformed oneip badauth; do runphase "$p"; sleep 20; done   # the pause lets the per-minute limits reset

say "phase: slow connections (400 slow headers + 200 slow bodies)"
sample "$RES/slow.stats.csv"
python3 "$ROOT/abuse/slowloris.py" 8082 "$SECRET" "$RES/slow.json" > "$RES/slow.log" 2>&1
stop_sample
if [ "$(curl_o -o /dev/null -w '%{http_code}' http://127.0.0.1:8082/api/health)" = 200 ]; then echo "  /api/health still answers 200"; else echo "  HEALTH FAILED AFTER THE PHASE"; fi

say "summary"
python3 "$ROOT/abuse/summarize.py"
echo; echo "wrote docs/abuse-test.md"
