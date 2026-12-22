#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
LAMBDA_IMAGE="public.ecr.aws/lambda/provided:al2023"
GO_IMAGE="golang:1.21-alpine"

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

echo "==> Pulling Go toolchain image for compilation (~360MB, one-time)"
docker pull "${GO_IMAGE}"

echo "==> Pulling ${LAMBDA_IMAGE} (~50MB, one-time)"
docker pull "${LAMBDA_IMAGE}"

echo "==> Cross-compiling bootstrap binary (linux/amd64) via Docker Go toolchain"
rm -rf lambda/build
mkdir -p lambda/build
docker run --rm \
  -v "$(pwd)/lambda:/work" \
  -w /work \
  -e GOOS=linux \
  -e GOARCH=amd64 \
  -e CGO_ENABLED=0 \
  "${GO_IMAGE}" \
  sh -c "go mod tidy && go build -trimpath -ldflags='-s -w' -o build/bootstrap main.go"
test -f lambda/build/bootstrap || {
  echo "FAIL: go build did not produce lambda/build/bootstrap"
  exit 1
}
test -x lambda/build/bootstrap || {
  echo "FAIL: lambda/build/bootstrap is not executable"
  exit 1
}

# zip -y must keep bootstrap a symlink; staging elsewhere keeps BootstrapHandler's bootstrap a
# plain file.
echo "==> Building lambda/bootstrap.zip (symlinked bootstrap ZIP-FILE asset)"
rm -f lambda/bootstrap.zip
ZIPSTAGE="lambda/.ziptmp"
rm -rf "${ZIPSTAGE}"
mkdir -p "${ZIPSTAGE}"
cp lambda/build/bootstrap "${ZIPSTAGE}/SwiftMathAlgorithm"
( cd "${ZIPSTAGE}" && ln -sf SwiftMathAlgorithm bootstrap && zip -q -y -X ../bootstrap.zip bootstrap SwiftMathAlgorithm )
rm -rf "${ZIPSTAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi


echo "==> [1/5] Invoking BootstrapHandler with default empty event"
RESULT_1=$(capture ${CDKL} invoke CdkLocalInvokeProvidedFixture/BootstrapHandler --no-pull)
echo "    response: ${RESULT_1}"
echo "${RESULT_1}" | grep -Eq '"Greeting": *"hello"|"greeting": *"hello"' || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/5] Invoking BootstrapHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${CDKL_STDERR}"' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKL} invoke CdkLocalInvokeProvidedFixture/BootstrapHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -Eq '"key": *"value"' || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/5] Invoking BootstrapZipHandler (Code.fromAsset of a .zip with an executable bootstrap)"
ZIP_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ZIP_EVENT}" "${CDKL_STDERR}"' EXIT
echo '{"from":"zip"}' > "${ZIP_EVENT}"
RESULT_ZIP=$(capture ${CDKL} invoke CdkLocalInvokeProvidedFixture/BootstrapZipHandler --event "${ZIP_EVENT}" --no-pull)
echo "    response: ${RESULT_ZIP}"
echo "${RESULT_ZIP}" | grep -Eq '"Greeting": *"hello-from-zip"|"greeting": *"hello-from-zip"' || {
  echo "FAIL: expected greeting=hello-from-zip from the extracted zip bootstrap, got: ${RESULT_ZIP}"
  exit 1
}
echo "${RESULT_ZIP}" | grep -Eq '"from": *"zip"' || {
  echo "FAIL: expected echoed from=zip, got: ${RESULT_ZIP}"
  exit 1
}
echo "    zip bootstrap executed ✓"

echo "==> [4/5] Invoking ProvidedAl2023InlineHandler — expecting inline Code.ZipFile rejection"
RESULT_3=""
if RESULT_3=$(${CDKL} invoke CdkLocalInvokeProvidedFixture/ProvidedAl2023InlineHandler --no-pull 2>&1); then
  echo "FAIL: expected non-zero exit on inline provided.al2023, got success: ${RESULT_3}"
  exit 1
fi
echo "${RESULT_3}" | grep -q "Inline 'Code.ZipFile' is not supported" || {
  echo "FAIL: expected 'Inline Code.ZipFile is not supported' message, got:"
  echo "${RESULT_3}"
  exit 1
}
echo "${RESULT_3}" | grep -q "Code.fromAsset" || {
  echo "FAIL: expected 'Code.fromAsset' routing in message, got:"
  echo "${RESULT_3}"
  exit 1
}
echo "    rejection ✓"

echo "==> [5/5] Invoking Go1xHandler — expecting go1.x deprecation message"
RESULT_4=""
if RESULT_4=$(${CDKL} invoke CdkLocalInvokeProvidedFixture/Go1xHandler --no-pull 2>&1); then
  echo "FAIL: expected non-zero exit on go1.x, got success: ${RESULT_4}"
  exit 1
fi
echo "${RESULT_4}" | grep -q "go1.x" || {
  echo "FAIL: expected message naming go1.x, got:"
  echo "${RESULT_4}"
  exit 1
}
echo "${RESULT_4}" | grep -q "PROVIDED_AL2023" || {
  echo "FAIL: expected migration pointer to PROVIDED_AL2023, got:"
  echo "${RESULT_4}"
  exit 1
}
echo "    deprecation ✓"

echo ""
echo "==> All 5 local-invoke provided.* + go1.x tests passed"
