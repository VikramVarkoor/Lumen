#!/usr/bin/env bash
# Creates the Lumen AWS resources, in a safe order, from YOUR terminal. You sign in first with:  aws login
# (short-lived credentials from your browser sign-in; nothing is stored, nothing is pasted anywhere).
#
#   bash infra/bootstrap.sh check      who am I, which plan, what is installed        (changes nothing)
#   bash infra/bootstrap.sh budget     the cost alert: always FIRST
#   bash infra/bootstrap.sh secrets    stores the secret settings in SSM Parameter Store (hidden prompts)
#   bash infra/bootstrap.sh stack      the app stack (refuses to run if the budget stack is missing)
#   bash infra/bootstrap.sh all        check, budget, secrets, stack
# Add --yes to skip the confirmation questions. Undo everything with: bash infra/teardown.sh
set -euo pipefail

REGION=${AWS_REGION:-eu-north-1}   # the project's home Region: AWS refuses regional services anywhere else
export AWS_DEFAULT_REGION=$REGION AWS_PAGER=""
HERE=$(cd "$(dirname "$0")" && pwd)
BUDGET_NAME=lumen-monthly-cost
APP_STACK=lumen-app
YES=0; for a in "$@"; do [ "$a" = "--yes" ] && YES=1; done

say() { printf '\n== %s\n' "$*"; }
ask() { [ "$YES" = 1 ] && return 0; read -r -p "$1 [y/N] " a; [[ "$a" =~ ^[Yy]$ ]]; }
need() { command -v "$1" >/dev/null || { echo "missing: $1"; exit 1; }; }
need aws; need openssl

# Budgets and the Free plan are account-wide services answered from us-east-1. CloudFormation cannot create a budget in
# the home Region, so it is created through the Budgets API.
account_id() { aws sts get-caller-identity --query Account --output text; }
budget_exists() { aws budgets describe-budget --region us-east-1 --account-id "$(account_id)" --budget-name "$BUDGET_NAME" >/dev/null 2>&1; }

stack_status() { aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo NONE; }

put_secret() { # <name> <value>: through a private temp file, so the value never appears in a process list
  local f; f=$(mktemp); chmod 600 "$f"; printf '%s' "$2" > "$f"
  aws ssm put-parameter --name "$1" --type SecureString --value "file://$f" --overwrite --tier Standard >/dev/null
  rm -f "$f"
}
param_exists() { aws ssm get-parameter --name "$1" >/dev/null 2>&1; }

cmd_check() {
  say "aws CLI"
  aws --version
  say "who you are signed in as"
  ident=$(aws sts get-caller-identity --output json) || { echo "not signed in: run  aws login  first"; exit 1; }
  echo "$ident" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("account:", d["Account"]); print("identity:", d["Arn"])'
  if echo "$ident" | grep -q ':root"'; then
    echo "WARNING: this is the ROOT user. Use it only to create an IAM admin user, then sign in as that user."
  fi
  say "region"; echo "$REGION"
  say "which AWS plan this account is on (Free plan = credits that cannot overspend; it ends after 6 months or when the credits run out)"
  aws freetier get-account-plan-state --region us-east-1 --output json 2>/dev/null || echo "(the CLI could not read it: open the Billing console home and look for 'Free plan' and its end date)"
  aws freetier get-free-tier-usage --region us-east-1 --max-results 5 --output table 2>/dev/null | head -20 || true
}

cmd_budget() {
  say "the cost alert (nothing else is created before this exists)"
  if budget_exists; then echo "Budget $BUDGET_NAME already exists: kept."; return 0; fi
  local email="${ALERT_EMAIL:-}"
  [ -n "$email" ] || read -r -p "Email address for the budget alerts: " email
  [[ "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || { echo "that does not look like an email address"; exit 1; }
  local amount="${MONTHLY_BUDGET_USD:-25}"
  [[ "$amount" =~ ^[0-9]+$ ]] || { echo "MONTHLY_BUDGET_USD must be a whole number"; exit 1; }
  echo "Will create budget $BUDGET_NAME: \$$amount a month of cost before credits, emailing $email at 50%, 80%, 100% and forecast 100%."
  ask "Create it?" || exit 1
  local dir; dir=$(mktemp -d)
  sed "s/\"Amount\": \"25\"/\"Amount\": \"$amount\"/" "$HERE/budget.json" > "$dir/budget.json"
  sed "s/__ALERT_EMAIL__/$email/g" "$HERE/budget-alerts.json" > "$dir/alerts.json"
  local ok=0
  aws budgets create-budget --region us-east-1 --account-id "$(account_id)" \
    --budget "file://$dir/budget.json" --notifications-with-subscribers "file://$dir/alerts.json" && ok=1
  rm -rf "${dir:?}"
  [ $ok = 1 ] && budget_exists || { echo "the budget was NOT created"; exit 1; }
  echo "Budget created. Alerts arrive hours after the spend, so they warn; they do not stop anything."
}

cmd_secrets() {
  say "secret settings in SSM Parameter Store (SecureString, standard tier: free)"
  echo "Names: /lumen/secrets/{ORIGIN_VERIFY_SECRET,REDIS_PASSWORD,METRICS_TOKEN} (random, generated here)"
  echo "       /lumen/secrets/{GROQ_API_KEY,GEMINI_API_KEY} (you type them; the prompts are hidden, nothing is echoed or logged)"
  ask "Continue?" || exit 1
  for n in ORIGIN_VERIFY_SECRET REDIS_PASSWORD METRICS_TOKEN; do
    if param_exists "/lumen/secrets/$n"; then echo "  /lumen/secrets/$n already exists: kept"; else put_secret "/lumen/secrets/$n" "$(openssl rand -hex 24)"; echo "  /lumen/secrets/$n created"; fi
  done
  for n in GROQ_API_KEY GEMINI_API_KEY; do
    if param_exists "/lumen/secrets/$n"; then
      echo "  /lumen/secrets/$n already exists."; read -r -p "  replace it? [y/N] " r; [[ "$r" =~ ^[Yy]$ ]] || continue
    fi
    read -r -s -p "  paste the NEW $n (hidden), then Enter: " v; echo
    [ -n "$v" ] || { echo "  skipped (empty)"; continue; }
    put_secret "/lumen/secrets/$n" "$v"; unset v; echo "  /lumen/secrets/$n stored"
  done
}

cmd_stack() {
  say "the app stack"
  budget_exists || { echo "REFUSING: the budget ($BUDGET_NAME) does not exist yet. Run:  bash infra/bootstrap.sh budget"; exit 1; }
  param_exists /lumen/secrets/ORIGIN_VERIFY_SECRET || { echo "REFUSING: run  bash infra/bootstrap.sh secrets  first"; exit 1; }
  local pl; pl=$(aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query 'PrefixLists[0].PrefixListId' --output text)
  [ -n "$pl" ] && [ "$pl" != None ] || { echo "could not find the CloudFront prefix list in $REGION"; exit 1; }
  local oidc=true
  aws iam list-open-id-connect-providers --query 'OpenIDConnectProviderList[].Arn' --output text | grep -q 'token.actions.githubusercontent.com' && oidc=false
  echo "Will create stack $APP_STACK in $REGION: one $(grep -A2 'InstanceType:' $HERE/lumen-stack.yaml | grep Default | awk '{print $2}') instance, an Elastic IP, a CloudFront distribution, an ECR repository,"
  echo "two GitHub roles, an SSM deploy document, a security group (port 80 from CloudFront only). Tagged Project=lumen. GitHub OIDC provider created: $oidc"
  ask "Create it?" || exit 1
  local secret; secret=$(aws ssm get-parameter --name /lumen/secrets/ORIGIN_VERIFY_SECRET --with-decryption --query Parameter.Value --output text)
  aws cloudformation deploy --stack-name "$APP_STACK" --template-file "$HERE/lumen-stack.yaml" --capabilities CAPABILITY_NAMED_IAM \
    --parameter-overrides "CloudFrontPrefixListId=$pl" "OriginVerifySecret=$secret" "CreateOidcProvider=$oidc" --no-fail-on-empty-changeset
  unset secret
  out() { aws cloudformation describe-stacks --stack-name "$APP_STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
  local url; url=$(out PublicUrl)
  aws ssm put-parameter --name /lumen/config/ALLOWED_ORIGINS --type String --value "$url" --overwrite >/dev/null
  say "done. Set these as GitHub repository VARIABLES (Settings > Secrets and variables > Actions > Variables; they are not secrets):"
  echo "  AWS_REGION                   $REGION"
  echo "  AWS_BUILD_ROLE_ARN           $(out BuildRoleArn)"
  echo "  AWS_DEPLOY_ROLE_ARN          $(out DeployRoleArn)"
  echo "  PUBLIC_URL                   $url"
  echo "  NEXT_PUBLIC_SUPABASE_URL     (your Supabase project URL; public)"
  echo "  NEXT_PUBLIC_SUPABASE_ANON_KEY  (your Supabase anon key; public by design)"
  echo "and create the GitHub environment named 'production' (restrict it to the main branch)."
}

case "${1:-}" in
  check)   cmd_check ;;
  budget)  cmd_budget ;;
  secrets) cmd_secrets ;;
  stack)   cmd_stack ;;
  all)     cmd_check; cmd_budget; cmd_secrets; cmd_stack ;;
  *)       sed -n 2,13p "$0" ;;
esac
