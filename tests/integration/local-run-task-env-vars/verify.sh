#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"

ENV_FILE=""
OUT_FILE=""
cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  docker ps --filter "name=cdkl-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-task-" --format '{{.ID}}' | xargs -r docker network rm >/dev/null 2>&1 || true
  rm -f "${ENV_FILE}" "${OUT_FILE}"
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

# KEEP_ME is deliberately absent and `__proto__` deliberate; `$${NAME}` escapes `${NAME}`
# expansion.
ENV_FILE=$(mktemp)
OUT_FILE=$(mktemp)
cat > "${ENV_FILE}" <<'JSON'
{
  "Parameters": {
    "ADDED_BY_FLAG": "added-value",
    "DROP_ME": null,
    "__proto__": "proto-added",
    "FROM_ENV": "${CDKL_INTEG_FROM_ENV}",
    "EMBEDDED": "pre-${CDKL_INTEG_FROM_ENV}-post",
    "LITERAL_REF": "$${CDKL_INTEG_FROM_ENV}"
  }
}
JSON

echo "==> Running env-probe task with --env-vars overlay"
CDKL_INTEG_FROM_ENV=from-env-value ${CDKL} run-task CdkLocalRunTaskEnvVarsFixture/EnvProbeTask \
  --env-vars "${ENV_FILE}" --no-pull --container-host 127.0.0.1 \
  > "${OUT_FILE}" 2>&1

dump_and_fail() {
  echo "FAIL: $1"
  echo "----- run output -----"
  cat "${OUT_FILE}"
  echo "----------------------"
  exit 1
}

echo "==> Asserting the overlay ADDED a new key"
grep -q '\[probe\] ADDED_BY_FLAG=added-value' "${OUT_FILE}" \
  || dump_and_fail "expected '[probe] ADDED_BY_FLAG=added-value' (overlay add)"

echo "==> Asserting an overlay key named __proto__ was DELIVERED (issue #769)"
grep -q '\[probe\] __proto__=proto-added' "${OUT_FILE}" \
  || dump_and_fail "expected '[probe] __proto__=proto-added' (own-key overlay)"

echo "==> Asserting an unmentioned template key SURVIVED"
grep -q '\[probe\] KEEP_ME=kept-value' "${OUT_FILE}" \
  || dump_and_fail "expected '[probe] KEEP_ME=kept-value' (template key preserved)"

echo "==> Asserting the null'd key is GONE (the whole point)"
if grep -q '\[probe\] DROP_ME=' "${OUT_FILE}"; then
  dump_and_fail "DROP_ME should have been cleared by null, but it is still set"
fi
if grep -q 'DROP_ME=null' "${OUT_FILE}"; then
  dump_and_fail "DROP_ME was stringified to \"null\" instead of being deleted"
fi

echo "==> Asserting \${NAME} references were expanded from cdkl's environment (go-to-k/cdkd#7993)"
grep -q '\[probe\] FROM_ENV=from-env-value$' "${OUT_FILE}" \
  || dump_and_fail "expected '[probe] FROM_ENV=from-env-value' (whole-value reference)"
grep -q '\[probe\] EMBEDDED=pre-from-env-value-post$' "${OUT_FILE}" \
  || dump_and_fail "expected '[probe] EMBEDDED=pre-from-env-value-post' (embedded reference)"
grep -qF '[probe] LITERAL_REF=${CDKL_INTEG_FROM_ENV}' "${OUT_FILE}" \
  || dump_and_fail "expected '[probe] LITERAL_REF=\${CDKL_INTEG_FROM_ENV}' (\$\${NAME} escape)"

echo "==> Asserting an unset reference refuses the run without starting the container"
if env -u CDKL_INTEG_FROM_ENV ${CDKL} run-task CdkLocalRunTaskEnvVarsFixture/EnvProbeTask \
  --env-vars "${ENV_FILE}" --no-pull --container-host 127.0.0.1 > "${OUT_FILE}" 2>&1; then
  dump_and_fail "run-task succeeded although CDKL_INTEG_FROM_ENV is unset"
fi
grep -q 'references the environment variable CDKL_INTEG_FROM_ENV, which is not set' "${OUT_FILE}" \
  || dump_and_fail "expected the unset-reference error naming CDKL_INTEG_FROM_ENV"
if grep -q '\[probe\]' "${OUT_FILE}"; then
  dump_and_fail "the container ran although the --env-vars file could not be expanded"
fi

echo ""
echo "==> local-run-task-env-vars test passed (add / __proto__ / keep / null-clear / \${NAME})"
