#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-start-agentcore"
CLI="node ${REPO_ROOT}/dist/cli.js"
STACK="CdkLocalStartAgentCoreFixture"
TARGET="${STACK}/EchoAgent"
MCP_TARGET="${STACK}/McpAgent"
A2A_TARGET="${STACK}/A2aAgent"
BASE_IMAGE="public.ecr.aws/docker/library/node:20-slim"

JWT_TARGET="${STACK}/JwtAgent"
# Must match JWKS_SIDECAR_PORT / JWT_AUDIENCE in lib/local-start-agentcore-stack.ts.
SIDECAR_PORT=19010
SIDECAR_ISSUER="http://127.0.0.1:${SIDECAR_PORT}"
JWT_AUD="cdkl-agentcore-aud"

CDKL_PID=""
SIDECAR_PID=""
OUT_FILE="$(mktemp)"
AGENT_SRC=""
AGENT_SRC_BACKUP=""
AGENT_DOCKERFILE=""
AGENT_DOCKERFILE_BACKUP=""

stop_server() {
  if [ -n "${CDKL_PID}" ] && kill -0 "${CDKL_PID}" 2>/dev/null; then
    kill -TERM "${CDKL_PID}" 2>/dev/null || true
    for _ in $(seq 1 80); do kill -0 "${CDKL_PID}" 2>/dev/null || break; sleep 0.25; done
    kill -KILL "${CDKL_PID}" 2>/dev/null || true
  fi
  CDKL_PID=""
}

stop_sidecar() {
  if [ -n "${SIDECAR_PID}" ] && kill -0 "${SIDECAR_PID}" 2>/dev/null; then
    kill -TERM "${SIDECAR_PID}" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "${SIDECAR_PID}" 2>/dev/null || break; sleep 0.25; done
    kill -KILL "${SIDECAR_PID}" 2>/dev/null || true
  fi
  SIDECAR_PID=""
}

restore_source() {
  if [ -n "${AGENT_SRC_BACKUP}" ] && [ -f "${AGENT_SRC_BACKUP}" ]; then
    cp "${AGENT_SRC_BACKUP}" "${AGENT_SRC}" 2>/dev/null || true
    rm -f "${AGENT_SRC_BACKUP}"
  fi
  AGENT_SRC_BACKUP=""
  if [ -n "${AGENT_DOCKERFILE_BACKUP}" ] && [ -f "${AGENT_DOCKERFILE_BACKUP}" ]; then
    cp "${AGENT_DOCKERFILE_BACKUP}" "${AGENT_DOCKERFILE}" 2>/dev/null || true
    rm -f "${AGENT_DOCKERFILE_BACKUP}"
  fi
  AGENT_DOCKERFILE_BACKUP=""
}

cleanup() {
  rc=$?
  stop_server
  stop_sidecar
  restore_source
  rm -f "${OUT_FILE}"
  exit "${rc}"
}
trap cleanup EXIT INT TERM

fail() {
  echo "[verify] FAIL: $*" >&2
  echo "----- cdkl output -----" >&2
  cat "${OUT_FILE}" >&2 || true
  exit 1
}

boot_serve() {
  stop_server
  : > "${OUT_FILE}"
  # shellcheck disable=SC2086
  ${CLI} start-agentcore "$@" --host 127.0.0.1 --port 0 > "${OUT_FILE}" 2>&1 &
  CDKL_PID=$!
}

wait_for_ready() {
  local pattern="$1" found=""
  for _ in $(seq 1 480); do
    found="$(grep -Eo "${pattern}" "${OUT_FILE}" | head -1 || true)"
    [ -n "${found}" ] && { echo "${found}"; return 0; }
    kill -0 "${CDKL_PID}" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}

assert_no_orphans() {
  sleep 1
  local orphans
  orphans="$(docker ps -a --filter name=cdkl-agentcore- --format '{{.Names}}' || true)"
  [ -z "${orphans}" ] || fail "leftover agent container(s) after $1: ${orphans}"
}

echo "[verify] step 1: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
[ -d node_modules ] || vp install --prefer-offline

echo "[verify] step 2: Docker available + base image present"
docker version --format '{{.Server.Version}}' >/dev/null
docker pull --platform linux/arm64 "${BASE_IMAGE}" >/dev/null

echo "[verify] step 3: boot \`cdkl start-agentcore ${TARGET}\`"
: > "${OUT_FILE}"
${CLI} start-agentcore "${TARGET}" --host 127.0.0.1 --port 0 --no-verify-auth > "${OUT_FILE}" 2>&1 &
CDKL_PID=$!

WS_URL=""
for _ in $(seq 1 480); do
  line="$(grep -Eo 'Server listening on ws://[^ ]+/ws' "${OUT_FILE}" | head -1 || true)"
  if [ -n "${line}" ]; then WS_URL="${line#Server listening on }"; break; fi
  kill -0 "${CDKL_PID}" 2>/dev/null || fail "start-agentcore exited before it was ready"
  sleep 0.5
done
[ -n "${WS_URL}" ] || fail "start-agentcore did not print its ws:// ready banner in time"
echo "[verify]   ready: ${WS_URL}"

echo "[verify] step 4: header-less WebSocket probe (browser path) round-trips through the bridge"
if ! node ws-probe.mjs "${WS_URL}"; then
  fail "WebSocket probe did not succeed"
fi

echo "[verify] step 5: HTTP contract serve (POST /invocations + GET /ping) on the same warm container (#454)"
HTTP_URL="$(grep -Eo 'HTTP contract served on http://[^ ]+' "${OUT_FILE}" | head -1 | sed 's/HTTP contract served on //')"
[ -n "${HTTP_URL}" ] || fail "start-agentcore did not print its HTTP serve URL"
echo "[verify]   http: ${HTTP_URL}"
R1="$(curl -s -X POST "${HTTP_URL}/invocations" -d '{"hello":"http-1"}')"
echo "${R1}" | grep -q 'http-1' || fail "first /invocations did not echo the body: ${R1}"
echo "${R1}" | grep -q '"sessionId":null' && fail "serve did not inject a session-id: ${R1}"
echo "${R1}" | grep -q '"sessionId":"' || fail "serve did not inject a session-id: ${R1}"
R2="$(curl -s -X POST "${HTTP_URL}/invocations" -d '{"hello":"http-2"}')"
echo "${R2}" | grep -q 'http-2' || fail "second /invocations (warm reuse) did not echo the body: ${R2}"
SSE="$(curl -s -X POST "${HTTP_URL}/invocations" -d '{"stream":true}')"
echo "${SSE}" | grep -q '\[DONE\]' || fail "SSE /invocations did not stream through the serve: ${SSE}"
PING="$(curl -s "${HTTP_URL}/ping")"
echo "${PING}" | grep -q 'Healthy' || fail "/ping did not proxy through the serve: ${PING}"
echo "[verify]   HTTP serve OK: 2x /invocations + SSE + /ping handled by the one warm container"

echo "[verify] step 6: SIGTERM tears the HTTP container down (no orphan)"
stop_server
assert_no_orphans "HTTP serve shutdown"

echo "[verify] step 7: boot \`cdkl start-agentcore ${MCP_TARGET}\` (MCP warm serve, POST /mcp, no /ws)"
boot_serve "${MCP_TARGET}" --no-verify-auth
MCP_URL="$(wait_for_ready 'MCP contract served on http://[^ ]+' || true)"
MCP_URL="${MCP_URL#MCP contract served on }"
[ -n "${MCP_URL}" ] || fail "start-agentcore did not print its MCP contract URL"
echo "[verify]   mcp: ${MCP_URL}"
grep -q 'Server listening on ws://' "${OUT_FILE}" && fail "MCP serve unexpectedly advertised a /ws endpoint"
MCP_JSONRPC='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
M1="$(curl -s -X POST "${MCP_URL}" -H 'content-type: application/json' -d "${MCP_JSONRPC}")"
echo "${M1}" | grep -q 'add_numbers' || fail "first POST /mcp tools/list did not return the tool list: ${M1}"
echo "${M1}" | grep -q '"_warmCount":1' || fail "first POST /mcp did not report warm count 1: ${M1}"
M2="$(curl -s -X POST "${MCP_URL}" -H 'content-type: application/json' -d "${MCP_JSONRPC}")"
echo "${M2}" | grep -q 'add_numbers' || fail "second POST /mcp (warm reuse) did not return the tool list: ${M2}"
echo "${M2}" | grep -q '"_warmCount":2' || fail "second POST /mcp did not hit the SAME warm process (expected warm count 2): ${M2}"
echo "[verify]   MCP serve OK: 2x POST /mcp tools/list, warm count 1 -> 2 on the one warm container"
stop_server
assert_no_orphans "MCP serve shutdown"

echo "[verify] step 8: boot \`cdkl start-agentcore ${A2A_TARGET}\` (A2A warm serve, POST /, no /ws)"
boot_serve "${A2A_TARGET}" --no-verify-auth
A2A_URL="$(wait_for_ready 'A2A contract served on http://[^ ]+' || true)"
A2A_URL="${A2A_URL#A2A contract served on }"
[ -n "${A2A_URL}" ] || fail "start-agentcore did not print its A2A contract URL"
echo "[verify]   a2a: ${A2A_URL}"
grep -q 'Server listening on ws://' "${OUT_FILE}" && fail "A2A serve unexpectedly advertised a /ws endpoint"
A1="$(curl -s -X POST "${A2A_URL}" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"agent/getCard"}')"
echo "${A1}" | grep -q 'fixture-a2a-agent' || fail "first POST / agent/getCard did not return the agent card: ${A1}"
echo "${A1}" | grep -q '"_warmCount":1' || fail "first POST / did not report warm count 1: ${A1}"
A2="$(curl -s -X POST "${A2A_URL}" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":2,"method":"tasks/send","params":{"id":"t1","message":"hi"}}')"
echo "${A2}" | grep -q '"completed"' || fail "second POST / tasks/send (warm reuse) did not complete: ${A2}"
echo "${A2}" | grep -q '"_warmCount":2' || fail "second POST / did not hit the SAME warm process (expected warm count 2): ${A2}"
echo "[verify]   A2A serve OK: getCard + tasks/send, warm count 1 -> 2 on the one warm container"
stop_server
assert_no_orphans "A2A serve shutdown"

echo "[verify] step 9: JWT-protected warm serve — per-request inbound JWT gate (401/403/200) (#454)"
SIDECAR_LOG="$(mktemp)"
node jwks-sidecar.mjs "${SIDECAR_PORT}" > "${SIDECAR_LOG}" 2>&1 &
SIDECAR_PID=$!
for _ in $(seq 1 40); do
  curl -fsS --max-time 2 "${SIDECAR_ISSUER}/.well-known/jwks.json" >/dev/null 2>&1 && break
  kill -0 "${SIDECAR_PID}" 2>/dev/null || { echo "----- sidecar output -----"; cat "${SIDECAR_LOG}"; rm -f "${SIDECAR_LOG}"; fail "JWKS sidecar exited before becoming reachable"; }
  sleep 0.25
done
curl -fsS --max-time 2 "${SIDECAR_ISSUER}/.well-known/jwks.json" >/dev/null 2>&1 \
  || { rm -f "${SIDECAR_LOG}"; fail "JWKS sidecar never reachable at ${SIDECAR_ISSUER}"; }
rm -f "${SIDECAR_LOG}"
echo "[verify]   JWKS sidecar reachable at ${SIDECAR_ISSUER}"

boot_serve "${JWT_TARGET}"
JWT_HTTP_URL="$(wait_for_ready 'HTTP contract served on http://[^ ]+' || true)"
JWT_HTTP_URL="${JWT_HTTP_URL#HTTP contract served on }"
[ -n "${JWT_HTTP_URL}" ] || fail "JWT serve did not print its HTTP contract URL"
echo "[verify]   jwt http: ${JWT_HTTP_URL}"

S401="$(curl -s -o /dev/null -w '%{http_code}' -X POST "${JWT_HTTP_URL}/invocations" -d '{"q":"no-token"}')"
[ "${S401}" = "401" ] || fail "expected 401 for a missing token, got ${S401}"
BAD_JWT="$(node sign-jwt.mjs --iss "${SIDECAR_ISSUER}" --aud wrong-aud --exp-offset 300)"
S403="$(curl -s -o /dev/null -w '%{http_code}' -X POST "${JWT_HTTP_URL}/invocations" \
  -H "authorization: Bearer ${BAD_JWT}" -d '{"q":"bad-aud"}')"
[ "${S403}" = "403" ] || fail "expected 403 for a wrong-audience token, got ${S403}"
GOOD_JWT="$(node sign-jwt.mjs --iss "${SIDECAR_ISSUER}" --aud "${JWT_AUD}" --exp-offset 300)"
GOOD_RESP="$(curl -s -w $'\n%{http_code}' -X POST "${JWT_HTTP_URL}/invocations" \
  -H "authorization: Bearer ${GOOD_JWT}" -d '{"q":"valid"}')"
GOOD_CODE="$(printf '%s' "${GOOD_RESP}" | tail -1)"
GOOD_BODY="$(printf '%s' "${GOOD_RESP}" | sed '$d')"
[ "${GOOD_CODE}" = "200" ] || fail "expected 200 for a valid token, got ${GOOD_CODE}: ${GOOD_BODY}"
printf '%s' "${GOOD_BODY}" | grep -q 'valid' || fail "valid-token /invocations did not echo the body: ${GOOD_BODY}"
PING_CODE="$(curl -s -o /dev/null -w '%{http_code}' "${JWT_HTTP_URL}/ping")"
[ "${PING_CODE}" = "200" ] || fail "GET /ping should be unauthenticated, got ${PING_CODE}"
echo "[verify]   JWT gate OK: 401 (missing) / 403 (wrong aud) / 200 (valid) + unauthenticated /ping"
stop_server
assert_no_orphans "JWT serve shutdown"
stop_sidecar

echo "[verify] step 10: --sigv4 signs each forwarded request (EchoAgent, no authorizer) (#454)"
: > "${OUT_FILE}"
# shellcheck disable=SC2086
AWS_ACCESS_KEY_ID=AKIDINTEGTESTSIGV4 \
AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYINTEGEXAMPLEKEY \
AWS_REGION=us-east-1 \
  ${CLI} start-agentcore "${TARGET}" --host 127.0.0.1 --port 0 --sigv4 --no-verify-auth > "${OUT_FILE}" 2>&1 &
CDKL_PID=$!
SIG_HTTP_URL="$(wait_for_ready 'HTTP contract served on http://[^ ]+' || true)"
SIG_HTTP_URL="${SIG_HTTP_URL#HTTP contract served on }"
[ -n "${SIG_HTTP_URL}" ] || fail "--sigv4 serve did not print its HTTP contract URL"
echo "[verify]   sigv4 http: ${SIG_HTTP_URL}"
SIGR="$(curl -s -X POST "${SIG_HTTP_URL}/invocations" -d '{"q":"sigv4"}')"
echo "${SIGR}" | grep -q 'AWS4-HMAC-SHA256' \
  || fail "--sigv4 did not inject a signed Authorization into the forwarded request: ${SIGR}"
echo "${SIGR}" | grep -q 'bedrock-agentcore' \
  || fail "--sigv4 signature was not scoped to the bedrock-agentcore service: ${SIGR}"
echo "[verify]   --sigv4 OK: forwarded request carried an AWS4-HMAC-SHA256 Authorization (bedrock-agentcore)"
stop_server
assert_no_orphans "sigv4 serve shutdown"

echo "[verify] step 10b: a runtime with no authorizer verifies inbound SigV4 (service bedrock-agentcore)"
: > "${OUT_FILE}"
# shellcheck disable=SC2086
AWS_ACCESS_KEY_ID=AKIDINTEGTESTSIGV4 \
AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYINTEGEXAMPLEKEY \
AWS_REGION=us-east-1 \
  ${CLI} start-agentcore "${TARGET}" --host 127.0.0.1 --port 0 > "${OUT_FILE}" 2>&1 &
CDKL_PID=$!
IAM_HTTP_URL="$(wait_for_ready 'HTTP contract served on http://[^ ]+' || true)"
IAM_HTTP_URL="${IAM_HTTP_URL#HTTP contract served on }"
[ -n "${IAM_HTTP_URL}" ] || fail "the IAM-gated serve did not print its HTTP contract URL"
grep -q 'authenticates every inbound request with IAM' "${OUT_FILE}" \
  || fail "the inbound SigV4 warning was not printed"
UNSIGNED_STATUS="$(curl -s -o /dev/null -w '%{http_code}' -X POST "${IAM_HTTP_URL}/invocations" -d '{"q":"unsigned"}')"
[ "${UNSIGNED_STATUS}" = "403" ] || fail "an unsigned invocation got ${UNSIGNED_STATUS}, not 403"
WRONG_STATUS="$(curl -s -o /dev/null -w '%{http_code}' -X POST "${IAM_HTTP_URL}/invocations" \
  --aws-sigv4 'aws:amz:us-east-1:lambda' --user 'AKIDINTEGTESTSIGV4:wJalrXUtnFEMI/K7MDENG/bPxRfiCYINTEGEXAMPLEKEY' \
  -H 'content-type: application/json' -d '{"q":"wrong-service"}')"
[ "${WRONG_STATUS}" = "403" ] || fail "an invocation signed for lambda got ${WRONG_STATUS}, not 403"
SIGNED_BODY="$(curl -s -X POST "${IAM_HTTP_URL}/invocations" \
  --aws-sigv4 'aws:amz:us-east-1:bedrock-agentcore' --user 'AKIDINTEGTESTSIGV4:wJalrXUtnFEMI/K7MDENG/bPxRfiCYINTEGEXAMPLEKEY' \
  -H 'content-type: application/json' -d '{"q":"signed"}')"
echo "${SIGNED_BODY}" | grep -q 'signed' || fail "a correctly signed invocation was not served: ${SIGNED_BODY}"
echo "[verify]   inbound SigV4 OK: unsigned 403, wrong service 403, signed served"
stop_server
assert_no_orphans "IAM-gated serve shutdown"

echo "[verify] step 11: --watch reloads the warm container in place on a source edit (#454 slice 4b)"
AGENT_SRC="${TEST_DIR}/agent/server.js"
AGENT_SRC_BACKUP="$(mktemp)"
cp "${AGENT_SRC}" "${AGENT_SRC_BACKUP}"

: > "${OUT_FILE}"
${CLI} start-agentcore "${TARGET}" --host 127.0.0.1 --port 0 --watch --no-verify-auth > "${OUT_FILE}" 2>&1 &
CDKL_PID=$!
WATCH_HTTP_URL="$(wait_for_ready 'HTTP contract served on http://[^ ]+' || true)"
WATCH_HTTP_URL="${WATCH_HTTP_URL#HTTP contract served on }"
[ -n "${WATCH_HTTP_URL}" ] || fail "--watch serve did not print its HTTP contract URL"
echo "[verify]   watch http: ${WATCH_HTTP_URL}"
grep -q 'Watching .* for source changes' "${OUT_FILE}" || fail "--watch did not start the file watcher"

R_PRE="$(curl -s -X POST "${WATCH_HTTP_URL}/invocations" -d '{"q":"pre-reload"}')"
echo "${R_PRE}" | grep -q 'WATCH-V2' && fail "watchVersion present before the edit: ${R_PRE}"

node -e "const f='${AGENT_SRC}';const fs=require('fs');let s=fs.readFileSync(f,'utf8');s=s.replace(/greeting: process.env.GREETING \?\? 'unset',/g, \"greeting: process.env.GREETING ?? 'unset', watchVersion: 'WATCH-V2',\");fs.writeFileSync(f,s);"

wait_reload_count() {
  local want="$1"
  for _ in $(seq 1 300); do
    # `grep -c` prints 0 AND exits 1 on no match, so `|| echo 0` would yield "0\n0".
    local n
    n="$(grep -c 'Reload complete.' "${OUT_FILE}" 2>/dev/null)" || n="${n:-0}"
    [ "${n}" -ge "${want}" ] && return 0
    kill -0 "${CDKL_PID}" 2>/dev/null || fail "--watch serve exited during reload"
    sleep 0.5
  done
  return 1
}

wait_reload_count 1 || fail "--watch did not complete the first reload within 150s"
[ "$(grep -c 'verdict=soft-reload' "${OUT_FILE}")" -ge 1 ] \
  || fail "expected verdict=soft-reload for a source-only edit"
R_POST="$(curl -s -X POST "${WATCH_HTTP_URL}/invocations" -d '{"q":"post-reload-1"}')"
echo "${R_POST}" | grep -q 'WATCH-V2' || fail "reloaded serve did not serve the new code: ${R_POST}"
echo "[verify]   reload 1 OK: verdict=soft-reload -> WATCH-V2 served on the SAME serve port"

node -e "const f='${AGENT_SRC}';const fs=require('fs');let s=fs.readFileSync(f,'utf8');s=s.replace(/WATCH-V2/g,'WATCH-V3');fs.writeFileSync(f,s);"
wait_reload_count 2 || fail "--watch did not complete the second reload within 150s"
[ "$(grep -c 'verdict=soft-reload' "${OUT_FILE}")" -ge 2 ] \
  || fail "expected a SECOND verdict=soft-reload (asset hash did not advance)"
R_POST2="$(curl -s -X POST "${WATCH_HTTP_URL}/invocations" -d '{"q":"post-reload-2"}')"
echo "${R_POST2}" | grep -q 'WATCH-V3' || fail "second reload did not serve WATCH-V3: ${R_POST2}"
echo "[verify]   reload 2 OK: hash advanced -> second soft-reload -> WATCH-V3 served"

AGENT_DOCKERFILE="${TEST_DIR}/agent/Dockerfile"
AGENT_DOCKERFILE_BACKUP="$(mktemp)"
cp "${AGENT_DOCKERFILE}" "${AGENT_DOCKERFILE_BACKUP}"
printf '\n# cdkl --watch rebuild marker\n' >> "${AGENT_DOCKERFILE}"
wait_reload_count 3 || fail "--watch did not complete the third (rebuild) reload within 150s"
grep -q 'verdict=rebuild' "${OUT_FILE}" || fail "expected verdict=rebuild for a Dockerfile edit"
grep -q 'rebuilt the agent container; serve re-pointed' "${OUT_FILE}" \
  || fail "rebuild did not re-point the serve to the new container"
R_POST3="$(curl -s -X POST "${WATCH_HTTP_URL}/invocations" -d '{"q":"post-rebuild"}')"
echo "${R_POST3}" | grep -q 'WATCH-V3' \
  || fail "rebuild did not serve the current code on the re-pointed serve: ${R_POST3}"
echo "[verify]   reload 3 OK: verdict=rebuild -> serve re-pointed to a new container -> WATCH-V3 served"

stop_server
restore_source
assert_no_orphans "--watch serve shutdown"

echo "[verify] PASS: start-agentcore served HTTP (POST /invocations + SSE + GET /ping + /ws bridge), MCP (POST /mcp), A2A (POST /), the per-request JWT gate (401/403/200), the inbound SigV4 gate (403/403/200), --sigv4 signing, and --watch reload (soft-reload x2 with hash-advance + rebuild re-point) — each against one warm container — and cleaned up"
