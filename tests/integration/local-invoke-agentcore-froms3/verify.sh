#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkLocalInvokeAgentCoreFromS3Fixture"
TARGET="${STACK}/S3Agent"
CODE_BASE_IMAGE="public.ecr.aws/docker/library/python:3.12-slim"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-agentcore-froms3"
CLI="node ${REPO_ROOT}/dist/cli.js"

# Capture exit status so set -e can't skip FAIL branches; a failed invoke prints no stdout. All
# copies must be byte-identical.
CDKL_STDERR="$(mktemp)"
trap 'rm -f "${CDKL_STDERR}"' EXIT
capture() {
  local out rc=0
  out="$("$@" 2>"${CDKL_STDERR}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\n' "${out}" | tail -1
}

echo "[verify] region=${REGION} fromS3 bundle download + from-source build"

echo "[verify] step 1a: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${CODE_BASE_IMAGE} (one-time)"
docker pull --platform linux/arm64 "${CODE_BASE_IMAGE}" >/dev/null

echo "[verify] step 1d: installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
SUFFIX="$(date +%s)-${RANDOM}"
BUCKET="cdkl-integ-froms3-${ACCOUNT_ID}-${REGION}-${SUFFIX}"
KEY="bundles/agent-${SUFFIX}.zip"

WE_CREATED_BUCKET=0
EVENT_FILE=""
cleanup() {
  # rc=$? must stay first, or a later command overwrites the script's exit status.
  rc=$?
  rm -f "${CDKL_STDERR}"
  if [ "${WE_CREATED_BUCKET}" -eq 1 ]; then
    echo "[verify] cleanup: removing s3://${BUCKET}"
    aws s3 rm "s3://${BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1 || true
    aws s3api delete-bucket --bucket "${BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  rm -f "${TEST_DIR}/bundle.zip"
  [ -n "${EVENT_FILE}" ] && rm -f "${EVENT_FILE}"
  exit "${rc}"
}
trap cleanup EXIT INT TERM

echo "[verify] step 2: create bucket s3://${BUCKET}"
WE_CREATED_BUCKET=1
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi

echo "[verify] step 3: zip code-agent/ and upload as the bundle object"
rm -f "${TEST_DIR}/bundle.zip"
(cd "${TEST_DIR}/code-agent" && zip -qr "${TEST_DIR}/bundle.zip" . -x '*.pyc' '__pycache__/*')
aws s3 cp "${TEST_DIR}/bundle.zip" "s3://${BUCKET}/${KEY}" --region "${REGION}" >/dev/null
echo "[verify]   uploaded s3://${BUCKET}/${KEY}"

echo "[verify] step 4: cdkl invoke-agentcore (fromS3 download + build + run)"
RESULT=$(capture ${CLI} invoke-agentcore "${TARGET}" \
  -c "bundleBucket=${BUCKET}" -c "bundleKey=${KEY}")
echo "[verify]   response: ${RESULT}"
echo "${RESULT}" | grep -q '"runtime":"python-froms3"' || {
  echo "[verify] FAIL: expected the fromS3 from-source agent to respond, got: ${RESULT}"
  exit 1
}
echo "${RESULT}" | grep -q '"greeting":"hello-from-s3"' || {
  echo "[verify] FAIL: expected GREETING=hello-from-s3 (env injected), got: ${RESULT}"
  exit 1
}

echo "[verify] step 5: --event payload echoes through the fromS3 agent"
EVENT_FILE="$(mktemp)"
echo '{"prompt":"hello froms3"}' > "${EVENT_FILE}"
RESULT_EVENT=$(capture ${CLI} invoke-agentcore "${TARGET}" \
  -c "bundleBucket=${BUCKET}" -c "bundleKey=${KEY}" --event "${EVENT_FILE}")
echo "[verify]   response: ${RESULT_EVENT}"
echo "${RESULT_EVENT}" | grep -q '"prompt":"hello froms3"' || {
  echo "[verify] FAIL: expected the echoed event from the fromS3 agent, got: ${RESULT_EVENT}"
  exit 1
}

echo ""
echo "[verify] All local-invoke-agentcore-froms3 checks passed"
