#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"

OUT_FILE=""
cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  docker ps --filter "name=cdkl-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-task-" --format '{{.ID}}' | xargs -r docker network rm >/dev/null 2>&1 || true
  rm -f "${OUT_FILE}"
}
trap cleanup EXIT

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${BUSYBOX_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi


OUT_FILE=$(mktemp)

echo "==> Running multi-container task"
${CDKL} run-task CdkLocalRunTaskMultiFixture/AppTask --no-pull --container-host 127.0.0.1 \
  > "${OUT_FILE}" 2>&1

echo "==> Asserting [app] container logged 'hello from app'"
if ! grep -q '\[app\] hello from app' "${OUT_FILE}"; then
  echo "FAIL: expected '[app] hello from app' in run output"
  echo "----- run output -----"
  cat "${OUT_FILE}"
  echo "----------------------"
  exit 1
fi

echo ""
echo "==> Multi-container local-run-task test passed"
