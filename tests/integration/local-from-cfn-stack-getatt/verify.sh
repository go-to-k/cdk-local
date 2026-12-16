#!/usr/bin/env bash
#
# End-to-end real-AWS validation that `--from-cfn-stack` reads `Fn::GetAtt`
# values back from the deployed resources (go-to-k/cdk-local#1063), which
# `ListStackResources` does not return.
#
# The stack (`cdk deploy`-ed) has an SQS queue, a nested stack with a second
# queue, a Lambda whose env reads `Queue.Arn` / `Queue.QueueName`, and an ECS
# task whose container env reads the same two plus the nested queue's ARN
# (`Fn::GetAtt Inner.Outputs.*`), and whose `Command` carries `Queue.Arn`.
#
# Steps:
#   1. install + build cdk-local, install fixture deps, pull images
#   2. pre-flight: refuse when the stack already exists
#   3. cdk deploy
#   4. read the expected values from the stack outputs
#   5. cdkl invoke --from-cfn-stack --verbose: the Lambda got both GetAtt
#      values, read through Cloud Control and substituted (debug lines), not
#      filled by the deployed-function env fallback
#   6. cdkl run-task --from-cfn-stack through a CDK_DOCKER shim recording each
#      `docker run` argv: the container got all three GetAtt values and the
#      Command element (a queue no env var reads); the nested stack output (secret-capable) is passed
#      value-less (`-e INNER_QUEUE_ARN`), never inline
#   7. cdk destroy, then a gone-probe
#
# Run via `/run-integ local-from-cfn-stack-getatt`. Requires Docker, the
# global `cdk` CLI and AWS credentials that can deploy SQS, Lambda, ECS task
# definitions and nested stacks, plus `cloudformation:DescribeType`,
# `cloudformation:GetResource` and `sqs:GetQueueAttributes` for the read-back.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/stack-name.sh"
STACK="$(integ_stack_name CdkLocalFromCfnGetAtt)"
LAMBDA_IMAGE="public.ecr.aws/lambda/nodejs:22"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-from-cfn-stack-getatt"
CLI="node ${REPO_ROOT}/dist/cli.js"

echo "[verify] region=${REGION} stack=${STACK}"

OUT_FILE=""
ARGV_LOG=""
WE_CREATED_STACK=0
# Every container / network this run's cdkl commands create, by name, as
# recorded by the CDK_DOCKER shim (docker-argv-log.sh): cleanup removes exactly
# these, never another session's `cdkl-*` resources.
CREATED_LOG=""
remove_created_docker() {
  [ -n "${CREATED_LOG}" ] && [ -f "${CREATED_LOG}" ] || return 0
  awk '$1 == "container" { print $2 }' "${CREATED_LOG}" | sort -u \
    | xargs -r docker rm -f >/dev/null 2>&1 || true
  awk '$1 == "network" { print $2 }' "${CREATED_LOG}" | sort -u \
    | xargs -r docker network rm >/dev/null 2>&1 || true
}
cleanup() {
  rc=$?
  # Once: an INT / TERM cleanup's own exit must not re-run it on EXIT.
  trap - EXIT INT TERM
  remove_created_docker
  if [ "${WE_CREATED_STACK}" -eq 1 ]; then
    echo "[verify] cleanup: cdk destroy (exit ${rc})"
    (cd "${TEST_DIR}" && cdk destroy "${STACK}" --force --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  rm -f "${OUT_FILE}" "${ARGV_LOG}" "${CREATED_LOG}"
  exit "${rc}"
}
trap cleanup EXIT INT TERM

fail() {
  echo "[verify] FAIL: $1" >&2
  if [ -n "${OUT_FILE}" ] && [ -f "${OUT_FILE}" ]; then
    echo "----- cdkl output -----" >&2
    cat "${OUT_FILE}" >&2
    echo "-----------------------" >&2
  fi
  exit 1
}

output_of() { # output_of <OutputKey>
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
    --query "Stacks[0].Outputs[?OutputKey==\`$1\`].OutputValue | [0]" --output text
}

echo "[verify] step 1a: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
echo "[verify] step 1b: fixture deps + images"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi
docker version --format '{{.Server.Version}}' >/dev/null
docker pull "${LAMBDA_IMAGE}"
docker pull "${SIDECAR_IMAGE}"
docker pull "${BUSYBOX_IMAGE}"

echo "[verify] step 2: pre-flight — refuse to deploy over an existing stack"
# Free means CloudFormation SAYS so: a credential error must not read as free.
pre_rc=0
pre_out=$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" 2>&1) \
  || pre_rc=$?
if [ "${pre_rc}" -eq 0 ]; then
  echo "[verify] FAIL: ${STACK} already exists — clean up first:"
  echo "          aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}"
  exit 1
fi
if ! printf '%s' "${pre_out}" | grep -q 'does not exist'; then
  echo "[verify] FAIL: could not confirm ${STACK} is free: ${pre_out}"
  exit 1
fi

echo "[verify] step 3: cdk deploy"
# Set before the deploy: pre-flight proved the name free, so a partial deploy
# is ours to destroy.
WE_CREATED_STACK=1
cdk deploy "${STACK}" --require-approval never --no-version-reporting \
  --no-asset-metadata --no-path-metadata --region "${REGION}"

echo "[verify] step 4: expected values from the stack outputs"
QUEUE_ARN=$(output_of QueueArn)
QUEUE_NAME=$(output_of QueueName)
COMMAND_QUEUE_ARN=$(output_of CommandQueueArn)
INNER_QUEUE_ARN=$(output_of InnerQueueArn)
for v in "${QUEUE_ARN}" "${QUEUE_NAME}" "${COMMAND_QUEUE_ARN}" "${INNER_QUEUE_ARN}"; do
  if [ -z "${v}" ] || [ "${v}" = "None" ]; then fail "a stack output is missing"; fi
done
echo "[verify]   queue=${QUEUE_NAME}"

OUT_FILE=$(mktemp)
ARGV_LOG=$(mktemp)
CREATED_LOG=$(mktemp)
export INTEG_CREATED_LOG="${CREATED_LOG}"

echo "[verify] step 5: cdkl invoke — the Lambda env GetAtts are read back"
# A cold docker can accept the RIE port before its HTTP listener is up, and
# the invoke then fails with `TypeError: fetch failed` (the same known flake
# local-invoke-from-cfn-stack retries): retry that one failure, up to 3 times.
for attempt in 1 2 3; do
  rc=0
  CDK_DOCKER="${TEST_DIR}/docker-argv-log.sh" ${CLI} invoke "${STACK}/Fn" --from-cfn-stack --no-pull --verbose \
    >"${OUT_FILE}" 2>&1 || rc=$?
  [ "${rc}" -ne 0 ] && [ "${attempt}" -lt 3 ] && grep -q 'TypeError: fetch failed' "${OUT_FILE}" || break
  # Retry only a failure AFTER a clean read-back: this attempt must already
  # show the Cloud Control read and both substitutions, and no deployed-env
  # fallback, or a retry could overwrite evidence of a read-back failure.
  grep -q 'AWS::SQS::Queue .* through Cloud Control' "${OUT_FILE}" \
    || fail "invoke attempt ${attempt} failed before the queue was read through Cloud Control"
  for key in QUEUE_ARN QUEUE_NAME; do
    grep -q "substituted env var ${key}" "${OUT_FILE}" \
      || fail "invoke attempt ${attempt} failed before ${key} was substituted from the read-back"
    grep -q "filled env var ${key} from deployed function config" "${OUT_FILE}" \
      && fail "invoke attempt ${attempt}: ${key} came from the deployed-function env fallback"
  done
  echo "[verify]   invoke attempt ${attempt}: RIE not ready (fetch failed) after a clean read-back; retrying"
  sleep 2
done
[ "${rc}" -eq 0 ] || fail "invoke exited ${rc}"
grep -qF "\"queueArn\":\"${QUEUE_ARN}\"" "${OUT_FILE}" || fail "QUEUE_ARN is not the deployed queue ARN"
grep -qF "\"queueName\":\"${QUEUE_NAME}\"" "${OUT_FILE}" || fail "QUEUE_NAME is not the deployed queue name"
grep -q '"queueUrlRef":"https://' "${OUT_FILE}" || fail "QUEUE_URL_REF (Ref) did not resolve"
grep -q 'AWS::SQS::Queue .* through Cloud Control' "${OUT_FILE}" \
  || fail "the queue was not read through Cloud Control (no debug line)"
# Substituted from the read-back, NOT filled by the deployed-function env
# fallback (lambda:GetFunctionConfiguration), which logs a different line.
for key in QUEUE_ARN QUEUE_NAME; do
  grep -q "substituted env var ${key}" "${OUT_FILE}" || fail "${key} was not substituted from the read-back"
  grep -q "filled env var ${key} from deployed function config" "${OUT_FILE}" \
    && fail "${key} came from the deployed-function env fallback, not the read-back"
done
grep -q 'could not substitute env var' "${OUT_FILE}" && fail "an env var was dropped"
echo "[verify]   ok"

echo "[verify] step 6: cdkl run-task — container env / Command GetAtts, nested output value-less"
export INTEG_ARGV_LOG="${ARGV_LOG}"
rc=0
CDK_DOCKER="${TEST_DIR}/docker-argv-log.sh" ${CLI} run-task "${STACK}/Task" \
  --from-cfn-stack --no-pull --container-host 127.0.0.1 >"${OUT_FILE}" 2>&1 || rc=$?
[ "${rc}" -eq 0 ] || fail "run-task exited ${rc}"
grep -qE '(Environment|Secret) [^ ]+ dropped' "${OUT_FILE}" && fail "an Environment entry was dropped"
grep -qF "[probe] queue_arn=${QUEUE_ARN}" "${OUT_FILE}" || fail "the container did not get QUEUE_ARN"
grep -qF "[probe] queue_name=${QUEUE_NAME}" "${OUT_FILE}" || fail "the container did not get QUEUE_NAME"
grep -qF "[probe] inner_queue_arn=${INNER_QUEUE_ARN}" "${OUT_FILE}" \
  || fail "the container did not get INNER_QUEUE_ARN (nested stack output)"
grep -qF "[probe] arg=${COMMAND_QUEUE_ARN}" "${OUT_FILE}" || fail "the Command element did not resolve"
grep -qx -- "QUEUE_ARN=${QUEUE_ARN}" "${ARGV_LOG}" || fail "QUEUE_ARN is not passed inline"
grep -qx -- 'INNER_QUEUE_ARN' "${ARGV_LOG}" \
  || fail "INNER_QUEUE_ARN (secret-capable) is not passed value-less (-e INNER_QUEUE_ARN)"
grep -q '^INNER_QUEUE_ARN=' "${ARGV_LOG}" && fail "INNER_QUEUE_ARN is passed inline on the argv"
echo "[verify]   ok"

echo "[verify] step 7: cdk destroy + gone-probe"
cdk destroy "${STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata
WE_CREATED_STACK=0
# Gone means CloudFormation SAYS so: any other failure proves nothing.
probe_rc=0
probe_out=$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" 2>&1) \
  || probe_rc=$?
[ "${probe_rc}" -ne 0 ] || fail "${STACK} still exists after cdk destroy"
printf '%s' "${probe_out}" | grep -q 'does not exist' \
  || fail "could not confirm ${STACK} is gone: ${probe_out}"

echo ""
echo "[verify] All checks passed: Fn::GetAtt values were read back under --from-cfn-stack."
