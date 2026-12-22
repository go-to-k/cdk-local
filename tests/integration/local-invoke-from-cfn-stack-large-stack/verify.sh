#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/stack-name.sh"
STACK="$(integ_stack_name CdkLocalInvokeFromCfnStackLargeFixture)"
IMAGE="public.ecr.aws/lambda/nodejs:20"
EXPECTED_COUNT=105

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-from-cfn-stack-large-stack"
CLI="node ${REPO_ROOT}/dist/cli.js"

echo "[verify] region=${REGION} stack=${STACK} (CloudFormation-deployed, >100 resources)"

echo "[verify] step 1a: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${IMAGE} (one-time, ~600MB if not cached)"
docker pull "${IMAGE}"

WE_CREATED_STACK=0
cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ] && [ "${WE_CREATED_STACK}" -eq 1 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cdk destroy to clean up"
    (cd "${TEST_DIR}" && cdk destroy "${STACK}" --force --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

echo "[verify] step 2: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${STACK} already exists in CloudFormation — clean up first via:"
  echo "          aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}"
  exit 1
fi

echo "[verify] step 3: cdk deploy (upstream CDK CLI) — 105 SSM params + 1 Lambda"
WE_CREATED_STACK=1
cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}"
echo "[verify] step 3 ok: cdk deploy completed"

# The AWS CLI applies --query per page, so length() is wrong; count the IDs across pages.
RESOURCE_COUNT=$(aws cloudformation list-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'StackResourceSummaries[].LogicalResourceId' \
  --output text | wc -w | tr -d ' ')
echo "[verify] step 3b: deployed resource count = ${RESOURCE_COUNT}"
if [ "${RESOURCE_COUNT}" -le 100 ]; then
  echo "[verify] FAIL: stack has ${RESOURCE_COUNT} resources (<=100); this fixture must exceed the DescribeStackResources cap to be meaningful"
  exit 1
fi

# Retry: cold Docker makes local invoke flaky.
invoke_with_retry() {
  local args=("$@")
  local attempts=3
  local i=1
  local err
  err="$(mktemp)"
  while [ $i -le $attempts ]; do
    if out=$(${CLI} invoke "${args[@]}" 2>"${err}" | tail -1) && \
       echo "${out}" | grep -q '"paramCount":'; then
      rm -f "${err}"
      printf '%s' "${out}"
      return 0
    fi
    if [ $i -lt $attempts ]; then
      echo "[verify]   invoke attempt ${i} failed (last stdout line: ${out}); stderr tail:" >&2
      tail -5 "${err}" >&2
      echo "[verify]   retrying..." >&2
      sleep 2
    fi
    i=$((i+1))
  done
  echo "[verify]   all ${attempts} invoke attempts failed (last stdout line: ${out}); last attempt's stderr below:" >&2
  tail -20 "${err}" >&2
  rm -f "${err}"
  return 1
}

echo "[verify] step 4: cdkl invoke (no --from-cfn-stack) — expect paramCount=0"
RESULT_BASELINE=$(invoke_with_retry "${STACK}/CountParamsHandler" --no-pull)
echo "[verify]   response: ${RESULT_BASELINE}"
echo "${RESULT_BASELINE}" | grep -q '"paramCount":0' || {
  echo "[verify] FAIL: expected paramCount=0 (intrinsic env vars dropped without a state source), got: ${RESULT_BASELINE}"
  exit 1
}

echo "[verify] step 5: cdkl invoke --from-cfn-stack — expect paramCount=${EXPECTED_COUNT}"
RESULT_FROM_CFN=$(invoke_with_retry "${STACK}/CountParamsHandler" --from-cfn-stack --no-pull)
echo "[verify]   response: ${RESULT_FROM_CFN}"
echo "${RESULT_FROM_CFN}" | grep -q "\"paramCount\":${EXPECTED_COUNT}" || {
  echo "[verify] FAIL: expected paramCount=${EXPECTED_COUNT} (all params resolved past the 100-resource cap), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q '"staticValue":"always-the-same"' || {
  echo "[verify] FAIL: STATIC_VALUE regressed under --from-cfn-stack, got: ${RESULT_FROM_CFN}"
  exit 1
}

echo "[verify] step 6: cdk destroy --force"
cdk destroy "${STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata

echo ""
echo "[verify] All checks passed: --from-cfn-stack resolved all ${EXPECTED_COUNT} parameters across the >100-resource pagination boundary."
