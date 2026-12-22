#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
BASE_IMAGE="public.ecr.aws/lambda/nodejs:20"

EXPECTED_BUILD_ARG="compiled-in-from-cdk"
EXPECTED_SECRET_SHA=$(sha256sum docker/secret.txt | cut -d' ' -f1)

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${BASE_IMAGE} (one-time, ~600MB)"
docker pull "${BASE_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

# Lanes share Docker: touch only this fixture's tag. The probe's tag line is INFO-level, so pin
# the log level.
IMAGES_BEFORE="$(docker image ls --filter 'reference=cdkl-invoke-*' \
  --format '{{.Repository}}:{{.Tag}}' | sort)"
OWN_TAG="$(CDKL_LOG_LEVEL=info ${CDKL} invoke CdkLocalInvokeBuildkitFixture/BuildkitHandler \
  --no-pull --no-build 2>&1 | grep -oE 'cdkl-invoke-[0-9a-f]+' | head -1 || true)"
if [[ -z "${OWN_TAG}" ]]; then
  echo "FAIL: could not resolve this fixture's cdkl-invoke-* tag from the --no-build probe"
  exit 1
fi
OWN_TAG="${OWN_TAG}:latest"
echo "==> This fixture's image tag: ${OWN_TAG}"

remove_own_image() {
  # -f fallback: a stopped leftover container blocks a plain rm; safe because the tag is this
  # fixture's own.
  docker image rm "${OWN_TAG}" >/dev/null 2>&1 \
    || docker image rm -f "${OWN_TAG}" >/dev/null 2>&1 || true
}

echo "==> Force-rebuilding (clear this fixture's stale image so --secret / --target are re-exercised)"
remove_own_image
trap remove_own_image EXIT
if docker image inspect "${OWN_TAG}" >/dev/null 2>&1; then
  echo "FAIL: ${OWN_TAG} still present after removal — cannot guarantee a fresh build"
  echo "      (a container — running or stopped — may still hold it; remove it and re-run)"
  exit 1
fi
# Drop the removed tag from the snapshot, or a leftover makes the rebuild look not new.
IMAGES_BEFORE="$(printf '%s\n' "${IMAGES_BEFORE}" | grep -vxF "${OWN_TAG}" || true)"
echo "    ✓ ${OWN_TAG} absent — any appearance below is a build from THIS run"


echo "==> [1/3] Building + invoking BuildkitHandler (exercises every BuildKit feature)"
CDKL_RC_1=0
${CDKL} invoke CdkLocalInvokeBuildkitFixture/BuildkitHandler --no-pull >/tmp/cdkl-buildkit-1.log 2>&1 || CDKL_RC_1=$?
if [ "${CDKL_RC_1}" -ne 0 ]; then
  echo "[verify] cdkl invoke exited ${CDKL_RC_1}; log follows:" >&2
  cat /tmp/cdkl-buildkit-1.log >&2
fi
RESULT_1=$(grep -E '"(buildArg|secretSha|fromBuildkitImage)"' /tmp/cdkl-buildkit-1.log | tail -1 || true)
echo "    response: ${RESULT_1}"

echo "${RESULT_1}" | grep -q "\"buildArg\":\"${EXPECTED_BUILD_ARG}\"" || {
  echo "FAIL: --build-arg did not flow through. Expected buildArg=${EXPECTED_BUILD_ARG}"
  echo "      response: ${RESULT_1}"
  cat /tmp/cdkl-buildkit-1.log
  exit 1
}
echo "${RESULT_1}" | grep -q "\"secretSha\":\"${EXPECTED_SECRET_SHA}\"" || {
  echo "FAIL: --secret did not flow through. Expected secretSha=${EXPECTED_SECRET_SHA}"
  echo "      response: ${RESULT_1}"
  cat /tmp/cdkl-buildkit-1.log
  exit 1
}
echo "${RESULT_1}" | grep -q '"multiStageTarget":"final"' || {
  echo "FAIL: multi-stage --target final did not run (app.js missing from image)"
  cat /tmp/cdkl-buildkit-1.log
  exit 1
}
echo "${RESULT_1}" | grep -q '"greeting":"hello-buildkit"' || {
  echo "FAIL: GREETING env var did not flow through"
  cat /tmp/cdkl-buildkit-1.log
  exit 1
}
echo "    ✓ build-arg=${EXPECTED_BUILD_ARG}"
echo "    ✓ secret-sha=${EXPECTED_SECRET_SHA}"
echo "    ✓ multi-stage --target=final"

echo "==> [2/3] Verifying secret content NEVER baked into image layers (security property of --secret)"
SECRET_LITERAL=$(cat docker/secret.txt | head -1)
CDKL_TAG="${OWN_TAG}"
if ! docker image inspect "${CDKL_TAG}" >/dev/null 2>&1; then
  echo "FAIL: ${CDKL_TAG} absent after the invoke — build did not happen this run"
  exit 1
fi
if ! docker image ls --filter 'reference=cdkl-invoke-*' --format '{{.Repository}}:{{.Tag}}' \
     | sort | comm -13 <(printf '%s\n' "${IMAGES_BEFORE}") - | grep -qxF "${CDKL_TAG}"; then
  echo "FAIL: ${CDKL_TAG} is not a NEW tag since the pre-run snapshot — build did not happen this run"
  exit 1
fi
echo "    ✓ ${CDKL_TAG} is new since the pre-run snapshot (a real build ran)"
TMP_DUMP=$(mktemp)
trap 'rm -rf "${TMP_DUMP}"; remove_own_image' EXIT
docker save "${CDKL_TAG}" | tar -t 2>/dev/null > "${TMP_DUMP}"
if docker save "${CDKL_TAG}" 2>/dev/null | grep -aq "${SECRET_LITERAL}"; then
  echo "FAIL: secret literal '${SECRET_LITERAL}' found in image layers — --mount=type=secret is leaking!"
  exit 1
fi
echo "    ✓ secret content absent from all image layers"

echo "==> [3/3] Re-invoking under --no-build to confirm tag stability"
CDKL_RC_3=0
${CDKL} invoke CdkLocalInvokeBuildkitFixture/BuildkitHandler --no-pull --no-build >/tmp/cdkl-buildkit-3.log 2>&1 || CDKL_RC_3=$?
if [ "${CDKL_RC_3}" -ne 0 ]; then
  echo "[verify] cdkl invoke exited ${CDKL_RC_3}; log follows:" >&2
  cat /tmp/cdkl-buildkit-3.log >&2
fi
RESULT_3=$(grep -E '"buildArg"' /tmp/cdkl-buildkit-3.log | tail -1 || true)
echo "${RESULT_3}" | grep -q "\"buildArg\":\"${EXPECTED_BUILD_ARG}\"" || {
  echo "FAIL: --no-build re-invocation did not pick up the same baked image"
  cat /tmp/cdkl-buildkit-3.log
  exit 1
}
echo "    ✓ --no-build reused the cached tag"

rm -f /tmp/cdkl-buildkit-1.log /tmp/cdkl-buildkit-3.log

echo "==> Cleanup: removing the image built by this run (${OWN_TAG})"
remove_own_image

echo ""
echo "==> All 3 BuildKit-Dockerfile checks passed"
echo "    Every BuildKit feature this PR forwards is end-to-end verified:"
echo "    - # syntax=docker/dockerfile:1"
echo "    - multi-stage --target final"
echo "    - --build-arg GREETING_BUILD_ARG=${EXPECTED_BUILD_ARG}"
echo "    - heredocs (RUN <<EOF)"
echo "    - RUN --mount=type=cache"
echo "    - RUN --mount=type=secret id=mysecret (sha256=${EXPECTED_SECRET_SHA})"
