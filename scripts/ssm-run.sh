#!/usr/bin/env bash
# Runs the "lumen-deploy" Systems Manager document on the instance tagged Project=lumen and waits for the result.
#   ssm-run.sh deploy|rollback <commit-sha>
# Prints what the deploy script printed (it never prints a secret). Exits non-zero unless the command succeeded.
set -euo pipefail
mode="${1:?usage: ssm-run.sh deploy|rollback <commit-sha>}"
sha="${2:?commit sha}"
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || { echo "not a commit hash: $sha" >&2; exit 2; }

cmd=$(aws ssm send-command \
  --document-name lumen-deploy \
  --targets Key=tag:Project,Values=lumen \
  --parameters "ImageTag=$sha,Mode=$mode" \
  --comment "lumen $mode ${sha:0:8}" \
  --timeout-seconds 600 --max-concurrency 1 \
  --query Command.CommandId --output text)
echo "command $cmd sent ($mode ${sha:0:8})"

for _ in $(seq 1 120); do
  sleep 5
  inv=$(aws ssm list-command-invocations --command-id "$cmd" --details --query 'CommandInvocations[0]' --output json 2>/dev/null || echo null)
  status=$(echo "$inv" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d or {}).get("Status","Pending"))')
  case "$status" in
    Success)
      echo "$inv" | python3 -c 'import json,sys; d=json.load(sys.stdin); [print(p.get("Output","")) for p in d.get("CommandPlugins",[]) if p.get("Name")=="run"]'
      exit 0 ;;
    Failed|Cancelled|TimedOut|Cancelling)
      echo "$inv" | python3 -c 'import json,sys; d=json.load(sys.stdin); [print(p.get("Output","")) for p in d.get("CommandPlugins",[])]'
      echo "the deploy command ended with status $status" >&2
      exit 1 ;;
  esac
done
echo "gave up waiting for the deploy command" >&2
exit 1
