#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/stack-name.sh"
STACK="$(integ_stack_name CdkLocalStartApiFromCfnStackFixture)"
IMAGE="public.ecr.aws/lambda/nodejs:20"
CONTAINER_HOST="127.0.0.1"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-start-api-from-cfn-stack"
CLI="node ${REPO_ROOT}/dist/cli.js"
# Keep in sync with the stack's secret password.
DYNREF_SECRET_PASSWORD="dynref-api-pw-3b81d0"
# Keep in sync with the stack's NoEcho parameter default.
NOECHO_PW_VALUE="noecho-api-pw-8e40c2"
SECRET_ARN=""

echo "[verify] region=${REGION} stack=${STACK} (CloudFormation-deployed)"

echo "[verify] step 1a: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${IMAGE} (one-time, ~600MB if not cached)"
docker pull "${IMAGE}"

LOG_FILE="$(mktemp)"
SERVER_PID=""

stop_server() {
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${SERVER_PID}" 2>/dev/null; then
      kill -KILL "${SERVER_PID}" 2>/dev/null || true
    fi
  fi
  SERVER_PID=""
}

# Destroy only a stack this run created, never a pre-existing same-named one.
WE_CREATED_STACK=0
cleanup() {
  rc=$?
  stop_server
  ORPHANS=$(docker ps --filter "name=cdkl-" --format "{{.ID}}" 2>/dev/null || true)
  if [[ -n "${ORPHANS}" ]]; then
    echo "[verify] cleaning up orphan containers"
    echo "${ORPHANS}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  fi
  if [ "${rc}" -ne 0 ] && [ "${WE_CREATED_STACK}" -eq 1 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cdk destroy to clean up"
    (cd "${TEST_DIR}" && cdk destroy "${STACK}" --force --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  # A stack-deleted secret may linger in its recovery window, so force-purge it.
  if [ -n "${SECRET_ARN}" ]; then
    aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  fi
  rm -f "${LOG_FILE}"
  exit "${rc}"
}
trap cleanup EXIT INT TERM

echo "[verify] step 2: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${STACK} already exists in CloudFormation — clean up first via:"
  echo "          aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}"
  exit 1
fi

echo "[verify] step 3: cdk deploy (upstream CDK CLI)"
# Set the sentinel before `cdk deploy` so a partial deploy is still destroyed.
WE_CREATED_STACK=1
cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}"
echo "[verify] step 3 ok: cdk deploy completed"
# Record the secret ARN at once so any later failure can still purge it.
SECRET_ARN=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::SecretsManager::Secret`].PhysicalResourceId | [0]' \
  --output text)
if [ -z "${SECRET_ARN}" ] || [ "${SECRET_ARN}" = "None" ]; then
  SECRET_ARN=""
  echo "[verify] FAIL: could not read the deployed secret ARN from CloudFormation"
  exit 1
fi

echo "[verify] step 4: read the deployed table name + sibling ARN from AWS"
DEPLOYED_TABLE=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::DynamoDB::Table`].PhysicalResourceId | [0]' \
  --output text)
echo "[verify]   deployed table: ${DEPLOYED_TABLE}"
if [ -z "${DEPLOYED_TABLE}" ] || [ "${DEPLOYED_TABLE}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed table name from CloudFormation"
  exit 1
fi
SIBLING_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query "StackResources[?ResourceType=='AWS::Lambda::Function' && contains(LogicalResourceId, 'SiblingHandler')].PhysicalResourceId | [0]" \
  --output text)
if [ -z "${SIBLING_NAME}" ] || [ "${SIBLING_NAME}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed sibling function name from CloudFormation"
  exit 1
fi
DEPLOYED_SIBLING_ARN=$(aws lambda get-function \
  --function-name "${SIBLING_NAME}" \
  --region "${REGION}" \
  --query 'Configuration.FunctionArn' \
  --output text)
echo "[verify]   deployed sibling ARN: ${DEPLOYED_SIBLING_ARN}"
if [ -z "${DEPLOYED_SIBLING_ARN}" ] || [ "${DEPLOYED_SIBLING_ARN}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed sibling ARN from Lambda"
  exit 1
fi

start_server_and_get_port() {
  : >"${LOG_FILE}"
  # shellcheck disable=SC2086
  ${CLI} start-api \
    --container-host "${CONTAINER_HOST}" \
    --no-pull \
    "$@" \
    >"${LOG_FILE}" 2>&1 &
  SERVER_PID=$!

  local ready=0
  for _ in $(seq 1 60); do
    if grep -q "Server listening" "${LOG_FILE}" 2>/dev/null; then
      ready=1
      break
    fi
    kill -0 "${SERVER_PID}" 2>/dev/null || break
    sleep 0.5
  done
  if [[ "${ready}" -eq 0 ]]; then
    echo "[verify] FAIL: start-api server did not come up. Log:" >&2
    cat "${LOG_FILE}" >&2
    return 1
  fi
  grep -E 'Server listening on http://' "${LOG_FILE}" \
    | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1
}

curl_echo() {
  local port="$1"
  local response=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if response=$(curl -sf "http://127.0.0.1:${port}/" 2>&1); then
      if echo "${response}" | grep -q '"tableName":'; then
        printf '%s' "${response}"
        return 0
      fi
    fi
    sleep 1
  done
  echo "[verify] FAIL: no JSON echo from start-api server on port ${port}. Last: ${response}" >&2
  cat "${LOG_FILE}" >&2
  return 1
}

echo "[verify] step 5: baseline start-api (no --from-cfn-stack) — expect both intrinsics dropped"
PORT_BASELINE=$(start_server_and_get_port)
echo "[verify]   server on port ${PORT_BASELINE}"
RESULT_BASELINE=$(curl_echo "${PORT_BASELINE}")
echo "[verify]   response: ${RESULT_BASELINE}"
stop_server
echo "${RESULT_BASELINE}" | grep -q '"tableName":"unset"' || {
  echo "[verify] FAIL: expected TABLE_NAME=unset in baseline, got: ${RESULT_BASELINE}"; exit 1;
}
echo "${RESULT_BASELINE}" | grep -q '"siblingArn":"unset"' || {
  echo "[verify] FAIL: expected SIBLING_ARN=unset in baseline, got: ${RESULT_BASELINE}"; exit 1;
}
echo "${RESULT_BASELINE}" | grep -q '"staticValue":"always-the-same"' || {
  echo "[verify] FAIL: expected STATIC_VALUE=always-the-same in baseline, got: ${RESULT_BASELINE}"; exit 1;
}
echo "${RESULT_BASELINE}" | grep -q '"dynrefSecret":"unset"' || {
  echo "[verify] FAIL: expected DYNREF_SECRET (Fn::Join over a Ref) dropped in baseline, got: ${RESULT_BASELINE}"; exit 1;
}

echo "[verify] step 6: cdkl start-api --from-cfn-stack — expect deployed values"
PORT_FROM_CFN=$(start_server_and_get_port --from-cfn-stack --verbose)
echo "[verify]   server on port ${PORT_FROM_CFN}"
RESULT_FROM_CFN=$(curl_echo "${PORT_FROM_CFN}")
echo "[verify]   response: ${RESULT_FROM_CFN}"
SERVER_LOG="$(cat "${LOG_FILE}")"
stop_server
echo "${RESULT_FROM_CFN}" | grep -q "\"dynrefSecret\":\"${DYNREF_SECRET_PASSWORD}\"" || {
  echo "[verify] FAIL: expected DYNREF_SECRET resolved to the secret's password (issue #784), got: ${RESULT_FROM_CFN}"; exit 1;
}
echo "${SERVER_LOG}" | grep -q 'Resolved secretsmanager dynamic reference' || {
  echo "[verify] FAIL: expected the debug line recording the secretsmanager resolution (positive control)"; exit 1;
}
# Positive control: without this debug line, the argv negative check below proves nothing.
DOCKER_RUN_LINE=$(echo "${SERVER_LOG}" | grep -E '(^| )run .* -e ' | grep -- '-e DYNREF_SECRET' | head -1)
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e DYNREF_SECRET( |$)' || {
  echo "[verify] FAIL: no 'docker run' debug line with a value-less '-e DYNREF_SECRET' in the --verbose log (issue #784)"
  echo "${SERVER_LOG}" | tail -20
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"noechoPw\":\"${NOECHO_PW_VALUE}\"" || {
  echo "[verify] FAIL: expected NOECHO_PW filled from the deployed env, got: ${RESULT_FROM_CFN}"; exit 1;
}
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e NOECHO_PW( |$)' || {
  echo "[verify] FAIL: the NoEcho-backed fill NOECHO_PW is not value-less on the docker run argv: ${DOCKER_RUN_LINE}"; exit 1;
}
if echo "${SERVER_LOG}" | grep -qE "NOECHO_PW=|${NOECHO_PW_VALUE}"; then
  echo "[verify] FAIL: the NoEcho-backed fill appears in cdkl's own --verbose output (issue #784)"; exit 1;
fi
# The debug line masks every -e value, so an inline value reads `SIBLING_ARN=***`, possibly
# shell-quoted.
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e "?SIBLING_ARN=\*\*\*"?( |$)' || {
  echo "[verify] FAIL: expected the GetAtt fill inline as -e SIBLING_ARN=<value> (masked on the debug line as ***; the value itself is asserted on the function response): ${DOCKER_RUN_LINE}"
  exit 1
}
if echo "${SERVER_LOG}" | grep -q "${DYNREF_SECRET_PASSWORD}"; then
  echo "[verify] FAIL: the resolved secret appears in cdkl's own --verbose output (issue #784):"
  echo "${SERVER_LOG}" | grep "${DYNREF_SECRET_PASSWORD}" | head -5
  exit 1
fi
echo "${RESULT_FROM_CFN}" | grep -q "\"tableName\":\"${DEPLOYED_TABLE}\"" || {
  echo "[verify] FAIL: expected TABLE_NAME=${DEPLOYED_TABLE}, got: ${RESULT_FROM_CFN}"; exit 1;
}
echo "${RESULT_FROM_CFN}" | grep -q "\"siblingArn\":\"${DEPLOYED_SIBLING_ARN}\"" || {
  echo "[verify] FAIL: expected SIBLING_ARN=${DEPLOYED_SIBLING_ARN} (deployed-env GetAtt fallback), got: ${RESULT_FROM_CFN}"; exit 1;
}
echo "${RESULT_FROM_CFN}" | grep -q '"staticValue":"always-the-same"' || {
  echo "[verify] FAIL: STATIC_VALUE regressed under --from-cfn-stack, got: ${RESULT_FROM_CFN}"; exit 1;
}

echo "[verify] step 7: cdk destroy --force"
cdk destroy "${STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata
aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true

echo ""
echo "[verify] All checks passed:"
echo "[verify]   - existing behavior intact: TABLE_NAME (Ref) substituted, STATIC_VALUE (literal) passed through, baseline drops both intrinsics."
echo "[verify]   - new behavior: SIBLING_ARN (Fn::GetAtt .Arn) recovered from the deployed function's resolved env via start-api."
echo "[verify]   - issue #784: DYNREF_SECRET ({{resolve:secretsmanager:...}}) resolved before boot under --from-cfn-stack; the plaintext is in no log line."
