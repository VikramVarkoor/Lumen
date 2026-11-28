#!/usr/bin/env bash
# Deletes everything the Lumen bootstrap created, then checks that nothing billable is left.
#   bash infra/teardown.sh             DRY RUN: shows what would be deleted, changes nothing
#   bash infra/teardown.sh --yes       deletes it
# Order: the app stack (instance, CloudFront, ECR repository with its images, roles, OIDC provider, security group,
# Elastic IP), then the secret settings, then the budget last (so the cost alert watches until the end).
# CloudFront deletion can take 10 to 20 minutes.
set -uo pipefail
REGION=${AWS_REGION:-eu-north-1}
export AWS_DEFAULT_REGION=$REGION AWS_PAGER=""
DRY=1; [ "${1:-}" = "--yes" ] && DRY=0
APP_STACK=lumen-app; BUDGET_NAME=lumen-monthly-cost
say() { printf '\n== %s\n' "$*"; }
status() { aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo NONE; }
run() { if [ $DRY = 1 ]; then echo "  [dry run] $*"; else "$@"; fi; }

aws sts get-caller-identity --query Arn --output text >/dev/null 2>&1 || { echo "not signed in: run  aws login"; exit 1; }
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
budget_exists() { aws budgets describe-budget --region us-east-1 --account-id "$ACCOUNT" --budget-name $BUDGET_NAME >/dev/null 2>&1; }
[ $DRY = 1 ] && echo "DRY RUN: nothing will be deleted. Run with --yes to delete."

say "what exists"
echo "  stack $APP_STACK: $(status $APP_STACK)"
echo "  budget $BUDGET_NAME: $(budget_exists && echo exists || echo none)"
echo "  secret/config settings under /lumen: $(aws ssm get-parameters-by-path --path /lumen --recursive --query 'length(Parameters)' --output text 2>/dev/null || echo 0)"
echo "  everything tagged Project=lumen in $REGION:"
aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=lumen --query 'ResourceTagMappingList[].ResourceARN' --output text 2>/dev/null | tr '\t' '\n' | sed 's/^/    /'

say "1. the app stack"
if [ "$(status $APP_STACK)" != NONE ]; then
  run aws cloudformation delete-stack --stack-name $APP_STACK
  [ $DRY = 0 ] && { echo "  waiting (CloudFront can take 10 to 20 minutes)..."; aws cloudformation wait stack-delete-complete --stack-name $APP_STACK && echo "  deleted"; }
fi

say "2. secret and config settings"
names=$(aws ssm get-parameters-by-path --path /lumen --recursive --query 'Parameters[].Name' --output text 2>/dev/null)
for n in $names; do run aws ssm delete-parameter --name "$n"; done

say "3. the budget (last)"
budget_exists && run aws budgets delete-budget --region us-east-1 --account-id "$ACCOUNT" --budget-name $BUDGET_NAME

say "check: anything billable left in $REGION?"
left=0
chk() { # <label> <command that prints one item per line>
  # the CLI prints the word None for an empty list; that is not something left behind
  local out; out=$(eval "$2" 2>/dev/null | grep -v -e '^$' -e '^None$' || true)
  if [ -n "$out" ]; then echo "  LEFT: $1"; echo "$out" | sed 's/^/        /'; left=1; else echo "  none: $1"; fi
}
chk "EC2 instances (not terminated)" "aws ec2 describe-instances --filters Name=tag:Project,Values=lumen Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].InstanceId' --output text | tr '\t' '\n'"
chk "Elastic IPs" "aws ec2 describe-addresses --filters Name=tag:Project,Values=lumen --query 'Addresses[].PublicIp' --output text | tr '\t' '\n'"
chk "EBS volumes" "aws ec2 describe-volumes --filters Name=tag:Project,Values=lumen --query 'Volumes[].VolumeId' --output text | tr '\t' '\n'"
chk "EBS snapshots" "aws ec2 describe-snapshots --owner-ids self --filters Name=tag:Project,Values=lumen --query 'Snapshots[].SnapshotId' --output text | tr '\t' '\n'"
chk "network interfaces" "aws ec2 describe-network-interfaces --filters Name=tag:Project,Values=lumen --query 'NetworkInterfaces[].NetworkInterfaceId' --output text | tr '\t' '\n'"
chk "CloudFront distributions" "aws cloudfront list-distributions --query \"DistributionList.Items[?Comment=='lumen'].Id\" --output text | tr '\t' '\n'"
chk "ECR repositories" "aws ecr describe-repositories --query \"repositories[?repositoryName=='lumen'].repositoryName\" --output text | tr '\t' '\n'"
chk "budgets" "aws budgets describe-budgets --region us-east-1 --account-id $ACCOUNT --query \"Budgets[?BudgetName=='lumen-monthly-cost'].BudgetName\" --output text | tr '\t' '\n'"
chk "settings under /lumen" "aws ssm get-parameters-by-path --path /lumen --recursive --query 'Parameters[].Name' --output text | tr '\t' '\n'"
chk "anything still tagged Project=lumen" "aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=lumen --query 'ResourceTagMappingList[].ResourceARN' --output text | tr '\t' '\n'"
if [ $DRY = 1 ]; then echo; echo "(dry run: the lists above show what is still there because nothing was deleted yet)"; fi
[ $left = 0 ] && echo "CLEAN: nothing left" || { [ $DRY = 0 ] && echo "SOMETHING IS LEFT (see above)"; }
exit 0
