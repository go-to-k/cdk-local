#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-start-web-function"
CLI="node ${REPO_ROOT}/dist/cli.js"
STACK="CdkLocalStartWebFunctionFixture"
BASE_IMAGE="public.ecr.aws/lambda/nodejs:24"
PORT=18460

case "$(uname -m)" in
  arm64 | aarch64) PLATFORM="linux/arm64"; PLATFORM_ARGS=() ;;
  *) PLATFORM="linux/amd64"; PLATFORM_ARGS=(--platform linux/amd64) ;;
esac

CDKL_PID=""
OUT_FILE="$(mktemp)"

stop_server() {
  if [ -n "${CDKL_PID}" ] && kill -0 "${CDKL_PID}" 2>/dev/null; then
    kill -TERM "${CDKL_PID}" 2>/dev/null || true
    for _ in $(seq 1 80); do kill -0 "${CDKL_PID}" 2>/dev/null || break; sleep 0.25; done
    kill -KILL "${CDKL_PID}" 2>/dev/null || true
  fi
  CDKL_PID=""
}

cleanup() {
  rc=$?
  stop_server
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
  ${CLI} start-web-function "$@" ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} > "${OUT_FILE}" 2>&1 &
  CDKL_PID=$!
  for _ in $(seq 1 480); do
    grep -q 'Server listening on http://' "${OUT_FILE}" && return 0
    kill -0 "${CDKL_PID}" 2>/dev/null || fail "start-web-function exited before it was ready"
    sleep 0.5
  done
  fail "start-web-function did not print its ready banner in time"
}

assert_no_orphans() {
  sleep 1
  local orphans
  orphans="$(docker ps -a --filter name=cdkl-webfn- --format '{{.Names}}' || true)"
  [ -z "${orphans}" ] || fail "leftover web function container(s) after $1: ${orphans}"
}

echo "[verify] step 1: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
[ -d node_modules ] || vp install --prefer-offline

echo "[verify] step 2: Docker available + base image present (${PLATFORM})"
docker version --format '{{.Server.Version}}' >/dev/null
docker pull --platform "${PLATFORM}" "${BASE_IMAGE}" >/dev/null
assert_no_orphans "pre-flight"

echo "[verify] step 3: endpoint target serves the higher-weight revision (RevV2)"
boot_serve "${STACK}/Endpoint" --port "${PORT}" --no-pull
URL="http://127.0.0.1:${PORT}"
grep -q "Server listening on ${URL}" "${OUT_FILE}" || fail "ready banner does not name ${URL}"
BODY="$(curl -s -X POST "${URL}/hello/world?q=1")"
echo "${BODY}" | grep -q '"method":"POST"' || fail "method not echoed: ${BODY}"
echo "${BODY}" | grep -q '"path":"/hello/world?q=1"' || fail "path not echoed: ${BODY}"
echo "${BODY}" | grep -q '"revision":"v2"' || fail "higher-weight revision RevV2 not served: ${BODY}"
echo "${BODY}" | grep -q '"greeting":"hello-from-v2"' || fail "ServiceConfig env not injected: ${BODY}"
echo "${BODY}" | grep -q '"entry":"index"' || fail "default entry index.js not started: ${BODY}"
echo "${BODY}" | grep -q '"functionName":"cdkl-integ-web-fn"' || fail "function name not set: ${BODY}"
[ "$(grep -c 'weighted routing is not emulated' "${OUT_FILE}")" -eq 1 ] \
  || fail "the weighted-split warning was not printed exactly once"
grep -q 'every request goes to revision RevV2' "${OUT_FILE}" \
  || fail "the weighted-split warning does not name the served revision"
echo "[verify]   RevV2 served: ${BODY}"

echo "[verify] step 4: ten concurrent slow requests are all answered, overlapped"
CONC_DIR="$(mktemp -d)"
START_MS="$(node -e 'console.log(Date.now())')"
CURL_PIDS=()
for i in $(seq 1 10); do
  curl -s "${URL}/slow" > "${CONC_DIR}/${i}.json" &
  CURL_PIDS+=("$!")
done
# Wait on the curl PIDs only: a bare `wait` also waits on the backgrounded serve.
wait "${CURL_PIDS[@]}"
END_MS="$(node -e 'console.log(Date.now())')"
OK_COUNT="$(grep -l '"path":"/slow"' "${CONC_DIR}"/*.json | wc -l | tr -d ' ')"
rm -rf "${CONC_DIR}"
[ "${OK_COUNT}" -eq 10 ] || fail "only ${OK_COUNT}/10 concurrent requests succeeded"
ELAPSED=$((END_MS - START_MS))
# Served one at a time, ten 500 ms requests take at least 5000 ms.
[ "${ELAPSED}" -lt 4000 ] || fail "10 concurrent /slow requests took ${ELAPSED}ms (not overlapped)"
echo "[verify]   10/10 answered in ${ELAPSED}ms"

echo "[verify] step 5: SIGTERM removes the container"
stop_server
assert_no_orphans "the endpoint serve"

echo "[verify] step 6: --revision RevV1 overrides the endpoint weights"
boot_serve "${STACK}/Endpoint" --revision RevV1 --port "$((PORT + 1))" --no-pull
BODY="$(curl -s "http://127.0.0.1:$((PORT + 1))/")"
echo "${BODY}" | grep -q '"revision":"v1"' || fail "--revision RevV1 not served: ${BODY}"
echo "${BODY}" | grep -q '"greeting":"hello-from-v1"' || fail "RevV1 env not injected: ${BODY}"
stop_server
assert_no_orphans "the --revision serve"

echo "[verify] step 7: AWS_LAMBDA_NODEJS_ENTRYPOINT=alt.js starts alt.js"
boot_serve "${STACK}/WebFn" --revision RevAlt --port "$((PORT + 2))" --no-pull
BODY="$(curl -s "http://127.0.0.1:$((PORT + 2))/")"
echo "${BODY}" | grep -q '"entry":"alt"' || fail "the entrypoint env did not start alt.js: ${BODY}"
echo "${BODY}" | grep -q '"revision":"alt"' || fail "RevAlt not served: ${BODY}"
stop_server
assert_no_orphans "the entrypoint serve"

echo "[verify] step 8: a server that exits while serving ends the command non-zero"
boot_serve "${STACK}/Endpoint" --revision RevV1 --port "$((PORT + 3))" --no-pull
curl -s "http://127.0.0.1:$((PORT + 3))/crash" >/dev/null || true
for _ in $(seq 1 120); do kill -0 "${CDKL_PID}" 2>/dev/null || break; sleep 0.25; done
kill -0 "${CDKL_PID}" 2>/dev/null && fail "start-web-function kept running after its server exited"
set +e
wait "${CDKL_PID}"
CRASH_RC=$?
set -e
CDKL_PID=""
[ "${CRASH_RC}" -ne 0 ] || fail "start-web-function exited 0 after its server exited"
grep -q 'container exited (exit code 3) while serving' "${OUT_FILE}" \
  || fail "the serving-exit message does not name exit code 3"
assert_no_orphans "the serving exit"

echo "[verify] step 9: an entry file that throws at boot fails with its stack trace"
: > "${OUT_FILE}"
set +e
${CLI} start-web-function "${STACK}/WebFn" --revision RevBoom --port "$((PORT + 4))" --no-pull \
  ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} > "${OUT_FILE}" 2>&1
BOOM_RC=$?
set -e
[ "${BOOM_RC}" -ne 0 ] || fail "start-web-function exited 0 for an entry file that throws at boot"
grep -q 'container exited before its server listened' "${OUT_FILE}" \
  || fail "the boot failure is not reported as an exit before listening"
# Match only after the `Last N line(s)` header, not in the live relay above it.
awk '/Last [0-9]+ line\(s\) of container output:/ { h = 1 } h && /boom-at-boot/ { f = 1 } END { exit !f }' \
  "${OUT_FILE}" || fail "the boot failure error does not quote the app's stack trace"
assert_no_orphans "the boot failure"

echo "[verify] step 10: a BucketDeployment (extract: false) source key serves that source asset"
boot_serve "${STACK}/WebFn" --revision RevDeploy --port "$((PORT + 5))" --no-pull
BODY="$(curl -s "http://127.0.0.1:$((PORT + 5))/deployed")"
echo "${BODY}" | grep -q '"entry":"deploy-bundle"' || fail "the deployment's source asset was not served: ${BODY}"
echo "${BODY}" | grep -q '"revision":"deploy"' || fail "RevDeploy not served: ${BODY}"
echo "${BODY}" | grep -q '"path":"/deployed"' || fail "path not echoed: ${BODY}"
stop_server
assert_no_orphans "the BucketDeployment serve"

echo "[verify] step 11: the same selection on an extracting BucketDeployment is refused"
: > "${OUT_FILE}"
set +e
${CLI} start-web-function "${STACK}/WebFn" --revision RevExtracted --port "$((PORT + 5))" --no-pull \
  ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} > "${OUT_FILE}" 2>&1
EXTRACT_RC=$?
set -e
[ "${EXTRACT_RC}" -ne 0 ] || fail "start-web-function exited 0 for an extracting BucketDeployment key"
grep -q 'which does not set extract to a literal false' "${OUT_FILE}" \
  || fail "the refusal does not explain that the deployment extracts its sources"
grep -q 'Server listening on' "${OUT_FILE}" && fail "an extracting BucketDeployment key was served"
assert_no_orphans "the extracting BucketDeployment refusal"

echo "[verify] step 12: an IamAuth endpoint answers an unsigned request 403 and never reaches the server"
boot_serve "${STACK}/IamEndpoint" --port "$((PORT + 6))" --no-pull
grep -q 'so Lambda authenticates every request with IAM' "${OUT_FILE}" \
  || fail "the IamAuth gate warning was not printed"
IAM_STATUS="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$((PORT + 6))/")"
[ "${IAM_STATUS}" = "403" ] || fail "an unsigned request to the IamAuth endpoint got ${IAM_STATUS}, not 403"
IAM_BODY="$(curl -s "http://127.0.0.1:$((PORT + 6))/")"
[ "${IAM_BODY}" = '{"Message":"Forbidden"}' ] || fail "unexpected 403 body: ${IAM_BODY}"
FORGED_STATUS="$(curl -s -o /dev/null -w '%{http_code}' -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' \
  -H 'Authorization: AWS4-HMAC-SHA256 Credential=AKIAFORGED/20260101/us-east-1/lambda/aws4_request, SignedHeaders=host, Signature=00' \
  "http://127.0.0.1:$((PORT + 6))/")"
[ "${FORGED_STATUS}" = "403" ] || fail "a forged signature to the IamAuth endpoint got ${FORGED_STATUS}, not 403"
stop_server
assert_no_orphans "the IamAuth endpoint serve"

echo "[verify] PASS"
