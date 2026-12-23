#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
NGINX_IMAGE="public.ecr.aws/nginx/nginx:alpine"
AWSCLI_IMAGE="public.ecr.aws/aws-cli/aws-cli:2.31.0"

# Remove only the override tags this run creates: parallel lanes share the Docker daemon.
IMAGES_BEFORE_OVERRIDE="$(docker images --filter 'reference=cdkl-override-*' \
  --format '{{.Repository}}:{{.Tag}}' | sort)"

remove_run_override_images() {
  local new
  new="$(docker images --filter 'reference=cdkl-override-*' --format '{{.Repository}}:{{.Tag}}' \
    | sort | comm -13 <(printf '%s\n' "${IMAGES_BEFORE_OVERRIDE}") - | grep -v '^$' || true)"
  [ -n "${new}" ] || return 0
  echo "==> Removing override image(s) built by this run:"
  echo "${new}" | sed 's/^/      /'
  # Keep unforced: `docker image rm` then refuses an image that a container still holds.
  echo "${new}" | xargs -r docker image rm >/dev/null 2>&1 || true
}

cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  docker ps --filter "name=cdkl-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-task-" --format '{{.ID}}' | xargs -r docker network rm >/dev/null 2>&1 || true
  remove_run_override_images
}
trap cleanup EXIT

teardown_runs() {
  docker ps --filter "name=cdkl-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkl-task-" --format '{{.ID}}' | xargs -r docker network rm >/dev/null 2>&1 || true
}

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${NGINX_IMAGE}"
docker pull "${AWSCLI_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi


echo "==> [1/6] Starting task via --detach"
PINNED_RUN_LOG=$(mktemp)
${CDKL} run-task CdkLocalRunTaskFixture/NginxTask --detach --no-pull --container-host 127.0.0.1 2>&1 | tee "${PINNED_RUN_LOG}"
if ! grep -qiF 'pinned to a deployed registry' "${PINNED_RUN_LOG}"; then
  echo "FAIL: run-task did not WARN that the pinned task-def image will not pick up local edits"
  rm -f "${PINNED_RUN_LOG}"; exit 1
fi
rm -f "${PINNED_RUN_LOG}"
echo "    OK: pinned-image WARN surfaced (suggests --image-override)"

echo "==> [2/6] Curling http://127.0.0.1:18080/"
sleep 5
HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/ || true)
echo "    HTTP code: ${HTTP_CODE}"
if [[ "${HTTP_CODE}" != "200" ]]; then
  echo "FAIL: expected 200, got ${HTTP_CODE}"
  exit 1
fi
PINNED_BODY=$(curl -s http://127.0.0.1:18080/ || true)
if grep -qF 'run-task-image-override-sentinel-388' <<<"${PINNED_BODY}"; then
  echo "FAIL: the pinned run already served the override sentinel (test is not discriminating)"
  exit 1
fi

echo "==> Tearing down the pinned run to free host port 18080"
teardown_runs

echo "==> [3/6] run-task --image-override rebuilds the pinned task-def image from a local Dockerfile"
${CDKL} run-task CdkLocalRunTaskFixture/NginxTask \
  --image-override 'CdkLocalRunTaskFixture/NginxTask=Dockerfile.override' \
  --no-interactive-overrides --detach --no-pull --container-host 127.0.0.1
sleep 5
OV_BODY=$(curl -s http://127.0.0.1:18080/ || true)
if ! grep -qF 'run-task-image-override-sentinel-388' <<<"${OV_BODY}"; then
  echo "FAIL: --image-override did not serve the local Dockerfile build (sentinel absent)"
  echo "----- body -----"; echo "${OV_BODY}" | head -c 500; echo; echo "----------------"
  exit 1
fi
echo "    OK: the pinned task-def image was rebuilt from the local Dockerfile (sentinel served)"

echo "==> Tearing down the override run"
teardown_runs

echo "==> [4/6] run-task --image-override + --image-context on a same-stack ECR repository image"
SAME_STACK_LOG=$(mktemp)
${CDKL} run-task CdkLocalRunTaskFixture/SameStackTask \
  --image-override 'CdkLocalRunTaskFixture/SameStackTask=context-app/docker/Dockerfile' \
  --image-context 'CdkLocalRunTaskFixture/SameStackTask=context-app' \
  --no-interactive-overrides --detach --no-pull --container-host 127.0.0.1 2>&1 | tee "${SAME_STACK_LOG}"
if grep -qF 'references a same-stack AWS::ECR::Repository' "${SAME_STACK_LOG}"; then
  echo "FAIL: the needs-state WARN fired although --image-override was passed"
  rm -f "${SAME_STACK_LOG}"; exit 1
fi
rm -f "${SAME_STACK_LOG}"
sleep 5
SS_BODY=$(curl -s http://127.0.0.1:18081/ || true)
if ! grep -qF 'run-task-image-context-sentinel-847' <<<"${SS_BODY}"; then
  echo "FAIL: the same-stack ECR task did not serve the --image-context build (sentinel absent)"
  echo "----- body -----"; echo "${SS_BODY}" | head -c 500; echo; echo "----------------"
  exit 1
fi
echo "    OK: same-stack ECR image rebuilt from a Dockerfile below its --image-context"
teardown_runs

echo "==> [5/6] run-task on the same-stack ECR image WITHOUT an override is refused"
set +e
NOOV_OUT=$(${CDKL} run-task CdkLocalRunTaskFixture/SameStackTask \
  --no-interactive-overrides --detach --no-pull --container-host 127.0.0.1 2>&1)
NOOV_RC=$?
set -e
if [[ "${NOOV_RC}" -eq 0 ]]; then
  echo "FAIL: the uncovered same-stack ECR task exited 0"; echo "${NOOV_OUT}"; exit 1
fi
if ! grep -qF 'references same-stack ECR repository' <<<"${NOOV_OUT}" \
  || ! grep -qF 'pass --image-override' <<<"${NOOV_OUT}"; then
  echo "FAIL: the refusal did not name the repository and the --image-override remedy"
  echo "${NOOV_OUT}"; exit 1
fi
echo "    OK: refused, remedy names --image-override"

echo "==> [5b/6] run-task --image-override on an Image cdk-local cannot resolve"
UNRES_RC=0
${CDKL} run-task CdkLocalRunTaskFixture/UnresolvableImageTask \
  --image-override 'CdkLocalRunTaskFixture/UnresolvableImageTask=context-app/docker/Dockerfile' \
  --image-context 'CdkLocalRunTaskFixture/UnresolvableImageTask=context-app' \
  --no-interactive-overrides --detach --no-pull --container-host 127.0.0.1 || UNRES_RC=$?
if [[ "${UNRES_RC}" -ne 0 ]]; then
  echo "FAIL: --image-override did not run the task (rc=${UNRES_RC}); the original image was resolved first"
  exit 1
fi
sleep 5
UNRES_BODY=$(curl -s http://127.0.0.1:18082/ || true)
teardown_runs
if ! grep -qF 'run-task-image-context-sentinel-847' <<<"${UNRES_BODY}"; then
  echo "FAIL: the unresolvable-image task did not serve the override build (sentinel absent)"
  echo "----- body -----"; echo "${UNRES_BODY}" | head -c 500; echo; echo "----------------"
  exit 1
fi
echo "    OK: the override ran although the original image cannot be resolved"

echo "==> [5c/6] the same task WITHOUT an override is refused with the resolver's message"
set +e
UNRES_OUT=$(${CDKL} run-task CdkLocalRunTaskFixture/UnresolvableImageTask \
  --no-interactive-overrides --detach --no-pull --container-host 127.0.0.1 2>&1)
UNRES_NOOV_RC=$?
set -e
if [[ "${UNRES_NOOV_RC}" -eq 0 ]] || ! grep -qF 'has an unparseable Image property' <<<"${UNRES_OUT}"; then
  echo "FAIL: the uncovered unresolvable image was not refused with the resolver's message"
  echo "${UNRES_OUT}"; exit 1
fi
if [[ -n "$(docker ps -aq --filter name=cdkl-)" || -n "$(docker network ls -q --filter name=cdkl-task-)" ]]; then
  echo "FAIL: the refusal left a container or network behind"; exit 1
fi
echo "    OK: refused before any container or network exists"

# Fake env keys (first link of the default chain) keep this off AWS; `aws configure list` resolves
# locally.
echo "==> [6/6] run-task with no credential flag hands the container the host default chain"
set +e
CREDS_OUT=$(env -u AWS_PROFILE -u AWS_SESSION_TOKEN \
  AWS_ACCESS_KEY_ID=FAKEINTEGKEY0883 AWS_SECRET_ACCESS_KEY=integ-fake-secret-883 \
  AWS_REGION=us-east-1 \
  ${CDKL} run-task CdkLocalRunTaskFixture/CredsTask --no-pull 2>&1)
CREDS_RC=$?
set -e
if [[ "${CREDS_RC}" -ne 0 ]] \
  || ! grep -qE 'access_key +\*+0883 +env' <<<"${CREDS_OUT}"; then
  echo "FAIL: the container did not resolve the host default chain (rc=${CREDS_RC})"
  echo "${CREDS_OUT}"; exit 1
fi
if grep -qF 'integ-fake-secret-883' <<<"${CREDS_OUT}"; then
  echo "FAIL: the secret key reached the run output"; exit 1
fi
echo "    OK: the container resolved the default-chain key from its env"
teardown_runs

echo ""
echo "==> All local-run-task tests passed (run + image-override rebuild + same-stack ECR + unresolvable image + default-chain credentials)"
