#!/usr/bin/env bash
# verify.sh — local-invoke-agentcore integ test (issue #87 v1)
#
# Fully local — no AWS resources are deployed. We synthesize a CDK app
# whose only resource is an AWS::BedrockAgentCore::Runtime backed by a
# local Dockerfile asset, and exercise the local-build path of
# `cdkl invoke-agentcore` end-to-end: build the agent container, run it on
# 8080, wait for GET /ping, POST the event to /invocations, print the
# response.
#
# The fixture agent echoes the request body, the received session-id
# header, and the injected GREETING env var, so we can assert the full
# request/response contract + env injection + session-id binding. When the
# event carries {"stream": true} it responds with a text/event-stream body, so
# we can assert the SSE response is streamed to stdout incrementally. A second
# MCP-protocol runtime (McpAgent, POST /mcp on 8000) exercises the MCP session
# handshake + tools/list / tools/call. A third runtime (CodeAgent) is a
# CodeConfiguration / managed-runtime artifact authored as plain Python source
# (fromCodeAsset) that cdkl builds from source and runs. The final scenario
# exercises `--ws`: the EchoAgent's bidirectional /ws WebSocket endpoint (same
# 8080 container), sending the event as the first frame and streaming the
# received frames to stdout.
#
# Run via `/run-integ local-invoke-agentcore` (recommended) or directly:
#
#     bash tests/integration/local-invoke-agentcore/verify.sh
#
# Requires Docker. The build pulls a small node base image the first time.

set -euo pipefail

# --- built-image cleanup (issue #603) ---------------------------------------
# Sourced BEFORE the `cd` below, matching the idiom the other _lib consumers
# use: `${BASH_SOURCE[0]}` holds the path this script was INVOKED with, so it
# stops resolving the moment the cwd changes.
# BOTH namespaces: the container-artifact agents build `cdkl-invoke-*`, the two
# `fromCodeAsset` runtimes build `cdkl-agentcore-code-*`. One filter would leave
# the code images behind -- which is also why the issue's own "5 -> 8" count,
# taken over `cdkl-invoke-*` alone, under-reports this fixture.
# The snapshot/delta primitive is shared because it DELETES images on a daemon
# other lanes share; see tests/integration/_lib/image-cleanup.sh for why it is
# not copied per fixture and what it deliberately fails closed on.
source "$(dirname "${BASH_SOURCE[0]}")/../_lib/image-cleanup.sh"

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
TARGET="CdkLocalInvokeAgentCoreFixture/EchoAgent"
PROTECTED="CdkLocalInvokeAgentCoreFixture/ProtectedAgent"
PROTECTED_CLAIMS="CdkLocalInvokeAgentCoreFixture/ProtectedAgentClaims"
MCP="CdkLocalInvokeAgentCoreFixture/McpAgent"
CODE="CdkLocalInvokeAgentCoreFixture/CodeAgent"
UNVENDORED="CdkLocalInvokeAgentCoreFixture/UnvendoredCodeAgent"
X86_CODE="CdkLocalInvokeAgentCoreFixture/X86CodeAgent"
A2A="CdkLocalInvokeAgentCoreFixture/A2aAgent"
AGUI="CdkLocalInvokeAgentCoreFixture/AguiAgent"
BASE_IMAGE="public.ecr.aws/docker/library/node:20-slim"
CODE_BASE_IMAGE="public.ecr.aws/docker/library/python:3.12-slim"

# --- capture (issue #577) --------------------------------------------------
# Under `set -euo pipefail` the shape
#     VAR=$(${CLI} invoke ... 2>/dev/null | tail -1)
# aborts the WHOLE script at the ASSIGNMENT when the CLI exits non-zero:
# pipefail fails the pipeline, the command substitution fails, and `set -e`
# kills the script BEFORE the grep, before the FAIL message, and before the
# stderr re-run each FAIL branch does for diagnosis. The operator is left
# with no response, no assertion and no stderr -- and for a *-from-cfn-stack
# fixture the EXIT trap then destroys the stack, taking the evidence too.
#
# `capture` runs the command with its exit status captured EXPLICITLY, so
# `set -e` never fires. On a non-zero exit it prints the status, the last
# stdout line and the tail of the captured stderr, and emits NOTHING on
# stdout -- the assertion still runs and FAILS with its own text, and a
# response that happened to look right never passes a failed invoke (the old
# shape's one merit, kept; issue #733). On the happy path it emits the last
# NON-BLANK line of stdout with stderr suppressed. That differs from the old
# shape only when stdout ends in blank lines: the old shape yielded an empty
# string there, this yields the last non-blank line. The stderr file is
# trap-held on purpose (`local-invoke` asserts on its contents). Every copy
# of this function is byte-identical; the fence is
# tests/unit/integ-verify-capture-shape.test.ts.
CDKL_STDERR="$(mktemp)"
capture() {
  local out rc=0
  out="$("$@" 2>"${CDKL_STDERR}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\n' "${out}" | tail -1
}

# `capture_all` is `capture`'s WHOLE-STDOUT sibling, for the assertions that
# need every line rather than the last one -- an SSE token stream, an MCP or
# A2A JSON-RPC body. Identical exit-status handling; only the tail differs.
capture_all() {
  local out rc=0
  out="$("$@" 2>"${CDKL_STDERR}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\n' "${out}"
}

# Registered immediately: the first capture happens before the fixture's own
# first `trap 'rm -f ...' EXIT`, which would otherwise leave this file behind
# when a run fails on the very first step. Later traps replace this handler
# and already list "${CDKL_STDERR}" themselves.
trap 'rm -f "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT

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
integ_image_cleanup_init 'cdkl-invoke-*' 'cdkl-agentcore-code-*'

echo "==> Pulling base images (one-time)"
docker pull --platform linux/arm64 "${BASE_IMAGE}" >/dev/null
docker pull --platform linux/arm64 "${CODE_BASE_IMAGE}" >/dev/null

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

# Test 1 — default empty event: env injection + auto session id.
echo "==> [1/21] Invoking EchoAgent with default empty event"
RESULT_1=$(capture ${CDKL} invoke-agentcore "${TARGET}")
echo "    response: ${RESULT_1}"
echo "${RESULT_1}" | grep -q '"greeting":"hello-from-agent"' || {
  echo "FAIL: expected greeting=hello-from-agent in response, got: ${RESULT_1}"
  exit 1
}
# Auto-generated session id reached the container (not null).
echo "${RESULT_1}" | grep -Eq '"sessionId":"[0-9a-fA-F-]{8,}' || {
  echo "FAIL: expected a non-null auto session id in response, got: ${RESULT_1}"
  exit 1
}

# Test 2 — event payload via --event echoes through /invocations.
echo "==> [2/21] Invoking EchoAgent with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"prompt":"hello agent","n":7}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKL} invoke-agentcore "${TARGET}" --event "${EVENT_FILE}")
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -q '"prompt":"hello agent"' || {
  echo "FAIL: expected echoed prompt in response, got: ${RESULT_2}"
  exit 1
}

# Test 3 — --env-vars override wins over the template env.
echo "==> [3/21] Invoking EchoAgent with --env-vars override"
ENV_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"Parameters":{"GREETING":"overridden"}}' > "${ENV_FILE}"
RESULT_3=$(capture ${CDKL} invoke-agentcore "${TARGET}" --env-vars "${ENV_FILE}")
echo "    response: ${RESULT_3}"
echo "${RESULT_3}" | grep -q '"greeting":"overridden"' || {
  echo "FAIL: expected greeting=overridden, got: ${RESULT_3}"
  exit 1
}

# Test 4 — explicit --session-id reaches the container's session header.
echo "==> [4/21] Invoking EchoAgent with explicit --session-id"
SESSION="cdkl-integ-session-1234567890abcdef"
RESULT_4=$(capture ${CDKL} invoke-agentcore "${TARGET}" --session-id "${SESSION}")
echo "    response: ${RESULT_4}"
echo "${RESULT_4}" | grep -q "\"sessionId\":\"${SESSION}\"" || {
  echo "FAIL: expected sessionId=${SESSION} in response, got: ${RESULT_4}"
  exit 1
}

# Test 5 — a JWT-protected runtime invoked WITHOUT a token is rejected
# BEFORE any container starts (AgentCore returns 401 in the cloud).
echo "==> [5/21] ProtectedAgent without --bearer-token must be rejected pre-container"
set +e
OUT_5=$(${CDKL} invoke-agentcore "${PROTECTED}" 2>&1)
RC_5=$?
set -e
echo "    exit=${RC_5}"
[[ ${RC_5} -ne 0 ]] || {
  echo "FAIL: expected a non-zero exit for the protected runtime with no token, got 0. Output: ${OUT_5}"
  exit 1
}
echo "${OUT_5}" | grep -q "requires an inbound JWT" || {
  echo "FAIL: expected an 'requires an inbound JWT' error, got: ${OUT_5}"
  exit 1
}
RUNNING=$(docker ps -a --filter name=cdkl-agentcore- -q | wc -l | tr -d ' ')
[[ "${RUNNING}" == "0" ]] || {
  echo "FAIL: a container was created despite the pre-container auth rejection (${RUNNING} found)"
  exit 1
}

# Test 6 — --no-verify-auth skips verification and proceeds.
echo "==> [6/21] ProtectedAgent with --no-verify-auth proceeds (auth skipped)"
RESULT_6=$(capture ${CDKL} invoke-agentcore "${PROTECTED}" --no-verify-auth)
echo "    response: ${RESULT_6}"
echo "${RESULT_6}" | grep -q '"greeting":"hello-from-agent"' || {
  echo "FAIL: expected the agent to respond under --no-verify-auth, got: ${RESULT_6}"
  exit 1
}

# Test 7 — a --bearer-token (discovery URL unreachable -> pass-through accept)
# is verified and forwarded to /invocations as the Authorization header.
echo "==> [7/21] ProtectedAgent with --bearer-token forwards the Authorization header"
TOKEN="header.payload.sig"
RESULT_7=$(capture ${CDKL} invoke-agentcore "${PROTECTED}" --bearer-token "${TOKEN}")
echo "    response: ${RESULT_7}"
echo "${RESULT_7}" | grep -q "\"authorization\":\"Bearer ${TOKEN}\"" || {
  echo "FAIL: expected the bearer token forwarded as Authorization: Bearer ${TOKEN}, got: ${RESULT_7}"
  exit 1
}

# Test 8 — a text/event-stream response is streamed to stdout incrementally.
# The agent emits SSE frames when the event carries {"stream": true}; we assert
# every streamed frame reached stdout (the full body, not a single buffered
# line — so we capture all output, not just tail -1).
echo "==> [8/21] EchoAgent streams a text/event-stream response to stdout"
STREAM_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"stream":true}' > "${STREAM_EVENT}"
RESULT_8=$(capture_all ${CDKL} invoke-agentcore "${TARGET}" --event "${STREAM_EVENT}")
echo "    response: ${RESULT_8}"
for tok in hello from sse; do
  echo "${RESULT_8}" | grep -q "\"token\":\"${tok}\"" || {
    echo "FAIL: expected streamed SSE frame token=${tok}, got: ${RESULT_8}"
    exit 1
  }
done
echo "${RESULT_8}" | grep -q '\[DONE\]' || {
  echo "FAIL: expected the streamed [DONE] sentinel, got: ${RESULT_8}"
  exit 1
}

# Test 9 — an MCP-protocol runtime, no --event: the session handshake runs and
# the default tools/list request returns the server's tools. The container
# serves POST /mcp on 8000 (no /ping); readiness is a successful initialize.
echo "==> [9/21] McpAgent (no --event) runs the handshake + tools/list"
RESULT_9=$(capture_all ${CDKL} invoke-agentcore "${MCP}")
echo "    response: ${RESULT_9}"
echo "${RESULT_9}" | grep -q '"name": "add_numbers"' || {
  echo "FAIL: expected tools/list to return the add_numbers tool, got: ${RESULT_9}"
  exit 1
}

# Test 10 — an MCP tools/call via --event returns the tool result.
echo "==> [10/21] McpAgent with --event runs tools/call"
CALL_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"method":"tools/call","params":{"name":"add_numbers","arguments":{"a":2,"b":3}}}' > "${CALL_EVENT}"
RESULT_10=$(capture_all ${CDKL} invoke-agentcore "${MCP}" --event "${CALL_EVENT}")
echo "    response: ${RESULT_10}"
echo "${RESULT_10}" | grep -q '"text": "5"' || {
  echo "FAIL: expected tools/call add_numbers(2,3) to return text \"5\", got: ${RESULT_10}"
  exit 1
}

# Test 11 — a CodeConfiguration (managed-runtime) runtime authored as plain
# source (no Dockerfile): cdkl builds it from source (run the entrypoint as-is,
# no install) and the entrypoint self-serves the 8080 HTTP contract.
echo "==> [11/21] CodeAgent (fromCodeAsset) builds from source + responds"
RESULT_11=$(capture ${CDKL} invoke-agentcore "${CODE}")
echo "    response: ${RESULT_11}"
echo "${RESULT_11}" | grep -q '"runtime":"python-code"' || {
  echo "FAIL: expected the from-source python agent to respond, got: ${RESULT_11}"
  exit 1
}
echo "${RESULT_11}" | grep -q '"greeting":"hello-from-code"' || {
  echo "FAIL: expected greeting=hello-from-code (env injected), got: ${RESULT_11}"
  exit 1
}
# No CpuConfigurations and no --platform: built and run as linux/arm64, the
# AWS default (go-to-k/cdk-local#1037).
echo "${RESULT_11}" | grep -q '"machine":"aarch64"' || {
  echo "FAIL: expected a runtime without CpuConfigurations to run as arm64 (aarch64), got: ${RESULT_11}"
  exit 1
}

# Test 12 — a --event payload echoes through the from-source agent.
echo "==> [12/21] CodeAgent with --event echoes the payload"
CODE_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"prompt":"hello code"}' > "${CODE_EVENT}"
RESULT_12=$(capture ${CDKL} invoke-agentcore "${CODE}" --event "${CODE_EVENT}")
echo "    response: ${RESULT_12}"
echo "${RESULT_12}" | grep -q '"prompt":"hello code"' || {
  echo "FAIL: expected echoed prompt from the from-source agent, got: ${RESULT_12}"
  exit 1
}

# Test 13 — the bidirectional /ws WebSocket transport: --ws sends the event as
# the first frame and streams every received frame to stdout until the agent
# closes. The fixture agent replies with one JSON frame (echo + session id +
# Authorization + GREETING) then a second text frame, then closes.
echo "==> [13/21] EchoAgent over the /ws WebSocket (--ws)"
WS_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"prompt":"hello ws"}' > "${WS_EVENT}"
RESULT_13=$(capture_all ${CDKL} invoke-agentcore "${TARGET}" --ws --event "${WS_EVENT}")
echo "    response: ${RESULT_13}"
echo "${RESULT_13}" | grep -q '"ws":true' || {
  echo "FAIL: expected the /ws frame marker \"ws\":true, got: ${RESULT_13}"
  exit 1
}
echo "${RESULT_13}" | grep -q '"prompt":"hello ws"' || {
  echo "FAIL: expected the echoed event over /ws, got: ${RESULT_13}"
  exit 1
}
echo "${RESULT_13}" | grep -q '"greeting":"hello-from-agent"' || {
  echo "FAIL: expected GREETING injected over /ws, got: ${RESULT_13}"
  exit 1
}
echo "${RESULT_13}" | grep -q 'ws-frame-2' || {
  echo "FAIL: expected the second streamed /ws frame, got: ${RESULT_13}"
  exit 1
}

# Test 14 — --ws is HTTP-only: against an MCP runtime it warns and is ignored,
# falling through to the normal MCP path (tools/list still returns).
echo "==> [14/21] McpAgent with --ws warns + still runs the MCP path"
set +e
OUT_14=$(${CDKL} invoke-agentcore "${MCP}" --ws 2>/tmp/cdkl-ws-mcp-stderr; cat /tmp/cdkl-ws-mcp-stderr >&2)
RC_14=$?
ERR_14=$(cat /tmp/cdkl-ws-mcp-stderr)
rm -f /tmp/cdkl-ws-mcp-stderr
set -e
echo "    response: ${OUT_14}"
[[ ${RC_14} -eq 0 ]] || {
  echo "FAIL: expected MCP --ws to still succeed (exit 0), got ${RC_14}. Output: ${OUT_14}"
  exit 1
}
echo "${OUT_14}" | grep -q '"name": "add_numbers"' || {
  echo "FAIL: expected MCP --ws to fall through to tools/list, got: ${OUT_14}"
  exit 1
}
echo "${ERR_14}" | grep -q -- '--ws applies only to the HTTP / AGUI protocols' || {
  echo "FAIL: expected an MCP --ws ignored warning on stderr, got: ${ERR_14}"
  exit 1
}

# Test 15 — ProtectedAgentClaims declares AllowedScopes + CustomClaims in the
# template. The resolver must extract them without crashing; with the
# unreachable discovery URL the verifier falls back to pass-through, so the
# invoke succeeds even with a placeholder bearer token. (The verifier's actual
# scope / claim checks are covered by the unit tests, which sign real RS256
# tokens against mock JWKS.)
echo "==> [15/21] ProtectedAgentClaims (allowedScopes + customClaims) invokes successfully"
RESULT_15=$(capture ${CDKL} invoke-agentcore "${PROTECTED_CLAIMS}" --bearer-token "h.p.s")
echo "    response: ${RESULT_15}"
echo "${RESULT_15}" | grep -q '"greeting":"hello-from-agent"' || {
  echo "FAIL: expected ProtectedAgentClaims to invoke under pass-through, got: ${RESULT_15}"
  exit 1
}
echo "${RESULT_15}" | grep -q '"authorization":"Bearer h.p.s"' || {
  echo "FAIL: expected the bearer token forwarded as Authorization: Bearer h.p.s, got: ${RESULT_15}"
  exit 1
}

# Test 16 — `--sigv4` opts into header parity with the cloud's IAM-auth
# behavior: cdkl signs the /invocations POST with SigV4 (service
# bedrock-agentcore) and the agent receives the same `Authorization:
# AWS4-HMAC-SHA256 ...` shape it would in production. Static placeholder
# credentials are passed via env so this scenario is self-contained — the local
# agent never validates the signature against AWS, it just echoes the header.
# A second --sigv4 + --bearer-token sub-check confirms the mutually-exclusive
# gate rejects pre-container.
echo "==> [16/21] EchoAgent --sigv4 forwards an AWS4-HMAC-SHA256 Authorization header"
RESULT_16=$(capture env AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE \
  AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY \
  AWS_REGION=us-east-1 \
  ${CDKL} invoke-agentcore "${TARGET}" --sigv4)
echo "    response: ${RESULT_16}"
echo "${RESULT_16}" | grep -q '"authorization":"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/' || {
  echo "FAIL: expected an AWS4-HMAC-SHA256 Authorization header carrying the access key id, got: ${RESULT_16}"
  exit 1
}
echo "${RESULT_16}" | grep -q '/us-east-1/bedrock-agentcore/aws4_request' || {
  echo "FAIL: expected the signed credential scope to include bedrock-agentcore + us-east-1, got: ${RESULT_16}"
  exit 1
}

echo "==> [16/21] --sigv4 + --bearer-token together rejected (mutually exclusive)"
set +e
OUT_16B=$(${CDKL} invoke-agentcore "${TARGET}" --sigv4 --bearer-token "h.p.s" 2>&1)
RC_16B=$?
set -e
[[ ${RC_16B} -ne 0 ]] || {
  echo "FAIL: expected a non-zero exit for --sigv4 + --bearer-token, got 0. Output: ${OUT_16B}"
  exit 1
}
echo "${OUT_16B}" | grep -q 'mutually exclusive' || {
  echo "FAIL: expected a 'mutually exclusive' error, got: ${OUT_16B}"
  exit 1
}

# Test 17 — `--timeout` overrides the per-request timeout. The default is 120s;
# raise it for long-running agents, or lower it to fail fast in a CI smoke test.
# The positive sub-check passes an explicit 60000 ms and asserts the agent still
# responds (the flag is parsed + threaded into the client call, not silently
# ignored). The negative sub-check confirms the parser rejects a non-positive
# value pre-container.
echo "==> [17/21] EchoAgent --timeout 60000 succeeds (flag is parsed + applied)"
RESULT_17=$(capture ${CDKL} invoke-agentcore "${TARGET}" --timeout 60000)
echo "    response: ${RESULT_17}"
echo "${RESULT_17}" | grep -q '"greeting":"hello-from-agent"' || {
  echo "FAIL: expected EchoAgent to invoke under --timeout 60000, got: ${RESULT_17}"
  exit 1
}

echo "==> [17/21] --timeout 0 rejected by the parser (positive integer required)"
set +e
OUT_17B=$(${CDKL} invoke-agentcore "${TARGET}" --timeout 0 2>&1)
RC_17B=$?
set -e
[[ ${RC_17B} -ne 0 ]] || {
  echo "FAIL: expected a non-zero exit for --timeout 0, got 0. Output: ${OUT_17B}"
  exit 1
}
echo "${OUT_17B}" | grep -q 'positive integer' || {
  echo "FAIL: expected a 'positive integer' error message, got: ${OUT_17B}"
  exit 1
}

# Test 19 — A2A protocol runtime: the container serves the Agent2Agent
# JSON-RPC 2.0 contract at POST / on 9000. With no --event, `cdkl
# invoke-agentcore` defaults to `agent/getCard` (the agent discovery card).
echo "==> [18/21] A2aAgent (no --event) runs the JSON-RPC agent/getCard request"
RESULT_19=$(capture_all ${CDKL} invoke-agentcore "${A2A}")
echo "    response: ${RESULT_19}"
echo "${RESULT_19}" | grep -q '"name": "fixture-a2a-agent"' || {
  echo "FAIL: expected the A2A agent card with name fixture-a2a-agent, got: ${RESULT_19}"
  exit 1
}

# Test 19 — A2A with --event runs the tasks/send method.
echo "==> [18/21] A2aAgent with --event runs tasks/send"
A2A_EVENT=$(mktemp -t cdkl-a2a-event-XXXX.json)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${A2A_EVENT}" "${CDKL_STDERR}"; integ_image_cleanup_run' EXIT
echo '{"method":"tasks/send","params":{"id":"task-1","message":{"text":"hello a2a"}}}' > "${A2A_EVENT}"
RESULT_19B=$(capture_all ${CDKL} invoke-agentcore "${A2A}" --event "${A2A_EVENT}")
echo "    response: ${RESULT_19B}"
echo "${RESULT_19B}" | grep -q '"id": "task-1"' || {
  echo "FAIL: expected tasks/send result echoing id=task-1, got: ${RESULT_19B}"
  exit 1
}
echo "${RESULT_19B}" | grep -q '"state": "completed"' || {
  echo "FAIL: expected tasks/send to report completed state, got: ${RESULT_19B}"
  exit 1
}

# Test 20 — AGUI protocol runtime: the container serves the AG-UI
# HTTP-compatible contract (GET /ping + POST /invocations text/event-stream of
# AG-UI events). `cdkl invoke-agentcore` routes through the existing HTTP path
# and streams each event line to stdout. The agent emits three events in order
# (RUN_STARTED, MESSAGE_CONTENT, RUN_FINISHED).
echo "==> [19/21] AguiAgent SSE event stream surfaces RUN_STARTED + MESSAGE_CONTENT + RUN_FINISHED"
RESULT_20=$(capture_all ${CDKL} invoke-agentcore "${AGUI}")
echo "    response (head): $(echo "${RESULT_20}" | head -c 300)..."
echo "${RESULT_20}" | grep -q '"type":"RUN_STARTED"' || {
  echo "FAIL: expected RUN_STARTED event in AGUI SSE stream, got: ${RESULT_20}"
  exit 1
}
echo "${RESULT_20}" | grep -q '"content":"hello-from-agui"' || {
  echo "FAIL: expected MESSAGE_CONTENT event with hello-from-agui in AGUI SSE stream, got: ${RESULT_20}"
  exit 1
}
echo "${RESULT_20}" | grep -q '"type":"RUN_FINISHED"' || {
  echo "FAIL: expected RUN_FINISHED event in AGUI SSE stream, got: ${RESULT_20}"
  exit 1
}

# Test 21 — a CodeConfiguration bundle that DECLARES a dependency
# (requirements.txt: requests) WITHOUT vendoring it. cdkl runs the bundle
# as-is (the managed runtime does not install deps at runtime), so it (a) warns
# up-front with the vendoring recipe and (b) the agent fails to import the
# missing dep at runtime — exactly as it would on a real deploy. Regression
# guard for the false-green where the from-source build used to pip-install
# requirements.txt locally (issue #455), making a non-vendored bundle pass
# locally but fail deployed.
echo "==> [20/21] UnvendoredCodeAgent warns + does not auto-install requirements.txt"
# The agent crashes on import, so it never serves /ping — cdkl waits out its
# ping deadline (~30s) then errors; `|| true` keeps the assertions in control.
RESULT_UNVENDORED=$(${CDKL} invoke-agentcore "${UNVENDORED}" 2>&1 || true)
echo "${RESULT_UNVENDORED}" | grep -q "does not vendor its dependencies" || {
  echo "FAIL: expected the unvendored-deps warning, got: ${RESULT_UNVENDORED}"
  exit 1
}
echo "${RESULT_UNVENDORED}" | grep -Eq "ModuleNotFoundError|No module named 'requests'" || {
  echo "FAIL: expected the agent to fail importing the unvendored dep (proving no auto-install), got: ${RESULT_UNVENDORED}"
  exit 1
}
echo "    warned + import failed as on deploy (no auto-install)"

# Test 21 — go-to-k/cdk-local#1037: a runtime declaring
# `CpuConfigurations: [{ Architecture: X86_64 }]`, invoked WITHOUT --platform,
# is built AND run as linux/amd64 (the agent reports the container's real
# architecture), and the build line names that platform. Then an explicit
# --platform linux/arm64 wins over the template for the same runtime.
echo "==> [21/21] X86CodeAgent (CpuConfigurations X86_64) builds + runs as linux/amd64"
RESULT_X86=$(capture ${CDKL} invoke-agentcore "${X86_CODE}")
echo "    response: ${RESULT_X86}"
echo "${RESULT_X86}" | grep -q '"machine":"x86_64"' || {
  echo "FAIL: expected the X86_64 runtime to run as x86_64, got: ${RESULT_X86}"
  exit 1
}
grep -q 'platform=linux/amd64' "${CDKL_STDERR}" || {
  echo "FAIL: expected the from-source build to use platform=linux/amd64; stderr:"
  tail -20 "${CDKL_STDERR}"
  exit 1
}
RESULT_X86_FLAG=$(capture ${CDKL} invoke-agentcore "${X86_CODE}" --platform linux/arm64)
echo "${RESULT_X86_FLAG}" | grep -q '"machine":"aarch64"' || {
  echo "FAIL: expected an explicit --platform linux/arm64 to win over X86_64, got: ${RESULT_X86_FLAG}"
  exit 1
}
echo "    X86_64 -> amd64 by default; --platform linux/arm64 wins"

echo ""
echo "==> All 21 local-invoke-agentcore tests passed"
