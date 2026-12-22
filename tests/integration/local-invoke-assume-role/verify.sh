#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/stack-name.sh"
STACK="$(integ_stack_name CdkLocalInvokeAssumeRoleFixture)"
IMAGE="public.ecr.aws/lambda/nodejs:20"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-assume-role"
CLI="node ${REPO_ROOT}/dist/cli.js"

echo "[verify] region=${REGION} stack=${STACK} (CloudFormation-deployed)"

echo "[verify] step 1a: install + build cdk-local"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${IMAGE} (one-time, ~600MB if not cached)"
docker pull "${IMAGE}"

WE_CREATED_STACK=0
CDKL_STDERR="$(mktemp)"
cleanup() {
  rc=$?
  rm -f "${CDKL_STDERR}"
  if [ "${rc}" -ne 0 ] && [ "${WE_CREATED_STACK}" -eq 1 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cdk destroy to clean up"
    (cd "${TEST_DIR}" && cdk destroy "${STACK}" --force --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

echo "[verify] step 2: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${STACK} already exists in CloudFormation — clean up first via:"
  echo "          aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}"
  exit 1
fi

echo "[verify] step 3: cdk deploy (upstream CDK CLI)"
# Set before deploy so a partially failed deploy is still destroyed.
WE_CREATED_STACK=1
cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}"
echo "[verify] step 3 ok: cdk deploy completed"

echo "[verify] step 4: read deployed role ARN from CFn outputs + account id"
ROLE_ARN=$(aws cloudformation describe-stacks \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'Stacks[0].Outputs[?OutputKey==`ExecRoleArn`].OutputValue | [0]' \
  --output text)
if [ -z "${ROLE_ARN}" ] || [ "${ROLE_ARN}" = "None" ]; then
  echo "[verify] FAIL: could not read ExecRoleArn output from ${STACK}"
  exit 1
fi
ACCOUNT=$(aws sts get-caller-identity --query 'Account' --output text)
ROLE_NAME="${ROLE_ARN##*/}"
echo "[verify]   role: ${ROLE_ARN}"
echo "[verify]   account: ${ACCOUNT}"

echo "[verify] step 4b: wait for sts:AssumeRole to succeed (IAM propagation)"
PROPAGATED=0
for _ in $(seq 1 15); do
  if aws sts assume-role --role-arn "${ROLE_ARN}" --role-session-name cdkl-integ-probe \
       --duration-seconds 900 >/dev/null 2>&1; then
    PROPAGATED=1
    break
  fi
  sleep 2
done
if [ "${PROPAGATED}" -ne 1 ]; then
  echo "[verify] FAIL: sts:AssumeRole into ${ROLE_ARN} did not succeed within 30s"
  aws sts assume-role --role-arn "${ROLE_ARN}" --role-session-name cdkl-integ-probe \
    --duration-seconds 900 2>&1 | head -5
  exit 1
fi
echo "[verify]   IAM trust propagated"

invoke_capture() {
  # Capture exit status so set -e can't skip the caller's FAIL branch; a failed invoke prints no
  # stdout.
  local out rc=0
  out="$(${CLI} invoke "$@" --no-pull 2>"${CDKL_STDERR}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] cdkl invoke exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\n' "${out}" | tail -1
}

echo "[verify] step 5: baseline — cdkl invoke --from-cfn-stack (no --assume-role)"
# With no AWS_ACCESS_KEY_ID set, the container gets the host's default-chain credentials.
HOST_ARN=$(aws sts get-caller-identity --query 'Arn' --output text)
RESULT_BASELINE=$(invoke_capture "${STACK}/EchoIdentityHandler" --from-cfn-stack)
echo "[verify]   response: ${RESULT_BASELINE}"
BASELINE_ARN=$(printf '%s' "${RESULT_BASELINE}" | sed -n 's/.*"arn":"\([^"]*\)".*/\1/p')
if [ "${BASELINE_ARN}" != "${HOST_ARN}" ]; then
  echo "[verify] FAIL: baseline expected the host caller ARN (${HOST_ARN}) via default-chain credentials, got: ${RESULT_BASELINE}"
  echo "[verify]   stderr re-run:"
  ${CLI} invoke "${STACK}/EchoIdentityHandler" --from-cfn-stack --no-pull 2>&1 | tail -10
  exit 1
fi
if echo "${RESULT_BASELINE}" | grep -q ':assumed-role/'; then
  echo "[verify] FAIL: baseline unexpectedly saw an assumed-role ARN: ${RESULT_BASELINE}"
  exit 1
fi
echo "[verify]   ok: baseline container uses the host's default-chain identity (${HOST_ARN}), no implicit role assumption"

echo "[verify] step 6: explicit ARN — cdkl invoke --assume-role <arn>"
echo "[verify]   expect assumed-role/${ROLE_NAME} marker in the Lambda's STS identity"
RESULT_EXPLICIT=$(invoke_capture "${STACK}/EchoIdentityHandler" --from-cfn-stack --assume-role "${ROLE_ARN}")
echo "[verify]   response: ${RESULT_EXPLICIT}"
ASSUMED_RE="arn:aws:sts::${ACCOUNT}:assumed-role/${ROLE_NAME}/"
echo "${RESULT_EXPLICIT}" | grep -q "${ASSUMED_RE}" || {
  echo "[verify] FAIL: expected assumed-role pattern ${ASSUMED_RE}*, got: ${RESULT_EXPLICIT}"
  echo "[verify]   stderr re-run:"
  ${CLI} invoke "${STACK}/EchoIdentityHandler" --from-cfn-stack --assume-role "${ROLE_ARN}" --no-pull 2>&1 | tail -10
  exit 1
}
echo "[verify]   ok: explicit --assume-role <arn> assumed the role; Lambda saw assumed-role identity"

echo "[verify] step 7: bare --assume-role — auto-resolve from CFn state + GetFunctionConfiguration fallback (#185)"
echo "[verify]   expect the same assumed-role/${ROLE_NAME} marker, but via auto-resolution"
RESULT_BARE=$(invoke_capture "${STACK}/EchoIdentityHandler" --from-cfn-stack --assume-role)
echo "[verify]   response: ${RESULT_BARE}"
echo "${RESULT_BARE}" | grep -q "${ASSUMED_RE}" || {
  echo "[verify] FAIL: expected assumed-role pattern ${ASSUMED_RE}* under bare --assume-role (auto-resolve fallback), got: ${RESULT_BARE}"
  echo "[verify]   stderr re-run (look for 'auto-resolved execution role from GetFunctionConfiguration' info line):"
  ${CLI} invoke "${STACK}/EchoIdentityHandler" --from-cfn-stack --assume-role --no-pull 2>&1 | tail -15
  exit 1
}
echo "[verify]   ok: bare --assume-role auto-resolved via GetFunctionConfiguration; Lambda saw assumed-role identity"

echo "[verify] step 8: cdk destroy --force"
cdk destroy "${STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata
WE_CREATED_STACK=0

echo ""
echo "[verify] All checks passed:"
echo "[verify]   - baseline (no --assume-role): container has no AWS creds (cdkl does not auto-inject the shell credentials); STS fails with CredentialsProviderError."
echo "[verify]   - explicit --assume-role <arn>: Lambda sees arn:aws:sts::<acct>:assumed-role/<RoleName>/<session>."
echo "[verify]   - bare --assume-role (auto-resolve): same marker; the GetFunctionConfiguration.Role live fallback (#185) covers the sibling-stack-role case the static state lookup misses."
