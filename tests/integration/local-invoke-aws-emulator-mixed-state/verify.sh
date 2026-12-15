#!/usr/bin/env bash
#
# End-to-end check of AWS Emulator mixed mode's state sources
# (go-to-k/cdk-local#1054, go-to-k/cdkd#8374): one stack deployed TWICE under
# the same name, with `cdk deploy`, into AWS Emulator and to real AWS.
#
#   A. A host CLI embedding cdk-local (host/host.mjs) with a side-aware
#      `--from-state` (withSideAwareStateProvider; its state is JSON files):
#      A1. --from-cfn-stack: the excepted Secret from real CloudFormation, the
#          Table from AWS Emulator's CloudFormation, one line naming it.
#      A2. the host ALSO has an emulator copy: the read is refused, naming
#          how to remove each copy.
#      A3. the emulator CloudFormation copy deleted, the host's emulator copy
#          is read beside real CloudFormation (the cdkd#8374 setup).
#      A4. --from-state: the real copy from the host's real side.
#   B. Plain cdkl, --from-cfn-stack, a workload with no "real-aws" exception
#      of its own and a bare --assume-role: the role is the REAL copy's,
#      assumed in real AWS (role hops stay on real AWS in mixed mode).
#
# Requires Docker, the AWS Emulator image (default tag `aws-emulator`, override
# with CDKL_AWS_EMULATOR_IMAGE), AWS credentials with deploy permissions, and
# the global `cdk` CLI. Run via `/run-integ local-invoke-aws-emulator-mixed-state`.

set -euo pipefail

REGION="us-east-1"
export AWS_REGION="${REGION}"
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/stack-name.sh"
STACK="$(integ_stack_name CdkLocalEmuMixedStateFixture)"
IMAGE="public.ecr.aws/lambda/nodejs:22"
EMU_IMAGE="${CDKL_AWS_EMULATOR_IMAGE:-aws-emulator}"
# Not the emulator's default 9297, so a developer's own emulator keeps running.
PORT="${CDKL_AWS_EMULATOR_PORT:-9363}"
case "${PORT}" in
  '' | *[!0-9]*) echo "[verify] FAIL: CDKL_AWS_EMULATOR_PORT must be a port number" >&2; exit 1 ;;
esac
EMU="https://127.0.0.1:${PORT}"
EMU_HOME="${HOME}/.aws/emulator"
RUN_DIR="${EMU_HOME}/${PORT}"
CONTAINER="cdkl-integ-emu-mixed-state-${INTEG_STACK_SUFFIX:-local}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-aws-emulator-mixed-state"
CLI="node ${REPO_ROOT}/dist/cli.js"
HOST="node ${TEST_DIR}/host/host.mjs"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkl-emu-mixed-state.XXXXXX")"
export CDK_LOCAL_REPO="${REPO_ROOT}"
export HOST_STATE_DIR="${WORK}/host-state"
mkdir -p "${HOST_STATE_DIR}"

# Every command through `emu` reads AWS Emulator, never real AWS.
emu() {
  env -u AWS_PROFILE -u AWS_DEFAULT_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
    -u AWS_SESSION_TOKEN -u AWS_DEFAULT_REGION \
    AWS_ENDPOINT_URL="${EMU}" AWS_CA_BUNDLE="${RUN_DIR}/ca.pem" \
    AWS_CONFIG_FILE="${RUN_DIR}/config" AWS_SHARED_CREDENTIALS_FILE="${RUN_DIR}/emulator_credentials" \
    AWS_EC2_METADATA_DISABLED=true AWS_PAGER="" "$@"
}

# Ownership flags, each set only once this run owns the thing: cleanup removes
# nothing else (another emulator on the port, a peer's stack or files).
WE_CREATED_STACK=0
WE_STARTED_EMULATOR=0
SECRET_ARN=""
cleanup() {
  rc=$?
  set +e
  if [ "${WE_CREATED_STACK}" -eq 1 ]; then
    # The secret's ARN even when the run failed before it was read.
    if [ -z "${SECRET_ARN}" ]; then
      # Only CloudFormation's own "this stack has no such resource" proves
      # there is no secret to purge; anything else fails the cleanup.
      if FOUND="$(aws cloudformation describe-stack-resource --stack-name "${STACK}" --region "${REGION}" \
        --logical-resource-id Secret --query 'StackResourceDetail.PhysicalResourceId' --output text 2>&1)"; then
        case "${FOUND}" in
          arn:*) SECRET_ARN="${FOUND}" ;;
          *) echo "[verify] CLEANUP FAIL: could not read the secret of ${STACK}: ${FOUND}" >&2; rc=1 ;;
        esac
      else
        case "${FOUND}" in
          *"Resource Secret does not exist for stack"* | *"Stack with id ${STACK} does not exist"*)
            echo "[verify] cleanup: ${STACK} created no secret" ;;
          *) echo "[verify] CLEANUP FAIL: could not look up the secret of ${STACK}: ${FOUND}" >&2; rc=1 ;;
        esac
      fi
    fi
    echo "[verify] cleanup: delete ${STACK} from real AWS"
    if ! aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}" ||
      ! aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"; then
      echo "[verify] CLEANUP FAIL: ${STACK} was not deleted; run: aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}" >&2
      rc=1
    fi
  fi
  if [ -n "${SECRET_ARN}" ]; then
    # A stack-deleted secret waits out its recovery window: purge it, then
    # prove it is gone (the shared orphan sweep has no Secrets Manager arm).
    aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
    gone=0
    for _ in $(seq 1 30); do
      err="$(aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}" 2>&1 >/dev/null)"
      case "${err}" in *ResourceNotFoundException*) gone=1; break ;; esac
      sleep 2
    done
    if [ "${gone}" -eq 1 ]; then
      echo "[verify] cleanup: secret ${SECRET_ARN##*:secret:} is gone"
    else
      echo "[verify] CLEANUP FAIL: secret ${SECRET_ARN} still exists; run: aws secretsmanager delete-secret --secret-id ${SECRET_ARN} --force-delete-without-recovery --region ${REGION}" >&2
      rc=1
    fi
  fi
  if [ "${WE_STARTED_EMULATOR}" -eq 1 ]; then
    # The emulator keeps everything in memory: removing it discards its copy.
    docker rm -f "${CONTAINER}" >/dev/null 2>&1
    if [ -d "${RUN_DIR}" ]; then (cd "${EMU_HOME}" && rm -rf "./${PORT}"); fi
  fi
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT INT TERM

echo "[verify] region=${REGION} stack=${STACK} emulator=${EMU}"

echo "[verify] step 1: build cdk-local, check Docker and the images"
(cd "${REPO_ROOT}" && pnpm install && vp run build)
docker version --format '{{.Server.Version}}' >/dev/null
if ! docker image inspect "${EMU_IMAGE}" >/dev/null 2>&1; then
  echo "[verify] FAIL: no AWS Emulator image '${EMU_IMAGE}'. Build it per AWS Emulator's Docker guide, or set CDKL_AWS_EMULATOR_IMAGE." >&2
  exit 1
fi
docker pull "${IMAGE}" >/dev/null

echo "[verify] step 2: pre-flight orphan scan"
# Strict: only CloudFormation's own "does not exist" means absent; any other
# failure (credentials, throttling) is no proof and stops the run.
if PROBE="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" 2>&1 >/dev/null)"; then
  echo "[verify] FAIL: ${STACK} already exists in CloudFormation; delete it first:" >&2
  echo "          aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}" >&2
  exit 1
fi
case "${PROBE}" in
  *"Stack with id ${STACK} does not exist"*) ;;
  *) echo "[verify] FAIL: could not prove ${STACK} is absent: ${PROBE}" >&2; exit 1 ;;
esac
if docker container inspect "${CONTAINER}" >/dev/null 2>&1 || [ -e "${RUN_DIR}" ]; then
  echo "[verify] FAIL: ${CONTAINER} or ${RUN_DIR} already exists (another emulator on port ${PORT}?). Stop it, or set CDKL_AWS_EMULATOR_PORT." >&2
  exit 1
fi

echo "[verify] step 3: start AWS Emulator"
mkdir -p "${EMU_HOME}"
docker run -d --rm --name "${CONTAINER}" --memory=2g --memory-swap=2g \
  -p "127.0.0.1:${PORT}:${PORT}" -e HOME="${HOME}" -v "${EMU_HOME}:${EMU_HOME}" \
  "${EMU_IMAGE}" -p "${PORT}" >/dev/null
WE_STARTED_EMULATOR=1
for _ in $(seq 1 60); do
  if [ -f "${RUN_DIR}/ca.pem" ] && curl -fsS --cacert "${RUN_DIR}/ca.pem" "${EMU}/__admin/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS --cacert "${RUN_DIR}/ca.pem" "${EMU}/__admin/health" >/dev/null

cd "${TEST_DIR}"
DEPLOY_FLAGS=(--require-approval never --no-version-reporting --no-asset-metadata --no-path-metadata)

echo "[verify] step 4: cdk deploy into AWS Emulator"
emu cdk deploy "${STACK}" "${DEPLOY_FLAGS[@]}" --region "${REGION}"

echo "[verify] step 5: cdk deploy to real AWS"
# Owned from the deploy on: step 2 proved the name absent, and a deploy that
# fails part-way still leaves a stack (ROLLBACK_COMPLETE) only this run made.
WE_CREATED_STACK=1
cdk deploy "${STACK}" "${DEPLOY_FLAGS[@]}" --region "${REGION}"

emu_aws() { emu aws "$@"; }
physical_id() { # usage: physical_id aws|emu_aws <logical id>
  "$1" cloudformation describe-stack-resource --stack-name "${STACK}" --region "${REGION}" \
    --logical-resource-id "$2" --query 'StackResourceDetail.PhysicalResourceId' --output text
}
SECRET_ARN="$(physical_id aws Secret)"
REAL_TABLE="$(physical_id aws Table)"
REAL_HANDLER="$(physical_id aws Handler)"
REAL_ROLE_ARN="$(aws lambda get-function-configuration --function-name "${REAL_HANDLER}" \
  --region "${REGION}" --query Role --output text)"
EMU_TABLE="$(physical_id emu_aws Table)"
EMU_SECRET="$(physical_id emu_aws Secret)"
for v in SECRET_ARN REAL_TABLE REAL_ROLE_ARN EMU_TABLE EMU_SECRET; do
  case "${!v}" in '' | None) echo "[verify] FAIL: could not read ${v}" >&2; exit 1 ;; esac
done
echo "[verify]   real table ${REAL_TABLE}, emulator table ${EMU_TABLE}"

# The host's own copies: the same logical IDs, names only the host knows.
HOST_EMU_TABLE="host-emulator-table"
HOST_REAL_SECRET="arn:aws:secretsmanager:${REGION}:000000000000:secret:host-real-secret"
host_record() { # usage: host_record <table> <secret>
  printf '{"%s":{"resources":{"Table":{"physicalId":"%s","resourceType":"AWS::DynamoDB::Table","properties":{}},"Secret":{"physicalId":"%s","resourceType":"AWS::SecretsManager::Secret","properties":{}}},"outputs":{},"region":"%s"}}' \
    "${STACK}" "$1" "$2" "${REGION}"
}

printf '{"Parameters":{"AWS_ENDPOINT_URL_SECRETS_MANAGER":"real-aws"}}' >"${WORK}/env.json"
printf '{"Other":{"AWS_ENDPOINT_URL_SECRETS_MANAGER":"real-aws"}}' >"${WORK}/env-other.json"

LOG="${WORK}/invoke.log"
# usage: invoke <cli...> -- prints the response line; the full log is ${LOG}.
invoke() {
  if ! "$@" >"${LOG}" 2>&1; then
    echo "[verify] FAIL: invoke failed: $*" >&2
    cat "${LOG}" >&2
    exit 1
  fi
  grep '"tableName"' "${LOG}" | tail -1
}
expect_field() { # usage: expect_field <json> <field> <expected>
  local got
  got="$(printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[process.argv[1]]))' "$2")"
  if [ "${got}" != "$3" ]; then
    echo "[verify] FAIL: $2 = '${got}', expected '$3'" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}
expect_log() { # usage: expect_log <fixed text>
  grep -qF -- "$1" "${LOG}" || { echo "[verify] FAIL: log lacks: $1" >&2; cat "${LOG}" >&2; exit 1; }
}

TARGET="${STACK}/Handler"
MIXED=(--aws-emulator "${EMU}" --env-vars "${WORK}/env.json" --region "${REGION}")

echo "[verify] step A1: --from-cfn-stack, emulator copy deployed by CloudFormation"
OUT="$(invoke ${HOST} invoke "${TARGET}" "${MIXED[@]}" --from-cfn-stack)"
expect_field "${OUT}" secretArn "${SECRET_ARN}"
expect_field "${OUT}" tableName "${EMU_TABLE}"
expect_log "AWS Emulator copy read as deployed by --from-cfn-stack."

echo "[verify] step A2: the host also has an emulator copy -> refused"
host_record "${HOST_EMU_TABLE}" "${EMU_SECRET}" >"${HOST_STATE_DIR}/emulator.json"
set +e
${HOST} invoke "${TARGET}" "${MIXED[@]}" --from-cfn-stack >"${LOG}" 2>&1
RC=$?
set -e
if [ "${RC}" -eq 0 ]; then echo "[verify] FAIL: an ambiguous emulator copy was read" >&2; cat "${LOG}" >&2; exit 1; fi
expect_log "is deployed into AWS Emulator in more than one way"
expect_log "remove it with host destroy --aws-emulator"
expect_log "remove it with cdk destroy against AWS Emulator"
rm -f "${HOST_STATE_DIR}/emulator.json"

echo "[verify] step B: plain cdkl, a workload with no exception of its own, bare --assume-role"
OUT="$(invoke ${CLI} invoke "${TARGET}" --aws-emulator "${EMU}" --env-vars "${WORK}/env-other.json" \
  --region "${REGION}" --from-cfn-stack --assume-role)"
expect_field "${OUT}" tableName "${EMU_TABLE}"
expect_log "--assume-role: auto-resolved execution role from GetFunctionConfiguration: ${REAL_ROLE_ARN}"
# The assume itself succeeded in real STS. Its session does not reach this
# container (a workload with no "real-aws" exception gets AWS Emulator's keys
# only), so the proof is the one signal every other outcome prints: a failure
# ("STS AssumeRole(<arn>) failed") and a refusal emulated with session policies
# ("AssumeRole(<arn>) was refused") both name "AssumeRole(".
if grep -qF -- "AssumeRole(" "${LOG}"; then
  echo "[verify] FAIL: the role was resolved but not assumed as itself" >&2; cat "${LOG}" >&2; exit 1
fi
expect_log "AWS Emulator at ${EMU}, with its keys only"

echo "[verify] step A3: emulator CloudFormation copy removed; the host's emulator copy is read (cdkd#8374)"
emu aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
emu aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
host_record "${HOST_EMU_TABLE}" "${EMU_SECRET}" >"${HOST_STATE_DIR}/emulator.json"
OUT="$(invoke ${HOST} invoke "${TARGET}" "${MIXED[@]}" --from-cfn-stack)"
expect_field "${OUT}" secretArn "${SECRET_ARN}"
expect_field "${OUT}" tableName "${HOST_EMU_TABLE}"
expect_log "AWS Emulator copy read as deployed by --from-state."

echo "[verify] step A4: --from-state reads the real copy from the host's real side"
host_record "${REAL_TABLE}" "${HOST_REAL_SECRET}" >"${HOST_STATE_DIR}/real.json"
OUT="$(invoke ${HOST} invoke "${TARGET}" "${MIXED[@]}" --from-state)"
expect_field "${OUT}" secretArn "${HOST_REAL_SECRET}"
expect_field "${OUT}" tableName "${HOST_EMU_TABLE}"

echo "[verify] PASS"
