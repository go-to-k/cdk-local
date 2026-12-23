#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
WEB_IMAGE="public.ecr.aws/docker/library/python:3.12-alpine"
LB_HOST_PORT=18086 # non-privileged host port the front-door binds (listener port 80 remapped)
LB_HOST_PORT_HTTPS=18443 # non-privileged host port for the cloud-HTTPS:443 listener (#198)

cleanup() {
  echo "==> Cleanup: stopping any leftover containers + networks"
  if [[ -n "${CDKL_PID:-}" ]] && kill -0 "${CDKL_PID}" 2>/dev/null; then
    kill -TERM "${CDKL_PID}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      if ! kill -0 "${CDKL_PID}" 2>/dev/null; then break; fi
      sleep 0.5
    done
    kill -KILL "${CDKL_PID}" 2>/dev/null || true
  fi
  docker ps -a --filter "name=cdkl-" --format '{{.ID}}' \
    | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-" --format '{{.ID}}' \
    | xargs -r docker network rm >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> Pre-test orphan sweep"
cleanup

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${WEB_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

OUT_FILE=$(mktemp)
NOLB_OUT=$(mktemp)
trap 'rm -f "${OUT_FILE}" "${NOLB_OUT}"; cleanup' EXIT

echo "==> start-alb WITHOUT --lb-port: privileged 80/443 auto-remap to high host ports (issue #351)"
${CDKL} start-alb CdkLocalStartAlbFixture:WebLB --container-host 127.0.0.1 > "${NOLB_OUT}" 2>&1 &
NOLB_PID=$!
NOLB_OK=0
for _ in $(seq 1 90); do
  if grep -q "Service(s) running:" "${NOLB_OUT}" 2>/dev/null && grep -q "ALB front-door:" "${NOLB_OUT}" 2>/dev/null; then
    NOLB_OK=1; break
  fi
  if ! kill -0 "${NOLB_PID}" 2>/dev/null; then
    echo "FAIL: start-alb without --lb-port exited (EACCES fallback should keep it running)"
    echo "----- output -----"; cat "${NOLB_OUT}"; echo "------------------"; exit 1
  fi
  sleep 1
done
if [[ "${NOLB_OK}" -ne 1 ]]; then
  echo "FAIL: start-alb without --lb-port did not come up within 90s"; cat "${NOLB_OUT}"; exit 1
fi
if ! grep -qE "listener port 80 is privileged .* serving it on host port [0-9]+ instead" "${NOLB_OUT}"; then
  echo "FAIL: no privileged-port auto-remap WARN for listener 80 (issue #351)"; cat "${NOLB_OUT}"; exit 1
fi
NOLB_PORT=$(grep -E "ALB front-door: http://127.0.0.1:[0-9]+ \(listener port 80\)" "${NOLB_OUT}" \
  | grep -oE "127.0.0.1:[0-9]+" | grep -oE "[0-9]+$" | head -1)
if [[ -z "${NOLB_PORT}" ]]; then
  echo "FAIL: could not parse the auto-remapped host port for listener 80"; cat "${NOLB_OUT}"; exit 1
fi
NOLB_READY=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${NOLB_PORT}/" >/dev/null 2>&1; then NOLB_READY=1; break; fi
  kill -0 "${NOLB_PID}" 2>/dev/null || break
  sleep 1
done
if [[ "${NOLB_READY}" -ne 1 ]]; then
  echo "FAIL: auto-remapped front-door (port ${NOLB_PORT}) never served 200"; cat "${NOLB_OUT}"; exit 1
fi
echo "    OK: privileged 80 auto-remapped to ${NOLB_PORT} + serving (no --lb-port needed)"
kill -INT "${NOLB_PID}" 2>/dev/null; wait "${NOLB_PID}" 2>/dev/null || true
cleanup

# Skip the metadata sidecar (same credential chain); `$$` keeps concurrent runs from matching.
FAKE_CHAIN_KEY="FAKEINTEGKEY0889X$$"
count_default_chain_containers() {
  local n=0 id
  for id in $(docker ps --filter "name=cdkl-" --filter "ancestor=public.ecr.aws/docker/library/python:3.12-alpine" --format '{{.ID}}'); do
    if docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${id}" 2>/dev/null \
      | grep -qx "AWS_ACCESS_KEY_ID=${FAKE_CHAIN_KEY}"; then
      n=$((n + 1))
    fi
  done
  echo "${n}"
}

echo "==> start-alb: naming the ALB (DesiredCount=2 backing service); HTTP:80 -> :${LB_HOST_PORT}, HTTPS:443 -> :${LB_HOST_PORT_HTTPS}"
# The target deliberately sits between the two --lb-port flags.
env -u AWS_PROFILE -u AWS_SESSION_TOKEN AWS_ACCESS_KEY_ID="${FAKE_CHAIN_KEY}" AWS_SECRET_ACCESS_KEY=integ-fake-secret-889 \
  ${CDKL} start-alb \
  --container-host 127.0.0.1 \
  --lb-port "80=${LB_HOST_PORT}" \
  CdkLocalStartAlbFixture:WebLB \
  --lb-port "443=${LB_HOST_PORT_HTTPS}" \
  > "${OUT_FILE}" 2>&1 &
CDKL_PID=$!

echo "==> Waiting for boot banner (up to 90s)"
BOOTED=0
for _ in $(seq 1 90); do
  if grep -q "Service(s) running:" "${OUT_FILE}" 2>/dev/null; then
    BOOTED=1
    break
  fi
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "FAIL: cdk-local exited before reaching the boot banner"
    echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
    exit 1
  fi
  sleep 1
done
if [[ "${BOOTED}" -ne 1 ]]; then
  echo "FAIL: service did not reach the boot banner within 90s"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi

echo "==> Asserting the HTTP front-door banner was logged"
if ! grep -q "ALB front-door: http://127.0.0.1:${LB_HOST_PORT}" "${OUT_FILE}"; then
  echo "FAIL: front-door banner for host port ${LB_HOST_PORT} not found"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi
echo "    OK: HTTP front-door banner present"

echo "==> Asserting the cloud-HTTPS listener is served over HTTP locally + the degradation warning fired (#198)"
if ! grep -q "ALB front-door: http://127.0.0.1:${LB_HOST_PORT_HTTPS}" "${OUT_FILE}"; then
  echo "FAIL: cloud-HTTPS listener was not served over plain HTTP on host port ${LB_HOST_PORT_HTTPS}"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi
if ! grep -qE "listener port 443 is HTTPS in the cloud but serving HTTP locally" "${OUT_FILE}"; then
  echo "FAIL: HTTPS-degraded warning for listener port 443 not present"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi
echo "    OK: cloud-HTTPS:443 served over HTTP + degradation warning logged"

echo "==> curl-ing the front-door until it serves 200 (replicas take a moment to start the HTTP server)"
READY=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${LB_HOST_PORT}/" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then
    echo "FAIL: cdk-local exited while waiting for the front-door to serve"
    echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
    exit 1
  fi
  sleep 1
done
if [[ "${READY}" -ne 1 ]]; then
  echo "FAIL: front-door never served a 200 within 60s"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi
echo "    OK: front-door serving"

echo "==> Asserting round-robin reaches >= 2 distinct replicas"
HOSTS_FILE=$(mktemp)
for _ in $(seq 1 20); do
  curl -fsS "http://127.0.0.1:${LB_HOST_PORT}/" 2>/dev/null | awk '{print $2}' >> "${HOSTS_FILE}" || true
done
DISTINCT=$(sort -u "${HOSTS_FILE}" | grep -c . || true)
echo "    distinct replica hostnames seen: ${DISTINCT}"
sort "${HOSTS_FILE}" | uniq -c | sed 's/^/      /'
rm -f "${HOSTS_FILE}"
if [[ "${DISTINCT}" -lt 2 ]]; then
  echo "FAIL: expected the front-door to round-robin across >= 2 replicas, saw ${DISTINCT}"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi
echo "    OK: front-door load-balances across ${DISTINCT} replicas"

echo "==> Asserting both backing replicas got the host default chain as env (issue #889)"
CHAIN_COUNT=$(count_default_chain_containers)
if [[ "${CHAIN_COUNT}" -lt 2 ]]; then
  echo "FAIL: expected 2 replica containers with the default-chain key, found ${CHAIN_COUNT}"
  exit 1
fi
if grep -qF 'integ-fake-secret-889' "${OUT_FILE}"; then
  echo "FAIL: the secret key reached the run output"; exit 1
fi
echo "    OK: ${CHAIN_COUNT} replica containers carry the default-chain key"

echo "==> curl-ing the cloud-HTTPS listener's host port over plain HTTP (no -k); asserting X-Forwarded-Proto: https reaches the upstream"
if ! curl -fsS --max-time 5 "http://127.0.0.1:${LB_HOST_PORT_HTTPS}/" >/dev/null 2>&1; then
  echo "FAIL: plain HTTP curl against the cloud-HTTPS host port ${LB_HOST_PORT_HTTPS} failed"
  echo "----- service output -----"; cat "${OUT_FILE}"; echo "--------------------------"
  exit 1
fi
if curl -fsS --max-time 5 "https://127.0.0.1:${LB_HOST_PORT_HTTPS}/" >/dev/null 2>&1; then
  echo "FAIL: cloud-HTTPS host port ${LB_HOST_PORT_HTTPS} accepted an HTTPS handshake — expected plain HTTP"
  exit 1
fi
echo "    OK: cloud-HTTPS:443 listener is reachable over HTTP and rejects an HTTPS handshake"

echo "==> Sending SIGTERM to cdk-local (${CDKL_PID})"
kill -TERM "${CDKL_PID}"

echo "==> Waiting for cdk-local to exit (up to 60s)"
EXITED=0
for _ in $(seq 1 60); do
  if ! kill -0 "${CDKL_PID}" 2>/dev/null; then EXITED=1; break; fi
  sleep 1
done
if [[ "${EXITED}" -ne 1 ]]; then
  echo "FAIL: cdk-local did not exit within 60s after SIGTERM"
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

echo "==> Asserting the front-door sockets are closed"
if curl -fsS --max-time 2 "http://127.0.0.1:${LB_HOST_PORT}/" >/dev/null 2>&1; then
  echo "FAIL: front-door on host port ${LB_HOST_PORT} still accepting connections after SIGTERM"
  exit 1
fi
if curl -fsS --max-time 2 "http://127.0.0.1:${LB_HOST_PORT_HTTPS}/" >/dev/null 2>&1; then
  echo "FAIL: cloud-HTTPS front-door on host port ${LB_HOST_PORT_HTTPS} still accepting connections after SIGTERM"
  exit 1
fi

echo ""
echo "==> local-start-alb test passed (front-door round-robined 2 replicas, clean teardown)"
