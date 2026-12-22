#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"
PORT=3740
PROXY_PHASE_PORT=3742
SIDECAR_PORT=19001
SIDECAR_ISSUER="http://127.0.0.1:${SIDECAR_PORT}"
# Must match REMOTE_ISSUER in lib/local-start-api-cognito-jwt-stack.ts.
REMOTE_ISSUER_HOST="idp.cdkl-integ.test"
REMOTE_ISSUER="http://${REMOTE_ISSUER_HOST}"

# Clear ambient proxy variables for every CLI and curl child: they would change what is measured.
NO_PROXY_ENV=(env -u HTTP_PROXY -u http_proxy -u HTTPS_PROXY -u https_proxy \
  -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy)
SIDECAR_AUDIENCE="cdkl-integ-g3-aud"
CONTAINER_HOST="127.0.0.1"
BASE_URL="http://${CONTAINER_HOST}:${PORT}"

LOG_FILE="$(mktemp)"
SIDECAR_LOG="$(mktemp)"
PROXY_LOG="$(mktemp)"
PROXY_PORT_FILE="$(mktemp)"
PROXIED_LOG_FILE="$(mktemp)"
SERVER_PID=""
SIDECAR_PID=""
PROXY_PID=""
PROXIED_SERVER_PID=""

stop_pid() {
  local pid="$1" tries="$2"
  [[ -n "${pid:-}" ]] || return 0
  kill -0 "${pid}" 2>/dev/null || return 0
  kill -TERM "${pid}" 2>/dev/null || true
  for _ in $(seq 1 "${tries}"); do
    kill -0 "${pid}" 2>/dev/null || break
    sleep 1
  done
  kill -KILL "${pid}" 2>/dev/null || true
}

cleanup() {
  stop_pid "${PROXIED_SERVER_PID:-}" 60
  stop_pid "${PROXY_PID:-}" 5
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 1
    done
    kill -KILL "${SERVER_PID}" 2>/dev/null || true
  fi
  if [[ -n "${SIDECAR_PID:-}" ]] && kill -0 "${SIDECAR_PID}" 2>/dev/null; then
    kill -TERM "${SIDECAR_PID}" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "${SIDECAR_PID}" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL "${SIDECAR_PID}" 2>/dev/null || true
  fi
  docker ps --filter name=cdkl- -q | xargs -r docker rm -f >/dev/null 2>&1 || true
  if [[ -f "${LOG_FILE}" ]]; then
    echo "==> cdkl log (${LOG_FILE}):"
    cat "${LOG_FILE}" || true
    rm -f "${LOG_FILE}"
  fi
  if [[ -f "${PROXIED_LOG_FILE}" ]]; then
    echo "==> proxied-phase cdkl log (${PROXIED_LOG_FILE}):"
    cat "${PROXIED_LOG_FILE}" || true
  fi
  rm -f "${SIDECAR_LOG}" "${PROXY_LOG}" "${PROXY_PORT_FILE}" "${PROXIED_LOG_FILE}"
}
trap cleanup EXIT INT TERM

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE} (one-time)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Starting JWKS sidecar on ${SIDECAR_ISSUER}"
node jwks-sidecar.mjs "${SIDECAR_PORT}" >"${SIDECAR_LOG}" 2>&1 &
SIDECAR_PID=$!
for _ in $(seq 1 30); do
  if "${NO_PROXY_ENV[@]}" curl -fsS --max-time 2 "${SIDECAR_ISSUER}/.well-known/jwks.json" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${SIDECAR_PID}" 2>/dev/null; then
    echo "FAIL: JWKS sidecar exited before becoming reachable"
    cat "${SIDECAR_LOG}"
    exit 1
  fi
  sleep 0.5
done
if ! "${NO_PROXY_ENV[@]}" curl -fsS --max-time 2 "${SIDECAR_ISSUER}/.well-known/jwks.json" >/dev/null 2>&1; then
  echo "FAIL: JWKS sidecar never became reachable at ${SIDECAR_ISSUER}"
  cat "${SIDECAR_LOG}"
  exit 1
fi
echo "    [sidecar JWKS reachable] OK"

echo "==> Booting cdkl start-api on ${BASE_URL}"
"${NO_PROXY_ENV[@]}" ${CDKL} start-api \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 90); do
  if grep -q "Server listening on http://${CONTAINER_HOST}:${PORT}" "${LOG_FILE}" 2>/dev/null; then
    break
  fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "FAIL: cdkl exited before reaching the listening banner"
    cat "${LOG_FILE}"
    exit 1
  fi
  sleep 1
done
if ! grep -q "Server listening" "${LOG_FILE}"; then
  echo "FAIL: cdkl did not produce listening banner within 90s"
  cat "${LOG_FILE}"
  exit 1
fi

echo ""
echo "==> Phase 1: valid JWT -> 200"
VALID_JWT=$(node sign-jwt.mjs --iss "${SIDECAR_ISSUER}" --aud "${SIDECAR_AUDIENCE}" --exp-offset 300)

RESP_FILE="$(mktemp)"
READY=0
LAST_STATUS=""
LAST_BODY=""
for _ in $(seq 1 30); do
  STATUS=$("${NO_PROXY_ENV[@]}" curl -sS --max-time 30 -o "${RESP_FILE}" -w '%{http_code}' \
    -H "Authorization: Bearer ${VALID_JWT}" \
    "${BASE_URL}/protected")
  LAST_STATUS="${STATUS}"
  LAST_BODY=$(cat "${RESP_FILE}")
  if [[ "${STATUS}" == "200" ]]; then
    READY=1
    break
  fi
  if [[ "${STATUS}" == "401" ]]; then
    break
  fi
  sleep 1
done
rm -f "${RESP_FILE}"
if [[ "${READY}" -ne 1 ]]; then
  echo "FAIL: expected 200 on valid JWT; got status=${LAST_STATUS}"
  echo "----- response body -----"; echo "${LAST_BODY}"; echo "-------------------------"
  echo "----- cdkl log -----"; cat "${LOG_FILE}"; echo "--------------------"
  exit 1
fi
echo "    status=${LAST_STATUS}"
echo "    body=${LAST_BODY}"
if ! echo "${LAST_BODY}" | grep -q '"protected":true'; then
  echo "FAIL: protected Lambda's body marker ('protected:true') missing"
  exit 1
fi
echo "    [200 + protected Lambda body] OK"

echo ""
echo "==> Phase 2: expired JWT -> 401"
EXPIRED_JWT=$(node sign-jwt.mjs --iss "${SIDECAR_ISSUER}" --aud "${SIDECAR_AUDIENCE}" --exp-offset -60)

RESP_FILE="$(mktemp)"
STATUS=$("${NO_PROXY_ENV[@]}" curl -sS --max-time 30 -o "${RESP_FILE}" -w '%{http_code}' \
  -H "Authorization: Bearer ${EXPIRED_JWT}" \
  "${BASE_URL}/protected")
BODY=$(cat "${RESP_FILE}")
rm -f "${RESP_FILE}"
echo "    status=${STATUS}"
echo "    body=${BODY}"
if [[ "${STATUS}" != "401" ]]; then
  echo "FAIL: expected 401 on expired JWT; got ${STATUS}"
  echo "----- cdkl log -----"; cat "${LOG_FILE}"; echo "--------------------"
  exit 1
fi
echo "    [401 on expired JWT] OK"

# Set only HTTP_PROXY: it does not apply to https targets, so AWS calls stay direct.
echo ""
echo "==> Phase 3a: HTTP_PROXY routes the REMOTE issuer's JWKS read through the proxy"
node forward-proxy.mjs "${PROXY_LOG}" \
  "${REMOTE_ISSUER_HOST}=127.0.0.1:${SIDECAR_PORT}" > "${PROXY_PORT_FILE}" &
PROXY_PID=$!
for _ in $(seq 1 50); do
  [[ -s "${PROXY_PORT_FILE}" ]] && break
  if ! kill -0 "${PROXY_PID}" 2>/dev/null; then
    echo "FAIL: forward proxy exited before reporting a port"
    exit 1
  fi
  sleep 0.2
done
PROXY_PORT="$(cat "${PROXY_PORT_FILE}")"
if [[ -z "${PROXY_PORT}" ]]; then
  echo "FAIL: forward proxy did not report a port"
  exit 1
fi
echo "    forward proxy on http://127.0.0.1:${PROXY_PORT}"

PROXIED_BASE_URL="http://${CONTAINER_HOST}:${PROXY_PHASE_PORT}"
"${NO_PROXY_ENV[@]}" env HTTP_PROXY="http://127.0.0.1:${PROXY_PORT}" \
  ${CDKL} start-api \
  --port "${PROXY_PHASE_PORT}" \
  --container-host "${CONTAINER_HOST}" \
  >"${PROXIED_LOG_FILE}" 2>&1 &
PROXIED_SERVER_PID=$!

for _ in $(seq 1 90); do
  if grep -q "Server listening on http://${CONTAINER_HOST}:${PROXY_PHASE_PORT}" "${PROXIED_LOG_FILE}" 2>/dev/null; then
    break
  fi
  if ! kill -0 "${PROXIED_SERVER_PID}" 2>/dev/null; then
    echo "FAIL: proxied cdkl exited before reaching the listening banner"
    cat "${PROXIED_LOG_FILE}"
    exit 1
  fi
  sleep 1
done
if ! grep -q "Server listening" "${PROXIED_LOG_FILE}"; then
  echo "FAIL: proxied cdkl did not produce listening banner within 90s"
  cat "${PROXIED_LOG_FILE}"
  exit 1
fi

PROXIED_VALID_JWT=$(node sign-jwt.mjs --iss "${REMOTE_ISSUER}" --aud "${SIDECAR_AUDIENCE}" --exp-offset 300)
RESP_FILE="$(mktemp)"
READY=0
LAST_STATUS=""
LAST_BODY=""
for _ in $(seq 1 30); do
  STATUS=$("${NO_PROXY_ENV[@]}" curl -sS --max-time 30 -o "${RESP_FILE}" -w '%{http_code}' \
    -H "Authorization: Bearer ${PROXIED_VALID_JWT}" \
    "${PROXIED_BASE_URL}/protected-remote")
  LAST_STATUS="${STATUS}"
  LAST_BODY=$(cat "${RESP_FILE}")
  # Gate readiness on the proxy log too: the unreachable-JWKS pass-through mode also answers 200.
  if [[ "${STATUS}" == "200" ]] && grep -q "^GET ${REMOTE_ISSUER}/" "${PROXY_LOG}"; then
    READY=1
    break
  fi
  if [[ "${STATUS}" == "401" ]]; then
    break
  fi
  sleep 1
done
rm -f "${RESP_FILE}"
if [[ "${READY}" -ne 1 ]]; then
  echo "FAIL: expected 200 on a valid JWT for the REMOTE issuer with HTTP_PROXY set; got status=${LAST_STATUS}"
  echo "----- response body -----"; echo "${LAST_BODY}"; echo "-------------------------"
  echo "----- proxy log -----"; cat "${PROXY_LOG}"; echo "---------------------"
  exit 1
fi

if ! grep -q "^GET ${REMOTE_ISSUER}/.well-known/jwks.json\$" "${PROXY_LOG}"; then
  echo "FAIL: expected a proxied 'GET ${REMOTE_ISSUER}/.well-known/jwks.json'; proxy log:"
  cat "${PROXY_LOG}"
  echo "----- proxied cdkl log -----"; cat "${PROXIED_LOG_FILE}"; echo "----------------------------"
  exit 1
fi
echo "    [remote-issuer JWKS read recorded by the forward proxy] OK"

PROXIED_EXPIRED_JWT=$(node sign-jwt.mjs --iss "${REMOTE_ISSUER}" --aud "${SIDECAR_AUDIENCE}" --exp-offset -60)
STATUS=$("${NO_PROXY_ENV[@]}" curl -sS --max-time 30 -o /dev/null -w '%{http_code}' \
  -H "Authorization: Bearer ${PROXIED_EXPIRED_JWT}" \
  "${PROXIED_BASE_URL}/protected-remote")
if [[ "${STATUS}" != "401" ]]; then
  echo "FAIL: expected 401 on an expired JWT through the proxy; got ${STATUS}"
  echo "  (a 200 here means the JWKS never arrived and the verifier fell back"
  echo "   to pass-through, which would make the 200 above meaningless)"
  echo "----- proxied cdkl log -----"; cat "${PROXIED_LOG_FILE}"; echo "----------------------------"
  exit 1
fi
echo "    [401 on expired JWT through the proxy -- real verification] OK"

echo ""
echo "==> Phase 3b: the loopback issuer stays OFF the proxy in the same process"
LOOPBACK_VALID_JWT=$(node sign-jwt.mjs --iss "${SIDECAR_ISSUER}" --aud "${SIDECAR_AUDIENCE}" --exp-offset 300)
RESP_FILE="$(mktemp)"
STATUS=$("${NO_PROXY_ENV[@]}" curl -sS --max-time 30 -o "${RESP_FILE}" -w '%{http_code}' \
  -H "Authorization: Bearer ${LOOPBACK_VALID_JWT}" \
  "${PROXIED_BASE_URL}/protected")
BODY=$(cat "${RESP_FILE}")
rm -f "${RESP_FILE}"
if [[ "${STATUS}" != "200" ]]; then
  echo "FAIL: expected 200 on the LOOPBACK-issuer route with HTTP_PROXY set; got ${STATUS}"
  echo "  (in the REAL topology a forward proxy has no route back to the"
  echo "   caller's own machine, so a proxied loopback JWKS read fails -- and"
  echo "   a failed read does not deny, it degrades the verifier to accept"
  echo "   every token. This fixture's proxy IS on loopback and would forward"
  echo "   the read successfully, so the grep below is what discriminates;"
  echo "   this 200 only checks the route did not break.)"
  echo "----- response body -----"; echo "${BODY}"; echo "-------------------------"
  echo "----- proxy log -----"; cat "${PROXY_LOG}"; echo "---------------------"
  exit 1
fi
if grep -q "127\.0\.0\.1:${SIDECAR_PORT}" "${PROXY_LOG}"; then
  echo "FAIL: the loopback JWKS read was sent to the proxy; proxy log:"
  cat "${PROXY_LOG}"
  exit 1
fi
echo "    [loopback JWKS read never reached the proxy, route still 200] OK"

LOOPBACK_EXPIRED_JWT=$(node sign-jwt.mjs --iss "${SIDECAR_ISSUER}" --aud "${SIDECAR_AUDIENCE}" --exp-offset -60)
STATUS=$("${NO_PROXY_ENV[@]}" curl -sS --max-time 30 -o /dev/null -w '%{http_code}' \
  -H "Authorization: Bearer ${LOOPBACK_EXPIRED_JWT}" \
  "${PROXIED_BASE_URL}/protected")
if [[ "${STATUS}" != "401" ]]; then
  echo "FAIL: expected 401 on an expired JWT for the loopback issuer; got ${STATUS}"
  echo "----- proxied cdkl log -----"; cat "${PROXIED_LOG_FILE}"; echo "----------------------------"
  exit 1
fi
echo "    [401 on expired JWT, loopback issuer -- real verification] OK"

echo ""
echo "==> local-start-api-cognito-jwt integ PASSED"
echo "    (valid JWT -> 200; expired JWT -> 401; under HTTP_PROXY the REMOTE"
echo "     issuer's JWKS read is recorded by the forward proxy and the LOOPBACK"
echo "     one is not, both still verifying for real)"
