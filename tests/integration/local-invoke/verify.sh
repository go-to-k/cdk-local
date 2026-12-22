#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"

# Capture the exit status so `set -e` cannot abort; a failed invoke emits no stdout. Keep every
# copy identical.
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
# Later EXIT traps replace this one, so each must also remove "${CDKL_STDERR}".
trap 'rm -f "${CDKL_STDERR}"' EXIT

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE} (one-time, ~600MB)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Building zip-lambda.zip (ZIP-FILE asset for ZipAssetHandler)"
rm -f zip-lambda.zip
( cd lambda && zip -q ../zip-lambda.zip index.js )


echo "==> [1/9] Invoking EchoHandler with default empty event"
RESULT_1=$(capture ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --no-pull)
echo "    response: ${RESULT_1}"
echo "${RESULT_1}" | grep -q '"greeting":"hello"' || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}
echo "${RESULT_1}" | grep -q '"protoEnv":"unset"' || {
  echo "FAIL: expected protoEnv=unset without --env-vars, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/9] Invoking EchoHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${CDKL_STDERR}"' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -q '"key":"value"' || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/9] Invoking EchoHandler with --env-vars Parameters block"
ENV_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${CDKL_STDERR}"' EXIT
# `__proto__` is deliberate: it must reach the container, not hit Object.prototype's setter.
echo '{"Parameters":{"GREETING":"overridden","__proto__":"proto-parameters"}}' > "${ENV_FILE}"
RESULT_3=$(capture ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --env-vars "${ENV_FILE}" --no-pull)
echo "    response: ${RESULT_3}"
echo "${RESULT_3}" | grep -q '"greeting":"overridden"' || {
  echo "FAIL: expected greeting=overridden, got: ${RESULT_3}"
  exit 1
}
echo "${RESULT_3}" | grep -q '"protoEnv":"proto-parameters"' || {
  echo "FAIL: expected the --env-vars __proto__ key delivered (issue #769), got: ${RESULT_3}"
  exit 1
}

echo "==> [4/9] Invoking EchoHandler with --env-vars display-path key"
DP_ENV_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}" "${CDKL_STDERR}"' EXIT
echo '{"CdkLocalInvokeFixture/EchoHandler":{"GREETING":"path-key-overridden","__proto__":"proto-path-key"}}' > "${DP_ENV_FILE}"
RESULT_4=$(capture ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --env-vars "${DP_ENV_FILE}" --no-pull)
echo "    response: ${RESULT_4}"
echo "${RESULT_4}" | grep -q '"greeting":"path-key-overridden"' || {
  echo "FAIL: expected greeting=path-key-overridden, got: ${RESULT_4}"
  exit 1
}
echo "${RESULT_4}" | grep -q '"protoEnv":"proto-path-key"' || {
  echo "FAIL: expected the function-specific __proto__ key delivered (issue #769), got: ${RESULT_4}"
  exit 1
}

echo "==> [5/9] Invoking InlineHandler (Code.ZipFile)"
INLINE_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}" "${INLINE_EVENT}" "${CDKL_STDERR}"' EXIT
echo '{"hi":"there"}' > "${INLINE_EVENT}"
RESULT_5=$(capture ${CDKL} invoke CdkLocalInvokeFixture/InlineHandler --event "${INLINE_EVENT}" --no-pull)
echo "    response: ${RESULT_5}"
echo "${RESULT_5}" | grep -q '"inlineEcho":{"hi":"there"}' || {
  echo "FAIL: expected inlineEcho={hi:there}, got: ${RESULT_5}"
  exit 1
}

echo "==> [6/9] Invoking ZipAssetHandler (Code.fromAsset of a .zip file)"
ZIP_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}" "${INLINE_EVENT}" "${ZIP_EVENT}" "${CDKL_STDERR}"' EXIT
echo '{"zip":"asset"}' > "${ZIP_EVENT}"
RESULT_6=$(capture ${CDKL} invoke CdkLocalInvokeFixture/ZipAssetHandler --event "${ZIP_EVENT}" --no-pull)
echo "    response: ${RESULT_6}"
echo "${RESULT_6}" | grep -q '"echoed":{"zip":"asset"}' || {
  echo "FAIL: expected echoed={zip:asset} from extracted zip asset, got: ${RESULT_6}"
  exit 1
}
echo "${RESULT_6}" | grep -q '"greeting":"from-zip-asset"' || {
  echo "FAIL: expected greeting=from-zip-asset from extracted zip asset, got: ${RESULT_6}"
  exit 1
}

# The proxy answers 502 on purpose: AssumeRole fails and invoke falls back to the shell
# credentials.
echo "==> [7/9] HTTPS_PROXY routes the STS AssumeRole call through the proxy"
PROXY_LOG=$(mktemp)
PROXY_PORT_FILE=$(mktemp)
node proxy-recorder.mjs "${PROXY_LOG}" > "${PROXY_PORT_FILE}" &
PROXY_PID=$!
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}" "${INLINE_EVENT}" "${ZIP_EVENT}" "${CDKL_STDERR}" "${PROXY_LOG}" "${PROXY_PORT_FILE}"; kill "${PROXY_PID}" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
  [ -s "${PROXY_PORT_FILE}" ] && break
  sleep 0.1
done
PROXY_PORT=$(cat "${PROXY_PORT_FILE}")
[ -n "${PROXY_PORT}" ] || {
  echo "FAIL: proxy recorder did not report a port"
  exit 1
}
RESULT_7=$(capture env \
  HTTPS_PROXY="http://127.0.0.1:${PROXY_PORT}" \
  AWS_ACCESS_KEY_ID=cdkl-integ-dummy AWS_SECRET_ACCESS_KEY=cdkl-integ-dummy AWS_REGION=us-east-1 \
  ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler \
  --assume-role arn:aws:iam::123456789012:role/cdkl-proxy-integ --no-pull)
echo "    response: ${RESULT_7}"
grep -q '^CONNECT sts\.us-east-1\.amazonaws\.com:443 ' "${PROXY_LOG}" || {
  echo "FAIL: expected a recorded CONNECT to sts.us-east-1.amazonaws.com:443; proxy log:"
  cat "${PROXY_LOG}"
  exit 1
}
echo "${RESULT_7}" | grep -q '"greeting":"hello"' || {
  echo "FAIL: expected the invoke to complete via the graceful shell-creds fallback, got: ${RESULT_7}"
  exit 1
}

echo "==> [8/9] NO_PROXY='*' keeps the same call OFF the proxy"
: > "${PROXY_LOG}"
RESULT_8=$(capture env \
  HTTPS_PROXY="http://127.0.0.1:${PROXY_PORT}" NO_PROXY='*' \
  AWS_ACCESS_KEY_ID=cdkl-integ-dummy AWS_SECRET_ACCESS_KEY=cdkl-integ-dummy AWS_REGION=us-east-1 \
  ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler \
  --assume-role arn:aws:iam::123456789012:role/cdkl-proxy-integ --no-pull)
echo "    response: ${RESULT_8}"
if [ -s "${PROXY_LOG}" ]; then
  echo "FAIL: NO_PROXY='*' was set but the proxy still recorded a CONNECT:"
  cat "${PROXY_LOG}"
  exit 1
fi
echo "${RESULT_8}" | grep -q '"greeting":"hello"' || {
  echo "FAIL: expected the invoke to complete via the graceful shell-creds fallback, got: ${RESULT_8}"
  exit 1
}

# An empty proxy log also passes if no call was made; the warn proves the request happened.
echo "==> [9/9] a SOCKS ALL_PROXY connects DIRECT and warns once"
: > "${PROXY_LOG}"
RESULT_9=$(capture env \
  ALL_PROXY="socks5://127.0.0.1:${PROXY_PORT}" \
  AWS_ACCESS_KEY_ID=cdkl-integ-dummy AWS_SECRET_ACCESS_KEY=cdkl-integ-dummy AWS_REGION=us-east-1 \
  ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler \
  --assume-role arn:aws:iam::123456789012:role/cdkl-proxy-integ --no-pull)
echo "    response: ${RESULT_9}"
if [ -s "${PROXY_LOG}" ]; then
  echo "FAIL: a SOCKS ALL_PROXY must never be spoken HTTP at, but the recorder logged:"
  cat "${PROXY_LOG}"
  exit 1
fi
grep -q 'Unsupported proxy scheme "socks5"' "${CDKL_STDERR}" || {
  echo "FAIL: expected the unsupported-scheme warn on stderr; captured stderr:"
  cat "${CDKL_STDERR}"
  exit 1
}
WARN_COUNT_9=$(grep -c 'Unsupported proxy scheme' "${CDKL_STDERR}" || true)
[ "${WARN_COUNT_9}" = "1" ] || {
  echo "FAIL: the unsupported-scheme warn must be emitted ONCE per run, got ${WARN_COUNT_9}:"
  grep -n 'Unsupported proxy scheme' "${CDKL_STDERR}" || true
  exit 1
}
echo "${RESULT_9}" | grep -q '"greeting":"hello"' || {
  echo "FAIL: expected the invoke to complete via the graceful shell-creds fallback, got: ${RESULT_9}"
  exit 1
}

echo ""
echo "==> All 9 local-invoke tests passed"
