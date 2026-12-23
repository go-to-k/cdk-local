#!/usr/bin/env bash

set -euo pipefail

# Source before the `cd`: `${BASH_SOURCE[0]}` is relative to the invocation cwd.
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/image-cleanup.sh"

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"
PROBE_CONTAINER="cdkl-integ-svc-watch-multi-probe"

SERVER_SH="webapp/server.sh"
SERVER_SH_BACKUP="$(mktemp)"
cp "${SERVER_SH}" "${SERVER_SH_BACKUP}"
DOCKERFILE="webapp/Dockerfile"
DOCKERFILE_BACKUP="$(mktemp)"
cp "${DOCKERFILE}" "${DOCKERFILE_BACKUP}"
PROBE2_CONTAINER="${PROBE_CONTAINER}-rebuild"
PROBE3_CONTAINER="${PROBE_CONTAINER}-crash"

LOG_FILE="$(mktemp)"
PROBE_LOG="$(mktemp)"
CDKL_PID=""

term_server() {
  if [[ -n "${CDKL_PID:-}" ]] && kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "==> Sending SIGTERM to cdk-local (pid ${CDKL_PID})"
    kill -TERM "${CDKL_PID}" 2>/dev/null || true
    for _ in $(seq 1 180); do
      kill -0 "${CDKL_PID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${CDKL_PID}" 2>/dev/null; then
      echo "==> cdk-local did not exit within 180s; SIGKILL"
      kill -KILL "${CDKL_PID}" 2>/dev/null || true
    fi
  fi
}

stop_probe() {
  if docker ps -a --filter "name=${PROBE_CONTAINER}" --format '{{.Names}}' | grep -q .; then
    docker rm -f "${PROBE_CONTAINER}" >/dev/null 2>&1 || true
  fi
  docker rm -f "${PROBE2_CONTAINER}" >/dev/null 2>&1 || true
  docker rm -f "${PROBE3_CONTAINER}" >/dev/null 2>&1 || true
}

restore_source() {
  if [[ -f "${SERVER_SH_BACKUP}" ]]; then
    cp "${SERVER_SH_BACKUP}" "${SERVER_SH}"
    rm -f "${SERVER_SH_BACKUP}"
  fi
  if [[ -f "${DOCKERFILE_BACKUP}" ]]; then
    cp "${DOCKERFILE_BACKUP}" "${DOCKERFILE}"
    rm -f "${DOCKERFILE_BACKUP}"
  fi
}

cleanup() {
  stop_probe
  term_server
  restore_source
  docker ps -a --filter "name=cdkl-" --format '{{.ID}}' \
    | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-" --format '{{.ID}}' \
    | xargs -r docker network rm >/dev/null 2>&1 || true
  rm -f "${LOG_FILE}" "${PROBE_LOG}"
  # Must run after the container sweep: `docker image rm` is unforced.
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

# Snapshot after the daemon check. A pull matching `cdkl-run-task-*` must precede it, or cleanup deletes a
# shared image.
integ_image_cleanup_init 'cdkl-run-task-*'

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${BUSYBOX_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

reload_count() {
  local n
  n=$(grep -c "Detected source change" "${LOG_FILE}" 2>/dev/null) || n=0
  echo "${n}"
}
reload_complete_count() {
  local n
  n=$(grep -c "Reload complete" "${LOG_FILE}" 2>/dev/null) || n=0
  echo "${n}"
}
rolling_swap_count() {
  # Match both rebuild and soft-reload completion lines; either path is a valid reload.
  local n
  n=$(grep -cE \
    "Rolling replica .*(swap complete|single-replica reload complete)|Soft-reloaded replica .*restart \+ TCP-ready probe complete" \
    "${LOG_FILE}" 2>/dev/null) || n=0
  echo "${n}"
}

echo "==> Booting 2-replica service with --watch"
${CDKL} start-service CdkLocalStartServiceWatchMultiFixture:WebService \
  --watch \
  --no-pull \
  --container-host 127.0.0.1 \
  >"${LOG_FILE}" 2>&1 &
CDKL_PID=$!

echo "==> Waiting for boot banner (up to 240s; 2 replicas + asset build take longer)"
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
  cat "${LOG_FILE}"
  exit 1
fi

if ! grep -q "Booting replica 0" "${LOG_FILE}"; then
  echo "FAIL: expected to see 'Booting replica 0' in the boot log"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -q "Booting replica 1" "${LOG_FILE}"; then
  echo "FAIL: expected to see 'Booting replica 1' in the boot log"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [2 replicas booted] OK"

SHARED_NET=$(docker network ls --filter "name=cdkl-svc-" --format '{{.Name}}' | head -1)
if [[ -z "${SHARED_NET}" ]]; then
  echo "FAIL: no cdkl-svc-* network found after boot"
  docker network ls --format 'table {{.ID}}\t{{.Name}}'
  exit 1
fi
echo "==> Shared service network: ${SHARED_NET}"

echo "==> Starting probe sidecar (busybox, wget loop against http://srv:8080/)"
docker run -d --rm --network "${SHARED_NET}" --name "${PROBE_CONTAINER}" \
  "${BUSYBOX_IMAGE}" \
  sh -c 'while true; do out=$(wget -q -O - --timeout=2 http://srv:8080/ 2>&1); if [ -z "$out" ]; then echo FAIL; else echo "$out"; fi; sleep 0.05; done' \
  >/dev/null

sleep 2

BASELINE=$(docker logs "${PROBE_CONTAINER}" 2>&1 || true)
BASELINE_FAIL=$(printf '%s\n' "${BASELINE}" | grep -c '^FAIL$' || true)
BASELINE_V1=$(printf '%s\n' "${BASELINE}" | grep -c '^v1$' || true)
echo "    baseline samples: v1=${BASELINE_V1}, FAIL=${BASELINE_FAIL}"
if [[ "${BASELINE_V1}" -lt 5 ]]; then
  echo "FAIL: probe captured fewer than 5 baseline v1 responses; the Service Connect DNS alias may not be wired"
  echo "----- probe log -----"
  echo "${BASELINE}"
  echo "----- cdkl log -----"
  cat "${LOG_FILE}"
  exit 1
fi
if [[ "${BASELINE_FAIL}" -ne 0 ]]; then
  echo "FAIL: probe captured FAIL responses BEFORE any reload — Service Connect DNS or probe wiring is broken"
  echo "----- probe log -----"
  echo "${BASELINE}"
  exit 1
fi
echo "    [baseline: all v1, zero FAIL] OK"

echo "==> Editing webapp/server.sh (v1 -> v2) to trigger a rolling deploy"
cat >"${SERVER_SH}" <<'EOF'
#!/bin/sh
# server.sh — mutated to v2 by verify.sh
set -eu
VERSION=v2
mkdir -p /www
printf '%s' "${VERSION}" > /www/index.html
exec httpd -f -p 8080 -h /www
EOF
chmod +x "${SERVER_SH}"

echo "==> Asserting the watcher detected the source change"
DETECTED=0
for _ in $(seq 1 60); do
  if [[ "$(reload_count)" -ge 1 ]]; then
    DETECTED=1
    break
  fi
  sleep 0.5
done
if [[ "${DETECTED}" -eq 0 ]]; then
  echo "FAIL: source edit did not trigger a reload within 30s"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [source change detected] OK"

echo "==> Waiting for the reload-complete marker (asset rebuild + 2 rolling swaps)"
COMPLETED=0
for _ in $(seq 1 360); do
  if [[ "$(reload_complete_count)" -ge 1 ]]; then
    COMPLETED=1
    break
  fi
  sleep 1
done
if [[ "${COMPLETED}" -eq 0 ]]; then
  echo "FAIL: reload did not complete within 360s"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [reload complete] OK"

SWAPS=$(rolling_swap_count)
echo "==> Rolling swaps observed: ${SWAPS} (expect 2)"
if [[ "${SWAPS}" -ne 2 ]]; then
  echo "FAIL: expected 2 'swap complete' log lines, got ${SWAPS}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [2 swaps observed] OK"

# A timed-out readiness probe still re-publishes the replica, so the swap count alone cannot catch
# it.
if grep -q "did not accept within" "${LOG_FILE}"; then
  echo "FAIL: a replica's TCP-ready probe timed out during the reload"
  grep "did not accept within" "${LOG_FILE}"
  exit 1
fi
echo "    [every TCP-ready probe passed] OK"

sleep 2

echo "==> Stopping probe sidecar and capturing transcript"
PROBE_OUT=$(docker logs "${PROBE_CONTAINER}" 2>&1 || true)
docker rm -f "${PROBE_CONTAINER}" >/dev/null 2>&1 || true

TOTAL_SAMPLES=$(printf '%s\n' "${PROBE_OUT}" | grep -cE '^.+$')
V1_SAMPLES=$(printf '%s\n' "${PROBE_OUT}" | grep -c '^v1$' || true)
V2_SAMPLES=$(printf '%s\n' "${PROBE_OUT}" | grep -c '^v2$' || true)
# wget can spill its own stderr under load; those lines are real connection failures too.
FAIL_SAMPLES=$(printf '%s\n' "${PROBE_OUT}" | grep -cE '^(FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)' || true)
OTHER_SAMPLES=$(( TOTAL_SAMPLES - V1_SAMPLES - V2_SAMPLES - FAIL_SAMPLES ))
echo "    probe transcript: total=${TOTAL_SAMPLES} v1=${V1_SAMPLES} v2=${V2_SAMPLES} FAIL=${FAIL_SAMPLES} other=${OTHER_SAMPLES}"

if [[ "${FAIL_SAMPLES}" -ne 0 ]]; then
  echo "FAIL: probe observed ${FAIL_SAMPLES} connection failure(s) during the rolling reload"
  echo "----- probe log (failures only) -----"
  printf '%s\n' "${PROBE_OUT}" | grep -E '^(FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)' | head -20
  echo "----- cdkl log -----"
  cat "${LOG_FILE}"
  exit 1
fi
if [[ "${OTHER_SAMPLES}" -ne 0 ]]; then
  echo "FAIL: probe observed ${OTHER_SAMPLES} unexpected response(s) (not v1/v2/connection-failure)"
  printf '%s\n' "${PROBE_OUT}" \
    | grep -vE '^(v1|v2|FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)$' \
    | grep -E '.+' \
    | head -20
  exit 1
fi
echo "    [zero connection refusals across the roll] OK"

if [[ "${V1_SAMPLES}" -lt 5 ]]; then
  echo "FAIL: expected at least 5 v1 responses in the transcript, got ${V1_SAMPLES}"
  exit 1
fi
if [[ "${V2_SAMPLES}" -lt 5 ]]; then
  echo "FAIL: expected at least 5 v2 responses in the transcript, got ${V2_SAMPLES}"
  exit 1
fi
echo "    [v1 -> v2 transition observed] OK"

TAIL_V1=$(printf '%s\n' "${PROBE_OUT}" | tail -20 | grep -c '^v1$' || true)
if [[ "${TAIL_V1}" -ne 0 ]]; then
  echo "FAIL: ${TAIL_V1} of the last 20 probe samples were v1; old replicas were not fully retired"
  printf '%s\n' "${PROBE_OUT}" | tail -20
  exit 1
fi
echo "    [old replicas fully retired post-roll] OK"

# The new server.sh binds late on purpose: a shadow resolvable via `srv` before listening refuses
# probes.
echo "==> Phase 2: starting a fresh probe sidecar for the rebuild reload"
docker run -d --rm --network "${SHARED_NET}" --name "${PROBE2_CONTAINER}" \
  "${BUSYBOX_IMAGE}" \
  sh -c 'while true; do out=$(wget -q -O - --timeout=2 http://srv:8080/ 2>&1); if [ -z "$out" ]; then echo FAIL; else echo "$out"; fi; sleep 0.05; done' \
  >/dev/null
sleep 2

P2_LOG_FROM=$(( $(wc -l <"${LOG_FILE}") + 1 ))
p2_log() { tail -n +"${P2_LOG_FROM}" "${LOG_FILE}"; }

echo "==> Phase 2: editing Dockerfile + server.sh (v2 -> v3, binds 4s late) to force a rebuild"
cat >"${SERVER_SH}" <<'SERVER_V3'
#!/bin/sh
# server.sh — mutated to v3 by verify.sh: binds LATE (issue #805)
set -eu
VERSION=v3
mkdir -p /www
printf '%s' "${VERSION}" > /www/index.html
sleep 4
exec httpd -f -p 8080 -h /www
SERVER_V3
chmod +x "${SERVER_SH}"
printf '\n# rebuild marker (verify.sh phase 2, issue #805)\n' >>"${DOCKERFILE}"

echo "==> Phase 2: waiting for the second reload-complete marker"
COMPLETED=0
for _ in $(seq 1 360); do
  if [[ "$(reload_complete_count)" -ge 2 ]]; then
    COMPLETED=1
    break
  fi
  sleep 1
done
if [[ "${COMPLETED}" -eq 0 ]]; then
  echo "FAIL: the rebuild reload did not complete within 360s"
  cat "${LOG_FILE}"
  exit 1
fi
if ! p2_log | grep -q "verdict=rebuild"; then
  echo "FAIL: the Dockerfile edit did not take the rebuild path"
  p2_log | grep -E "verdict=" || true
  exit 1
fi
REBUILD_SWAPS=$(p2_log | grep -cE "Rolling replica .*swap complete" || true)
if [[ "${REBUILD_SWAPS}" -ne 2 ]]; then
  echo "FAIL: expected 2 rebuild 'swap complete' lines, got ${REBUILD_SWAPS}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [rebuild reload rolled 2 shadows] OK"
SIDECAR="${SHARED_NET}-metadata"
if ! docker inspect -f '{{json .NetworkSettings.Networks}}' "${SIDECAR}" 2>/dev/null | grep -q "\"${SHARED_NET}\""; then
  echo "FAIL: the shared metadata sidecar ${SIDECAR} is no longer on ${SHARED_NET} after the rebuild reload"
  docker inspect -f '{{json .NetworkSettings.Networks}}' "${SIDECAR}" 2>&1 || true
  exit 1
fi
echo "    [shared metadata sidecar still on the service network] OK"
if p2_log | grep -q "did not accept within"; then
  echo "FAIL: a shadow's TCP-ready probe timed out during the rebuild reload"
  p2_log | grep "did not accept within"
  exit 1
fi

sleep 2
PROBE2_OUT=$(docker logs "${PROBE2_CONTAINER}" 2>&1 || true)
docker rm -f "${PROBE2_CONTAINER}" >/dev/null 2>&1 || true
P2_TOTAL=$(printf '%s\n' "${PROBE2_OUT}" | grep -cE '^.+$' || true)
P2_V2=$(printf '%s\n' "${PROBE2_OUT}" | grep -c '^v2$' || true)
P2_V3=$(printf '%s\n' "${PROBE2_OUT}" | grep -c '^v3$' || true)
P2_FAIL=$(printf '%s\n' "${PROBE2_OUT}" | grep -cE '^(FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)' || true)
echo "    phase 2 probe transcript: total=${P2_TOTAL} v2=${P2_V2} v3=${P2_V3} FAIL=${P2_FAIL}"
if [[ "${P2_FAIL}" -ne 0 ]]; then
  echo "FAIL: probe observed ${P2_FAIL} connection failure(s) during the rebuild reload of a late-binding app"
  printf '%s\n' "${PROBE2_OUT}" | grep -E '^(FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)' | head -20
  echo "----- cdkl log -----"
  cat "${LOG_FILE}"
  exit 1
fi
if [[ "${P2_V3}" -lt 5 ]]; then
  echo "FAIL: expected at least 5 v3 responses after the rebuild, got ${P2_V3}"
  exit 1
fi
P2_TAIL_OLD=$(printf '%s\n' "${PROBE2_OUT}" | tail -20 | grep -vc '^v3$' || true)
if [[ "${P2_TAIL_OLD}" -ne 0 ]]; then
  echo "FAIL: ${P2_TAIL_OLD} of the last 20 phase-2 samples were not v3"
  printf '%s\n' "${PROBE2_OUT}" | tail -20
  exit 1
fi
echo "    [zero connection refusals across the rebuild of a late-binding app] OK"

# Start the probe only once the restart boot begins, so the crash itself records no failures.
booting_count() {
  local n
  n=$(grep -c "Booting replica" "${LOG_FILE}" 2>/dev/null) || n=0
  echo "${n}"
}
VICTIM=$(docker ps --filter "name=cdkl-" --format '{{.Names}}' | grep -- '-web-' | head -1 || true)
if [[ -z "${VICTIM}" ]]; then
  echo "FAIL: no running replica web container to kill"
  docker ps --filter "name=cdkl-" --format 'table {{.Names}}\t{{.Status}}'
  exit 1
fi
BOOTS_BEFORE=$(booting_count)
echo "==> Phase 3: killing replica container ${VICTIM}"
docker kill "${VICTIM}" >/dev/null || {
  echo "FAIL: docker kill ${VICTIM} failed"
  docker ps -a --filter "name=cdkl-" --format 'table {{.Names}}\t{{.Status}}'
  exit 1
}

RESTART_BOOTED=0
for _ in $(seq 1 300); do
  if [[ "$(booting_count)" -gt "${BOOTS_BEFORE}" ]]; then
    RESTART_BOOTED=1
    break
  fi
  sleep 0.2
done
if [[ "${RESTART_BOOTED}" -eq 0 ]]; then
  echo "FAIL: the killed replica was not restarted within 60s"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [killed replica is restarting] OK"

docker run -d --rm --network "${SHARED_NET}" --name "${PROBE3_CONTAINER}" \
  "${BUSYBOX_IMAGE}" \
  sh -c 'while true; do out=$(wget -q -O - --timeout=2 http://srv:8080/ 2>&1); if [ -z "$out" ]; then echo FAIL; else echo "$out"; fi; sleep 0.05; done' \
  >/dev/null
# Must cover the app's 4s late bind plus the replica's return to service.
sleep 10

PROBE3_OUT=$(docker logs "${PROBE3_CONTAINER}" 2>&1 || true)
docker rm -f "${PROBE3_CONTAINER}" >/dev/null 2>&1 || true
P3_TOTAL=$(printf '%s\n' "${PROBE3_OUT}" | grep -cE '^.+$' || true)
P3_V3=$(printf '%s\n' "${PROBE3_OUT}" | grep -c '^v3$' || true)
P3_FAIL=$(printf '%s\n' "${PROBE3_OUT}" | grep -cE '^(FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)' || true)
echo "    phase 3 probe transcript: total=${P3_TOTAL} v3=${P3_V3} FAIL=${P3_FAIL}"
if [[ "${P3_FAIL}" -ne 0 ]]; then
  echo "FAIL: probe observed ${P3_FAIL} connection failure(s) while a crashed replica restarted"
  printf '%s\n' "${PROBE3_OUT}" | grep -E '^(FAIL|wget: |.*[Cc]onnection refused|.*[Nn]etwork is unreachable|.*bad address)' | head -20
  echo "----- cdkl log -----"
  cat "${LOG_FILE}"
  exit 1
fi
if [[ "${P3_V3}" -lt 5 ]]; then
  echo "FAIL: expected at least 5 v3 responses while the replica restarted, got ${P3_V3}"
  exit 1
fi
# A timed-out or exited readiness probe still publishes the replica, so FAIL=0 alone cannot tell.
if grep -qE "Restarted replica .*(did not accept|exited before)" "${LOG_FILE}"; then
  echo "FAIL: the restarted replica's readiness probe did not pass"
  grep -E "Restarted replica" "${LOG_FILE}"
  exit 1
fi
echo "    [zero connection refusals while a crashed replica restarted] OK"

# The surviving replica alone satisfies FAIL=0, so also check that the restarted one is back.
if grep -qE "Replica [0-9]+ restart failed" "${LOG_FILE}"; then
  echo "FAIL: the killed replica's restart failed"
  grep -E "Replica [0-9]+ restart failed" "${LOG_FILE}"
  exit 1
fi
WEB_RUNNING=$(docker ps --filter "name=cdkl-" --format '{{.Names}}' | grep -- '-web-' || true)
WEB_COUNT=$(printf '%s\n' "${WEB_RUNNING}" | grep -c . || true)
if [[ "${WEB_COUNT}" -ne 2 ]]; then
  echo "FAIL: expected 2 running web replicas after the restart, got ${WEB_COUNT}"
  printf '%s\n' "${WEB_RUNNING}"
  exit 1
fi
for c in ${WEB_RUNNING}; do
  if ! docker inspect -f "{{json (index .NetworkSettings.Networks \"${SHARED_NET}\").Aliases}}" "${c}" | grep -q '"srv"'; then
    echo "FAIL: replica container ${c} does not carry the srv alias after the restart"
    docker inspect -f "{{json .NetworkSettings.Networks}}" "${c}"
    exit 1
  fi
done
echo "    [the restarted replica is back in service with its srv alias] OK"

echo "==> Sending SIGTERM to cdk-local"
kill -TERM "${CDKL_PID}"

echo "==> Waiting for cdk-local to exit (up to 90s; 2 replicas + the retired shadow generation take longer to tear down)"
EXITED=0
for _ in $(seq 1 90); do
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then
    EXITED=1
    break
  fi
  sleep 1
done
if [[ "${EXITED}" -ne 1 ]]; then
  echo "FAIL: cdk-local did not exit within 90s after SIGTERM"
  cat "${LOG_FILE}"
  kill -KILL "${CDKL_PID}" 2>/dev/null || true
  exit 1
fi
wait "${CDKL_PID}" 2>/dev/null || true
CDKL_PID=""

echo "==> Asserting clean teardown — no leftover containers"
LEFTOVER_CONTAINERS=$(docker ps -a --filter "name=cdkl-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_CONTAINERS}" -ne 0 ]]; then
  echo "FAIL: ${LEFTOVER_CONTAINERS} containers still present after SIGTERM"
  docker ps -a --filter "name=cdkl-" --format 'table {{.ID}}\t{{.Names}}\t{{.Status}}'
  exit 1
fi

echo "==> Asserting clean teardown — no leftover networks"
LEFTOVER_NETS=$(docker network ls --filter "name=cdkl-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_NETS}" -ne 0 ]]; then
  echo "FAIL: ${LEFTOVER_NETS} docker networks still present after SIGTERM"
  docker network ls --filter "name=cdkl-"
  exit 1
fi

echo ""
echo "==> All local-start-service-watch-multi smoke tests passed"
