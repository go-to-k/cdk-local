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


# 127.0.0.1: host.docker.internal does not resolve on every daemon without `--add-host`.
CONTAINER_HOST="127.0.0.1"

LOG_FILE="$(mktemp)"
SERVER_PID=""
STRICT_LOG_FILE="$(mktemp)"
STRICT_SERVER_PID=""
SUBSET_LOG_FILE="$(mktemp)"
SUBSET_SERVER_PID=""
OFFLINE_LOG_FILE="$(mktemp)"
OFFLINE_SERVER_PID=""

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
  term_server "${STRICT_SERVER_PID:-}" "strict server"
  term_server "${SUBSET_SERVER_PID:-}" "subset server"
  term_server "${OFFLINE_SERVER_PID:-}" "offline server"
  ORPHANS=$(docker ps --filter "name=cdkl-" --format "{{.ID}}" 2>/dev/null || true)
  if [[ -n "${ORPHANS}" ]]; then
    echo "==> Cleaning up orphan containers"
    echo "${ORPHANS}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  fi
  rm -f "${LOG_FILE}" "${STRICT_LOG_FILE}" "${SUBSET_LOG_FILE}" "${OFFLINE_LOG_FILE}"
}
trap cleanup EXIT INT TERM

echo "==> Starting cdkl start-api on port ${PORT}"
${CDKL} start-api \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!

# 7 = HTTP API + REST API + 5 Function URLs; wait for all so every port is bound before
# extraction.
echo "==> Waiting for all servers (7 expected) to come up"
EXPECTED_SERVERS=7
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
head -60 "${LOG_FILE}" | sed 's/^/    /'

# `[^:]+` anchors the port to the host, so a `:NNN` in a display name cannot shadow it.
PORT_HTTP=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*HTTP API v2\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_REST=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*REST API v1\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
# The leading `\(` stops `UrlHandler` from also matching `StreamUrlHandler`.
PORT_FNURL=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(UrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_FNURL_STREAM=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(StreamUrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_FNURL_STREAM_SCT=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(StreamUrlSetContentTypeHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_FNURL_OAC=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(OacUrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_FNURL_IAM=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(IamUrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
if [[ -z "${PORT_HTTP}" || -z "${PORT_REST}" || -z "${PORT_FNURL}" || -z "${PORT_FNURL_STREAM}" || -z "${PORT_FNURL_STREAM_SCT}" || -z "${PORT_FNURL_OAC}" || -z "${PORT_FNURL_IAM}" ]]; then
  echo "FAIL: could not extract per-API port mappings. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    HTTP API v2:                  ${PORT_HTTP}"
echo "    REST API v1:                  ${PORT_REST}"
echo "    Function URL:                 ${PORT_FNURL}"
echo "    Function URL (stream):        ${PORT_FNURL_STREAM}"
echo "    Function URL (stream/SCT):    ${PORT_FNURL_STREAM_SCT}"
echo "    Function URL (OAC AWS_IAM):   ${PORT_FNURL_OAC}"
echo "    Function URL (AWS_IAM):       ${PORT_FNURL_IAM}"

# Method-column width varies per server, so match `<METHOD>\s+<path>` rather than a fixed width;
# escape `{`, `}` and `+` in route patterns.
echo "==> Asserting discovered routes"
EXPECTED_ROUTES=(
  "GET     /items"
  "POST    /items"
  "GET     /items/\\{id\\}"
  "GET     /protected"
  "POST    /sqs"
  "POST    /events"
  "POST    /unknown-subtype"
  "POST    /protected-sqs"
  "ANY     /v1/\\{proxy\\+\\}"
  "GET     /v1/unsupported"
  "GET     /v1/cross-stack-auth"
  "OPTIONS /v1/\\{proxy\\+\\}"
  "ANY     /\\{proxy\\+\\}"
)
for line in "${EXPECTED_ROUTES[@]}"; do
  pattern=$(echo "${line}" | sed -E 's/[[:space:]]+/[[:space:]]+/g')
  if ! grep -E "${pattern}" "${LOG_FILE}" >/dev/null; then
    echo "FAIL: missing route in route table: ${line} (pattern: ${pattern})"
    cat "${LOG_FILE}"
    exit 1
  fi
done

echo "==> Asserting deferred-route table labels"
if ! grep -F "[MOCK CORS preflight]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [MOCK CORS preflight] label."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -F "[501 Not Implemented]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [501 Not Implemented] label."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -i "HTTP 501 Not Implemented when hit" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: missing startup warn summary for unsupported routes."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -i "fronted by a CloudFront" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: missing OAC-fronted Function URL startup notice."
  cat "${LOG_FILE}"
  exit 1
fi

curl_assert() {
  local label="$1"
  local url="$2"
  local needle="$3"
  shift 3
  local response=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if response=$(curl -sf "$@" "${url}" 2>&1); then
      if echo "${response}" | grep -q "${needle}"; then
        echo "    [${label}] OK"
        return 0
      fi
    fi
    sleep 1
  done
  echo "FAIL: ${label} did not match ${needle}. Last response: ${response}"
  cat "${LOG_FILE}"
  return 1
}

echo "==> Smoke-testing routes via curl"
curl_assert "GET /items/42" "http://127.0.0.1:${PORT_HTTP}/items/42" '"id":"42"'
curl_assert "POST /items" "http://127.0.0.1:${PORT_HTTP}/items" '"body"' \
  -X POST -H 'Content-Type: application/json' -d '{"x":1}'
curl_assert "ANY /v1/anything (stage variables)" \
  "http://127.0.0.1:${PORT_REST}/v1/anything" '"STAGE":"prod"'
curl_assert "Function URL fallback" "http://127.0.0.1:${PORT_FNURL}/url-only/ping" '"functionUrl":true'

echo "==> Asserting OAC-fronted AWS_IAM Function URL"
OAC_NOAUTH_STATUS=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT_FNURL_OAC}/ping")
if [[ "${OAC_NOAUTH_STATUS}" != "403" ]]; then
  echo "FAIL: OAC Function URL without Authorization expected 403, got ${OAC_NOAUTH_STATUS}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [OAC Function URL no-auth -> 403] OK"
# The empty access-key-id is deliberate: it mirrors CloudFront OAC's empty-credential signer.
OAC_AMZDATE="$(date -u +%Y%m%dT%H%M%SZ)"
OAC_DATESTAMP="$(date -u +%Y%m%d)"
OAC_AUTH="AWS4-HMAC-SHA256 Credential=/${OAC_DATESTAMP}/us-east-1/lambda/aws4_request, SignedHeaders=host;x-amz-date, Signature=0000000000000000000000000000000000000000000000000000000000000000"
curl_assert "OAC Function URL foreign-sig pass-through" \
  "http://127.0.0.1:${PORT_FNURL_OAC}/ping" \
  '"functionUrl":true' \
  -H "x-amz-date: ${OAC_AMZDATE}" \
  -H "Authorization: ${OAC_AUTH}"

echo "==> Asserting plain AWS_IAM Function URL warn-and-passes by default"
IAM_AMZDATE="$(date -u +%Y%m%dT%H%M%SZ)"
IAM_DATESTAMP="$(date -u +%Y%m%d)"
IAM_AUTH="AWS4-HMAC-SHA256 Credential=AKIAFOREIGNEXAMPLE/${IAM_DATESTAMP}/us-east-1/lambda/aws4_request, SignedHeaders=host;x-amz-date, Signature=0000000000000000000000000000000000000000000000000000000000000000"
curl_assert "AWS_IAM Function URL foreign-sig warn-and-pass (default)" \
  "http://127.0.0.1:${PORT_FNURL_IAM}/ping" \
  '"functionUrl":true' \
  -H "x-amz-date: ${IAM_AMZDATE}" \
  -H "Authorization: ${IAM_AUTH}"

# RIE buffers streamed writes into one response, so assert protocol shape, not inter-chunk timing.
echo "==> Asserting streaming Function URL (#467)"
STREAM_URL="http://127.0.0.1:${PORT_FNURL_STREAM}/anything"
STREAM_RESPONSE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if STREAM_RESPONSE=$(curl -sf -i --no-buffer "${STREAM_URL}" 2>&1); then
    if echo "${STREAM_RESPONSE}" | grep -q 'hello-0'; then break; fi
  fi
  sleep 1
done
if ! echo "${STREAM_RESPONSE}" | grep -qi '^HTTP/1.1 200'; then
  echo "FAIL: streaming Function URL did not return 200. Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! echo "${STREAM_RESPONSE}" | grep -qi '^transfer-encoding: chunked'; then
  echo "FAIL: streaming response missing Transfer-Encoding: chunked. Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! echo "${STREAM_RESPONSE}" | grep -qi '^x-stream-test: on'; then
  echo "FAIL: streaming response missing X-Stream-Test header from the prelude. Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
for i in 0 1 2 3 4; do
  if ! echo "${STREAM_RESPONSE}" | grep -q "hello-${i}"; then
    echo "FAIL: streaming response missing chunk 'hello-${i}'. Response:"
    echo "${STREAM_RESPONSE}"
    cat "${LOG_FILE}"
    exit 1
  fi
done
if echo "${STREAM_RESPONSE}" | grep -q '"statusCode":200,"headers"'; then
  echo "FAIL: streaming response body leaked the JSON prelude (parser bug). Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [streaming Function URL] OK"

# For a setContentType-only handler RIE emits only raw body bytes, with no prelude (real Lambda
# adds it).
echo "==> Asserting streaming Function URL (cdkd#664 — setContentType-only handler)"
STREAM_URL_SCT="http://127.0.0.1:${PORT_FNURL_STREAM_SCT}/anything"
STREAM_SCT_RESPONSE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if STREAM_SCT_RESPONSE=$(curl -sf -i --no-buffer "${STREAM_URL_SCT}" 2>&1); then
    if echo "${STREAM_SCT_RESPONSE}" | grep -q '"hello":"world"'; then break; fi
  fi
  sleep 1
done
if ! echo "${STREAM_SCT_RESPONSE}" | grep -qi '^HTTP/1.1 200'; then
  echo "FAIL: setContentType-only streaming Function URL did not return 200. Response:"
  echo "${STREAM_SCT_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! echo "${STREAM_SCT_RESPONSE}" | grep -q '"hello":"world"'; then
  echo "FAIL: setContentType-only streaming response missing first chunk body. Response:"
  echo "${STREAM_SCT_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! echo "${STREAM_SCT_RESPONSE}" | grep -q '"count":2'; then
  echo "FAIL: setContentType-only streaming response missing second chunk body. Response:"
  echo "${STREAM_SCT_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [streaming Function URL — setContentType-only (cdkd#664)] OK"

echo "==> Asserting CORS preflight (OPTIONS /items)"
PREFLIGHT_HEADERS=$(curl -s -i -o - -X OPTIONS \
  -H 'Origin: https://example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: Content-Type' \
  "http://127.0.0.1:${PORT_HTTP}/items" 2>&1)
if ! echo "${PREFLIGHT_HEADERS}" | grep -qi '^HTTP/1.1 204'; then
  echo "FAIL: CORS preflight did not return 204. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
if ! echo "${PREFLIGHT_HEADERS}" | grep -qi '^access-control-allow-origin: \*'; then
  echo "FAIL: CORS preflight missing access-control-allow-origin header. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
if ! echo "${PREFLIGHT_HEADERS}" | grep -qi '^access-control-allow-methods: POST'; then
  echo "FAIL: CORS preflight missing access-control-allow-methods header. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
if ! echo "${PREFLIGHT_HEADERS}" | grep -qi '^vary: Origin'; then
  echo "FAIL: CORS preflight missing 'Vary: Origin' header. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
echo "    [CORS preflight] OK"

echo "==> Authorizer pass: GET /protected without token -> 401 (HTTP v2 deny)"
auth_status=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT_HTTP}/protected")
if [[ "${auth_status}" != "401" ]]; then
  echo "FAIL: expected 401 from authorizer deny, got ${auth_status}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [GET /protected (deny)] OK (status=401)"

curl_assert "GET /protected (allow)" \
  "http://127.0.0.1:${PORT_HTTP}/protected" \
  '"protected":true' \
  -H 'Authorization: Bearer let-me-in'

echo "==> Asserting REST v1 MOCK CORS preflight (OPTIONS /v1/anything)"
REST_PREFLIGHT_HEADERS=$(curl -s -i -o - -X OPTIONS \
  -H 'Origin: https://example.com' \
  -H 'Access-Control-Request-Method: GET' \
  "http://127.0.0.1:${PORT_REST}/v1/anything" 2>&1)
if ! echo "${REST_PREFLIGHT_HEADERS}" | grep -qiE '^HTTP/1.1 (200|204)'; then
  echo "FAIL: REST v1 MOCK CORS preflight did not return a 2xx. Response:"
  echo "${REST_PREFLIGHT_HEADERS}"
  exit 1
fi
if ! echo "${REST_PREFLIGHT_HEADERS}" | grep -qi '^access-control-allow-origin: \*'; then
  echo "FAIL: REST v1 MOCK CORS preflight missing access-control-allow-origin header. Response:"
  echo "${REST_PREFLIGHT_HEADERS}"
  exit 1
fi
echo "    [REST v1 MOCK CORS preflight] OK"

echo "==> Asserting GET /v1/unsupported -> 501 Not Implemented"
UNSUPPORTED_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' "http://127.0.0.1:${PORT_REST}/v1/unsupported")
UNSUPPORTED_STATUS=$(echo "${UNSUPPORTED_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
UNSUPPORTED_BODY=$(echo "${UNSUPPORTED_RESPONSE}" | sed '$ d')
if [[ "${UNSUPPORTED_STATUS}" != "501" ]]; then
  echo "FAIL: expected 501 from unsupported route, got ${UNSUPPORTED_STATUS}. Body: ${UNSUPPORTED_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! echo "${UNSUPPORTED_BODY}" | grep -q '"message":"Not Implemented"'; then
  echo "FAIL: expected 501 body to include {\"message\":\"Not Implemented\"}. Body: ${UNSUPPORTED_BODY}"
  exit 1
fi
if ! echo "${UNSUPPORTED_BODY}" | grep -q '"reason"'; then
  echo "FAIL: expected 501 body to include a 'reason' field. Body: ${UNSUPPORTED_BODY}"
  exit 1
fi
echo "    [GET /v1/unsupported (501)] OK"

echo "==> Asserting GET /v1/cross-stack-auth -> 501 Not Implemented (authorizer Arn unresolvable)"
AUTH_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' \
  -H 'Authorization: Bearer any-token' \
  "http://127.0.0.1:${PORT_REST}/v1/cross-stack-auth")
AUTH_STATUS=$(echo "${AUTH_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
AUTH_BODY=$(echo "${AUTH_RESPONSE}" | sed '$ d')
if [[ "${AUTH_STATUS}" != "501" ]]; then
  echo "FAIL: expected 501 from cross-stack authorizer route, got ${AUTH_STATUS}. Body: ${AUTH_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! echo "${AUTH_BODY}" | grep -q '"message":"Not Implemented"'; then
  echo "FAIL: expected 501 body to include {\"message\":\"Not Implemented\"}. Body: ${AUTH_BODY}"
  exit 1
fi
if ! echo "${AUTH_BODY}" | grep -q 'authorizer Lambda Arn unresolvable'; then
  echo "FAIL: expected 501 reason to mention 'authorizer Lambda Arn unresolvable'. Body: ${AUTH_BODY}"
  exit 1
fi
echo "    [GET /v1/cross-stack-auth (501)] OK"

echo "==> Asserting service-integration route table labels (#458)"
if ! grep -F "[SQS-SendMessage]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [SQS-SendMessage] label."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -F "[EventBridge-PutEvents]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [EventBridge-PutEvents] label."
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [route labels] OK"

echo "==> Asserting POST /sqs goes through the dispatcher (not 501)"
SQS_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{"message":"hello"}' \
  "http://127.0.0.1:${PORT_HTTP}/sqs?url=https://sqs.invalid.example/q")
SQS_STATUS=$(echo "${SQS_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
SQS_BODY=$(echo "${SQS_RESPONSE}" | sed '$ d')
# Any status but 501 (usually an SDK 4xx) means the request was dispatched to the AWS SDK.
if [[ "${SQS_STATUS}" == "501" ]]; then
  echo "FAIL: POST /sqs returned 501 — service-integration dispatch did not fire. Body: ${SQS_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if echo "${SQS_BODY}" | grep -q '"message":"Not Implemented"'; then
  echo "FAIL: POST /sqs body looks like the deferred-501 envelope. Body: ${SQS_BODY}"
  exit 1
fi
echo "    [POST /sqs dispatched] OK (status=${SQS_STATUS})"

echo "==> Asserting POST /events goes through the dispatcher (not 501)"
EVENTS_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{"k":"v"}' \
  "http://127.0.0.1:${PORT_HTTP}/events?type=order.created")
EVENTS_STATUS=$(echo "${EVENTS_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
EVENTS_BODY=$(echo "${EVENTS_RESPONSE}" | sed '$ d')
if [[ "${EVENTS_STATUS}" == "501" ]]; then
  echo "FAIL: POST /events returned 501 — dispatch did not fire. Body: ${EVENTS_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if echo "${EVENTS_BODY}" | grep -q '"message":"Not Implemented"'; then
  echo "FAIL: POST /events body looks like the deferred-501 envelope. Body: ${EVENTS_BODY}"
  exit 1
fi
echo "    [POST /events dispatched] OK (status=${EVENTS_STATUS})"

echo "==> Asserting POST /unknown-subtype -> 501 (classifier rejected typo)"
UNK_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{}' \
  "http://127.0.0.1:${PORT_HTTP}/unknown-subtype")
UNK_STATUS=$(echo "${UNK_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
UNK_BODY=$(echo "${UNK_RESPONSE}" | sed '$ d')
if [[ "${UNK_STATUS}" != "501" ]]; then
  echo "FAIL: POST /unknown-subtype should 501 (unrecognized subtype). Got ${UNK_STATUS}. Body: ${UNK_BODY}"
  exit 1
fi
if ! echo "${UNK_BODY}" | grep -q 'BogusService-NotASubtype'; then
  echo "FAIL: 501 reason should name the offending subtype. Body: ${UNK_BODY}"
  exit 1
fi
echo "    [POST /unknown-subtype (501)] OK"

echo "==> Asserting POST /protected-sqs without token -> 401 (auth pass runs BEFORE SDK)"
PROTECTED_SQS_NOAUTH_STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{"message":"hello"}' \
  "http://127.0.0.1:${PORT_HTTP}/protected-sqs?url=https://sqs.invalid.example/q")
if [[ "${PROTECTED_SQS_NOAUTH_STATUS}" != "401" ]]; then
  echo "FAIL: expected 401 from auth-deny on /protected-sqs, got ${PROTECTED_SQS_NOAUTH_STATUS}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [POST /protected-sqs (deny)] OK (status=401)"

echo "==> Asserting POST /protected-sqs with valid Bearer -> SDK dispatches (NOT 401)"
PROTECTED_SQS_AUTH_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer let-me-in' \
  -d '{"message":"hello"}' \
  "http://127.0.0.1:${PORT_HTTP}/protected-sqs?url=https://sqs.invalid.example/q")
PROTECTED_SQS_AUTH_STATUS=$(echo "${PROTECTED_SQS_AUTH_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
PROTECTED_SQS_AUTH_BODY=$(echo "${PROTECTED_SQS_AUTH_RESPONSE}" | sed '$ d')
if [[ "${PROTECTED_SQS_AUTH_STATUS}" == "401" ]]; then
  echo "FAIL: POST /protected-sqs with valid Bearer returned 401 — authorizer rejected valid token. Body: ${PROTECTED_SQS_AUTH_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if [[ "${PROTECTED_SQS_AUTH_STATUS}" == "501" ]]; then
  echo "FAIL: POST /protected-sqs returned 501 — SDK dispatch did not fire. Body: ${PROTECTED_SQS_AUTH_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [POST /protected-sqs (allow + SDK)] OK (status=${PROTECTED_SQS_AUTH_STATUS})"

STRICT_PORT=$((PORT + 100))
echo "==> Starting a second cdkl start-api with --strict-sigv4 on port ${STRICT_PORT}"
${CDKL} start-api \
  --port "${STRICT_PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  --strict-sigv4 \
  >"${STRICT_LOG_FILE}" 2>&1 &
STRICT_SERVER_PID=$!
STRICT_READY=0
for i in $(seq 1 60); do
  scount=$(grep -c "Server listening" "${STRICT_LOG_FILE}" 2>/dev/null) || scount=0
  if [[ "${scount}" -ge "${EXPECTED_SERVERS}" ]]; then STRICT_READY=1; break; fi
  sleep 0.5
done
if [[ "${STRICT_READY}" -eq 0 ]]; then
  echo "FAIL: --strict-sigv4 server: only ${scount}/${EXPECTED_SERVERS} servers came up. Log:"
  cat "${STRICT_LOG_FILE}"
  exit 1
fi
STRICT_PORT_IAM=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(IamUrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${STRICT_LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
STRICT_PORT_OAC=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(OacUrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${STRICT_LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
if [[ -z "${STRICT_PORT_IAM}" || -z "${STRICT_PORT_OAC}" ]]; then
  echo "FAIL: --strict-sigv4 server: could not extract Function URL ports. Log:"
  cat "${STRICT_LOG_FILE}"
  exit 1
fi
STRICT_AMZDATE="$(date -u +%Y%m%dT%H%M%SZ)"
STRICT_DATESTAMP="$(date -u +%Y%m%d)"
STRICT_AUTH="AWS4-HMAC-SHA256 Credential=AKIAFOREIGNEXAMPLE/${STRICT_DATESTAMP}/us-east-1/lambda/aws4_request, SignedHeaders=host;x-amz-date, Signature=0000000000000000000000000000000000000000000000000000000000000000"
echo "==> Asserting --strict-sigv4 denies a non-OAC AWS_IAM foreign-sig (403)"
STRICT_IAM_STATUS=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 \
  -H "x-amz-date: ${STRICT_AMZDATE}" -H "Authorization: ${STRICT_AUTH}" \
  "http://127.0.0.1:${STRICT_PORT_IAM}/ping")
if [[ "${STRICT_IAM_STATUS}" != "403" ]]; then
  echo "FAIL: --strict-sigv4 non-OAC AWS_IAM foreign-sig expected 403, got ${STRICT_IAM_STATUS}"
  cat "${STRICT_LOG_FILE}"
  exit 1
fi
echo "    [--strict-sigv4 non-OAC AWS_IAM foreign-sig -> 403] OK"
echo "==> Asserting OAC AWS_IAM still warn-and-passes under --strict-sigv4"
STRICT_OAC_BODY=$(curl -s --max-time 30 \
  -H "x-amz-date: ${STRICT_AMZDATE}" -H "Authorization: ${STRICT_AUTH}" \
  "http://127.0.0.1:${STRICT_PORT_OAC}/ping")
if [[ "${STRICT_OAC_BODY}" != *'"functionUrl":true'* ]]; then
  echo "FAIL: --strict-sigv4 OAC foreign-sig should still pass through; body: ${STRICT_OAC_BODY}"
  cat "${STRICT_LOG_FILE}"
  exit 1
fi
echo "    [--strict-sigv4 OAC AWS_IAM foreign-sig -> pass-through] OK"

echo "==> Tearing down the default + strict servers before the subset run"
term_server "${SERVER_PID:-}" "server"
SERVER_PID=""
term_server "${STRICT_SERVER_PID:-}" "strict server"
STRICT_SERVER_PID=""

SUBSET_PORT=$((PORT + 200))
SUBSET_HTTP_ID="CdkLocalStartApiFixture/MyHttpApi"
SUBSET_REST_ID="CdkLocalStartApiFixture/MyRestApi"
SUBSET_BOGUS_ID="CdkLocalStartApiFixture/NoSuchApi"
echo "==> Starting cdkl start-api SUBSET (${SUBSET_HTTP_ID}, ${SUBSET_REST_ID}, ${SUBSET_BOGUS_ID}) on port ${SUBSET_PORT}"
${CDKL} start-api \
  "${SUBSET_HTTP_ID}" \
  "${SUBSET_REST_ID}" \
  "${SUBSET_BOGUS_ID}" \
  --port "${SUBSET_PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  >"${SUBSET_LOG_FILE}" 2>&1 &
SUBSET_SERVER_PID=$!

echo "==> Waiting for the subset servers (2 expected) to come up"
SUBSET_READY=0
for i in $(seq 1 60); do
  subcount=$(grep -c "Server listening" "${SUBSET_LOG_FILE}" 2>/dev/null) || subcount=0
  if [[ "${subcount}" -ge 2 ]]; then SUBSET_READY=1; break; fi
  sleep 0.5
done
if [[ "${SUBSET_READY}" -eq 0 ]]; then
  echo "FAIL: subset server: only ${subcount}/2 servers came up. Log:"
  cat "${SUBSET_LOG_FILE}"
  exit 1
fi
# The sleep lets an erroneous extra server bind before the exact count check.
sleep 1
SUBSET_COUNT=$(grep -c "Server listening" "${SUBSET_LOG_FILE}" 2>/dev/null) || SUBSET_COUNT=0
if [[ "${SUBSET_COUNT}" -ne 2 ]]; then
  echo "FAIL: subset run expected EXACTLY 2 servers, got ${SUBSET_COUNT}. Log:"
  cat "${SUBSET_LOG_FILE}"
  exit 1
fi
echo "    [subset: exactly 2 servers bound] OK"

echo "==> Asserting the bogus identifier is ignored with a warn"
if ! grep -F "did not match any discovered API; it is ignored" "${SUBSET_LOG_FILE}" >/dev/null; then
  echo "FAIL: subset run missing the 'did not match ... ignored' warn for the bogus id. Log:"
  cat "${SUBSET_LOG_FILE}"
  exit 1
fi
if ! grep -F "${SUBSET_BOGUS_ID}" "${SUBSET_LOG_FILE}" >/dev/null; then
  echo "FAIL: subset run warn did not name the bogus id '${SUBSET_BOGUS_ID}'. Log:"
  cat "${SUBSET_LOG_FILE}"
  exit 1
fi
echo "    [subset: bogus id ignored with warn] OK"

term_server "${SUBSET_SERVER_PID:-}" "subset server"
SUBSET_SERVER_PID=""

# HOME is passed through, so `env -i` alone is not enough: the /dev/null AWS files and disabled
# IMDS also hide credentials that would mask an accidental AWS call.
OFFLINE_PORT=$((PORT + 300))
echo "==> Starting cdkl start-api in OFFLINE mode (no AWS creds reachable) on port ${OFFLINE_PORT}"
env -i \
  PATH="${PATH}" \
  HOME="${HOME}" \
  ${DOCKER_HOST:+DOCKER_HOST="${DOCKER_HOST}"} \
  AWS_PROFILE=__cdkl_offline_integ_bogus__ \
  AWS_SHARED_CREDENTIALS_FILE=/dev/null \
  AWS_CONFIG_FILE=/dev/null \
  AWS_EC2_METADATA_DISABLED=true \
  ${CDKL} start-api \
    --port "${OFFLINE_PORT}" \
    --container-host "${CONTAINER_HOST}" \
    --no-pull \
    >"${OFFLINE_LOG_FILE}" 2>&1 &
OFFLINE_SERVER_PID=$!

echo "==> Waiting for all offline servers (${EXPECTED_SERVERS} expected) to come up"
OFFLINE_READY=0
for i in $(seq 1 60); do
  count=$(grep -c "Server listening" "${OFFLINE_LOG_FILE}" 2>/dev/null) || count=0
  if [[ "${count}" -ge "${EXPECTED_SERVERS}" ]]; then
    OFFLINE_READY=1
    break
  fi
  sleep 0.5
done
if [[ "${OFFLINE_READY}" -eq 0 ]]; then
  echo "FAIL: offline server: only ${count}/${EXPECTED_SERVERS} servers came up. Log:"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi

OFFLINE_PORT_HTTP=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*HTTP API v2\)' "${OFFLINE_LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
OFFLINE_PORT_REST=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*REST API v1\)' "${OFFLINE_LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
if [[ -z "${OFFLINE_PORT_HTTP}" || -z "${OFFLINE_PORT_REST}" ]]; then
  echo "FAIL: offline server: could not resolve HTTP v2 (${OFFLINE_PORT_HTTP}) / REST v1 (${OFFLINE_PORT_REST}) ports. Log:"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi

echo "==> [offline] Asserting GET /items/42 (L35 routing + L37 handler logic)"
OFFLINE_BODY=$(curl -s --max-time 30 "http://127.0.0.1:${OFFLINE_PORT_HTTP}/items/42")
if [[ "${OFFLINE_BODY}" != *'"id":"42"'* ]]; then
  echo "FAIL: offline GET /items/42 body did not contain '\"id\":\"42\"'; got: ${OFFLINE_BODY}"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi
echo "    [offline GET /items/42] OK"

echo "==> [offline] Asserting POST /items echoes the body (L37 handler logic)"
OFFLINE_POST_BODY=$(curl -s --max-time 30 -X POST -H 'content-type: application/json' \
  --data '{"hello":"offline"}' \
  "http://127.0.0.1:${OFFLINE_PORT_HTTP}/items")
if [[ "${OFFLINE_POST_BODY}" != *'"hello\":\"offline\"'* ]]; then
  echo "FAIL: offline POST /items did not echo the body; got: ${OFFLINE_POST_BODY}"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi
echo "    [offline POST /items echo] OK"

echo "==> [offline] Asserting GET /protected without bearer -> 401 (L36 authorizer deny)"
OFFLINE_DENY=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 \
  "http://127.0.0.1:${OFFLINE_PORT_HTTP}/protected")
if [[ "${OFFLINE_DENY}" != "401" ]]; then
  echo "FAIL: offline GET /protected (no auth) expected 401, got ${OFFLINE_DENY}"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi
echo "    [offline GET /protected (deny)] OK (status=401)"

echo "==> [offline] Asserting GET /protected with valid bearer -> 200 (L36 authorizer allow + handler container)"
OFFLINE_ALLOW=$(curl -s --max-time 30 \
  -H 'Authorization: Bearer let-me-in' \
  "http://127.0.0.1:${OFFLINE_PORT_HTTP}/protected")
if [[ "${OFFLINE_ALLOW}" != *'"protected":true'* ]]; then
  echo "FAIL: offline GET /protected (allow) body did not contain '\"protected\":true'; got: ${OFFLINE_ALLOW}"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi
echo "    [offline GET /protected (allow)] OK"

echo "==> [offline] Asserting REST v1 GET /v1/anything (L35 routing)"
OFFLINE_REST_BODY=$(curl -s --max-time 30 "http://127.0.0.1:${OFFLINE_PORT_REST}/v1/anything")
if [[ "${OFFLINE_REST_BODY}" != *'"routedVia":"rest-v1"'* ]]; then
  echo "FAIL: offline REST v1 GET /v1/anything body did not contain '\"routedVia\":\"rest-v1\"'; got: ${OFFLINE_REST_BODY}"
  cat "${OFFLINE_LOG_FILE}"
  exit 1
fi
echo "    [offline REST v1 GET /v1/anything] OK"

term_server "${OFFLINE_SERVER_PID:-}" "offline server"
OFFLINE_SERVER_PID=""

echo ""
echo "==> All local-start-api smoke tests passed"
