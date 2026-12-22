#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"
PORT=3737

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE} (one-time, ~600MB)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

# Use 127.0.0.1: host.docker.internal does not resolve on plain Linux Docker without `--add-host`.
CONTAINER_HOST="127.0.0.1"

LOG_FILE="$(mktemp)"
SERVER_PID=""

term_server() {
  local pid="$1" label="$2"
  if [[ -n "${pid:-}" ]] && kill -0 "${pid}" 2>/dev/null; then
    echo "==> Sending SIGTERM to ${label} (pid ${pid})"
    kill -TERM "${pid}" 2>/dev/null || true
    for i in $(seq 1 120); do
      kill -0 "${pid}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${pid}" 2>/dev/null; then
      echo "==> ${label} did not exit within 120s; SIGKILL"
      kill -KILL "${pid}" 2>/dev/null || true
    fi
  fi
}

cleanup() {
  term_server "${SERVER_PID:-}" "server"
  ORPHANS=$(docker ps --filter "name=cdkl-" --format "{{.ID}}" 2>/dev/null || true)
  if [[ -n "${ORPHANS}" ]]; then
    echo "==> Cleaning up orphan containers"
    echo "${ORPHANS}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  fi
  rm -f "${LOG_FILE}"
}
trap cleanup EXIT INT TERM

echo "==> Starting cdkl start-api --all-stacks on port ${PORT}"
${CDKL} start-api \
  --all-stacks \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!

echo "==> Waiting for 2 servers (one per stack) to come up"
EXPECTED_SERVERS=2
READY=0
for i in $(seq 1 60); do
  # `grep -c` prints 0 AND exits non-zero on no match, so `|| echo 0` would yield "0\n0".
  count=$(grep -c "Server listening" "${LOG_FILE}" 2>/dev/null) || count=0
  if [[ "${count}" -ge "${EXPECTED_SERVERS}" ]]; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "${READY}" -eq 0 ]]; then
  echo "FAIL: only ${count}/${EXPECTED_SERVERS} servers came up within 30s. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

echo "==> Server log preview:"
head -40 "${LOG_FILE}" | sed 's/^/    /'

PORT_STACK_A=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(PingApi[A-F0-9]{8}\s+\(HTTP API v2\)\)' \
  "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_STACK_B=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(PongApi[A-F0-9]{8}\s+\(HTTP API v2\)\)' \
  "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
if [[ -z "${PORT_STACK_A}" || -z "${PORT_STACK_B}" ]]; then
  echo "FAIL: could not extract per-stack ports."
  echo "  PORT_STACK_A=${PORT_STACK_A}"
  echo "  PORT_STACK_B=${PORT_STACK_B}"
  echo "Log:"
  cat "${LOG_FILE}"
  exit 1
fi
echo "==> Listening: StackA on ${PORT_STACK_A}, StackB on ${PORT_STACK_B}"

curl_assert() {
  local label="$1" url="$2" expect="$3"
  local response=""
  for attempt in 1 2 3 4 5 6 7 8; do
    if response=$(curl -sf "${url}" 2>&1); then
      if echo "${response}" | grep -q "${expect}"; then
        echo "    ok: ${label}"
        return 0
      fi
      echo "FAIL: ${label} response did not contain \"${expect}\". Response: ${response}"
      return 1
    fi
    sleep 1
  done
  echo "FAIL: ${label} curl failed after retries. URL: ${url}, last response: ${response}"
  return 1
}

echo "==> Smoke-testing both stacks via curl"
curl_assert "StackA GET /ping" "http://127.0.0.1:${PORT_STACK_A}/ping" '"stack":"a"'
curl_assert "StackB GET /pong" "http://127.0.0.1:${PORT_STACK_B}/pong" '"stack":"b"'

echo "==> Asserting per-stack isolation (StackA port does NOT serve /pong)"
STATUS=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT_STACK_A}/pong" || true)
if [[ -z "${STATUS}" || "${STATUS}" == "200" ]]; then
  echo "FAIL: StackA port for /pong returned \"${STATUS}\" — expected non-200, non-empty"
  exit 1
fi
echo "    ok: /pong on StackA port returned ${STATUS} (non-200 expected)"

echo "==> All local-start-api-all-stacks tests passed"
