#!/usr/bin/env bash
# Rehearses a real deploy on this machine with the SAME script and compose file that run on the instance
# (deploy.sh in LUMEN_LOCAL mode): first deploy, a deploy while answers are streaming, a deploy of a broken version
# (must change nothing), a rollback, and a repeat deploy. Mock models, no AWS, no keys.
#   bash deploy/rehearse-local.sh
# Needs Docker. Uses port 8081 and the directory ~/.lumen-rehearsal; removes everything it created at the end.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export APP_HOME=$HOME/.lumen-rehearsal
export LUMEN_LOCAL=1 LOCAL_IMAGE_REPO=lumen-rehearsal NGINX_HOST_PORT=8081 HEALTH_WAIT_S=20 DRAIN_STOP_S=12
OUT=$ROOT/deploy/rehearsal-results.txt
PORT=8081
fail=0
SECRET=$(python3 -c 'import secrets;print(secrets.token_hex(16))')
say() { printf '%s\n' "$*" | tee -a "$OUT"; }
ok()  { say "  PASS  $*"; }
bad() { say "  FAIL  $*"; fail=1; }
cleanup() {
  docker compose -p lumen-prod -f "$ROOT/deploy/docker-compose.prod.yml" --env-file "$APP_HOME/compose.env" --profile blue --profile green down -v --remove-orphans >/dev/null 2>&1
  docker rm -f app-blue app-green nginx >/dev/null 2>&1
  docker rmi lumen-rehearsal:A lumen-rehearsal:B lumen-rehearsal:bad >/dev/null 2>&1
  rm -rf "${APP_HOME:?}"
}
trap cleanup EXIT
: > "$OUT"
say "Deploy rehearsal on $(date -u +%Y-%m-%dT%H:%M:%SZ)"; say ""

say "== building the image from the current source (the same Dockerfile CI uses)"
cleanup 2>/dev/null; mkdir -p "$APP_HOME"
docker build -q -t lumen-rehearsal:A "$ROOT" >/dev/null || { say "build failed"; exit 1; }
cat > "$APP_HOME/local-secrets.env" <<EOT
ORIGIN_VERIFY_SECRET=$SECRET
REDIS_PASSWORD=rehearsal-$SECRET
MOCK_UPSTREAM=1
ALLOW_MOCK_UPSTREAM=1
MOCK_DELAY_MS=1500
DRAIN_GRACE_MS=4000
GLOBAL_DAILY_QUERY_CAP=0
IP_DAILY_QUERY_CAP=0
GLOBAL_QUERIES_PER_MINUTE=0
RATE_LIMIT_IP=1000
RATE_LIMIT_IP_PRE=1000
MAX_STREAMS_PER_IP=50
EOT

curl_h() { curl -s -m 5 -H "X-Origin-Verify: $SECRET" "$@"; }
curl_long() { curl -sN -m 90 -H "X-Origin-Verify: $SECRET" "$@"; }   # streams that must outlive curl_h's 5 s limit
status() { bash "$ROOT/deploy/deploy.sh" status | head -1; }

say "== 1. first deployment (tag A)"
bash "$ROOT/deploy/deploy.sh" deploy A >> "$OUT" 2>&1 && ok "deploy A succeeded" || bad "deploy A failed"
[ "$(curl_h -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/health)" = 200 ] && ok "health through nginx: 200" || bad "health through nginx"
[ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/health)" = 403 ] && ok "a request without the origin secret is refused (403)" || bad "request without the origin secret was not refused"
[ "$(curl_h -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data-binary @<(head -c 200000 /dev/zero | tr '\0' 'x') http://127.0.0.1:$PORT/api/query)" = 413 ] && ok "a 200 KB body is refused by nginx (413)" || bad "oversized body not refused"
if docker port lumen-prod-redis-1 2>/dev/null | grep -q .; then bad "Redis has a published port"; else ok "Redis has no published port"; fi
say "   state: $(status)"

say ""; docker tag lumen-rehearsal:A lumen-rehearsal:B        # (a deploy prunes images it does not need, so each one is made just before use)
say "== 2. deploy B while answers are streaming (one that outlasts the drain grace, one that does not)"
curl_long "http://127.0.0.1:$PORT/api/health/stream?seconds=2&intervalMs=200" > "$APP_HOME/short.out" 2>&1 &
curl_long "http://127.0.0.1:$PORT/api/health/stream?seconds=40&intervalMs=200" > "$APP_HOME/long.out" 2>&1 &
# and a real (mock-model) answer that is started so that it is still running when the old container gets SIGTERM
( sleep 3.0; curl_long -X POST -H 'content-type: application/json' -H 'x-mock-user: rehearsal' --data '{"query":"in flight during the deploy","selectedModels":["claude-sonnet-4-20250514","gpt-4o","gemini-2.0-flash"]}' "http://127.0.0.1:$PORT/api/query" > "$APP_HOME/answer.out" 2>&1; date -u +%T > "$APP_HOME/answer.end" ) &
sleep 1
( fails=0; n=0; while [ ! -f "$APP_HOME/probe.stop" ]; do n=$((n+1)); [ "$(curl_h -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/health)" = 200 ] || fails=$((fails+1)); sleep 0.1; done; echo "$n $fails" > "$APP_HOME/probe.result" ) &
sleep 0.5
t0=$(date +%s)
bash "$ROOT/deploy/deploy.sh" deploy B >> "$OUT" 2>&1 && ok "deploy B succeeded" || bad "deploy B failed"
took=$(( $(date +%s) - t0 ))
sleep 1; touch "$APP_HOME/probe.stop"; sleep 1
wait 2>/dev/null
read -r probes pfails < "$APP_HOME/probe.result"
[ "$pfails" = 0 ] && ok "$probes health probes during the deploy, $pfails failed (no gap while switching)" || bad "$pfails of $probes health probes failed during the deploy"
grep -q '"type":"done"' "$APP_HOME/short.out" && ! grep -q '"cut":true' "$APP_HOME/short.out" && ok "a stream shorter than the grace period finished normally" || bad "short stream: $(tail -c 200 "$APP_HOME/short.out")"
grep -q '"type":"notice"' "$APP_HOME/long.out" && grep -q '"cut":true' "$APP_HOME/long.out" && ok "a stream longer than the grace period ended with a notice and a clean done (not a dead connection)" || bad "long stream: $(tail -c 200 "$APP_HOME/long.out")"
grep -q '"type":"done"' "$APP_HOME/answer.out" && ! grep -q 'cut short' "$APP_HOME/answer.out" && grep -q '"type":"synthesis_chunk"' "$APP_HOME/answer.out" && ok "a real answer that was still running when the old version got SIGTERM finished completely (synthesis included)" || bad "in-flight answer: $(tail -c 300 "$APP_HOME/answer.out")"
drain_at=$(grep 'draining app-' "$OUT" | head -1 | awk '{print $1}'); ans_end=$(cat "$APP_HOME/answer.end" 2>/dev/null)
[ -n "$drain_at" ] && [ -n "$ans_end" ] && [[ "$ans_end" > "$drain_at" ]] && ok "it really was in flight: SIGTERM at $drain_at, the answer ended at $ans_end" || bad "the answer finished before the drain began ($drain_at vs $ans_end): not a valid in-flight test"
say "   deploy B took ${took}s; $(grep -c 'tick' "$APP_HOME/long.out") ticks were delivered to the long stream before it was cut"
say "   state: $(status)"
docker ps --format '{{.Names}}' | grep -qx app-blue && bad "the old container is still running" || ok "the old container is gone"

say ""; say "== 3. deploying a broken version (tag bad) must change nothing"
docker tag nginx:1.27-alpine lumen-rehearsal:bad      # a "version" that starts but is not the app: its health check must fail
before=$(status)
bash "$ROOT/deploy/deploy.sh" deploy bad >> "$OUT" 2>&1 && bad "deploy of a broken version reported success" || ok "deploy of a broken version failed, as it must"
[ "$(status)" = "$before" ] && ok "the live version is unchanged ($before)" || bad "state changed: $(status)"
[ "$(curl_h -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/health)" = 200 ] && ok "the site is still up" || bad "the site went down"
docker ps -a --format '{{.Names}}' | grep -x 'app-blue' >/dev/null && bad "the failed container was left behind" || ok "the failed container was removed"

say ""; say "== 4. rollback"
live_before=$(status)
bash "$ROOT/deploy/deploy.sh" rollback >> "$OUT" 2>&1 && ok "rollback succeeded" || bad "rollback failed"
say "   before: $live_before"; say "   after:  $(status)"
status | grep -q "(A)" && ok "the previous version (A) is live again" || bad "rollback did not return to A"
[ "$(curl_h -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/health)" = 200 ] && ok "the site is up after the rollback" || bad "site down after rollback"

say ""; say "== 5. deploying the version that is already live does nothing"
bash "$ROOT/deploy/deploy.sh" deploy A >> "$OUT" 2>&1 && grep -q 'nothing to do' "$OUT" && ok "idempotent" || bad "repeat deploy misbehaved"

say ""; say "== what is in the logs and the output (no secret may appear)"
docker logs app-green app-blue nginx 2>&1 | grep -c "$SECRET" | grep -qx 0 && ok "the origin secret appears in no container log" || bad "the origin secret leaked into a log"
grep -c "$SECRET" "$OUT" | grep -qx 0 && ok "the origin secret is not in this rehearsal's output" || bad "secret in output"
[ "$(stat -c %a "$APP_HOME/app.env" 2>/dev/null || stat -f %Lp "$APP_HOME/app.env")" = 600 ] && ok "the env file is mode 600" || bad "env file permissions"

say ""
[ $fail = 0 ] && say "ALL CHECKS PASSED" || say "SOME CHECKS FAILED"
exit $fail
