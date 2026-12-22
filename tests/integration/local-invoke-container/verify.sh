#!/usr/bin/env bash

set -euo pipefail

# Source before cd: a relative ${BASH_SOURCE[0]} stops resolving once the cwd changes.
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/image-cleanup.sh"

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
BASE_IMAGE="public.ecr.aws/lambda/nodejs:20"

# Capture exit status so set -e can't skip FAIL branches; a failed invoke prints no stdout. All
# copies must be byte-identical.
CDKL_STDERR="$(mktemp)"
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
# Later EXIT traps replace this one, so each must repeat integ_image_cleanup_run.
trap 'rm -f "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

integ_image_cleanup_init 'cdkl-invoke-*'

echo "==> Pulling ${BASE_IMAGE} (one-time, ~600MB)"
docker pull "${BASE_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

# --no-pull copies the RIE from the local image, so pull it first; a fresh cache home forces a
# real copy.
RIE_SOURCE_IMAGE="public.ecr.aws/lambda/provided:al2023"
echo "==> Pulling ${RIE_SOURCE_IMAGE} (the RIE source for --no-pull)"
docker pull "${RIE_SOURCE_IMAGE}"
RIE_CACHE_HOME=$(mktemp -d)
export XDG_CACHE_HOME="${RIE_CACHE_HOME}"
trap 'rm -f "${CDKL_STDERR}"; rm -rf "${RIE_CACHE_HOME}"; integ_image_cleanup_run' EXIT


echo "==> [1/5] Invoking EchoHandler (container) with default empty event"
RESULT_1=$(capture ${CDKL} invoke CdkLocalInvokeContainerFixture/EchoHandler --no-pull)
echo "    response: ${RESULT_1}"
echo "${RESULT_1}" | grep -q '"greeting":"hello"' || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}
echo "${RESULT_1}" | grep -q '"fromContainer":true' || {
  echo "FAIL: expected fromContainer=true in response, got: ${RESULT_1}"
  exit 1
}
ls "${RIE_CACHE_HOME}"/cdk-local/lambda-rie/*/aws-lambda-rie >/dev/null 2>&1 || {
  echo "FAIL: --no-pull did not copy the RIE out of the local ${RIE_SOURCE_IMAGE} (#867). stderr was:"
  cat "${CDKL_STDERR}"
  exit 1
}

echo "==> [2/5] Invoking EchoHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${CDKL_STDERR}"; rm -rf "${RIE_CACHE_HOME}"; integ_image_cleanup_run' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKL} invoke CdkLocalInvokeContainerFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -q '"key":"value"' || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/5] Invoking EchoHandler with --env-vars override"
ENV_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${CDKL_STDERR}"; rm -rf "${RIE_CACHE_HOME}"; integ_image_cleanup_run' EXIT
echo '{"Parameters":{"GREETING":"overridden"}}' > "${ENV_FILE}"
RESULT_3=$(capture ${CDKL} invoke CdkLocalInvokeContainerFixture/EchoHandler --env-vars "${ENV_FILE}" --no-pull)
echo "    response: ${RESULT_3}"
echo "${RESULT_3}" | grep -q '"greeting":"overridden"' || {
  echo "FAIL: expected greeting=overridden, got: ${RESULT_3}"
  exit 1
}

echo "==> [4/5] Invoking EchoHandler with --no-build (image must already be cached from steps 1-3)"
COMBINED_4=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${COMBINED_4}" "${CDKL_STDERR}"; rm -rf "${RIE_CACHE_HOME}"; integ_image_cleanup_run' EXIT
CDKL_RC_4=0
${CDKL} invoke CdkLocalInvokeContainerFixture/EchoHandler --no-pull --no-build >"${COMBINED_4}" 2>&1 || CDKL_RC_4=$?
if [ "${CDKL_RC_4}" -ne 0 ]; then
  echo "[verify] cdkl invoke exited ${CDKL_RC_4}; combined output follows:" >&2
  cat "${COMBINED_4}" >&2
fi
RESULT_4=$(tail -1 "${COMBINED_4}")
echo "    response: ${RESULT_4}"
echo "${RESULT_4}" | grep -q '"greeting":"hello"' || {
  echo "FAIL: expected greeting=hello (--no-build response), got: ${RESULT_4}"
  cat "${COMBINED_4}"
  exit 1
}
grep -q "Skipping docker build" "${COMBINED_4}" || {
  echo "FAIL: --no-build did not log 'Skipping docker build' marker. Combined output was:"
  cat "${COMBINED_4}"
  exit 1
}
if grep -qE "Could not (mount the Lambda Runtime Interface Emulator|read the ENTRYPOINT)" "${COMBINED_4}"; then
  echo "FAIL: the AWS-base image ran without the mounted RIE (#867). Combined output was:"
  cat "${COMBINED_4}"
  exit 1
fi
if grep -q "Building container image" "${COMBINED_4}"; then
  echo "FAIL: --no-build still logged 'Building container image' (rebuild happened despite --no-build). Combined output was:"
  cat "${COMBINED_4}"
  exit 1
fi

echo "==> [5/5] Invoking NonAwsBaseHandler (non-AWS base image, RIE mounted by cdk-local)"
COMBINED_5=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${COMBINED_4}" "${COMBINED_5}" "${CDKL_STDERR}"; rm -rf "${RIE_CACHE_HOME}"; integ_image_cleanup_run' EXIT
CDKL_RC_5=0
${CDKL} invoke CdkLocalInvokeContainerFixture/NonAwsBaseHandler --event "${EVENT_FILE}" >"${COMBINED_5}" 2>&1 || CDKL_RC_5=$?
RESULT_5=$(tail -1 "${COMBINED_5}")
echo "    response: ${RESULT_5}"
if [ "${CDKL_RC_5}" -ne 0 ]; then
  echo "FAIL: cdkl invoke exited ${CDKL_RC_5} for the non-AWS-base function (#867). Combined output was:"
  cat "${COMBINED_5}"
  exit 1
fi
echo "${RESULT_5}" | grep -q '"fromNonAwsBase": true' || {
  echo "FAIL: the non-AWS-base function did not answer (#867). Combined output was:"
  cat "${COMBINED_5}"
  exit 1
}
echo "${RESULT_5}" | grep -q '"args": \["from-image-cmd"\]' || {
  echo "FAIL: the image CMD did not reach the function. response: ${RESULT_5}"
  exit 1
}
echo "${RESULT_5}" | grep -q '"greeting": "from-non-aws-base"' || {
  echo "FAIL: expected greeting=from-non-aws-base, got: ${RESULT_5}"
  exit 1
}
echo "${RESULT_5}" | grep -q '"key": "value"' || {
  echo "FAIL: expected the --event payload echoed, got: ${RESULT_5}"
  exit 1
}
ls "${RIE_CACHE_HOME}"/cdk-local/lambda-rie/*/aws-lambda-rie >/dev/null 2>&1 || {
  echo "FAIL: the RIE was not extracted into the cache home. Combined output was:"
  cat "${COMBINED_5}"
  exit 1
}

integ_image_cleanup_run

echo ""
echo "==> All 5 local-invoke container-Lambda tests passed"
