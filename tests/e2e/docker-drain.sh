#!/usr/bin/env bash
# Real-process check of Stage 2.5b: builds the production image and drives it with real signals.
#   bash tests/e2e/docker-drain.sh
# It does NOT run in `npm test` (it needs Docker and a few minutes). It uses port 3399 and the container
# name lumen-e2e, so it does not touch a running `docker compose` stack.
#
# Checks:
#   A  docker stop while an answer is still running past the grace period: new queries are refused with 503,
#      /api/health says "draining", the running answer ends with a notice and a normal `done`, the process
#      exits 0 and `docker stop` returns after about the grace period, not the 40 s kill timeout.
#   B  docker stop while an answer finishes inside the grace period: it completes normally, no notice, exit 0.
#   C  /api/metrics: refuses (503) with no METRICS_TOKEN, 401 without the token, 200 with it; startup warns.
set -u
PORT=3399; NAME=lumen-e2e; IMG=lumen-e2e
fail=0
TMP=$(mktemp -d)
ok()  { echo "  PASS  $*"; }
bad() { echo "  FAIL  $*"; fail=1; }
cleanup() { docker rm -f $NAME >/dev/null 2>&1; }
cleanup_all() { cleanup; rm -rf "$TMP"; }
trap cleanup_all EXIT

wait_healthy() {
  for _ in $(seq 1 60); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/health)" = "200" ] && return 0
    sleep 0.5
  done
  return 1
}
now() { python3 -c 'import time;print(time.time())'; }
q() { # $1 = outfile
  curl -sN --max-time 60 -X POST http://127.0.0.1:$PORT/api/query -H 'content-type: application/json' \
    -d "{\"query\":\"e2e $RANDOM $RANDOM\",\"selectedModels\":[\"claude-sonnet-4-20250514\",\"gpt-4o\",\"gemini-2.0-flash\"]}" > "$1" 2>&1
}

echo "== building image (cached layers make this quick after the first time)"
docker build -q -t $IMG . >/dev/null || { echo "build failed"; exit 1; }

# ---------------------------------------------------------------- A
echo "== A: docker stop with an answer that outlasts the grace period (grace 3 s, answer 12 s)"
cleanup
docker run -d --name $NAME --stop-timeout 40 -p $PORT:3000 -e MOCK_UPSTREAM=1 -e ALLOW_MOCK_UPSTREAM=1 -e MOCK_DELAY_MS=12000 -e DRAIN_GRACE_MS=3000 $IMG >/dev/null
wait_healthy || { bad "container never became healthy"; docker logs $NAME | tail -20; exit 1; }
q $TMP/e2e_a.out &
QPID=$!
sleep 2
t0=$(now)
( docker stop $NAME >/dev/null 2>&1; echo "$(now)" > $TMP/e2e_a.stopped ) &
STOPPID=$!
sleep 1
hc=$(curl -s -o $TMP/e2e_a.health -w '%{http_code}' http://127.0.0.1:$PORT/api/health)
nq=$(curl -s -o $TMP/e2e_a.refused -D $TMP/e2e_a.refused.h -w '%{http_code}' -X POST http://127.0.0.1:$PORT/api/query -H 'content-type: application/json' -d '{"query":"late","selectedModels":["gpt-4o"]}')
wait $STOPPID; wait $QPID 2>/dev/null
t1=$(cat $TMP/e2e_a.stopped)
took=$(python3 -c "print(round($t1-$t0,1))")
code=$(docker inspect -f '{{.State.ExitCode}}' $NAME)
[ "$hc" = "503" ] && grep -q '"draining":true' $TMP/e2e_a.health && ok "health 503 draining during shutdown" || bad "health was $hc: $(cat $TMP/e2e_a.health)"
[ "$nq" = "503" ] && grep -qi '^retry-after: 5' $TMP/e2e_a.refused.h && ok "new query refused: 503 + Retry-After" || bad "new query got $nq"
grep -q '"type":"notice"' $TMP/e2e_a.out && grep -q '"type":"done"' $TMP/e2e_a.out && ok "running answer ended with notice + done" || bad "stream did not end cleanly: $(tail -c 300 $TMP/e2e_a.out)"
[ "$code" = "0" ] && ok "container exited 0" || bad "exit code $code"
python3 -c "import sys; sys.exit(0 if 2.5 <= $took <= 8 else 1)" && ok "docker stop took ${took}s (grace 3 s; the kill timeout is 40 s)" || bad "docker stop took ${took}s"
for ev in drain_start drain_cut drain_done; do docker logs $NAME 2>&1 | grep -q "\"event\":\"$ev\"" && ok "log has $ev" || bad "log missing $ev"; done
echo "      A: stop took ${took}s, exit code $code"

# ---------------------------------------------------------------- B
echo "== B: docker stop with an answer that finishes inside the grace period (grace 25 s, answer 4 s)"
cleanup
docker run -d --name $NAME --stop-timeout 40 -p $PORT:3000 -e MOCK_UPSTREAM=1 -e ALLOW_MOCK_UPSTREAM=1 -e MOCK_DELAY_MS=4000 -e DRAIN_GRACE_MS=25000 $IMG >/dev/null
wait_healthy || { bad "container never became healthy"; exit 1; }
q $TMP/e2e_b.out &
QPID=$!
sleep 1
t0=$(now)
docker stop $NAME >/dev/null 2>&1
t1=$(now)
wait $QPID 2>/dev/null
took=$(python3 -c "print(round($t1-$t0,1))")
code=$(docker inspect -f '{{.State.ExitCode}}' $NAME)
grep -q '"type":"done"' $TMP/e2e_b.out && ! grep -q '"type":"notice"' $TMP/e2e_b.out && ok "answer completed normally (done, no cut-short notice)" || bad "stream: $(tail -c 300 $TMP/e2e_b.out)"
grep -q '"type":"synthesis_chunk"' $TMP/e2e_b.out && ok "it included the synthesis" || bad "no synthesis in the answer"
[ "$code" = "0" ] && ok "container exited 0" || bad "exit code $code"
python3 -c "import sys; sys.exit(0 if 2 <= $took <= 8 else 1)" && ok "exited ${took}s after the signal (when the answer finished, not after 25 s)" || bad "docker stop took ${took}s"
docker logs $NAME 2>&1 | grep -q '"event":"drain_cut"' && bad "streams were cut although they finished in time" || ok "nothing was cut"
echo "      B: stop took ${took}s, exit code $code"

# ---------------------------------------------------------------- C
echo "== C: /api/metrics access in a production container"
cleanup
docker run -d --name $NAME -p $PORT:3000 -e MOCK_UPSTREAM=1 -e ALLOW_MOCK_UPSTREAM=1 $IMG >/dev/null
wait_healthy || { bad "container never became healthy"; exit 1; }
c=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/metrics)
[ "$c" = "503" ] && ok "no METRICS_TOKEN: 503" || bad "no token gave $c"
docker logs $NAME 2>&1 | grep -q '"event":"metrics_disabled"' && ok "startup log warns metrics_disabled" || bad "no startup warning"
cleanup
TOKEN=$(python3 -c 'import secrets;print(secrets.token_hex(24))')
docker run -d --name $NAME -p $PORT:3000 -e MOCK_UPSTREAM=1 -e ALLOW_MOCK_UPSTREAM=1 -e METRICS_TOKEN=$TOKEN $IMG >/dev/null
wait_healthy || { bad "container never became healthy"; exit 1; }
c1=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/metrics)
c2=$(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer wrong' http://127.0.0.1:$PORT/api/metrics)
c3=$(curl -s -o $TMP/e2e_c.out -w '%{http_code}' -H "Authorization: Bearer $TOKEN" http://127.0.0.1:$PORT/api/metrics)
[ "$c1" = "401" ] && ok "no header: 401" || bad "no header gave $c1"
[ "$c2" = "401" ] && ok "wrong token: 401" || bad "wrong token gave $c2"
[ "$c3" = "200" ] && grep -q '# TYPE lumen_requests_total counter' $TMP/e2e_c.out && ok "right token: 200 with Prometheus text" || bad "right token gave $c3"
docker logs $NAME 2>&1 | grep -q '"event":"metrics_disabled"' && bad "warned although the token is set" || ok "no warning when the token is set"

echo
[ $fail = 0 ] && echo "ALL CHECKS PASSED" || echo "SOME CHECKS FAILED"
exit $fail
