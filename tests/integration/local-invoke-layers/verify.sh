#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"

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
trap 'rm -f "${CDKL_STDERR}"' EXIT

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE} (one-time, ~600MB)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi


echo "==> [1/3] Invoking EchoHandler (default empty event)"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${CDKL_STDERR}"' EXIT
echo '{"name":"alice","n":7}' > "${EVENT_FILE}"
RESULT_1=$(capture ${CDKL} invoke CdkLocalInvokeLayersFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_1}"

echo "${RESULT_1}" | grep -q '"counterSource":"counters"' || {
  echo "FAIL: expected counterSource=counters (counters layer not mounted), got: ${RESULT_1}"
  exit 1
}
echo "${RESULT_1}" | grep -q '"counter":"count=7"' || {
  echo "FAIL: expected counter=count=7, got: ${RESULT_1}"
  exit 1
}
echo "${RESULT_1}" | grep -q '"linkOutput":"real-via-link"' || {
  echo "FAIL: expected linkOutput=real-via-link (relative layer symlink dangling in /opt, issue #727), got: ${RESULT_1}"
  exit 1
}

echo "${RESULT_1}" | grep -q '"greetingSource":"greetings-b"' || {
  echo "FAIL: expected greetingSource=greetings-b (last-layer-wins), got: ${RESULT_1}"
  exit 1
}
echo "${RESULT_1}" | grep -q '"greeting":"from-layer-B:hello-alice"' || {
  echo "FAIL: expected greeting=from-layer-B:hello-alice, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/3] Invoking with a different event payload"
EVENT2=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${EVENT2}" "${CDKL_STDERR}"' EXIT
echo '{"name":"bob","n":42}' > "${EVENT2}"
RESULT_2=$(capture ${CDKL} invoke CdkLocalInvokeLayersFixture/EchoHandler --event "${EVENT2}" --no-pull)
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -q '"greeting":"from-layer-B:hello-bob"' || {
  echo "FAIL: expected greeting=from-layer-B:hello-bob, got: ${RESULT_2}"
  exit 1
}
echo "${RESULT_2}" | grep -q '"counter":"count=42"' || {
  echo "FAIL: expected counter=count=42, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/3] Verifying cdk-local logs the layer count"
LOG_RC=0
LOG_OUTPUT=$(${CDKL} invoke CdkLocalInvokeLayersFixture/EchoHandler --event "${EVENT_FILE}" --no-pull 2>&1) || LOG_RC=$?
if [ "${LOG_RC}" -ne 0 ]; then
  echo "[verify] cdkl invoke exited ${LOG_RC}; its output is echoed by the assertion below" >&2
fi
echo "${LOG_OUTPUT}" | grep -q 'Mounting 3 Lambda layers at /opt' || {
  echo "FAIL: expected 'Mounting 3 Lambda layers' message in cdk-local output, got:"
  echo "${LOG_OUTPUT}"
  exit 1
}

echo ""
echo "==> All 3 local-invoke-layers tests passed"
