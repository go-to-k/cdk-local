#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/stack-name.sh"
STACK="$(integ_stack_name CdkLocalInvokeFromCfnStackFixture)"
IMAGE="public.ecr.aws/lambda/nodejs:20"

# Must match the stack's SSM_DB_HOST_PARAM.
SSM_PARAM_NAME="$(integ_scoped_name /cdkl-integ/invoke-from-cfn-stack/db-host)"
SSM_PARAM_VALUE="db.internal.example"

# The post-swap value must differ from the placeholder, to prove cdkl reads SSM fresh.
SSM_API_KEY_PARAM="$(integ_scoped_name /cdkl-integ/invoke-from-cfn-stack/api-key)"
SSM_API_KEY_PLACEHOLDER="placeholder-not-secret"
SSM_API_KEY_VALUE="s3cr3t-api-key-9f3a2b"

# DYNREF_SECRET_PASSWORD must match the stack's constant.
DYNREF_SECRET_PASSWORD="dynref-pw-7c1e94"
# Must match the stack's NoEcho parameter default.
NOECHO_PW_VALUE="noecho-pw-51d2a7"
SSM_GONE_PARAM="$(integ_scoped_name /cdkl-integ/invoke-from-cfn-stack/dynref-gone)"
# Must match the stack's SSM_LIST_PARAM; overwritten after deploy so only a fresh read yields
# SSM_LIST_VALUE.
SSM_LIST_PARAM="$(integ_scoped_name /cdkl-integ/invoke-from-cfn-stack/list)"
SSM_LIST_DEPLOY_VALUE="alpha,beta,gamma"
SSM_LIST_VALUE="one,two,three"
# Must match the public AMI parameter name in the stack.
SSM_AMI_PARAM="/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
SECRET_ARN=""

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-from-cfn-stack"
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
WE_CREATED_PARAM=0
cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ] && [ "${WE_CREATED_STACK}" -eq 1 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cdk destroy to clean up"
    (cd "${TEST_DIR}" && cdk destroy "${STACK}" --force --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  if [ "${WE_CREATED_PARAM}" -eq 1 ]; then
    aws ssm delete-parameter --name "${SSM_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${SSM_API_KEY_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${SSM_GONE_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${SSM_LIST_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # A stack-deleted secret may linger in its recovery window, so purge it.
  if [ -n "${SECRET_ARN}" ]; then
    aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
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

echo "[verify] step 2b: put the SSM parameter the stack's DB_HOST resolves to"
# Must exist before deploy: CloudFormation resolves SSM-typed parameters at deploy start.
WE_CREATED_PARAM=1
aws ssm put-parameter \
  --name "${SSM_PARAM_NAME}" \
  --value "${SSM_PARAM_VALUE}" \
  --type String \
  --overwrite \
  --region "${REGION}" >/dev/null
echo "[verify]   put ${SSM_PARAM_NAME}=${SSM_PARAM_VALUE}"
# Plain String for deploy: CloudFormation rejects a SecureString for
# AWS::SSM::Parameter::Value<String>.
aws ssm put-parameter \
  --name "${SSM_API_KEY_PARAM}" \
  --value "${SSM_API_KEY_PLACEHOLDER}" \
  --type String \
  --overwrite \
  --region "${REGION}" >/dev/null
echo "[verify]   put ${SSM_API_KEY_PARAM}=${SSM_API_KEY_PLACEHOLDER} (String, pre-deploy)"
aws ssm put-parameter \
  --name "${SSM_GONE_PARAM}" \
  --value "deploy-time-only" \
  --type String \
  --overwrite \
  --region "${REGION}" >/dev/null
echo "[verify]   put ${SSM_GONE_PARAM} (deploy-time only)"
aws ssm put-parameter \
  --name "${SSM_LIST_PARAM}" \
  --value "${SSM_LIST_DEPLOY_VALUE}" \
  --type StringList \
  --overwrite \
  --region "${REGION}" >/dev/null
echo "[verify]   put ${SSM_LIST_PARAM}=${SSM_LIST_DEPLOY_VALUE} (StringList, pre-deploy)"

echo "[verify] step 3: cdk deploy (upstream CDK CLI)"
# Set before deploy so a partly failed deploy is still destroyed.
WE_CREATED_STACK=1
cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}"
echo "[verify] step 3 ok: cdk deploy completed"
# Record the ARN at once so any later failure can still purge the secret.
SECRET_ARN=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::SecretsManager::Secret`].PhysicalResourceId | [0]' \
  --output text)
if [ -z "${SECRET_ARN}" ] || [ "${SECRET_ARN}" = "None" ]; then
  echo "[verify] FAIL: could not read the deployed secret ARN from CloudFormation"
  SECRET_ARN=""
  exit 1
fi
echo "[verify]   secret: ${SECRET_ARN}"

echo "[verify] step 3b: swap the api-key SSM parameter to a SecureString (issue #99)"
# SSM rejects a type change on --overwrite, so delete and recreate.
aws ssm delete-parameter --name "${SSM_API_KEY_PARAM}" --region "${REGION}" >/dev/null
aws ssm put-parameter \
  --name "${SSM_API_KEY_PARAM}" \
  --value "${SSM_API_KEY_VALUE}" \
  --type SecureString \
  --region "${REGION}" >/dev/null
echo "[verify]   swapped ${SSM_API_KEY_PARAM} -> SecureString"

echo "[verify] step 3c: delete the deploy-time-only parameter (issue #784)"
aws ssm delete-parameter --name "${SSM_GONE_PARAM}" --region "${REGION}" >/dev/null

echo "[verify] step 3d: overwrite the list parameter after deploy (issue #976)"
aws ssm put-parameter \
  --name "${SSM_LIST_PARAM}" \
  --value "${SSM_LIST_VALUE}" \
  --type StringList \
  --overwrite \
  --region "${REGION}" >/dev/null
echo "[verify]   overwrote ${SSM_LIST_PARAM}=${SSM_LIST_VALUE}"
AMI_VALUE=$(aws ssm get-parameter --name "${SSM_AMI_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
case "${AMI_VALUE}" in
  ami-*) echo "[verify]   ${SSM_AMI_PARAM} = ${AMI_VALUE}" ;;
  *) echo "[verify] FAIL: could not read ${SSM_AMI_PARAM} (got: ${AMI_VALUE})"; exit 1 ;;
esac

echo "[verify] step 4: read the deployed DynamoDB table name from CloudFormation"
DEPLOYED_TABLE=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::DynamoDB::Table`].PhysicalResourceId | [0]' \
  --output text)
echo "[verify]   deployed table: ${DEPLOYED_TABLE}"
if [ -z "${DEPLOYED_TABLE}" ] || [ "${DEPLOYED_TABLE}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed table name from CloudFormation"
  exit 1
fi

echo "[verify] step 4b: read the deployed sibling Lambda ARN (for the GetAtt fallback assertion)"
SIBLING_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query "StackResources[?ResourceType=='AWS::Lambda::Function' && contains(LogicalResourceId, 'SiblingHandler')].PhysicalResourceId | [0]" \
  --output text)
if [ -z "${SIBLING_NAME}" ] || [ "${SIBLING_NAME}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed sibling function name from CloudFormation"
  exit 1
fi
DEPLOYED_SIBLING_ARN=$(aws lambda get-function \
  --function-name "${SIBLING_NAME}" \
  --region "${REGION}" \
  --query 'Configuration.FunctionArn' \
  --output text)
echo "[verify]   deployed sibling ARN: ${DEPLOYED_SIBLING_ARN}"
if [ -z "${DEPLOYED_SIBLING_ARN}" ] || [ "${DEPLOYED_SIBLING_ARN}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed sibling ARN from Lambda"
  exit 1
fi

# Retry: RIE can pass the TCP probe before its HTTP listener is ready (fetch failed).
invoke_with_retry() {
  local args=("$@")
  local attempts=3
  local i=1
  local err
  err="$(mktemp)"
  while [ $i -le $attempts ]; do
    if out=$(${CLI} invoke "${args[@]}" 2>"${err}" | tail -1) && \
       echo "${out}" | grep -q '"tableName":'; then
      rm -f "${err}"
      printf '%s' "${out}"
      return 0
    fi
    if [ $i -lt $attempts ]; then
      echo "[verify]   invoke attempt ${i} failed (last stdout line: ${out}); stderr tail:" >&2
      tail -5 "${err}" >&2
      echo "[verify]   retrying..." >&2
      sleep 2
    fi
    i=$((i+1))
  done
  echo "[verify]   all ${attempts} invoke attempts failed (last stdout line: ${out}); last attempt's stderr below:" >&2
  tail -20 "${err}" >&2
  rm -f "${err}"
  return 1
}

echo "[verify] step 5: cdkl invoke (no --from-cfn-stack) — expect TABLE_NAME=unset"
RESULT_BASELINE=$(invoke_with_retry "${STACK}/EchoTableHandler" --no-pull)
echo "[verify]   response: ${RESULT_BASELINE}"
echo "${RESULT_BASELINE}" | grep -q '"tableName":"unset"' || {
  echo "[verify] FAIL: expected TABLE_NAME to be dropped (default warn-and-drop), got: ${RESULT_BASELINE}"
  exit 1
}
echo "${RESULT_BASELINE}" | grep -q '"siblingArn":"unset"' || {
  echo "[verify] FAIL: expected SIBLING_ARN to be dropped (GetAtt warn-and-drop), got: ${RESULT_BASELINE}"
  exit 1
}
echo "${RESULT_BASELINE}" | grep -q '"dbHost":"unset"' || {
  echo "[verify] FAIL: expected DB_HOST to be dropped (SSM-param Ref warn-and-drop without --from-cfn-stack), got: ${RESULT_BASELINE}"
  exit 1
}
echo "${RESULT_BASELINE}" | grep -q '"apiKey":"unset"' || {
  echo "[verify] FAIL: expected API_KEY to be dropped (SecureString SSM-param Ref warn-and-drop without --from-cfn-stack), got: ${RESULT_BASELINE}"
  exit 1
}
echo "${RESULT_BASELINE}" | grep -q '"staticValue":"always-the-same"' || {
  echo "[verify] FAIL: expected STATIC_VALUE=always-the-same in baseline response, got: ${RESULT_BASELINE}"
  exit 1
}
echo "${RESULT_BASELINE}" | grep -q "\"dynrefSsm\":\"${SSM_PARAM_VALUE}\"" || {
  echo "[verify] FAIL: expected DYNREF_SSM={{resolve:ssm:...}} resolved to ${SSM_PARAM_VALUE} without a state flag (issue #784), got: ${RESULT_BASELINE}"
  exit 1
}
for field in listSecond listJoined amiId stackNameRef stackNameSub; do
  echo "${RESULT_BASELINE}" | grep -q "\"${field}\":\"unset\"" || {
    echo "[verify] FAIL: expected ${field} dropped without a state flag (issues #976 / #979), got: ${RESULT_BASELINE}"
    exit 1
  }
done
echo "${RESULT_BASELINE}" | grep -q '"dynrefSecret":"unset"' || {
  echo "[verify] FAIL: expected DYNREF_SECRET (Fn::Join over a Ref) dropped without a state flag, got: ${RESULT_BASELINE}"
  exit 1
}

echo "[verify] step 6: cdkl invoke --from-cfn-stack — expect TABLE_NAME=${DEPLOYED_TABLE}"
RESULT_FROM_CFN=$(invoke_with_retry "${STACK}/EchoTableHandler" --from-cfn-stack --no-pull)
echo "[verify]   response: ${RESULT_FROM_CFN}"
echo "${RESULT_FROM_CFN}" | grep -q "\"tableName\":\"${DEPLOYED_TABLE}\"" || {
  echo "[verify] FAIL: expected TABLE_NAME=${DEPLOYED_TABLE}, got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"siblingArn\":\"${DEPLOYED_SIBLING_ARN}\"" || {
  echo "[verify] FAIL: expected SIBLING_ARN=${DEPLOYED_SIBLING_ARN} (deployed-env GetAtt fallback), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"dbHost\":\"${SSM_PARAM_VALUE}\"" || {
  echo "[verify] FAIL: expected DB_HOST=${SSM_PARAM_VALUE} (AWS::SSM::Parameter::Value resolved from SSM, issue #94), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q '"listSecond":"two"' || {
  echo "[verify] FAIL: expected LIST_SECOND=two (Fn::Select over a Value<List<String>> Ref, issue #976), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q '"listJoined":"one;two;three"' || {
  echo "[verify] FAIL: expected LIST_JOINED=one;two;three (Fn::Join over a Value<List<String>> Ref, issue #976), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"amiId\":\"${AMI_VALUE}\"" || {
  echo "[verify] FAIL: expected AMI_ID=${AMI_VALUE} (Value<AWS::EC2::Image::Id>, issue #976), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q '"staticValue":"always-the-same"' || {
  echo "[verify] FAIL: STATIC_VALUE regressed under --from-cfn-stack, got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"stackNameRef\":\"${STACK}\"" || {
  echo "[verify] FAIL: expected STACK_NAME_REF=${STACK} (Ref AWS::StackName, issue #979), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"stackNameSub\":\"${STACK}-sub\"" || {
  echo "[verify] FAIL: expected STACK_NAME_SUB=${STACK}-sub (\${AWS::StackName} in Fn::Sub, issue #979), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"apiKey\":\"${SSM_API_KEY_VALUE}\"" || {
  echo "[verify] FAIL: expected API_KEY=${SSM_API_KEY_VALUE} (decrypted SecureString resolved from SSM), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q '"dockerConfig":"unset"' || {
  echo "[verify] FAIL: expected DOCKER_CONFIG to be dropped (docker-client name, issue #772), got: ${RESULT_FROM_CFN}"
  exit 1
}
echo "${RESULT_FROM_CFN}" | grep -q "\"noechoPw\":\"${NOECHO_PW_VALUE}\"" || {
  echo "[verify] FAIL: expected NOECHO_PW filled from the deployed env, got: ${RESULT_FROM_CFN}"
  exit 1
}
for field in dynrefSecret dynrefSecretStage; do
  echo "${RESULT_FROM_CFN}" | grep -q "\"${field}\":\"${DYNREF_SECRET_PASSWORD}\"" || {
    echo "[verify] FAIL: expected ${field} resolved to the secret's password (issue #784), got: ${RESULT_FROM_CFN}"
    exit 1
  }
done
echo "${RESULT_FROM_CFN}" | grep -q "\"dynrefSsm\":\"${SSM_PARAM_VALUE}\"" || {
  echo "[verify] FAIL: expected DYNREF_SSM resolved to ${SSM_PARAM_VALUE} under --from-cfn-stack (issue #784), got: ${RESULT_FROM_CFN}"
  exit 1
}
if echo "${RESULT_FROM_CFN}" | grep -q '{{resolve:'; then
  echo "[verify] FAIL: a {{resolve:...}} token reached the container (issue #784): ${RESULT_FROM_CFN}"
  exit 1
fi

echo "[verify] step 6b: assert the decrypted SecureString is kept OFF the docker argv (issue #99)"
DEBUG_OUT=$(${CLI} invoke "${STACK}/EchoTableHandler" --from-cfn-stack --no-pull --verbose 2>&1 || true)
# The deployed-env fill yields the same AMI id, so only this log line proves SSM resolved it.
echo "${DEBUG_OUT}" | grep -q 'substituted env var AMI_ID' || {
  echo "[verify] FAIL: AMI_ID was not substituted from SSM (issue #976); --verbose tail:"
  echo "${DEBUG_OUT}" | grep -E 'AMI_ID' | head -5
  exit 1
}
if echo "${DEBUG_OUT}" | grep -q 'filled env var AMI_ID'; then
  echo "[verify] FAIL: AMI_ID came from the deployed-env fill, not SSM (issue #976)"
  exit 1
fi
# The deployed-env fill holds the same stack name, so only the log line proves the source.
for key in STACK_NAME_REF STACK_NAME_SUB; do
  echo "${DEBUG_OUT}" | grep -q "substituted env var ${key}" || {
    echo "[verify] FAIL: ${key} was not substituted from the pseudo-parameter bag (issue #979); --verbose lines:"
    echo "${DEBUG_OUT}" | grep -E "${key}" | head -5
    exit 1
  }
  if echo "${DEBUG_OUT}" | grep -q "filled env var ${key} "; then
    echo "[verify] FAIL: ${key} came from the deployed-env fill, not the pseudo-parameter bag (issue #979)"
    exit 1
  fi
done
DOCKER_RUN_LINE=$(echo "${DEBUG_OUT}" | grep -E '(^| )run .* -e ' | grep -- '-e API_KEY' | head -1)
if [ -z "${DOCKER_RUN_LINE}" ]; then
  echo "[verify] FAIL: could not find the 'docker run' debug line carrying -e API_KEY in --verbose output"
  echo "${DEBUG_OUT}" | tail -20
  exit 1
fi
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e API_KEY( |$)' || {
  echo "[verify] FAIL: API_KEY not in the value-less '-e API_KEY' form on the docker argv: ${DOCKER_RUN_LINE}"
  exit 1
}
if echo "${DOCKER_RUN_LINE}" | grep -q "API_KEY=${SSM_API_KEY_VALUE}"; then
  echo "[verify] FAIL: decrypted SecureString value LEAKED onto the docker run argv (issue #99 regression): ${DOCKER_RUN_LINE}"
  exit 1
fi
if echo "${DOCKER_RUN_LINE}" | grep -q "${SSM_API_KEY_VALUE}"; then
  echo "[verify] FAIL: SecureString value present anywhere on the docker run argv (issue #99 regression): ${DOCKER_RUN_LINE}"
  exit 1
fi
# --verbose masks every -e value and may shell-quote the masked pair.
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e "?DB_HOST=\*\*\*"?( |$)' || {
  echo "[verify] FAIL: expected the plain String DB_HOST to stay inline as -e DB_HOST=<value> (control), got: ${DOCKER_RUN_LINE}"
  exit 1
}
echo "[verify]   SecureString API_KEY routed off the argv; String DB_HOST stayed inline (control)."

echo "[verify] step 6c: assert a SecureString named DOCKER_CONFIG is refused by name (issue #772)"
if echo "${DOCKER_RUN_LINE}" | grep -q -- '-e DOCKER_CONFIG'; then
  echo "[verify] FAIL: DOCKER_CONFIG must get no -e flag at all (issue #772): ${DOCKER_RUN_LINE}"
  exit 1
fi
REFUSAL_LINE=$(echo "${DEBUG_OUT}" | grep 'share a name with a variable the container client reads' | head -1)
echo "${REFUSAL_LINE}" | grep -q 'DOCKER_CONFIG' || {
  echo "[verify] FAIL: expected a warning naming DOCKER_CONFIG as a refused docker-client name (issue #772)"
  echo "${DEBUG_OUT}" | tail -20
  exit 1
}
if echo "${REFUSAL_LINE}" | grep -q "${SSM_API_KEY_VALUE}"; then
  echo "[verify] FAIL: the refusal warning carries the SecureString VALUE (issue #772): ${REFUSAL_LINE}"
  exit 1
fi
if echo "${REFUSAL_LINE}" | grep -q 'API_KEY'; then
  echo "[verify] FAIL: the refusal warning names the ordinary API_KEY too (issue #772): ${REFUSAL_LINE}"
  exit 1
fi
echo "[verify]   DOCKER_CONFIG refused by name; its value is on neither the argv nor the warning."

echo "[verify] step 6d: a resolved dynamic reference is kept OFF the docker argv and out of every log line (issue #784)"
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e DYNREF_SECRET( |$)' || {
  echo "[verify] FAIL: DYNREF_SECRET not in the value-less '-e DYNREF_SECRET' form on the docker argv: ${DOCKER_RUN_LINE}"
  exit 1
}
if echo "${DOCKER_RUN_LINE}" | grep -qE "${DYNREF_SECRET_PASSWORD}|\{\{resolve:"; then
  echo "[verify] FAIL: a resolved secret or a {{resolve:...}} token is on the docker run argv: ${DOCKER_RUN_LINE}"
  exit 1
fi
# The handler's JSON response echoes the env by design, so exclude that line.
if echo "${DEBUG_OUT}" | grep -v '"dynrefSecret"' | grep -qE "${DYNREF_SECRET_PASSWORD}|${NOECHO_PW_VALUE}"; then
  echo "[verify] FAIL: the resolved secret appears in cdkl's own --verbose output (issue #784):"
  echo "${DEBUG_OUT}" | grep -v '"dynrefSecret"' | grep -E "${DYNREF_SECRET_PASSWORD}|${NOECHO_PW_VALUE}" | head -5
  exit 1
fi
echo "${DEBUG_OUT}" | grep -q 'Resolved secretsmanager dynamic reference' || {
  echo "[verify] FAIL: expected the debug line recording the secretsmanager resolution (positive control for the negative above)"
  exit 1
}
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e "?SIBLING_ARN=\*\*\*"?( |$)' || {
  echo "[verify] FAIL: expected the GetAtt fill inline as -e SIBLING_ARN=<value> (masked on the debug line as ***; the value itself is asserted on the function response): ${DOCKER_RUN_LINE}"
  exit 1
}
echo "${DOCKER_RUN_LINE}" | grep -qE -- '-e NOECHO_PW( |$)' || {
  echo "[verify] FAIL: the NoEcho-backed fill NOECHO_PW is not in the value-less '-e NOECHO_PW' form: ${DOCKER_RUN_LINE}"
  exit 1
}
if echo "${DOCKER_RUN_LINE}" | grep -qE "NOECHO_PW=|${NOECHO_PW_VALUE}"; then
  echo "[verify] FAIL: the NoEcho-backed fill is on the docker run argv: ${DOCKER_RUN_LINE}"
  exit 1
fi
echo "[verify]   DYNREF_SECRET and the NoEcho fill routed off the argv, the GetAtt fill stayed inline; the plaintext is in no log line."

echo "[verify] step 6e: a reference to a missing parameter FAILS the invoke, never hands over the token (issue #784)"
for flags in "" "--from-cfn-stack"; do
  set +e
  # shellcheck disable=SC2086
  GONE_OUT=$(${CLI} invoke "${STACK}/DynrefMissingHandler" ${flags} --no-pull 2>&1)
  GONE_RC=$?
  set -e
  if [ "${GONE_RC}" -eq 0 ]; then
    echo "[verify] FAIL: invoke with a missing referenced parameter succeeded (flags='${flags}'): ${GONE_OUT}"
    exit 1
  fi
  for needle in "{{resolve:ssm:${SSM_GONE_PARAM}}}" 'ssm:GetParameter' 'does not exist'; do
    echo "${GONE_OUT}" | grep -qF "${needle}" || {
      echo "[verify] FAIL: the failure (flags='${flags}') does not name '${needle}':"
      echo "${GONE_OUT}" | tail -10
      exit 1
    }
  done
done
echo "[verify]   the missing-parameter reference failed loudly, naming the reference and the permission."

echo "[verify] step 7: cdk destroy --force"
cdk destroy "${STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata
aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true

echo ""
echo "[verify] All checks passed:"
echo "[verify]   - existing behavior intact: TABLE_NAME (Ref) substituted, STATIC_VALUE (literal) passed through, baseline drops the intrinsics."
echo "[verify]   - GetAtt fallback: SIBLING_ARN (Fn::GetAtt .Arn) recovered from the deployed function's resolved env."
echo "[verify]   - issue #94: DB_HOST (Ref to AWS::SSM::Parameter::Value<String>) resolved from SSM under --from-cfn-stack, dropped without it."
echo "[verify]   - issue #99: API_KEY (SecureString SSM param) decrypted + injected under --from-cfn-stack, and kept OFF the docker run argv (value-less -e API_KEY); String DB_HOST stayed inline as the control."
echo "[verify]   - issue #772: the same SecureString under the docker-client name DOCKER_CONFIG was dropped with a by-name warning."
echo "[verify]   - issue #976: a Value<List<String>> parameter split for Fn::Select / Fn::Join (fresh SSM value), and a Value<AWS::EC2::Image::Id> parameter resolved from SSM."
echo "[verify]   - issue #784: {{resolve:secretsmanager:...}} (json-key, version-stage) and {{resolve:ssm:...}} resolved locally, off the argv, out of the logs; a missing parameter failed loudly."
