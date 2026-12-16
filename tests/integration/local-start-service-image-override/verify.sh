#!/usr/bin/env bash
# verify.sh — local-start-service-image-override integ test
# (issues #238 / #240 / #244)
#
# Exercises `cdkl start-service --image-override` against a service
# whose container image is a clearly-fake ECR URI
# (`123456789012.dkr.ecr.us-east-1.amazonaws.com/cdkl-integ-placeholder:v1`).
# Without `--image-override`, the boot path detects the URI as
# "pinned to a deployed registry" and would refuse / fail to pull it.
# With `--image-override AppService=./webapp/Dockerfile`, the override
# engine substitutes a local Node Alpine build that replies with the
# per-service build arg `--image-build-arg AppService:OVERRIDE_PAYLOAD=...`
# baked in, proving the override path:
#
#   0. Matched the bare `AppService` key to the stack-qualified target
#      (issue #659) — for the override AND the per-service build arg.
#   1. Detected the placeholder URI as pinned ("running image is
#      pinned to a deployed registry" WARN does NOT fire for
#      AppService because the override covered it).
#   2. Logged `Building override image for AppService ...` ahead of
#      `docker build`.
#   3. Booted the replica from the OVERRIDE image (request returns
#      that payload, NOT a placeholder-image pull error).
#   4. SIGTERM tears every cdkl-* container + network down with no
#      orphans.
#
# Phases 3-4 (issues #847 / #848): a same-stack ECR repository image is
# overridden from a monorepo Dockerfile with `--image-context`, and an
# `--env-vars` value replaces a literal-ARN secret with no AWS call; without
# the override the service is refused before any replica boots.
#
# Bonus second invocation: `--strict-overrides --image-override
# BadService=./webapp/Dockerfile`. `BadService` is NOT a real target
# so the engine's Stage 1 WARN ignores it; the real `AppService`
# remains uncovered; `enforceStrictOverrides` then throws with the
# message "--strict-overrides set, but 1 pinned target(s) remain
# uncovered: <target>." Asserts the boot exits non-zero with that
# message.
#
# Run via `/run-integ local-start-service-image-override` (recommended)
# or directly:
#
#     bash tests/integration/local-start-service-image-override/verify.sh
#
# Requires Docker. No AWS deploy.

set -euo pipefail

# --- built-image cleanup (issue #603) ---------------------------------------
# Sourced BEFORE the `cd` below, matching the idiom the other _lib consumers
# use: `${BASH_SOURCE[0]}` holds the path this script was INVOKED with, so it
# stops resolving the moment the cwd changes.
# Namespace(s) for this fixture: `--image-override` builds a local-only tag; the service's own image is a placeholder ECR URI rather than a CDK asset, so `cdkl-run-task-*` is never built here.
# The snapshot/delta primitive is shared because it DELETES images on a daemon
# other lanes share; see tests/integration/_lib/image-cleanup.sh for why it is
# not copied per fixture and what it deliberately fails closed on.
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/image-cleanup.sh"

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
NODE_IMAGE="public.ecr.aws/docker/library/node:22-alpine"
HOST_PORT=8190
# Issue #659 — the payload the override webapp serves comes from the
# PER-SERVICE build arg below, so a response equal to it proves the short
# `AppService` key reached both the override AND the per-service overlay.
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
  # LAST: `docker image rm` is unforced, so it must run after the container
  # sweep above has released the tags.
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

# Snapshot AFTER the daemon check, so a docker-down run fails at the friendly
# step above and the `[ -f ]` guard makes the cleanup a no-op.
#
# The `docker pull`s below run AFTER this snapshot, which looks unsafe and is
# not: they pull `amazon/...` and `public.ecr.aws/...` base images, none of
# which can match this fixture's `cdkl-*` reference filter, so they cannot
# enter the delta. If you ever widen the filter or add a pull INTO the
# namespace, move it above this line -- otherwise the cleanup would delete a
# shared base image that other fixtures and other lanes depend on.
integ_image_cleanup_init 'cdkl-override-*'

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${NODE_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

# -----------------------------------------------------------------------
# PHASE 1 — `--image-override AppService=./webapp/Dockerfile` boots the
# service from the local override; the placeholder ECR URI is never
# pulled. Asserts the override build log, the per-service payload response,
# and clean teardown.
# -----------------------------------------------------------------------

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
# The target is passed stack-qualified while the override names the bare
# service, which is the documented form. The pinned set is keyed by the target
# string, so a key that is not resolved through the service's aliases is
# dropped with this Stage 1 WARN and the placeholder image is pulled instead.
if grep -q "is not in the pinned-target set" "${LOG_FILE}"; then
  echo "FAIL: --image-override AppService=... was not matched to the pinned target"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    [short service key matched] OK"

echo "==> Asserting the override-build log line surfaced"
# The engine logs `Building override image for <target> from '<path>' (tag=...)...`
# before kicking off `docker build`. Match on the prefix + the
# AppService target name so we know the boot path picked the right
# target.
# The engine logs the Dockerfile as the ABSOLUTE path it resolved the
# relative `./webapp/Dockerfile` argument to.
if ! grep -qE "Building override image for [^ ]*AppService from '/[^']*/local-start-service-image-override/webapp/Dockerfile'" "${LOG_FILE}"; then
  echo "FAIL: 'Building override image for ... AppService ... from <abs>/webapp/Dockerfile' line not found"
  echo "----- service output -----"
  cat "${LOG_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    [override build log] OK"

echo "==> Asserting the pinned-image WARN did NOT fire for AppService (override covered it)"
# The boot WARN ("running image is pinned to a deployed registry") only
# fires for pinned targets the override engine did NOT cover. AppService
# is covered, so the WARN must NOT name it. (We intentionally do not
# scan for the WARN line in general — a future template tweak could
# add a different pinned target — only for AppService specifically.)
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

# -----------------------------------------------------------------------
# PHASE 2 — `--strict-overrides --image-override BadService=./webapp/Dockerfile`.
# `BadService` is NOT a real target; the engine's Stage 1 logs a WARN and
# ignores the mapping. The real `AppService` remains uncovered, so
# `enforceStrictOverrides` throws `LocalStartServiceError` with
# "--strict-overrides set, but 1 pinned target(s) remain uncovered".
# Assert the process exits non-zero with the expected message.
# -----------------------------------------------------------------------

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

# The guard must refuse BEFORE any replica boots: under `--no-pull` a boot
# attempt fails on the placeholder image instead of naming the strict guard.
if grep -q "Booting replica" "${LOG_FILE_STRICT}"; then
  echo "FAIL: --strict-overrides let a replica boot before refusing"
  cat "${LOG_FILE_STRICT}"
  rm -f "${LOG_FILE_STRICT}"
  exit 1
fi
echo "    [strict-overrides refused before any replica booted] OK"
rm -f "${LOG_FILE_STRICT}"

# -----------------------------------------------------------------------
# PHASE 3 — issues #847 / #848. `SameStackService` runs an image from a
# SAME-STACK `AWS::ECR::Repository` (no URI without deployed state) and
# declares a Secrets entry whose ValueFrom is a literal Secrets Manager ARN in
# an unreachable account. `--image-override` + `--image-context` build it from
# a monorepo Dockerfile below its context, and `--env-vars` gives the
# secret's key, so the service boots with no state and no AWS call. The
# response `<shared payload>|<DB_USER>` proves all three: the build context
# was the monorepo root, the override image booted, and the override value
# (not a fetched secret) reached the container.
# -----------------------------------------------------------------------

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

# -----------------------------------------------------------------------
# PHASE 4 — the same service WITHOUT an override is refused with the
# needs-state remedy (now naming --image-override) before any replica boots.
# -----------------------------------------------------------------------

echo ""
echo "==> Phase 4: same-stack ECR image without --image-override -> refused before boot"
LOG_FILE_NOOV="$(mktemp)"
# go-to-k/cdk-local#1065: this run's own cluster, so the docker events below
# show only the shared network THIS refusal would have created.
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
# go-to-k/cdk-local#1065: refused BEFORE the shared network exists, not after
# it was created and torn down again (a leftover check cannot see that).
# `--until` one second ahead: timestamps compare finer than seconds.
NOOV_EVENTS="$(docker events --since "${NOOV_SINCE}" --until "$(( $(date +%s) + 1 ))" \
  --filter type=network --filter event=create --format '{{.Actor.Attributes.name}}')"
if grep -qF "${NOOV_CLUSTER}-svc-" <<<"${NOOV_EVENTS}"; then
  echo "FAIL: the shared service network was created before the uncovered image was refused"
  echo "${NOOV_EVENTS}"
  exit 1
fi
echo "    [uncovered same-stack ECR refused before boot, remedy names --image-override] OK"

# Defense-in-depth: a non-zero boot exit shouldn't leave orphans, but
# sweep just in case.
docker ps -a --filter "name=cdkl-" --format '{{.ID}}' \
  | xargs -r docker rm -f >/dev/null 2>&1 || true
docker network ls --filter "name=cdkl-" --format '{{.ID}}' \
  | xargs -r docker network rm >/dev/null 2>&1 || true

echo ""
echo "==> local-start-service-image-override integ PASSED"
