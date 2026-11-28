#!/usr/bin/env bash
# Blue/green deploy on the instance. Run by the SSM document "lumen-deploy" (as root), or locally to rehearse
# (LUMEN_LOCAL=1, see rehearse-local.sh).
#
#   deploy.sh deploy <image-tag>   start the new version next to the old one, check it, switch, let the old one drain
#   deploy.sh rollback             go back to the previous version the same way
#   deploy.sh status               print what is live
#
# The order is what makes a deploy safe: the new container is started and health-checked BEFORE nginx points at it,
# and the old container is stopped only AFTER the new one has answered through nginx. If anything fails before the
# switch, the old version is untouched and keeps serving. If it fails after the switch, the script switches back.
#
# Nothing secret is ever printed: the output of this script ends up in the SSM command history and in CI logs.
set -euo pipefail

APP_HOME=${APP_HOME:-/opt/lumen}
HERE=$(cd "$(dirname "$0")" && pwd)
STATE=$APP_HOME/state.env
LOCAL=${LUMEN_LOCAL:-0}
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-eu-north-1}}
HEALTH_WAIT_S=${HEALTH_WAIT_S:-90}
DRAIN_STOP_S=${DRAIN_STOP_S:-55}
export COMPOSE_PROJECT_NAME=lumen-prod
COMPOSE="docker compose -f $HERE/docker-compose.prod.yml --env-file $APP_HOME/compose.env"

log() { printf '%s deploy: %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { log "FAILED: $*"; exit 1; }

# ---- state: which colour is live, which image tag, which one came before ----------------------------------------
CURRENT_COLOR=""; CURRENT_TAG=""; PREVIOUS_TAG=""
[ -f "$STATE" ] && . "$STATE"
save_state() { printf 'CURRENT_COLOR=%s\nCURRENT_TAG=%s\nPREVIOUS_TAG=%s\n' "$1" "$2" "$3" > "$STATE"; chmod 600 "$STATE"; }
other() { [ "$1" = blue ] && echo green || echo blue; }

# ---- configuration: repo defaults < SSM /lumen/config/* < SSM /lumen/secrets/* ------------------------------------
write_env() {
  umask 077
  mkdir -p "$APP_HOME" "$APP_HOME/nginx-active"
  local tmp="$APP_HOME/app.env.new"
  : > "$tmp"
  if [ "$LOCAL" = 1 ]; then
    [ -f "$APP_HOME/local-secrets.env" ] && cat "$APP_HOME/local-secrets.env" >> "$tmp"
  else
    # Config (plain) then secrets (decrypted). Names become the setting names; values are never echoed.
    for path in /lumen/config/ /lumen/secrets/; do
      aws ssm get-parameters-by-path --region "$REGION" --path "$path" --with-decryption --recursive \
        --query 'Parameters[].[Name,Value]' --output text 2>/dev/null \
        | while IFS=$'\t' read -r name value; do [ -n "$name" ] && printf '%s=%s\n' "${name##*/}" "$value"; done >> "$tmp"
    done
  fi
  grep -v '^\s*#' "$HERE/app.defaults.env" | grep -v '^\s*$' > "$APP_HOME/app.env.defaults"
  # Later lines win in a Docker env file, so defaults go first.
  cat "$APP_HOME/app.env.defaults" "$tmp" > "$APP_HOME/app.env"
  rm -f "$tmp" "$APP_HOME/app.env.defaults"
  chmod 600 "$APP_HOME/app.env"

  # What compose itself needs: the Redis password and the nginx origin secret, taken from the same place.
  local redis_pw origin
  redis_pw=$(grep -E '^REDIS_PASSWORD=' "$APP_HOME/app.env" | tail -1 | cut -d= -f2-)
  origin=$(grep -E '^ORIGIN_VERIFY_SECRET=' "$APP_HOME/app.env" | tail -1 | cut -d= -f2-)
  [ -n "$redis_pw" ] || die "REDIS_PASSWORD is not set (SSM /lumen/secrets/REDIS_PASSWORD)"
  [ -n "$origin" ] || die "ORIGIN_VERIFY_SECRET is not set (SSM /lumen/secrets/ORIGIN_VERIFY_SECRET)"
  # The app reaches Redis by its container name, with the password.
  grep -v '^REDIS_URL=' "$APP_HOME/app.env" > "$APP_HOME/app.env.tmp" || true
  printf 'REDIS_URL=redis://:%s@redis:6379\n' "$redis_pw" >> "$APP_HOME/app.env.tmp"
  mv "$APP_HOME/app.env.tmp" "$APP_HOME/app.env"; chmod 600 "$APP_HOME/app.env"
  {
    echo "REDIS_PASSWORD=$redis_pw"
    echo "ORIGIN_VERIFY_SECRET=$origin"
    echo "APP_HOME=$APP_HOME"
    echo "NGINX_HOST_PORT=${NGINX_HOST_PORT:-80}"
    echo "IMAGE_BLUE=${IMAGE_BLUE:-lumen-unset:none}"
    echo "IMAGE_GREEN=${IMAGE_GREEN:-lumen-unset:none}"
  } > "$APP_HOME/compose.env"
  chmod 600 "$APP_HOME/compose.env"
}

image_ref() { # <tag>
  if [ "$LOCAL" = 1 ]; then echo "${LOCAL_IMAGE_REPO:-lumen-local}:$1"; else echo "${ECR_REPO:?ECR_REPO is not set}:$1"; fi
}
ecr_login() {
  [ "$LOCAL" = 1 ] && return 0
  aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "${ECR_REPO%%/*}" >/dev/null 2>&1 \
    || die "could not log in to the image registry"
}

# ---- helpers ------------------------------------------------------------------------------------------------------
app_healthy() { # <colour>: ask the app itself (inside its container) for /api/health
  docker exec "app-$1" node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1
}
wait_healthy() { # <colour>
  local t=0
  while [ $t -lt "$HEALTH_WAIT_S" ]; do
    app_healthy "$1" && { log "app-$1 is healthy after ${t}s"; return 0; }
    docker ps --format '{{.Names}}' | grep -qx "app-$1" || { log "app-$1 is not running"; return 1; }
    sleep 2; t=$((t + 2))
  done
  log "app-$1 did not become healthy within ${HEALTH_WAIT_S}s"; return 1
}
via_nginx_ok() { # asks through nginx, with the origin secret, the way CloudFront would
  local secret; secret=$(grep -E '^ORIGIN_VERIFY_SECRET=' "$APP_HOME/compose.env" | cut -d= -f2-)
  docker exec nginx wget -q -O- --header "X-Origin-Verify: $secret" http://127.0.0.1/api/health 2>/dev/null | grep -q '"status":"ok"'
}
point_nginx_at() { # <colour>
  printf 'upstream lumen { server app-%s:3000; }\n' "$1" > "$APP_HOME/nginx-active/upstream.conf.new"
  mv "$APP_HOME/nginx-active/upstream.conf.new" "$APP_HOME/nginx-active/upstream.conf"
  if docker ps --format '{{.Names}}' | grep -qx nginx; then
    docker exec nginx nginx -t >/dev/null 2>&1 || die "nginx rejected the new configuration"
    docker exec nginx nginx -s reload     # graceful: running requests finish on the old workers
  fi
}
start_color() { # <colour> <tag>
  local ref; ref=$(image_ref "$2")
  if [ "$1" = blue ]; then export IMAGE_BLUE="$ref"; export IMAGE_GREEN="${IMAGE_GREEN:-lumen-unset:none}"
  else export IMAGE_GREEN="$ref"; export IMAGE_BLUE="${IMAGE_BLUE:-lumen-unset:none}"; fi
  write_env
  [ "$LOCAL" = 1 ] || docker pull "$ref" >/dev/null || die "could not pull $ref"
  $COMPOSE --profile "$1" up -d "app-$1" >/dev/null
}
drain_and_remove() { # <colour>: give running answers time to finish (the app drains on SIGTERM), then remove
  docker ps -a --format '{{.Names}}' | grep -qx "app-$1" || return 0
  log "draining app-$1 (up to ${DRAIN_STOP_S}s for answers already running)"
  local t0; t0=$(date +%s)
  docker stop -t "$DRAIN_STOP_S" "app-$1" >/dev/null
  log "app-$1 stopped after $(( $(date +%s) - t0 ))s"
  docker rm -f "app-$1" >/dev/null 2>&1 || true
}
prune_images() { # keep the live image and the previous one
  local keep1="$1" keep2="$2" repo="$3"
  docker image ls --format '{{.Repository}}:{{.Tag}}' | grep "^${repo}:" | grep -vxF "$(image_ref "$keep1")" | { [ -n "$keep2" ] && grep -vxF "$(image_ref "$keep2")" || cat; } | xargs -r docker rmi >/dev/null 2>&1 || true
}
repo_name() { if [ "$LOCAL" = 1 ]; then echo "${LOCAL_IMAGE_REPO:-lumen-local}"; else echo "$ECR_REPO"; fi; }

# ---- commands -----------------------------------------------------------------------------------------------------
cmd_status() {
  if [ -z "$CURRENT_COLOR" ]; then echo "nothing deployed yet"; return 0; fi
  echo "live: app-$CURRENT_COLOR ($CURRENT_TAG)   previous: ${PREVIOUS_TAG:-none}"
  docker ps --format '  {{.Names}}  {{.Status}}' | grep -E 'app-|redis|nginx' || true
}

switch_to() { # <new colour> <new tag> <old colour> <old tag> <previous tag after the switch>
  local new="$1" tag="$2" old="$3" oldtag="$4" prev="$5"
  start_color "$new" "$tag"
  wait_healthy "$new" || { log "removing the new container; the old version was not touched"; docker rm -f "app-$new" >/dev/null 2>&1 || true; die "new version failed its health check"; }

  if [ -z "$old" ]; then
    # first deployment: nginx is started only now that an upstream exists
    point_nginx_at "$new"
    $COMPOSE up -d nginx >/dev/null
    sleep 2
  else
    point_nginx_at "$new"
  fi

  if ! via_nginx_ok; then
    log "the new version did not answer through nginx: switching back"
    [ -n "$old" ] && point_nginx_at "$old"
    docker rm -f "app-$new" >/dev/null 2>&1 || true
    die "post-switch check failed; $( [ -n "$old" ] && echo "the old version is still live" || echo "nothing is live" )"
  fi

  save_state "$new" "$tag" "$prev"
  [ -n "$old" ] && drain_and_remove "$old"
  prune_images "$tag" "$prev" "$(repo_name)"
  log "LIVE: app-$new ($tag), previous: ${prev:-none}"
}

cmd_deploy() {
  local tag="${1:?usage: deploy.sh deploy <image-tag>}"
  [[ "$tag" =~ ^[A-Za-z0-9_.-]{1,128}$ ]] || die "bad image tag"
  mkdir -p "$APP_HOME/nginx-active"
  ecr_login
  write_env
  $COMPOSE up -d redis >/dev/null
  if [ "$CURRENT_TAG" = "$tag" ] && [ -n "$CURRENT_COLOR" ] && app_healthy "$CURRENT_COLOR"; then
    log "$tag is already live and healthy: nothing to do"; return 0
  fi
  local new; new=$([ -z "$CURRENT_COLOR" ] && echo blue || other "$CURRENT_COLOR")
  # An old container of the colour we are about to use may be left over from a failed attempt.
  docker rm -f "app-$new" >/dev/null 2>&1 || true
  log "deploying $tag as app-$new (live now: ${CURRENT_COLOR:-none} ${CURRENT_TAG:-})"
  switch_to "$new" "$tag" "$CURRENT_COLOR" "$CURRENT_TAG" "$CURRENT_TAG"
}

cmd_rollback() {
  [ -n "$CURRENT_COLOR" ] || die "nothing is deployed, nothing to roll back"
  [ -n "$PREVIOUS_TAG" ] || die "there is no previous version recorded"
  ecr_login
  write_env
  local new; new=$(other "$CURRENT_COLOR")
  docker rm -f "app-$new" >/dev/null 2>&1 || true
  log "rolling back to $PREVIOUS_TAG (live now: $CURRENT_TAG)"
  switch_to "$new" "$PREVIOUS_TAG" "$CURRENT_COLOR" "$CURRENT_TAG" "$CURRENT_TAG"
}

case "${1:-}" in
  deploy)   shift; cmd_deploy "$@" ;;
  rollback) cmd_rollback ;;
  status)   cmd_status ;;
  *)        echo "usage: deploy.sh deploy <image-tag> | rollback | status" >&2; exit 2 ;;
esac
