#!/usr/bin/env bash

set -euo pipefail

# Source before the `cd`: a relative ${BASH_SOURCE[0]} stops resolving once the cwd changes.
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/image-cleanup.sh"

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
NODE_IMAGE="public.ecr.aws/docker/library/node:22-alpine"
HOST_PORT=8190
EXPECTED_PAYLOAD="OVERRIDE_OK_PER_SERVICE_659"

LOG_FILE="$(mktemp)"
CDKL_PID=""

term_server() {
  if [[ -n "${CDKL_PID:-}" ]] && kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "==> Sending SIGTERM to cdk-local (pid ${CDKL_PID})"
    kill -TERM "${CDKL_PID}" 2>/dev/null || true
    for _ in $(seq 1 120); do
      kill -0 "${CDKL_PID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${CDKL_PID}" 2>/dev/null; then
      echo "==> cdk-local did not exit within 120s; SIGKILL"
      kill -KILL "${CDKL_PID}" 2>/dev/null || true
    fi
  fi
  CDKL_PID=""
}

cleanup() {
  term_server
  docker ps -a --filter "name=cdkl-" --format '{{.ID}}' \
    | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-" --format '{{.ID}}' \
    | xargs -r docker network rm >/dev/null 2>&1 || true
  rm -f "${LOG_FILE}"
  # `docker image rm` is unforced, so run it after the container sweep has released the tags.
  integ_image_cleanup_run
}
trap cleanup EXIT INT TERM

echo "==> Pre-test orphan sweep"
docker ps -a --filter "name=cdkl-" --format '{{.ID}}' \
  | xargs -r docker rm -f >/dev/null 2>&1 || true
docker network ls --filter "name=cdkl-" --format '{{.ID}}' \
  | xargs -r docker network rm >/dev/null 2>&1 || true

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

# Snapshot after the daemon check; pulls matching the filter must precede it or cleanup deletes
# them.
integ_image_cleanup_init 'cdkl-override-*'

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${NODE_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo ""
echo "==> Phase 1: boot with --image-override (host port ${HOST_PORT})"
${CDKL} start-service CdkLocalStartServiceImageOverrideFixture:AppService \
  --image-override AppService=./webapp/Dockerfile \
  --image-build-arg "AppService:OVERRIDE_PAYLOAD=${EXPECTED_PAYLOAD}" \
  --no-interactive-overrides \
  --no-pull \
  --host-port "8080=${HOST_PORT}" \
  --container-host 127.0.0.1 \
  >"${LOG_FILE}" 2>&1 &
CDKL_PID=$!

echo "==> Waiting for boot banner (up to 240s; first boot builds the override image)"
BOOTED=0
for _ in $(seq 1 240); do
  if grep -q "Service(s) running:" "${LOG_FILE}" 2>/dev/null; then
    BOOTED=1
    break
  fi
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "FAIL: cdk-local exited before reaching the boot banner"
    echo "----- service output -----"
    cat "${LOG_FILE}"
    echo "--------------------------"
    exit 1
  fi
  sleep 1
done
if [[ "${BOOTED}" -ne 1 ]]; then
  echo "FAIL: service did not reach the boot banner within 240s"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi

echo "==> Asserting the short 'AppService' key matched the pinned target (issue #659)"
if grep -q "is not in the pinned-target set" "${LOG_FILE}"; then
  echo "FAIL: --image-override AppService=... was not matched to the pinned target"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    [short service key matched] OK"

echo "==> Asserting the override-build log line surfaced"
if ! grep -qE "Building override image for [^ ]*AppService from '/[^']*/local-start-service-image-override/webapp/Dockerfile'" "${LOG_FILE}"; then
  echo "FAIL: 'Building override image for ... AppService ... from <abs>/webapp/Dockerfile' line not found"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    [override build log] OK"

echo "==> Asserting the pinned-image WARN did NOT fire for AppService (override covered it)"
if grep -q ".*AppService.*: running image is pinned to a deployed registry" "${LOG_FILE}"; then
  echo "FAIL: pinned-image WARN fired for AppService despite --image-override coverage"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    [pinned-image WARN suppressed for AppService] OK"

echo "==> Curl-ing the override webapp on http://127.0.0.1:${HOST_PORT}/"
URL="http://127.0.0.1:${HOST_PORT}/"
PHASE1_OK=0
PHASE1_RESP=""
for _ in $(seq 1 90); do
  if PHASE1_RESP=$(curl -sf --max-time 3 "${URL}" 2>&1); then
    if [[ "${PHASE1_RESP}" == "${EXPECTED_PAYLOAD}" ]]; then
      PHASE1_OK=1
      break
    fi
  fi
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "FAIL: cdk-local exited while waiting for the override webapp to serve"
    echo "----- service output -----"
    cat "${LOG_FILE}"
    echo "--------------------------"
    exit 1
  fi
  sleep 1
done
if [[ "${PHASE1_OK}" -ne 1 ]]; then
  echo "FAIL: override webapp never returned '${EXPECTED_PAYLOAD}' within 90s (last response: '${PHASE1_RESP}')"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    [GET / -> ${EXPECTED_PAYLOAD}] OK"

echo "==> SIGTERM cdk-local and assert clean teardown"
term_server

LEAKED_CONTAINERS=$(docker ps -a --filter "name=cdkl-" --format '{{.Names}}' | wc -l | tr -d ' ')
LEAKED_NETS=$(docker network ls --filter "name=cdkl-" --format '{{.Name}}' | wc -l | tr -d ' ')
if [[ "${LEAKED_CONTAINERS}" -ne 0 ]]; then
  echo "FAIL: ${LEAKED_CONTAINERS} container(s) leaked post-teardown:"
  docker ps -a --filter "name=cdkl-" --format '{{.Names}}'
  exit 1
fi
if [[ "${LEAKED_NETS}" -ne 0 ]]; then
  echo "FAIL: ${LEAKED_NETS} network(s) leaked post-teardown:"
  docker network ls --filter "name=cdkl-" --format '{{.Name}}'
  exit 1
fi
echo "    [clean teardown] OK"

echo ""
echo "==> Phase 2: --strict-overrides with a BadService override -> non-zero exit"
LOG_FILE_STRICT="$(mktemp)"
set +e
${CDKL} start-service CdkLocalStartServiceImageOverrideFixture:AppService \
  --strict-overrides \
  --image-override BadService=./webapp/Dockerfile \
  --no-interactive-overrides \
  --no-pull \
  --host-port "8080=$((HOST_PORT + 1))" \
  --container-host 127.0.0.1 \
  >"${LOG_FILE_STRICT}" 2>&1
STRICT_EXIT=$?
set -e

if [[ "${STRICT_EXIT}" -eq 0 ]]; then
  echo "FAIL: expected --strict-overrides boot to exit non-zero; got exit 0"
  echo "----- service output -----"
  cat "${LOG_FILE_STRICT}"
  echo "--------------------------"
  rm -f "${LOG_FILE_STRICT}"
  exit 1
fi
echo "    [exit ${STRICT_EXIT}] OK (non-zero as expected)"

if ! grep -q "strict-overrides set, but" "${LOG_FILE_STRICT}"; then
  echo "FAIL: the --strict-overrides error message was not surfaced"
  echo "----- service output -----"
  cat "${LOG_FILE_STRICT}"
  echo "--------------------------"
  rm -f "${LOG_FILE_STRICT}"
  exit 1
fi
if ! grep -qE "pinned target\(s\) remain uncovered" "${LOG_FILE_STRICT}"; then
  echo "FAIL: strict-overrides error did not name the uncovered pinned target(s)"
  cat "${LOG_FILE_STRICT}"
  rm -f "${LOG_FILE_STRICT}"
  exit 1
fi
echo "    [strict-overrides error names the uncovered pinned target] OK"

if grep -q "Booting replica" "${LOG_FILE_STRICT}"; then
  echo "FAIL: --strict-overrides let a replica boot before refusing"
  cat "${LOG_FILE_STRICT}"
  rm -f "${LOG_FILE_STRICT}"
  exit 1
fi
echo "    [strict-overrides refused before any replica booted] OK"
rm -f "${LOG_FILE_STRICT}"

echo ""
echo "==> Phase 3: same-stack ECR image + --image-context + --env-vars over a secret (#847/#848)"
SAME_STACK_PORT=$((HOST_PORT + 2))
SAME_STACK_EXPECTED="SAME_STACK_ECR_847|local-848"
ENV_FILE="$(mktemp)"
printf '{"api":{"DB_USER":"local-848"}}\n' >"${ENV_FILE}"
: >"${LOG_FILE}"
${CDKL} start-service CdkLocalStartServiceImageOverrideFixture:SameStackService \
  --image-override SameStackService=./monorepo/apps/api/Dockerfile \
  --image-context SameStackService=./monorepo \
  --env-vars "${ENV_FILE}" \
  --no-interactive-overrides \
  --no-pull \
  --host-port "8080=${SAME_STACK_PORT}" \
  --container-host 127.0.0.1 \
  >"${LOG_FILE}" 2>&1 &
CDKL_PID=$!

BOOTED=0
for _ in $(seq 1 240); do
  if grep -q "Service(s) running:" "${LOG_FILE}" 2>/dev/null; then
    BOOTED=1
    break
  fi
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "FAIL: cdk-local exited before the same-stack ECR service booted"
    echo "----- service output -----"
    cat "${LOG_FILE}"
    echo "--------------------------"
    rm -f "${ENV_FILE}"
    exit 1
  fi
  sleep 1
done
if [[ "${BOOTED}" -ne 1 ]]; then
  echo "FAIL: same-stack ECR service did not reach the boot banner within 240s"
  cat "${LOG_FILE}"
  rm -f "${ENV_FILE}"
  exit 1
fi

if grep -qE "is not in the pinned-target set|EcsTaskResolutionError|Secrets Manager" "${LOG_FILE}"; then
  echo "FAIL: the same-stack ECR override was dropped, or the secret was resolved against AWS"
  cat "${LOG_FILE}"
  rm -f "${ENV_FILE}"
  exit 1
fi
if grep -q "references a same-stack AWS::ECR::Repository" "${LOG_FILE}"; then
  echo "FAIL: the needs-state WARN fired although --image-override covers the service"
  cat "${LOG_FILE}"
  rm -f "${ENV_FILE}"
  exit 1
fi
echo "    [same-stack ECR pinned + covered, no secret lookup] OK"

PHASE3_OK=0
PHASE3_RESP=""
for _ in $(seq 1 90); do
  if PHASE3_RESP=$(curl -sf --max-time 3 "http://127.0.0.1:${SAME_STACK_PORT}/" 2>&1); then
    if [[ "${PHASE3_RESP}" == "${SAME_STACK_EXPECTED}" ]]; then
      PHASE3_OK=1
      break
    fi
  fi
  sleep 1
done
if [[ "${PHASE3_OK}" -ne 1 ]]; then
  echo "FAIL: same-stack ECR service never returned '${SAME_STACK_EXPECTED}' (last: '${PHASE3_RESP}')"
  cat "${LOG_FILE}"
  rm -f "${ENV_FILE}"
  exit 1
fi
echo "    [GET / -> ${SAME_STACK_EXPECTED}] OK"
term_server

echo ""
echo "==> Phase 4: same-stack ECR image without --image-override -> refused before boot"
LOG_FILE_NOOV="$(mktemp)"
# A per-run cluster name, so docker events show only networks this refusal would create.
NOOV_CLUSTER="cdkl-1065-$$"
NOOV_SINCE="$(date +%s)"
set +e
${CDKL} start-service CdkLocalStartServiceImageOverrideFixture:SameStackService \
  --cluster "${NOOV_CLUSTER}" \
  --env-vars "${ENV_FILE}" \
  --no-interactive-overrides \
  --no-pull \
  --host-port "8080=${SAME_STACK_PORT}" \
  --container-host 127.0.0.1 \
  >"${LOG_FILE_NOOV}" 2>&1
NOOV_EXIT=$?
set -e
rm -f "${ENV_FILE}"
if [[ "${NOOV_EXIT}" -eq 0 ]]; then
  echo "FAIL: expected the uncovered same-stack ECR service to exit non-zero"
  cat "${LOG_FILE_NOOV}"
  rm -f "${LOG_FILE_NOOV}"
  exit 1
fi
if ! grep -q "references same-stack ECR repository" "${LOG_FILE_NOOV}" \
  || ! grep -q "pass --image-override" "${LOG_FILE_NOOV}"; then
  echo "FAIL: the refusal did not name the same-stack repository and the --image-override remedy"
  cat "${LOG_FILE_NOOV}"
  rm -f "${LOG_FILE_NOOV}"
  exit 1
fi
if grep -q "Booting replica" "${LOG_FILE_NOOV}"; then
  echo "FAIL: a replica booted before the uncovered same-stack ECR image was refused"
  cat "${LOG_FILE_NOOV}"
  rm -f "${LOG_FILE_NOOV}"
  exit 1
fi
rm -f "${LOG_FILE_NOOV}"
# `--until` is one second ahead because event timestamps are finer than seconds.
NOOV_EVENTS="$(docker events --since "${NOOV_SINCE}" --until "$(( $(date +%s) + 1 ))" \
  --filter type=network --filter event=create --format '{{.Actor.Attributes.name}}')"
if grep -qF "${NOOV_CLUSTER}-svc-" <<<"${NOOV_EVENTS}"; then
  echo "FAIL: the shared service network was created before the uncovered image was refused"
  echo "${NOOV_EVENTS}"
  exit 1
fi
echo "    [uncovered same-stack ECR refused before boot, remedy names --image-override] OK"

docker ps -a --filter "name=cdkl-" --format '{{.ID}}' \
  | xargs -r docker rm -f >/dev/null 2>&1 || true
docker network ls --filter "name=cdkl-" --format '{{.ID}}' \
  | xargs -r docker network rm >/dev/null 2>&1 || true

echo ""
echo "==> local-start-service-image-override integ PASSED"
