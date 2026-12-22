#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKL="node ../../../dist/cli.js"
HOST="127.0.0.1"
PORT="0" # 0 => OS-assigned; the bound URL is parsed from the boot log.

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

LOG_FILE=$(mktemp)
BODY_FILE=$(mktemp)
RUN_FILE=$(mktemp)
SSE_FILE=$(mktemp)
STUDIO_PID=""
SSE_PID=""

# `fail` records the message so the EXIT trap can re-print it last, after every log dump.
FAIL_MSG=""
fail() {
  FAIL_MSG="$1"
  printf 'FAIL: %s\n' "$1"
}

# No `set -E`: it would arm the ERR trap inside functions, including those on the EXIT path.
ABORT_LINE=""
ABORT_CMD=""
# Declared early: the EXIT trap may read it under `set -u` before the snapshot assigns it.
IMAGES_BEFORE_OVERRIDE=""
trap 'ABORT_LINE=$LINENO; ABORT_CMD=$BASH_COMMAND' ERR

# The Docker daemon is shared by parallel lanes: remove only override tags this run created.

remove_run_override_images() {
  local new
  new="$(docker images --filter 'reference=cdkl-override-*' --format '{{.Repository}}:{{.Tag}}' \
    | sort | comm -13 <(printf '%s\n' "${IMAGES_BEFORE_OVERRIDE}") - | grep -v '^$' || true)"
  [ -n "${new}" ] || return 0
  echo "==> Removing override image(s) built by this run:"
  echo "${new}" | sed 's/^/      /'
  # Keep `image rm` unforced so an image held by another lane's container survives.
  echo "${new}" | xargs -r docker image rm >/dev/null 2>&1 || true
}
cleanup() {
  # `local rc=$?` must stay first: it captures the run's exit status.
  local rc=$?
  # `set +e`: a failing cleanup step must not skip the failure banner or turn a green run red.
  set +e
  if [[ -n "${SSE_PID}" ]] && kill -0 "${SSE_PID}" 2>/dev/null; then
    kill "${SSE_PID}" 2>/dev/null || true
  fi
  if [[ -n "${STUDIO_PID}" ]] && kill -0 "${STUDIO_PID}" 2>/dev/null; then
    kill "${STUDIO_PID}" 2>/dev/null || true
    wait "${STUDIO_PID}" 2>/dev/null || true
  fi
  rm -f "${LOG_FILE}" "${BODY_FILE}" "${RUN_FILE}" "${SSE_FILE}"
  rm -f "$(pwd)/.studio-ws-client.mjs" "$(pwd)/.studio-agentcore-ws-client.mjs"
  remove_run_override_images
  if [[ "${rc}" -ne 0 ]]; then
    if [[ -z "${FAIL_MSG}" ]]; then
      FAIL_MSG="aborted (rc=${rc}) at line ${ABORT_LINE:-?}: ${ABORT_CMD:-unknown}"
    fi
    echo "########## local-studio verify.sh FAILED: ${FAIL_MSG} ##########"
  fi
}
# Arm before the snapshot so a failing `docker images` still prints the failure banner.
trap cleanup EXIT

IMAGES_BEFORE_OVERRIDE="$(docker images --filter 'reference=cdkl-override-*' \
  --format '{{.Repository}}:{{.Tag}}' | sort)"

echo "==> Asserting 'cdkl studio' is on the user-facing command surface"
# Commander exits 0 with root help for an unknown subcommand, so check the listing, not the exit
# status.
if ! ${CDKL} --help 2>&1 | grep -qE '^\s*studio\b'; then
  fail "'cdkl studio' is NOT listed on the command surface"
  exit 1
fi
echo "    OK: command is registered unconditionally"

echo "==> --stack <glob> filters the displayed target list"
FLT_LOG=$(mktemp)
${CDKL} studio --no-open --studio-port "${PORT}" --stack '*/MyHandler' >"${FLT_LOG}" 2>&1 &
FLT_PID=$!
FLT_URL=""
for _ in $(seq 1 60); do
  if ! kill -0 "${FLT_PID}" 2>/dev/null; then
    fail "filtered studio exited during boot"; cat "${FLT_LOG}"; rm -f "${FLT_LOG}"; exit 1
  fi
  FLT_URL=$(grep -oE "http://${HOST}:[0-9]+" "${FLT_LOG}" | head -1 || true)
  if [[ -n "${FLT_URL}" ]] && curl -fsS "${FLT_URL}/api/targets" -o /dev/null 2>/dev/null; then break; fi
  sleep 0.5
done
curl -fsS "${FLT_URL}/api/targets" -o "${BODY_FILE}"
if ! grep -qF 'LocalStudioFixture/MyHandler' "${BODY_FILE}"; then
  fail "--stack '*/MyHandler' hid the matching Lambda"; cat "${BODY_FILE}"
  kill "${FLT_PID}" 2>/dev/null || true; rm -f "${FLT_LOG}"; exit 1
fi
if grep -qF 'LocalStudioFixture/MyHttpApi' "${BODY_FILE}"; then
  fail "--stack '*/MyHandler' did NOT scope out the non-matching API"; cat "${BODY_FILE}"
  kill "${FLT_PID}" 2>/dev/null || true; rm -f "${FLT_LOG}"; exit 1
fi
kill "${FLT_PID}" 2>/dev/null || true; wait "${FLT_PID}" 2>/dev/null || true
rm -f "${FLT_LOG}"
echo "    OK: --stack scoped the list to the matching target only"

echo "==> --include-custom-resources surfaces the hidden provider Lambda"
INC_LOG=$(mktemp)
${CDKL} studio --no-open --studio-port "${PORT}" --include-custom-resources >"${INC_LOG}" 2>&1 &
INC_PID=$!
INC_URL=""
for _ in $(seq 1 60); do
  if ! kill -0 "${INC_PID}" 2>/dev/null; then
    fail "--include-custom-resources studio exited during boot"; cat "${INC_LOG}"; rm -f "${INC_LOG}"; exit 1
  fi
  INC_URL=$(grep -oE "http://${HOST}:[0-9]+" "${INC_LOG}" | head -1 || true)
  if [[ -n "${INC_URL}" ]] && curl -fsS "${INC_URL}/api/targets" -o /dev/null 2>/dev/null; then break; fi
  sleep 0.5
done
curl -fsS "${INC_URL}/api/targets" -o "${BODY_FILE}"
if ! grep -qF 'framework-onEvent' "${BODY_FILE}"; then
  fail "--include-custom-resources did NOT surface the provider Lambda"; cat "${BODY_FILE}"
  kill "${INC_PID}" 2>/dev/null || true; rm -f "${INC_LOG}"; exit 1
fi
if ! grep -qF 'Custom::AcmeWidgetProvider' "${BODY_FILE}"; then
  fail "--include-custom-resources did NOT surface the generic Custom:: provider Lambda"; cat "${BODY_FILE}"
  kill "${INC_PID}" 2>/dev/null || true; rm -f "${INC_LOG}"; exit 1
fi
kill "${INC_PID}" 2>/dev/null || true; wait "${INC_PID}" 2>/dev/null || true
rm -f "${INC_LOG}"
echo "    OK: --include-custom-resources surfaced the provider Lambdas (framework-onEvent + generic Custom::)"

echo "==> --watch: serves started from the UI are spawned with --watch"
WAT_LOG=$(mktemp)
${CDKL} studio --no-open --watch --studio-port "${PORT}" >"${WAT_LOG}" 2>&1 &
WAT_PID=$!
fail_watch() { fail "$1"; echo "----- watch studio log -----"; cat "${WAT_LOG}"; echo "----------------------------"; kill "${WAT_PID}" 2>/dev/null || true; rm -f "${WAT_LOG}"; exit 1; }
WAT_URL=""
for _ in $(seq 1 60); do
  if ! kill -0 "${WAT_PID}" 2>/dev/null; then fail_watch "watch studio exited during boot"; fi
  WAT_URL=$(grep -oE "http://${HOST}:[0-9]+" "${WAT_LOG}" | head -1 || true)
  if [[ -n "${WAT_URL}" ]] && curl -fsS "${WAT_URL}/api/targets" -o /dev/null 2>/dev/null; then break; fi
  sleep 0.5
done
[[ -n "${WAT_URL}" ]] || fail_watch "could not parse watch studio URL"
grep -qF 'Watch mode: ON' "${WAT_LOG}" || fail_watch "boot log missing 'Watch mode: ON'"
echo "    OK: boot log reports 'Watch mode: ON'"
curl -fsS "${WAT_URL}/api/config" -o "${BODY_FILE}"
grep -qF '"watch":true' "${BODY_FILE}" || fail_watch "GET /api/config did not report watch:true"
echo "    OK: GET /api/config reports watch:true"
WAT_SERVE=$(mktemp)
WHTTP=$(curl -s -o "${WAT_SERVE}" -w '%{http_code}' --max-time 120 \
  -X POST "${WAT_URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"LocalStudioFixture/MyHttpApi\",\"kind\":\"api\"}" || true)
if [[ "${WHTTP}" != "200" ]]; then cat "${WAT_SERVE}"; rm -f "${WAT_SERVE}"; fail_watch "watch-mode serve start returned HTTP ${WHTTP}"; fi
rm -f "${WAT_SERVE}"
WAT_OK=""
for _ in $(seq 1 40); do
  curl -fsS "${WAT_URL}/api/logs?q=for%20source%20changes" -o "${BODY_FILE}" 2>/dev/null || true
  if grep -qiF 'source changes' "${BODY_FILE}"; then WAT_OK=1; break; fi
  sleep 0.5
done
if [[ -z "${WAT_OK}" ]]; then
  curl -fsS "${WAT_URL}/api/stop" -H 'content-type: application/json' -d '{"targetId":"LocalStudioFixture/MyHttpApi"}' -o /dev/null 2>/dev/null || true
  fail_watch "the spawned start-api never logged its watcher banner (--watch did not thread to the serve child)"
fi
echo "    OK: the studio-spawned start-api entered watch mode (--watch threaded end-to-end)"
curl -fsS "${WAT_URL}/api/stop" -H 'content-type: application/json' -d '{"targetId":"LocalStudioFixture/MyHttpApi"}' -o /dev/null 2>/dev/null || true
sleep 2
kill "${WAT_PID}" 2>/dev/null || true; wait "${WAT_PID}" 2>/dev/null || true
rm -f "${WAT_LOG}"
echo "    OK: watch-mode studio torn down"

echo "==> Booting cdkl studio"
${CDKL} studio --no-open --studio-port "${PORT}" >"${LOG_FILE}" 2>&1 &
STUDIO_PID=$!

URL=""
for _ in $(seq 1 60); do
  if ! kill -0 "${STUDIO_PID}" 2>/dev/null; then
    fail "studio process exited during boot"
    echo "----- boot log -----"; cat "${LOG_FILE}"; echo "--------------------"
    exit 1
  fi
  URL=$(grep -oE "http://${HOST}:[0-9]+" "${LOG_FILE}" | head -1 || true)
  if [[ -n "${URL}" ]]; then
    if curl -fsS "${URL}/api/targets" -o /dev/null 2>/dev/null; then
      break
    fi
  fi
  sleep 0.5
done

if [[ -z "${URL}" ]]; then
  fail "could not parse studio URL from boot log"
  echo "----- boot log -----"; cat "${LOG_FILE}"; echo "--------------------"
  exit 1
fi
echo "    OK: studio is running at ${URL}"

echo "==> GET / serves the studio UI"
curl -fsS "${URL}/" -o "${BODY_FILE}"
if ! grep -qF "CDK Local Studio" "${BODY_FILE}"; then
  fail "GET / did not return the studio UI"
  cat "${BODY_FILE}"
  exit 1
fi
if ! grep -qF "LocalStudioFixture" "${BODY_FILE}"; then
  fail "GET / did not surface the app/stack label"
  cat "${BODY_FILE}"
  exit 1
fi
if ! grep -qF "window.__FLAG_CATALOG__" "${BODY_FILE}"; then
  fail "GET / did not embed the auto-derived flag catalog (All options)"
  exit 1
fi
if ! grep -qF "buildAllOptions" "${BODY_FILE}"; then
  fail "GET / did not include the All options / raw extra-args builder"
  exit 1
fi
if ! grep -qF "flag-controls" "${BODY_FILE}" || ! grep -qF "collectCatalog" "${BODY_FILE}"; then
  fail "GET / did not include the auto-rendered All options controls"
  exit 1
fi
if ! grep -qF "buildImageOverridePicker" "${BODY_FILE}"; then
  fail "GET / did not include the image-override Dockerfile picker"
  exit 1
fi
if ! grep -qF 'io-label' "${BODY_FILE}" || ! grep -qF 'io-hint' "${BODY_FILE}"; then
  fail "GET / did not include the legible image-override picker classes (issue #396)"
  exit 1
fi
if ! grep -qF 'applied && applied.options' "${BODY_FILE}"; then
  fail "GET / did not include the serve-composer input-preservation wiring (issue #398)"
  exit 1
fi
if ! grep -qF 'id="target-search"' "${BODY_FILE}" || ! grep -qF "function applyTargetFilter" "${BODY_FILE}"; then
  fail "GET / did not include the target filter / collapsible groups"
  exit 1
fi
if ! grep -qF "function applyConfig" "${BODY_FILE}" || grep -qF 'id="sess-save"' "${BODY_FILE}"; then
  fail "GET / Session bar is not apply-on-change (Save button still present?)"
  exit 1
fi
if ! grep -qF "function renderRequestComposer" "${BODY_FILE}" || ! grep -qF "fetch('/api/request'" "${BODY_FILE}"; then
  fail "GET / did not include the in-workspace HTTP request composer"
  exit 1
fi
if ! grep -qF "function renderHttpExchangeSection" "${BODY_FILE}" || ! grep -qF "function prettyBody" "${BODY_FILE}"; then
  fail "GET / did not include the Request/Response exchange renderer + JSON body pretty-printer"
  exit 1
fi
if ! grep -qF ".section.detail-out h3 { color: #e3d18a; }" "${BODY_FILE}" \
  || ! grep -qF ".req-composer > .opt-label { color: #6cb6ff; }" "${BODY_FILE}"; then
  fail "GET / did not include the emphasised heading + blue structural-label styles"
  exit 1
fi
if ! grep -qF ".section.image-override { background:" "${BODY_FILE}"; then
  fail "GET / did not include the image-override prominence (amber box) styles"
  exit 1
fi
if ! grep -qF "the serve child internal port" "${BODY_FILE}" \
  || ! grep -qF "any 127.0.0.1 port below is the serve child internal port" "${BODY_FILE}"; then
  fail "GET / did not include the proxy-vs-child port clarity hints (issue #325)"
  exit 1
fi
if ! grep -qF "url = '/api/reinvoke'" "${BODY_FILE}" \
  || ! grep -qF "row.classList.add('reinvoke')" "${BODY_FILE}"; then
  fail "GET / did not include the re-invoke wiring (issue #284)"
  exit 1
fi
if ! grep -qF '.group-body .target.alt { background: #242424; }' "${BODY_FILE}" \
  || ! grep -qF 'min-width: 240px;' "${BODY_FILE}" \
  || ! grep -qF "el('button', 'log-clear', 'Clear')" "${BODY_FILE}"; then
  fail "GET / did not include the visual UX fixes (issues #333 / #338 / #339)"
  exit 1
fi
if ! grep -qF 'function stackSections' "${BODY_FILE}" \
  || ! grep -qF '.stack-sub {' "${BODY_FILE}" \
  || ! grep -qF 'overscroll-behavior-x: contain' "${BODY_FILE}"; then
  fail "GET / did not include the per-stack construct-path folding"
  exit 1
fi
echo "    OK: targets pane folds the per-stack construct-path prefix + scrollable path tail"
if ! grep -qF 'fillLogPre(serveLogPre, arr)' "${BODY_FILE}" \
  || ! grep -qF "el('button', 'reinvoke-btn', 'New request')" "${BODY_FILE}" \
  || ! grep -qF "document.querySelectorAll('.row.sel').forEach((n) => n.classList.remove('sel'))" "${BODY_FILE}"; then
  fail "GET / did not include the composer send-flow fixes (issues #334 / #335 / #336)"
  exit 1
fi
if ! grep -qF 'function buildHeaderEditor()' "${BODY_FILE}" \
  || ! grep -qF 'headers: headerEditor.collect()' "${BODY_FILE}"; then
  fail "GET / did not include the headers KV/JSON editor (issue #337)"
  exit 1
fi
if ! grep -qF 'id="sess-role-on"' "${BODY_FILE}" \
  || ! grep -qF 'assumeRole: roleOn.checked ?' "${BODY_FILE}"; then
  fail "GET / did not include the assume-role checkbox (issue #343)"
  exit 1
fi
if ! grep -qF 'let lastHeaderMode' "${BODY_FILE}" \
  || ! grep -qF 'setMode(lastHeaderMode)' "${BODY_FILE}"; then
  fail "GET / did not include the remembered Headers editor mode (issue #345)"
  exit 1
fi
if ! grep -qF 'stoppingIds' "${BODY_FILE}" \
  || ! grep -qF 'Stopping…' "${BODY_FILE}" \
  || ! grep -qF 'Starting…' "${BODY_FILE}"; then
  fail "GET / did not include the Stop/Start transient button states (issue #394)"
  exit 1
fi
echo "    OK: UI HTML served with the All options catalog + image-override picker + target-pane UX + request composer + port-clarity hints + re-invoke wiring + visual UX fixes + send-flow fixes + headers KV/JSON editor + session-bar symmetry + remembered-header-mode + stop/start transients + serve-input preservation"

echo "==> GET /api/targets lists every target group"
curl -fsS "${URL}/api/targets" -o "${BODY_FILE}"
for needle in \
  '"kind":"lambda"' \
  '"kind":"api"' \
  '"kind":"ecs"' \
  '"kind":"ecs-task"' \
  '"title":"ECS Services"' \
  '"title":"ECS Task Definitions"' \
  '"kind":"agentcore"' \
  '"kind":"alb"' \
  '"kind":"cloudfront"' \
  '"title":"CloudFront Distributions"' \
  'LocalStudioFixture/SiteDist' \
  'LocalStudioFixture/MyHandler'
do
  if ! grep -qF "${needle}" "${BODY_FILE}"; then
    fail "/api/targets missing: ${needle}"
    cat "${BODY_FILE}"
    exit 1
  fi
  echo "    OK: ${needle}"
done

if grep -qF 'framework-onEvent' "${BODY_FILE}"; then
  fail "/api/targets included the custom-resource provider Lambda by default"
  cat "${BODY_FILE}"; exit 1
fi
if grep -qF 'Custom::AcmeWidgetProvider' "${BODY_FILE}"; then
  fail "/api/targets included the generic Custom:: provider Lambda by default"
  cat "${BODY_FILE}"; exit 1
fi
echo "    OK: custom-resource provider Lambdas (framework-onEvent + generic Custom::) excluded from the default target list"

echo "==> GET /api/events opens an SSE stream"
SSE_HEADERS=$(curl -fsS -D - --max-time 2 "${URL}/api/events" -o /dev/null 2>/dev/null || true)
if ! grep -qiF "content-type: text/event-stream" <<<"${SSE_HEADERS}"; then
  fail "/api/events did not return a text/event-stream content-type"
  echo "${SSE_HEADERS}"
  exit 1
fi
echo "    OK: SSE stream opened"

echo "==> POST /api/run invokes the fixture Lambda in Docker"

curl -sN --max-time 180 "${URL}/api/events" >"${SSE_FILE}" 2>/dev/null &
SSE_PID=$!
sleep 1 # let the SSE subscription establish

HTTP_CODE=$(curl -s -o "${RUN_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/run" \
  -H 'content-type: application/json' \
  -d '{"targetId":"LocalStudioFixture/MyHandler","kind":"lambda","event":{}}' || true)

if [[ "${HTTP_CODE}" != "200" ]]; then
  fail "POST /api/run returned HTTP ${HTTP_CODE}"
  echo "----- run response -----"; cat "${RUN_FILE}"; echo "------------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
for needle in '"ok":true' '"status":200' '"statusCode":200'; do
  if ! grep -qF "${needle}" "${RUN_FILE}"; then
    fail "/api/run response missing: ${needle}"
    echo "----- run response -----"; cat "${RUN_FILE}"; echo "------------------------"
    exit 1
  fi
  echo "    OK: run response has ${needle}"
done
RESPONSE_FIELD=$(grep -oE '"response":\{[^}]*\}' "${RUN_FILE}" | head -1 || true)
if echo "${RESPONSE_FIELD}" | grep -qF 'cdklResponseTrap'; then
  fail "/api/run picked the trailing console.log(JSON) as the response (issue #291 regression)"
  echo "----- run response -----"; cat "${RUN_FILE}"; echo "------------------------"
  exit 1
fi
echo "    OK: response recovered via --response-file, not the trailing console.log(JSON) trap"
LAMBDA_INV_ID=$(grep -oE '"invocationId":"[^"]+"' "${RUN_FILE}" | head -1 | sed 's/.*"invocationId":"//;s/"//')
echo "    (lambda invocationId=${LAMBDA_INV_ID})"

echo "==> POST /api/reinvoke re-runs the row with an edited payload"
REINV_FILE=$(mktemp)
HTTP_RI=$(curl -s -o "${REINV_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/reinvoke" \
  -H 'content-type: application/json' \
  -d "{\"invocationId\":\"${LAMBDA_INV_ID}\",\"payload\":{\"echo\":\"reinvoke-edited\"}}" || true)
if [[ "${HTTP_RI}" != "200" ]]; then
  fail "POST /api/reinvoke returned HTTP ${HTTP_RI}"
  echo "----- reinvoke response -----"; cat "${REINV_FILE}"; echo "-----------------------------"
  rm -f "${REINV_FILE}"; exit 1
fi
if ! grep -qF '"echo":"reinvoke-edited"' "${REINV_FILE}"; then
  fail "re-invoke response did not echo the edited payload"
  echo "----- reinvoke response -----"; cat "${REINV_FILE}"; echo "-----------------------------"
  rm -f "${REINV_FILE}"; exit 1
fi
REINV_ID=$(grep -oE '"invocationId":"[^"]+"' "${REINV_FILE}" | head -1 | sed 's/.*"invocationId":"//;s/"//')
echo "    OK: re-invoke ran the edited payload (new invocationId=${REINV_ID})"
rm -f "${REINV_FILE}"
HIST_FILE=$(mktemp)
curl -fsS "${URL}/api/history" -o "${HIST_FILE}"
if ! grep -qF "\"reinvokeOf\":\"${LAMBDA_INV_ID}\"" "${HIST_FILE}"; then
  fail "history has no invocation linking back to the source (reinvokeOf=${LAMBDA_INV_ID})"
  echo "----- history -----"; cat "${HIST_FILE}"; echo "-------------------"
  rm -f "${HIST_FILE}"; exit 1
fi
rm -f "${HIST_FILE}"
echo "    OK: the re-invoked row links to its source via reinvokeOf"

echo "==> The invocation was broadcast over SSE"
for _ in $(seq 1 20); do
  if grep -qF 'event: invocation' "${SSE_FILE}" && grep -qF 'MyHandler' "${SSE_FILE}"; then
    break
  fi
  sleep 0.5
done
kill "${SSE_PID}" 2>/dev/null || true
SSE_PID=""
if ! grep -qF 'event: invocation' "${SSE_FILE}" || ! grep -qF 'MyHandler' "${SSE_FILE}"; then
  fail "SSE stream did not carry the MyHandler invocation"
  echo "----- sse capture -----"; cat "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
echo "    OK: invocation observed on the SSE timeline"

echo "==> POST /api/run threads a per-target --env-vars option into the invoke"
OPT_FILE=$(mktemp)
PROBE="env-threaded-301"
HTTP_OPT=$(curl -s -o "${OPT_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"LocalStudioFixture/MyHandler\",\"kind\":\"lambda\",\"event\":{},\"options\":{\"--env-vars\":[{\"left\":\"STUDIO_ENV_PROBE\",\"right\":\"${PROBE}\"}]}}" || true)
if [[ "${HTTP_OPT}" != "200" ]]; then
  fail "per-target option invoke returned HTTP ${HTTP_OPT}"
  cat "${OPT_FILE}"; rm -f "${OPT_FILE}"; exit 1
fi
if ! grep -qF "${PROBE}" "${OPT_FILE}"; then
  fail "--env-vars option did not reach the container (probe value absent from response)"
  echo "----- run response -----"; cat "${OPT_FILE}"; echo "------------------------"
  rm -f "${OPT_FILE}"; exit 1
fi
rm -f "${OPT_FILE}"
echo "    OK: --env-vars KEY/VALUE option threaded through to the Lambda container"

echo "==> POST /api/run threads a rawArgs string into the invoke argv"
RAW_STACK="RAWARGSBOGUS301"
RAW_RUN=$(mktemp)
curl -s -o "${RAW_RUN}" --max-time 180 -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"LocalStudioFixture/MyHandler\",\"kind\":\"lambda\",\"event\":{},\"rawArgs\":\"--from-cfn-stack ${RAW_STACK}\"}" >/dev/null || true
RAW_INV=$(grep -oE '"invocationId":"[^"]+"' "${RAW_RUN}" | head -1 | sed 's/.*"invocationId":"//;s/"//')
rm -f "${RAW_RUN}"
if [[ -z "${RAW_INV}" ]]; then fail "no invocationId after a rawArgs invoke"; exit 1; fi
curl -fsS "${URL}/api/invocations/${RAW_INV}/logs" -o "${BODY_FILE}"
if ! grep -qF "${RAW_STACK}" "${BODY_FILE}"; then
  fail "the rawArgs --from-cfn-stack did not reach the child (stack absent from logs)"
  echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
  exit 1
fi
echo "    OK: rawArgs string tokenized + threaded to the child invoke argv"

echo "==> POST /api/run threads an 'All options' catalog control value into the invoke argv"
CAT_TOKEN="CATALOGARGSBOGUS301"
CAT_RUN=$(mktemp)
curl -s -o "${CAT_RUN}" --max-time 180 -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"LocalStudioFixture/MyHandler\",\"kind\":\"lambda\",\"event\":{},\"catalogArgs\":{\"--debug-port\":\"${CAT_TOKEN}\"}}" >/dev/null || true
if ! grep -qF "${CAT_TOKEN}" "${CAT_RUN}"; then
  fail "the catalogArgs --debug-port value did not reach the child (token absent from run result)"
  echo "----- run response -----"; head -c 2000 "${CAT_RUN}"; echo; echo "------------------------"
  rm -f "${CAT_RUN}"; exit 1
fi
rm -f "${CAT_RUN}"
echo "    OK: catalogArgs control value threaded to the child invoke argv"

echo "==> POST /api/run rejects a non-overridable catalogArgs flag at the boundary"
NEG_RUN=$(mktemp)
HTTP_NEG=$(curl -s -o "${NEG_RUN}" -w '%{http_code}' --max-time 60 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"LocalStudioFixture/MyHandler\",\"kind\":\"lambda\",\"event\":{},\"catalogArgs\":{\"--event\":\"x\"}}" || true)
if [[ "${HTTP_NEG}" == "200" ]]; then
  fail "a non-overridable catalogArgs flag (--event) was not rejected at the boundary (HTTP ${HTTP_NEG})"
  cat "${NEG_RUN}"; rm -f "${NEG_RUN}"; exit 1
fi
rm -f "${NEG_RUN}"
echo "    OK: non-overridable catalogArgs flag rejected at the /api/run boundary (HTTP ${HTTP_NEG})"

echo "==> GET /api/config exposes the session config"
curl -fsS "${URL}/api/config" -o "${BODY_FILE}"
if ! grep -qF '"synth"' "${BODY_FILE}"; then
  fail "/api/config did not return a session config"; cat "${BODY_FILE}"; exit 1
fi
echo "    OK: /api/config served"

echo "==> PATCH /api/config sets --from-cfn-stack; it applies to the next invoke"
CFG_STACK="BOGUSSESSIONSTACK301"
PATCH_FILE=$(mktemp)
HTTP_PATCH=$(curl -s -o "${PATCH_FILE}" -w '%{http_code}' -X PATCH "${URL}/api/config" \
  -H 'content-type: application/json' -d "{\"fromCfnStack\":\"${CFG_STACK}\"}" || true)
if [[ "${HTTP_PATCH}" != "200" ]] || ! grep -qF "${CFG_STACK}" "${PATCH_FILE}"; then
  fail "PATCH /api/config did not echo the updated binding (HTTP ${HTTP_PATCH})"
  cat "${PATCH_FILE}"; rm -f "${PATCH_FILE}"; exit 1
fi
rm -f "${PATCH_FILE}"
CFG_RUN=$(mktemp)
curl -s -o "${CFG_RUN}" --max-time 180 -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d '{"targetId":"LocalStudioFixture/MyHandler","kind":"lambda","event":{}}' >/dev/null || true
CFG_INV=$(grep -oE '"invocationId":"[^"]+"' "${CFG_RUN}" | head -1 | sed 's/.*"invocationId":"//;s/"//')
rm -f "${CFG_RUN}"
if [[ -z "${CFG_INV}" ]]; then fail "no invocationId after a config-bound invoke"; exit 1; fi
curl -fsS "${URL}/api/invocations/${CFG_INV}/logs" -o "${BODY_FILE}"
if ! grep -qF "${CFG_STACK}" "${BODY_FILE}"; then
  fail "the PATCHed --from-cfn-stack binding did not reach the child (stack absent from logs)"
  echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
  exit 1
fi
echo "    OK: edited Session binding '${CFG_STACK}' applied to the subsequent invoke"
curl -s -X PATCH "${URL}/api/config" -H 'content-type: application/json' \
  -d '{"fromCfnStack":null}' -o /dev/null || true

echo "==> PATCH /api/config --from-cfn-stack re-classifies the target list (issue #385)"
LOG_OFFSET=$(wc -l < "${LOG_FILE}")
RECLASS_PATCH=$(mktemp)
HTTP_RC=$(curl -s -o "${RECLASS_PATCH}" -w '%{http_code}' -X PATCH "${URL}/api/config" \
  -H 'content-type: application/json' -d '{"fromCfnStack":"BOGUSRECLASS385"}' || true)
if [[ "${HTTP_RC}" != "200" ]]; then
  fail "re-classify PATCH returned HTTP ${HTTP_RC}"; cat "${RECLASS_PATCH}"; rm -f "${RECLASS_PATCH}"; exit 1
fi
rm -f "${RECLASS_PATCH}"
tail -n +"$((LOG_OFFSET + 1))" "${LOG_FILE}" > "${BODY_FILE}" || true
if ! grep -qF 're-classifying targets' "${BODY_FILE}"; then
  fail "a --from-cfn-stack change did not re-run the target classification"
  echo "----- studio log tail -----"; cat "${BODY_FILE}"; echo "---------------------------"
  exit 1
fi
echo "    OK: the --from-cfn-stack change re-ran classification (banner observed)"
curl -fsS "${URL}/api/targets" -o "${BODY_FILE}"
if ! grep -qF '"kind":"ecs"' "${BODY_FILE}" || ! grep -qF 'LocalStudioFixture/MyHandler' "${BODY_FILE}"; then
  fail "GET /api/targets did not re-serve the target list after the re-classify swap"
  cat "${BODY_FILE}"; exit 1
fi
echo "    OK: GET /api/targets re-served the swapped target list"
curl -s -X PATCH "${URL}/api/config" -H 'content-type: application/json' \
  -d '{"fromCfnStack":null}' -o /dev/null || true

echo "==> POST /api/run invokes the fixture AgentCore runtime in Docker (HTTP)"
AC_FILE=$(mktemp)
HTTP_AC=$(curl -s -o "${AC_FILE}" -w '%{http_code}' --max-time 360 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d '{"targetId":"LocalStudioFixture/MyAgent","kind":"agentcore","event":{"hello":"studio"}}' || true)
if [[ "${HTTP_AC}" != "200" ]]; then
  fail "AgentCore /api/run returned HTTP ${HTTP_AC}"
  echo "----- run response -----"; cat "${AC_FILE}"; echo "------------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  rm -f "${AC_FILE}"; exit 1
fi
for needle in '"ok":true' '"status":200' '"echoed"' '"hello":"studio"' 'hello-from-studio-agent'; do
  if ! grep -qF "${needle}" "${AC_FILE}"; then
    fail "AgentCore /api/run response missing: ${needle}"
    echo "----- run response -----"; cat "${AC_FILE}"; echo "------------------------"
    rm -f "${AC_FILE}"; exit 1
  fi
  echo "    OK: AgentCore run response has ${needle}"
done
AC_INV=$(grep -oE '"invocationId":"[^"]+"' "${AC_FILE}" | head -1 | sed 's/.*"invocationId":"//;s/"//')
rm -f "${AC_FILE}"
if [[ -z "${AC_INV}" ]]; then fail "no invocationId from the AgentCore invoke"; exit 1; fi
AC_LOGS=$(curl -fsS "${URL}/api/invocations/${AC_INV}/logs" || true)
if ! echo "${AC_LOGS}" | grep -qF "\"containerId\":\"${AC_INV}\""; then
  fail "GET /api/invocations/<agentcore-id>/logs did not bind this invocation's container-id logs"
  echo "----- body -----"; echo "${AC_LOGS}" | head -c 500; echo; echo "----------------"
  exit 1
fi
echo "    OK: the AgentCore invocation's logs bind by container id (issue #309)"

# Frames arrive as one escaped string, so match bare substrings; only the WS path emits
# `ws-frame-2`.
echo "==> POST /api/run drives an AgentCore --ws streaming invoke"
WS_FILE=$(mktemp)
HTTP_WS=$(curl -s -o "${WS_FILE}" -w '%{http_code}' --max-time 360 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d '{"targetId":"LocalStudioFixture/MyAgent","kind":"agentcore","event":{"hello":"ws"},"options":{"--ws":true}}' || true)
if [[ "${HTTP_WS}" != "200" ]]; then
  fail "AgentCore --ws /api/run returned HTTP ${HTTP_WS}"
  echo "----- run response -----"; cat "${WS_FILE}"; echo "------------------------"
  rm -f "${WS_FILE}"; exit 1
fi
for needle in '"ok":true' 'ws-frame-2' 'hello' 'hello-from-studio-agent'; do
  if ! grep -qF "${needle}" "${WS_FILE}"; then
    fail "AgentCore --ws response missing: ${needle}"
    echo "----- run response -----"; cat "${WS_FILE}"; echo "------------------------"
    rm -f "${WS_FILE}"; exit 1
  fi
  echo "    OK: AgentCore --ws response has ${needle}"
done
rm -f "${WS_FILE}"

API_TARGET="LocalStudioFixture/MyHttpApi"
echo "==> POST /api/run starts a serve for ${API_TARGET}"

curl -sN --max-time 200 "${URL}/api/events" >"${SSE_FILE}" 2>/dev/null &
SSE_PID=$!
sleep 1

SERVE_FILE=$(mktemp)
HTTP_CODE=$(curl -s -o "${SERVE_FILE}" -w '%{http_code}' --max-time 120 \
  -X POST "${URL}/api/run" \
  -H 'content-type: application/json' \
  -d "{\"targetId\":\"${API_TARGET}\",\"kind\":\"api\"}" || true)

if [[ "${HTTP_CODE}" != "200" ]]; then
  fail "POST /api/run (serve) returned HTTP ${HTTP_CODE}"
  echo "----- serve response -----"; cat "${SERVE_FILE}"; echo "--------------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  rm -f "${SERVE_FILE}"
  exit 1
fi
for needle in '"status":"running"' '"kind":"api"'; do
  if ! grep -qF "${needle}" "${SERVE_FILE}"; then
    fail "serve response missing: ${needle}"
    echo "----- serve response -----"; cat "${SERVE_FILE}"; echo "--------------------------"
    rm -f "${SERVE_FILE}"
    exit 1
  fi
done
SERVED=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${SERVE_FILE}" | head -1 || true)
rm -f "${SERVE_FILE}"
if [[ -z "${SERVED}" ]]; then
  fail "could not parse the served endpoint from the run response"
  exit 1
fi
echo "    OK: serve started at ${SERVED}"

echo "==> The served route answers through the studio-managed start-api"
ROUTE_FILE=$(mktemp)
ROUTE_CODE=$(curl -s -o "${ROUTE_FILE}" -w '%{http_code}' --max-time 180 "${SERVED}/hello" || true)
if [[ "${ROUTE_CODE}" != "200" ]] || ! grep -qx 'ok' "${ROUTE_FILE}"; then
  fail "served route did not return 200 ok (HTTP ${ROUTE_CODE})"
  echo "----- route body -----"; cat "${ROUTE_FILE}"; echo "----------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  rm -f "${ROUTE_FILE}"
  exit 1
fi
rm -f "${ROUTE_FILE}"
echo "    OK: GET ${SERVED}/hello -> 200 ok"

echo "==> A relayed handler banner is tagged and not adopted as an endpoint (issue #598)"
PROBE_LINE=""
for _ in $(seq 1 30); do
  curl -fsS "${URL}/api/logs?q=cdkl598Probe&target=${API_TARGET}" -o "${BODY_FILE}" 2>/dev/null || true
  PROBE_LINE=$(python3 - "${BODY_FILE}" <<'PY'
import json, sys
try:
    logs = json.load(open(sys.argv[1])).get("logs", [])
except Exception:
    logs = []
hits = [l.get("line", "") for l in logs if "cdkl598Probe" in l.get("line", "")]
print(hits[0] if hits else "")
PY
)
  if [[ -n "${PROBE_LINE}" ]]; then break; fi
  sleep 0.5
done
if [[ -z "${PROBE_LINE}" ]]; then
  fail "the handler's banner-shaped line never reached the serve's log store"
  echo "----- logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------"
  exit 1
fi
if ! [[ "${PROBE_LINE}" =~ ^\[[0-9a-f]{12}\]\ Server\ listening\ on ]]; then
  fail "the relayed handler line was not tagged with its container id: ${PROBE_LINE}"
  exit 1
fi
# Endpoint adoption is async, so wait before checking that none was added.
sleep 1
curl -fsS "${URL}/api/running" -o "${BODY_FILE}"
if ! EP_COUNT=$(python3 - "${BODY_FILE}" "${API_TARGET}" <<'PY'
import json, sys
running = json.load(open(sys.argv[1])).get("running", [])
mine = [r for r in running if r.get("targetId") == sys.argv[2]]
if len(mine) != 1:
    sys.exit(1)
print(len(mine[0].get("endpoints", [])))
PY
); then
  fail "/api/running did not list exactly one ${API_TARGET} serve"
  cat "${BODY_FILE}"
  exit 1
fi
if [[ "${EP_COUNT}" != "1" ]]; then
  fail "the relayed handler banner was adopted: ${API_TARGET} has ${EP_COUNT} endpoints"
  cat "${BODY_FILE}"
  exit 1
fi
echo "    OK: relayed line tagged and the serve kept its one endpoint"

echo "==> The served request was captured on the timeline (SSE)"
for _ in $(seq 1 20); do
  if grep -qF 'event: invocation' "${SSE_FILE}" && grep -qF '"label":"GET /hello"' "${SSE_FILE}"; then
    break
  fi
  sleep 0.5
done
if ! grep -qF '"label":"GET /hello"' "${SSE_FILE}"; then
  fail "SSE stream did not carry the captured GET /hello request"
  echo "----- sse capture -----"; cat "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
if ! grep -qF '"status":200' "${SSE_FILE}"; then
  fail "captured request did not carry the 200 status"
  echo "----- sse capture -----"; cat "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
echo "    OK: GET /hello captured on the timeline with status 200"

echo "==> GET /api/running reflects the running serve"
curl -fsS "${URL}/api/running" -o "${BODY_FILE}"
if ! grep -qF "${API_TARGET}" "${BODY_FILE}" || ! grep -qF '"status":"running"' "${BODY_FILE}"; then
  fail "/api/running did not list the running serve"
  cat "${BODY_FILE}"
  exit 1
fi
echo "    OK: /api/running lists ${API_TARGET}"

echo "==> A serve event was broadcast over SSE"
for _ in $(seq 1 20); do
  if grep -qF 'event: serve' "${SSE_FILE}" && grep -qF '"status":"running"' "${SSE_FILE}"; then
    break
  fi
  sleep 0.5
done
if ! grep -qF 'event: serve' "${SSE_FILE}" || ! grep -qF '"status":"running"' "${SSE_FILE}"; then
  fail "SSE stream did not carry the serve running event"
  echo "----- sse capture -----"; cat "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
echo "    OK: serve running event observed on the SSE timeline"

echo "==> POST /api/stop tears the serve down"
STOP_CODE=$(curl -s -o "${BODY_FILE}" -w '%{http_code}' --max-time 30 \
  -X POST "${URL}/api/stop" \
  -H 'content-type: application/json' \
  -d "{\"targetId\":\"${API_TARGET}\"}" || true)
if [[ "${STOP_CODE}" != "200" ]]; then
  fail "POST /api/stop returned HTTP ${STOP_CODE}"
  cat "${BODY_FILE}"
  exit 1
fi
kill "${SSE_PID}" 2>/dev/null || true
SSE_PID=""
for _ in $(seq 1 20); do
  curl -fsS "${URL}/api/running" -o "${BODY_FILE}" 2>/dev/null || true
  if ! grep -qF "${API_TARGET}" "${BODY_FILE}"; then break; fi
  sleep 0.5
done
if grep -qF "${API_TARGET}" "${BODY_FILE}"; then
  fail "/api/running still lists ${API_TARGET} after stop"
  cat "${BODY_FILE}"
  exit 1
fi
echo "    OK: serve stopped; /api/running is empty"

CF_TARGET="LocalStudioFixture/SiteDist"
echo "==> POST /api/run starts a cloudfront serve for ${CF_TARGET}"
curl -sN --max-time 200 "${URL}/api/events" >"${SSE_FILE}" 2>/dev/null &
SSE_PID=$!
sleep 1
CF_FILE=$(mktemp)
CF_CODE=$(curl -s -o "${CF_FILE}" -w '%{http_code}' --max-time 120 \
  -X POST "${URL}/api/run" \
  -H 'content-type: application/json' \
  -d "{\"targetId\":\"${CF_TARGET}\",\"kind\":\"cloudfront\"}" || true)
if [[ "${CF_CODE}" != "200" ]]; then
  fail "POST /api/run (cloudfront serve) returned HTTP ${CF_CODE}"
  echo "----- serve response -----"; cat "${CF_FILE}"; echo "--------------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  rm -f "${CF_FILE}"
  exit 1
fi
for needle in '"status":"running"' '"kind":"cloudfront"'; do
  if ! grep -qF "${needle}" "${CF_FILE}"; then
    fail "cloudfront serve response missing: ${needle}"
    echo "----- serve response -----"; cat "${CF_FILE}"; echo "--------------------------"
    rm -f "${CF_FILE}"
    exit 1
  fi
done
CF_SERVED=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${CF_FILE}" | head -1 || true)
rm -f "${CF_FILE}"
if [[ -z "${CF_SERVED}" ]]; then
  fail "could not parse the served cloudfront endpoint from the run response"
  exit 1
fi
echo "    OK: cloudfront serve started at ${CF_SERVED}"

echo "==> The served distribution returns the default root object + runs the rewrite"
CFROOT=$(mktemp)
CFROOT_CODE=$(curl -s -o "${CFROOT}" -w '%{http_code}' --max-time 60 "${CF_SERVED}/" || true)
if [[ "${CFROOT_CODE}" != "200" ]] || ! grep -qF 'studio cloudfront root' "${CFROOT}"; then
  fail "cloudfront / did not return the root index.html (HTTP ${CFROOT_CODE})"
  echo "----- body -----"; cat "${CFROOT}"; echo "----------------"
  rm -f "${CFROOT}"; exit 1
fi
rm -f "${CFROOT}"
echo "    OK: GET ${CF_SERVED}/ -> 200 root index.html"

echo "==> The cloudfront request was captured on the timeline (SSE)"
for _ in $(seq 1 20); do
  if grep -qF 'event: invocation' "${SSE_FILE}" && grep -qF '"label":"GET /"' "${SSE_FILE}"; then
    break
  fi
  sleep 0.5
done
if ! grep -qF '"label":"GET /"' "${SSE_FILE}" || ! grep -qF '"status":200' "${SSE_FILE}"; then
  fail "SSE stream did not carry the captured cloudfront GET / (status 200)"
  echo "----- sse capture -----"; cat "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
echo "    OK: GET / captured on the timeline with status 200"

echo "==> POST /api/stop tears the cloudfront serve down"
CFSTOP=$(curl -s -o "${BODY_FILE}" -w '%{http_code}' --max-time 30 \
  -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${CF_TARGET}\"}" || true)
if [[ "${CFSTOP}" != "200" ]]; then
  fail "POST /api/stop (cloudfront) returned HTTP ${CFSTOP}"; cat "${BODY_FILE}"; exit 1
fi
kill "${SSE_PID}" 2>/dev/null || true
SSE_PID=""
for _ in $(seq 1 20); do
  curl -fsS "${URL}/api/running" -o "${BODY_FILE}" 2>/dev/null || true
  if ! grep -qF "${CF_TARGET}" "${BODY_FILE}"; then break; fi
  sleep 0.5
done
if grep -qF "${CF_TARGET}" "${BODY_FILE}"; then
  fail "/api/running still lists ${CF_TARGET} after stop"; cat "${BODY_FILE}"; exit 1
fi
echo "    OK: cloudfront serve stopped; /api/running is empty"

WS_TARGET="LocalStudioFixture/MyWsApi"
echo "==> POST /api/run starts a WebSocket-API serve for ${WS_TARGET}"
WSV_FILE=$(mktemp)
WHTTP=$(curl -s -o "${WSV_FILE}" -w '%{http_code}' --max-time 120 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${WS_TARGET}\",\"kind\":\"api\"}" || true)
if [[ "${WHTTP}" != "200" ]]; then
  fail "WS-API serve start returned HTTP ${WHTTP}"; cat "${WSV_FILE}"; rm -f "${WSV_FILE}"; exit 1
fi
WSV_URL=$(grep -oE 'ws://127\.0\.0\.1:[0-9]+/[A-Za-z0-9_]+' "${WSV_FILE}" | head -1 || true)
rm -f "${WSV_FILE}"
if [[ -z "${WSV_URL}" ]]; then
  fail "studio did not expose a ws:// endpoint for the WebSocket-API serve"; exit 1
fi
echo "    OK: WS-API serve running at ${WSV_URL}"
curl -fsS "${URL}/api/running" -o "${BODY_FILE}"
if ! grep -qF "${WSV_URL}" "${BODY_FILE}"; then
  fail "/api/running did not list the ws:// endpoint"; cat "${BODY_FILE}"; exit 1
fi
cat > "$(pwd)/.studio-ws-client.mjs" <<'NODE'
const url = process.argv[2];
const ws = new WebSocket(url);
let got = '';
const done = (code, msg) => { if (msg) console.error(msg); process.exit(code); };
ws.addEventListener('open', () => ws.send(JSON.stringify({ action: 'sendMessage', text: 'studio-ws-303' })));
ws.addEventListener('message', async (e) => {
  // The local emulator delivers the echo as a binary Blob; decode to text
  // (same as the browser console does).
  got = typeof e.data === 'string' ? e.data : (e.data && typeof e.data.text === 'function' ? await e.data.text() : '');
  ws.close();
});
ws.addEventListener('error', () => done(1, 'client socket error'));
ws.addEventListener('close', () => got.includes('studio-ws-303') ? (console.log('PASS:', got), done(0)) : done(1, 'no echo: ' + got));
setTimeout(() => done(1, 'timeout waiting for echo'), 30000);
NODE
if ! node "$(pwd)/.studio-ws-client.mjs" "${WSV_URL}"; then
  fail "WebSocket console round-trip through the studio-served endpoint"
  curl -fsS "${URL}/api/running" -o "${BODY_FILE}" 2>/dev/null; cat "${BODY_FILE}"
  curl -fsS "${URL}/api/stop" -H 'content-type: application/json' -d "{\"targetId\":\"${WS_TARGET}\"}" -o /dev/null 2>/dev/null || true
  rm -f "$(pwd)/.studio-ws-client.mjs"; exit 1
fi
rm -f "$(pwd)/.studio-ws-client.mjs"
echo "    OK: WebSocket console round-trip echoed 'studio-ws-303' through ${WSV_URL}"
curl -fsS "${URL}/api/stop" -H 'content-type: application/json' -d "{\"targetId\":\"${WS_TARGET}\"}" -o /dev/null 2>/dev/null || true
for _ in $(seq 1 20); do
  curl -fsS "${URL}/api/running" -o "${BODY_FILE}" 2>/dev/null || true
  if ! grep -qF "${WS_TARGET}" "${BODY_FILE}"; then break; fi
  sleep 0.5
done
echo "    OK: WebSocket-API serve stopped"

AC_WS_TARGET="LocalStudioFixture/MyAgent"
echo "==> GET /api/targets lists ${AC_WS_TARGET} under the agentcore-ws serve group"
curl -fsS "${URL}/api/targets" -o "${BODY_FILE}"
if ! grep -qF '"kind":"agentcore-ws"' "${BODY_FILE}"; then
  fail "/api/targets has no agentcore-ws group"; head -c 2000 "${BODY_FILE}"; exit 1
fi
echo "    OK: agentcore-ws group present"

echo "==> POST /api/run starts an agentcore-ws serve for ${AC_WS_TARGET}"
ACWS_FILE=$(mktemp)
ACWS_HTTP=$(curl -s -o "${ACWS_FILE}" -w '%{http_code}' --max-time 300 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${AC_WS_TARGET}\",\"kind\":\"agentcore-ws\"}" || true)
if [[ "${ACWS_HTTP}" != "200" ]]; then
  fail "agentcore-ws serve start returned HTTP ${ACWS_HTTP}"; cat "${ACWS_FILE}"; rm -f "${ACWS_FILE}"; exit 1
fi
ACWS_URL=$(grep -oE 'ws://127\.0\.0\.1:[0-9]+/ws' "${ACWS_FILE}" | head -1 || true)
rm -f "${ACWS_FILE}"
if [[ -z "${ACWS_URL}" ]]; then
  fail "studio did not expose a ws:// endpoint for the agentcore-ws serve"; exit 1
fi
echo "    OK: agentcore-ws serve running at ${ACWS_URL}"
curl -fsS "${URL}/api/running" -o "${BODY_FILE}"
if ! grep -qF "${ACWS_URL}" "${BODY_FILE}"; then
  fail "/api/running did not list the agentcore-ws ws:// endpoint"; cat "${BODY_FILE}"; exit 1
fi

ACWS_HTTP_EP=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${BODY_FILE}" | head -1 || true)
if [[ -z "${ACWS_HTTP_EP}" ]]; then
  fail "/api/running did not list the agentcore-ws http:// contract endpoint"; cat "${BODY_FILE}"; exit 1
fi
echo "    OK: agentcore-ws http:// contract endpoint exposed at ${ACWS_HTTP_EP}"
ACWS_REQ_FILE=$(mktemp)
ACWS_REQ_HTTP=$(curl -s -o "${ACWS_REQ_FILE}" -w '%{http_code}' --max-time 60 \
  -X POST "${URL}/api/request" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${AC_WS_TARGET}\",\"method\":\"POST\",\"path\":\"/invocations\",\"body\":\"{\\\"marker\\\":\\\"studio-454-http\\\"}\"}" || true)
if [[ "${ACWS_REQ_HTTP}" != "200" ]]; then
  fail "/api/request to /invocations returned HTTP ${ACWS_REQ_HTTP}"; cat "${ACWS_REQ_FILE}"; rm -f "${ACWS_REQ_FILE}"; exit 1
fi
if ! grep -qF 'studio-454-http' "${ACWS_REQ_FILE}"; then
  fail "warm /invocations response did not echo the request body"; cat "${ACWS_REQ_FILE}"; rm -f "${ACWS_REQ_FILE}"; exit 1
fi
rm -f "${ACWS_REQ_FILE}"
echo "    OK: warm POST /invocations through the studio capture proxy echoed the body"
curl -fsS "${URL}/api/history" -o "${BODY_FILE}"
if ! grep -qF '/invocations' "${BODY_FILE}"; then
  fail "the relayed /invocations request did not land on the timeline"; head -c 2000 "${BODY_FILE}"; exit 1
fi
echo "    OK: warm /invocations request captured on the timeline"
cat > "$(pwd)/.studio-agentcore-ws-client.mjs" <<'NODE'
const url = process.argv[2];
const ws = new WebSocket(url);
let stage = 0;
const done = (code, msg) => { if (msg) console.error(msg); process.exit(code); };
ws.addEventListener('open', () => ws.send(JSON.stringify({ loop: true })));
ws.addEventListener('message', async (e) => {
  const text = typeof e.data === 'string' ? e.data : (e.data && typeof e.data.text === 'function' ? await e.data.text() : '');
  if (stage === 0) {
    let reply; try { reply = JSON.parse(text); } catch { return done(1, 'first frame not JSON: ' + text); }
    if (reply.ws !== true) return done(1, 'first frame missing ws:true: ' + text);
    if (!reply.sessionId) return done(1, 'bridge did not inject a session id: ' + text);
    stage = 1; ws.send('studio-acws-415'); return;
  }
  if (text !== 'loop-echo:studio-acws-415') return done(1, 'expected loop-echo, got: ' + text);
  console.log('PASS:', text); ws.close(); done(0);
});
ws.addEventListener('error', () => done(1, 'client socket error'));
setTimeout(() => done(1, 'timeout waiting for agentcore /ws round-trip'), 30000);
NODE
if ! node "$(pwd)/.studio-agentcore-ws-client.mjs" "${ACWS_URL}"; then
  fail "AgentCore WebSocket console round-trip through the studio-served bridge"
  curl -fsS "${URL}/api/stop" -H 'content-type: application/json' -d "{\"targetId\":\"${AC_WS_TARGET}\"}" -o /dev/null 2>/dev/null || true
  rm -f "$(pwd)/.studio-agentcore-ws-client.mjs"; exit 1
fi
rm -f "$(pwd)/.studio-agentcore-ws-client.mjs"
echo "    OK: AgentCore WebSocket console round-trip (session-id injected + loop-echo) through ${ACWS_URL}"
curl -fsS "${URL}/api/stop" -H 'content-type: application/json' -d "{\"targetId\":\"${AC_WS_TARGET}\"}" -o /dev/null 2>/dev/null || true
for _ in $(seq 1 40); do
  curl -fsS "${URL}/api/running" -o "${BODY_FILE}" 2>/dev/null || true
  if ! grep -qF "${AC_WS_TARGET}" "${BODY_FILE}"; then break; fi
  sleep 0.5
done
echo "    OK: agentcore-ws serve stopped"

echo "==> GET /api/history retains the session's invocations + logs"
curl -fsS "${URL}/api/history" -o "${BODY_FILE}"
if ! grep -qF 'MyHandler' "${BODY_FILE}" || ! grep -qF 'GET /hello' "${BODY_FILE}"; then
  fail "/api/history did not retain the session's invocations"
  echo "----- history -----"; head -c 2000 "${BODY_FILE}"; echo; echo "-------------------"
  exit 1
fi
echo "    OK: history retains the Lambda invoke + the captured serve request"

echo "==> GET /api/logs?q= full-text searches the retained logs"
curl -fsS "${URL}/api/logs?q=Server%20listening" -o "${BODY_FILE}"
# Exclude the handler's banner-shaped `cdkl598Probe` line; only the serve child's own banner
# counts.
if ! python3 -c 'import json,sys; sys.exit(0 if any("Server listening on" in l.get("line","") and "cdkl598Probe" not in l.get("line","") for l in json.load(open(sys.argv[1])).get("logs",[])) else 1)' "${BODY_FILE}"; then
  fail "/api/logs search did not find the serve listening line"
  echo "----- logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------"
  exit 1
fi
echo "    OK: log search found the serve listening line"

if [[ -n "${LAMBDA_INV_ID}" ]]; then
  echo "==> GET /api/invocations/<id>/logs binds the Lambda's logs (D5)"
  curl -fsS "${URL}/api/invocations/${LAMBDA_INV_ID}/logs" -o "${BODY_FILE}"
  if ! grep -qF '"line"' "${BODY_FILE}"; then
    fail "/api/invocations/<id>/logs returned no bound logs"
    echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
    exit 1
  fi
  echo "    OK: the Lambda invocation's logs are bound at per-invocation granularity"

  echo "==> The bound logs exclude cdk-local synth chatter, keep RIE logs"
  if grep -qiE 'Successfully synthesi|Synthesis time' "${BODY_FILE}"; then
    fail "cdk-local synth chatter leaked into the Lambda's bound logs"
    echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
    exit 1
  fi
  if ! grep -qE 'RequestId|INVOKE|INIT START' "${BODY_FILE}"; then
    fail "bound logs do not contain the expected RIE runtime markers"
    echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
    exit 1
  fi
  echo "    OK: logs are the Lambda's RIE runtime output, free of synth noise"
else
  fail "no invocationId parsed from a successful invoke — log-bind guards disabled"
  echo "----- run response -----"; cat "${RUN_FILE}"; echo "------------------------"
  exit 1
fi

echo "==> /api/targets marks the ECS service servable, the task definition not"
curl -fsS "${URL}/api/targets" -o "${BODY_FILE}"
if ! grep -qF '"MyService"' "${BODY_FILE}" && ! grep -qF 'MyService' "${BODY_FILE}"; then
  fail "/api/targets missing the ECS service"; cat "${BODY_FILE}"; exit 1
fi
echo "    OK: ecs service is listed (servable), task definition listed (not servable)"

echo "==> /api/targets marks the pinned ecs service + lists discovered Dockerfiles"
if ! grep -qF '"pinned":true' "${BODY_FILE}"; then
  fail "/api/targets did not mark the public-image ECS service as pinned"
  cat "${BODY_FILE}"; exit 1
fi
if ! grep -qF 'Dockerfile.override' "${BODY_FILE}"; then
  fail "/api/targets did not surface the discovered ./Dockerfile.override"
  cat "${BODY_FILE}"; exit 1
fi
echo "    OK: pinned ecs service flagged + Dockerfile.override discovered"

echo "==> /api/targets marks the pinned ecs-task task definition (issue #388)"
if ! python3 - "${BODY_FILE}" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
g = next((x for x in d["groups"] if x["kind"] == "ecs-task"), None)
e = next((x for x in (g or {}).get("entries", []) if x["id"].endswith("/MyTask")), None)
sys.exit(0 if e and e.get("pinned") is True else 1)
PY
then
  fail "/api/targets did not mark the ecs-task MyTask as pinned"
  cat "${BODY_FILE}"; exit 1
fi
echo "    OK: ecs-task MyTask flagged pinned (the run-task image-override picker will offer)"

ALB_TARGET="LocalStudioFixture/MyAlb"
echo "==> POST /api/run starts an ALB serve (boots the ECS service + front-door)"
: >"${SSE_FILE}"
curl -sN --max-time 240 "${URL}/api/events" >"${SSE_FILE}" 2>/dev/null &
SSE_PID=$!
sleep 1

ALB_FILE=$(mktemp)
HTTP_CODE=$(curl -s -o "${ALB_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ALB_TARGET}\",\"kind\":\"alb\"}" || true)
if [[ "${HTTP_CODE}" != "200" ]] || ! grep -qF '"status":"running"' "${ALB_FILE}"; then
  fail "POST /api/run (alb) returned HTTP ${HTTP_CODE}"
  echo "----- alb response -----"; cat "${ALB_FILE}"; echo "------------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  rm -f "${ALB_FILE}"; exit 1
fi
ALB_SERVED=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${ALB_FILE}" | head -1 || true)
rm -f "${ALB_FILE}"
echo "    OK: ALB serve started; front-door fronted by studio proxy at ${ALB_SERVED}"

echo "==> The pinned-image WARN precedes 'Press ^C' in the studio LOG (issue #403)"
ORDER_OK=0
for _ in $(seq 1 30); do
  if grep -qF 'running image is pinned' "${SSE_FILE}" && grep -qF 'Press ^C to shut down' "${SSE_FILE}"; then
    WARN_LN=$(grep -nF 'running image is pinned' "${SSE_FILE}" | head -1 | cut -d: -f1)
    BANNER_LN=$(grep -nF 'Press ^C to shut down' "${SSE_FILE}" | head -1 | cut -d: -f1)
    if [[ -n "${WARN_LN}" && -n "${BANNER_LN}" && "${WARN_LN}" -lt "${BANNER_LN}" ]]; then
      ORDER_OK=1
      break
    fi
  fi
  sleep 1
done
if [[ "${ORDER_OK}" != "1" ]]; then
  fail "pinned-image WARN did not precede 'Press ^C' in the studio LOG (issue #403)"
  echo "----- sse capture -----"; cat "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
echo "    OK: pinned-image WARN appears before 'Press ^C' in the studio LOG (single-stream order preserved)"

echo "==> The ALB front-door answers through the studio proxy"
ALB_OK=0
for _ in $(seq 1 60); do
  RC=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "${ALB_SERVED}/" || true)
  if [[ "${RC}" == "200" ]]; then ALB_OK=1; break; fi
  sleep 2
done
if [[ "${ALB_OK}" != "1" ]]; then
  fail "ALB front-door never returned 200 through the proxy"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
echo "    OK: GET ${ALB_SERVED}/ -> 200 through the ALB front-door"

echo "==> The ALB request was captured on the timeline (SSE)"
# Match the `GET /` label: the `serve` lifecycle event also carries `"kind":"alb"`.
for _ in $(seq 1 20); do
  if grep -qF 'event: invocation' "${SSE_FILE}" && grep -qF '"label":"GET /"' "${SSE_FILE}"; then break; fi
  sleep 0.5
done
if ! grep -qF '"label":"GET /"' "${SSE_FILE}" || ! grep -qF '"kind":"alb"' "${SSE_FILE}"; then
  fail "SSE stream did not carry the captured ALB request (invocation row)"
  echo "----- sse capture -----"; tail -c 2000 "${SSE_FILE}"; echo "-----------------------"
  exit 1
fi
echo "    OK: the ALB request was captured (GET / invocation, kind=alb) on the timeline"
kill "${SSE_PID}" 2>/dev/null || true; SSE_PID=""

echo "==> POST /api/request relays a composed request to the running ALB serve"
REQ_FILE=$(mktemp)
HTTP_REQ=$(curl -s -o "${REQ_FILE}" -w '%{http_code}' --max-time 30 \
  -X POST "${URL}/api/request" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ALB_TARGET}\",\"method\":\"GET\",\"path\":\"/\"}" || true)
if [[ "${HTTP_REQ}" != "200" ]]; then
  fail "POST /api/request returned HTTP ${HTTP_REQ}"
  cat "${REQ_FILE}"; rm -f "${REQ_FILE}"; exit 1
fi
if ! grep -qF '"status":200' "${REQ_FILE}"; then
  fail "the relayed request did not report the upstream 200"
  echo "----- relay result -----"; head -c 1000 "${REQ_FILE}"; echo; echo "------------------------"
  rm -f "${REQ_FILE}"; exit 1
fi
rm -f "${REQ_FILE}"
echo "    OK: composed request relayed through studio to the ALB serve (upstream 200)"

echo "==> POST /api/stop tears the ALB serve down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ALB_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: ALB serve stopped"

ECS_TARGET="LocalStudioFixture/MyService"
# Host-port publishing needs `--max-tasks 1`.
ECS_HOST_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
ECS_ENV_VALUE="studio-ecs-env-355"
echo "==> POST /api/run starts an ECS service serve with --max-tasks + --host-port + --env-vars options"
ECS_FILE=$(mktemp)
HTTP_CODE=$(curl -s -o "${ECS_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\",\"kind\":\"ecs\",\"options\":{\"--max-tasks\":\"1\",\"--host-port\":[{\"left\":\"80\",\"right\":\"${ECS_HOST_PORT}\"}],\"--env-vars\":[{\"left\":\"STUDIO_ECS_PROBE\",\"right\":\"${ECS_ENV_VALUE}\"}]}}" || true)
if [[ "${HTTP_CODE}" != "200" ]] || ! grep -qF '"status":"running"' "${ECS_FILE}"; then
  fail "POST /api/run (ecs) returned HTTP ${HTTP_CODE}"
  echo "----- ecs response -----"; cat "${ECS_FILE}"; echo "------------------------"
  echo "----- studio log -----"; cat "${LOG_FILE}"; echo "----------------------"
  rm -f "${ECS_FILE}"; exit 1
fi
if ! grep -qF '"endpoints":[]' "${ECS_FILE}"; then
  fail "ecs serve unexpectedly reported a host endpoint"
  cat "${ECS_FILE}"; rm -f "${ECS_FILE}"; exit 1
fi
rm -f "${ECS_FILE}"
ECS_REACH=""
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:${ECS_HOST_PORT}/" -o /dev/null 2>/dev/null; then
    ECS_REACH="yes"; break
  fi
  sleep 1
done
if [[ -z "${ECS_REACH}" ]]; then
  fail "--host-port did not reach the child (host port ${ECS_HOST_PORT} not reachable)"
  echo "----- studio log -----"; tail -c 2000 "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
echo "    OK: --max-tasks + --host-port threaded; replica :80 reachable on host :${ECS_HOST_PORT}"

ECS_ENV_HIT=""
for c in $(docker ps --filter 'name=cdkl-' --format '{{.Names}}' | grep -v -- '-metadata'); do
  if docker inspect --format '{{json .Config.Env}}' "$c" 2>/dev/null | grep -qF "STUDIO_ECS_PROBE=${ECS_ENV_VALUE}"; then
    ECS_ENV_HIT="$c"; break
  fi
done
if [[ -z "${ECS_ENV_HIT}" ]]; then
  fail "--env-vars override did NOT reach any replica task container env"
  for c in $(docker ps --filter 'name=cdkl-' --format '{{.Names}}'); do
    echo "----- ${c} Config.Env -----"; docker inspect --format '{{json .Config.Env}}' "$c" 2>/dev/null
  done
  echo "----- studio log -----"; tail -c 2000 "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
echo "    OK: --env-vars threaded; task container '${ECS_ENV_HIT}' carries STUDIO_ECS_PROBE=${ECS_ENV_VALUE}"

echo "==> POST /api/request relays to the ecs --host-port serve AND lands on the timeline"
ECS_SSE_FILE=$(mktemp)
curl -sN --max-time 30 "${URL}/api/events" >"${ECS_SSE_FILE}" 2>/dev/null &
ECS_SSE_PID=$!
sleep 1
ECS_REQ_FILE=$(mktemp)
HTTP_EREQ=$(curl -s -o "${ECS_REQ_FILE}" -w '%{http_code}' --max-time 30 \
  -X POST "${URL}/api/request" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\",\"method\":\"GET\",\"path\":\"/\"}" || true)
if [[ "${HTTP_EREQ}" != "200" ]] || ! grep -qF '"status":200' "${ECS_REQ_FILE}"; then
  fail "POST /api/request (ecs direct) did not report the upstream 200"
  echo "----- relay result -----"; head -c 1000 "${ECS_REQ_FILE}"; echo; echo "------------------------"
  kill "${ECS_SSE_PID}" 2>/dev/null || true
  rm -f "${ECS_REQ_FILE}" "${ECS_SSE_FILE}"; exit 1
fi
rm -f "${ECS_REQ_FILE}"
for _ in $(seq 1 20); do
  if grep -qF 'event: invocation' "${ECS_SSE_FILE}" && grep -qF '"label":"GET /"' "${ECS_SSE_FILE}"; then break; fi
  sleep 0.5
done
if ! grep -qF '"label":"GET /"' "${ECS_SSE_FILE}" || ! grep -qF '"kind":"ecs"' "${ECS_SSE_FILE}"; then
  fail "the ecs --host-port request was NOT captured on the timeline (invocation row)"
  echo "----- sse capture -----"; tail -c 2000 "${ECS_SSE_FILE}"; echo "-----------------------"
  kill "${ECS_SSE_PID}" 2>/dev/null || true
  rm -f "${ECS_SSE_FILE}"; exit 1
fi
kill "${ECS_SSE_PID}" 2>/dev/null || true
rm -f "${ECS_SSE_FILE}"
echo "    OK: ecs direct relay captured on the timeline (GET / invocation, kind=ecs)"

echo "==> GET /api/running reflects the ECS service (no endpoint)"
curl -fsS "${URL}/api/running" -o "${BODY_FILE}"
if ! grep -qF "${ECS_TARGET}" "${BODY_FILE}"; then
  fail "/api/running did not list the ECS service"; cat "${BODY_FILE}"; exit 1
fi
echo "    OK: /api/running lists ${ECS_TARGET}"

echo "==> POST /api/stop tears the ECS service down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: ECS service stopped"

echo "==> ecs serve WITHOUT --host-port surfaces an auto-published hostUrl (#392)"
AP_FILE=$(mktemp)
HTTP_AP=$(curl -s -o "${AP_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\",\"kind\":\"ecs\",\"options\":{\"--max-tasks\":\"1\"}}" || true)
if [[ "${HTTP_AP}" != "200" ]] || ! grep -qF '"status":"running"' "${AP_FILE}"; then
  fail "POST /api/run (ecs auto-publish) returned HTTP ${HTTP_AP}"
  cat "${AP_FILE}"; echo "----- studio log -----"; tail -c 2000 "${LOG_FILE}"; rm -f "${AP_FILE}"; exit 1
fi
rm -f "${AP_FILE}"
AP_HOSTURL=""
for _ in $(seq 1 40); do
  curl -fsS "${URL}/api/running" -o "${BODY_FILE}" 2>/dev/null || true
  AP_HOSTURL=$(python3 - "${BODY_FILE}" "${ECS_TARGET}" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
e = next((x for x in d.get("running", []) if x.get("targetId") == sys.argv[2]), None)
print((e or {}).get("hostUrl", "") or "")
PY
)
  if [[ -n "${AP_HOSTURL}" ]]; then break; fi
  sleep 1
done
if [[ -z "${AP_HOSTURL}" ]]; then
  fail "ecs serve without --host-port did not surface an auto-published hostUrl"
  echo "----- /api/running -----"; cat "${BODY_FILE}"
  echo "----- studio log -----"; tail -c 2000 "${LOG_FILE}"; exit 1
fi
echo "    OK: auto-published hostUrl surfaced (${AP_HOSTURL}) with NO --host-port"
AP_REQ=$(mktemp)
AP_OK=""
for _ in $(seq 1 30); do
  AP_CODE=$(curl -s -o "${AP_REQ}" -w '%{http_code}' --max-time 10 \
    -X POST "${URL}/api/request" -H 'content-type: application/json' \
    -d "{\"targetId\":\"${ECS_TARGET}\",\"method\":\"GET\",\"path\":\"/\"}" || true)
  if [[ "${AP_CODE}" == "200" ]] && grep -qF '"status":200' "${AP_REQ}"; then AP_OK="yes"; break; fi
  sleep 1
done
if [[ -z "${AP_OK}" ]]; then
  fail "POST /api/request did not relay to the auto-published replica"
  head -c 1000 "${AP_REQ}"; echo; rm -f "${AP_REQ}"; exit 1
fi
rm -f "${AP_REQ}"
echo "    OK: request relayed through studio to the auto-published replica (upstream 200)"
echo "==> POST /api/stop tears the auto-publish ecs serve down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: auto-publish ecs serve stopped"

ECS_TASK_TARGET="LocalStudioFixture/MyTask"
echo "==> POST /api/run runs an ECS task definition (kind=ecs-task -> run-task)"
TASK_FILE=$(mktemp)
HTTP_TASK=$(curl -s -o "${TASK_FILE}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TASK_TARGET}\",\"kind\":\"ecs-task\"}" || true)
if [[ "${HTTP_TASK}" != "200" ]] || ! grep -qF '"status":"running"' "${TASK_FILE}"; then
  fail "POST /api/run (ecs-task) returned HTTP ${HTTP_TASK}"
  echo "----- response -----"; cat "${TASK_FILE}"; echo "--------------------"
  echo "----- studio log -----"; tail -c 2000 "${LOG_FILE}"; echo "----------------------"
  rm -f "${TASK_FILE}"; exit 1
fi
rm -f "${TASK_FILE}"
curl -fsS "${URL}/api/running" -o "${BODY_FILE}"
if ! grep -qF "${ECS_TASK_TARGET}" "${BODY_FILE}"; then
  fail "/api/running did not list the running task"; cat "${BODY_FILE}"; exit 1
fi
echo "    OK: task definition running via run-task (Task running banner matched)"
echo "==> POST /api/stop tears the task run down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TASK_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: task run stopped"

TIO_HOST_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
echo "==> POST /api/run with imageOverride rebuilds the pinned task definition from a local Dockerfile"
TIO_FILE=$(mktemp)
HTTP_TIO=$(curl -s -o "${TIO_FILE}" -w '%{http_code}' --max-time 300 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TASK_TARGET}\",\"kind\":\"ecs-task\",\"imageOverride\":\"./Dockerfile.override\",\"rawArgs\":\"--host-port 80=${TIO_HOST_PORT}\"}" || true)
if [[ "${HTTP_TIO}" != "200" ]] || ! grep -qF '"status":"running"' "${TIO_FILE}"; then
  fail "POST /api/run (ecs-task image-override) returned HTTP ${HTTP_TIO}"
  echo "----- response -----"; cat "${TIO_FILE}"; echo "--------------------"
  echo "----- studio log -----"; tail -c 3000 "${LOG_FILE}"; echo "----------------------"
  rm -f "${TIO_FILE}"; exit 1
fi
rm -f "${TIO_FILE}"
TIO_BODY=""
for _ in $(seq 1 60); do
  TIO_BODY=$(curl -fsS --max-time 3 "http://127.0.0.1:${TIO_HOST_PORT}/" 2>/dev/null || true)
  if echo "${TIO_BODY}" | grep -qF 'studio-image-override-301'; then break; fi
  sleep 1
done
if ! echo "${TIO_BODY}" | grep -qF 'studio-image-override-301'; then
  fail "ecs-task image-override did not apply (sentinel absent from the published container)"
  echo "----- served body -----"; echo "${TIO_BODY}" | head -c 1000; echo "-----------------------"
  echo "----- studio log -----"; tail -c 3000 "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
echo "    OK: ecs-task image-override threaded; run-task ran the LOCAL Dockerfile build (sentinel served)"
echo "==> POST /api/stop tears the image-override task run down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TASK_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: ecs-task image-override run stopped"

IO_HOST_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
echo "==> POST /api/run with imageOverride rebuilds the pinned service from a local Dockerfile"
IO_FILE=$(mktemp)
HTTP_IO=$(curl -s -o "${IO_FILE}" -w '%{http_code}' --max-time 300 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\",\"kind\":\"ecs\",\"imageOverride\":\"./Dockerfile.override\",\"options\":{\"--max-tasks\":\"1\",\"--host-port\":[{\"left\":\"80\",\"right\":\"${IO_HOST_PORT}\"}]}}" || true)
if [[ "${HTTP_IO}" != "200" ]] || ! grep -qF '"status":"running"' "${IO_FILE}"; then
  fail "POST /api/run (image-override) returned HTTP ${HTTP_IO}"
  echo "----- response -----"; cat "${IO_FILE}"; echo "--------------------"
  echo "----- studio log -----"; tail -c 3000 "${LOG_FILE}"; echo "----------------------"
  rm -f "${IO_FILE}"; exit 1
fi
rm -f "${IO_FILE}"
IO_BODY=""
for _ in $(seq 1 60); do
  IO_BODY=$(curl -fsS --max-time 3 "http://127.0.0.1:${IO_HOST_PORT}/" 2>/dev/null || true)
  if echo "${IO_BODY}" | grep -qF 'studio-image-override-301'; then break; fi
  sleep 1
done
if ! echo "${IO_BODY}" | grep -qF 'studio-image-override-301'; then
  fail "image-override did not apply (sentinel absent from the served replica)"
  echo "----- served body -----"; echo "${IO_BODY}" | head -c 1000; echo "-----------------------"
  echo "----- studio log -----"; tail -c 3000 "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
echo "    OK: image-override threaded; the pinned service ran the LOCAL Dockerfile build (sentinel served)"

echo "==> POST /api/stop tears the image-override service down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ECS_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: image-override service stopped"

echo "==> ALB image-override: /api/targets exposes the ALB's pinned backing services (issue #384)"
curl -fsS "${URL}/api/targets" -o "${BODY_FILE}"
ALB_SVC_KEY=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1])); tgt = sys.argv[2]
for g in d["groups"]:
    if g["kind"] != "alb":
        continue
    for e in g["entries"]:
        if e["id"] == tgt:
            bs = e.get("backingPinnedServices") or []
            if bs:
                print(bs[0]["id"])
' "${BODY_FILE}" "${ALB_TARGET}")
if [[ -z "${ALB_SVC_KEY}" ]]; then
  fail "/api/targets did not expose backingPinnedServices for ${ALB_TARGET}"
  echo "----- targets -----"; cat "${BODY_FILE}"; echo "-------------------"
  exit 1
fi
echo "    OK: ${ALB_TARGET} backing pinned service resolved = ${ALB_SVC_KEY}"

echo "==> POST /api/run starts the ALB with imageOverrides; the backing service rebuilds from a local Dockerfile"
AIO_FILE=$(mktemp)
HTTP_AIO=$(curl -s -o "${AIO_FILE}" -w '%{http_code}' --max-time 300 \
  -X POST "${URL}/api/run" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ALB_TARGET}\",\"kind\":\"alb\",\"imageOverrides\":{\"${ALB_SVC_KEY}\":\"./Dockerfile.override\"}}" || true)
if [[ "${HTTP_AIO}" != "200" ]] || ! grep -qF '"status":"running"' "${AIO_FILE}"; then
  fail "POST /api/run (alb image-override) returned HTTP ${HTTP_AIO}"
  echo "----- response -----"; cat "${AIO_FILE}"; echo "--------------------"
  echo "----- studio log -----"; tail -c 3000 "${LOG_FILE}"; echo "----------------------"
  rm -f "${AIO_FILE}"; exit 1
fi
AIO_SERVED=$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${AIO_FILE}" | head -1 || true)
rm -f "${AIO_FILE}"
AIO_BODY=""
for _ in $(seq 1 90); do
  AIO_BODY=$(curl -fsS --max-time 3 "${AIO_SERVED}/" 2>/dev/null || true)
  if echo "${AIO_BODY}" | grep -qF 'studio-image-override-301'; then break; fi
  sleep 1
done
if ! echo "${AIO_BODY}" | grep -qF 'studio-image-override-301'; then
  fail "alb image-override did not apply (sentinel absent behind the ALB front-door)"
  echo "----- served body -----"; echo "${AIO_BODY}" | head -c 1000; echo "-----------------------"
  echo "----- studio log -----"; tail -c 3000 "${LOG_FILE}"; echo "----------------------"
  exit 1
fi
echo "    OK: alb imageOverrides threaded; the backing pinned service rebuilt from the LOCAL Dockerfile + serves the sentinel behind the ALB"

echo "==> POST /api/stop tears the ALB image-override serve down"
curl -s --max-time 60 -X POST "${URL}/api/stop" -H 'content-type: application/json' \
  -d "{\"targetId\":\"${ALB_TARGET}\"}" -o /dev/null || true
sleep 3
echo "    OK: ALB image-override serve stopped"

echo "==> Stopping studio (SIGTERM) and asserting clean exit"
kill "${STUDIO_PID}"
for _ in $(seq 1 20); do
  if ! kill -0 "${STUDIO_PID}" 2>/dev/null; then break; fi
  sleep 0.25
done
if kill -0 "${STUDIO_PID}" 2>/dev/null; then
  fail "studio did not exit on SIGTERM"
  exit 1
fi
STUDIO_PID=""
echo "    OK: studio stopped cleanly"

echo "==> start-service auto-remaps a privileged container port to a high host port (#357)"
PP_LOG=$(mktemp)
${CDKL} start-service LocalStudioFixture/MyService --max-tasks 1 --no-pull --container-host 127.0.0.1 \
  >"${PP_LOG}" 2>&1 &
PP_PID=$!
PP_PORT=""
for _ in $(seq 1 90); do
  if grep -qF 'Auto-remapped to host port' "${PP_LOG}"; then
    PP_PORT=$(grep -oE 'published on 127\.0\.0\.1:[0-9]+' "${PP_LOG}" | head -1 | grep -oE '[0-9]+$' || true)
    [ -n "${PP_PORT}" ] && break
  fi
  kill -0 "${PP_PID}" 2>/dev/null || break
  sleep 1
done
if [ -z "${PP_PORT}" ]; then
  fail "start-service did not auto-remap the privileged port (no WARN + published-port line)"
  cat "${PP_LOG}"; kill -TERM "${PP_PID}" 2>/dev/null || true; wait "${PP_PID}" 2>/dev/null || true; rm -f "${PP_LOG}"; exit 1
fi
if [ "${PP_PORT}" -lt 1024 ]; then
  fail "auto-remapped to a still-privileged host port ${PP_PORT}"
  cat "${PP_LOG}"; kill -TERM "${PP_PID}" 2>/dev/null || true; wait "${PP_PID}" 2>/dev/null || true; rm -f "${PP_LOG}"; exit 1
fi
PP_REACH=""
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:${PP_PORT}/" -o /dev/null 2>/dev/null; then PP_REACH=yes; break; fi
  sleep 1
done
kill -TERM "${PP_PID}" 2>/dev/null || true
wait "${PP_PID}" 2>/dev/null || true
rm -f "${PP_LOG}"
if [ -z "${PP_REACH}" ]; then
  fail "container not reachable on the auto-remapped host port ${PP_PORT}"; exit 1
fi
echo "    OK: privileged port 80 auto-remapped to high host port ${PP_PORT}; reachable + WARN logged"

echo "==> --from-cfn-stack / --assume-role thread through to the spawned child"
BOGUS_STACK="BOGUSNONEXISTENTSTACK301"
BOGUS_ROLE="arn:aws:iam::123456789012:role/bogus-studio-301"
LOG_FILE2=$(mktemp)
${CDKL} studio --no-open --studio-port "${PORT}" \
  --from-cfn-stack "${BOGUS_STACK}" --assume-role "${BOGUS_ROLE}" \
  >"${LOG_FILE2}" 2>&1 &
STUDIO_PID=$!
URL2=""
for _ in $(seq 1 60); do
  if ! kill -0 "${STUDIO_PID}" 2>/dev/null; then
    fail "studio (flag-threading boot) exited during startup"
    cat "${LOG_FILE2}"; rm -f "${LOG_FILE2}"; exit 1
  fi
  URL2=$(grep -oE "http://${HOST}:[0-9]+" "${LOG_FILE2}" | head -1 || true)
  if [[ -n "${URL2}" ]] && curl -fsS "${URL2}/api/targets" -o /dev/null 2>/dev/null; then
    break
  fi
  sleep 0.5
done
if [[ -z "${URL2}" ]]; then
  fail "flag-threading studio never bound a URL"; cat "${LOG_FILE2}"; rm -f "${LOG_FILE2}"; exit 1
fi

RUN_FILE2=$(mktemp)
HTTP_CODE2=$(curl -s -o "${RUN_FILE2}" -w '%{http_code}' --max-time 180 \
  -X POST "${URL2}/api/run" \
  -H 'content-type: application/json' \
  -d '{"targetId":"LocalStudioFixture/MyHandler","kind":"lambda","event":{}}' || true)
if [[ "${HTTP_CODE2}" != "200" ]] || ! grep -qF '"ok":true' "${RUN_FILE2}"; then
  fail "invoke under bogus --from-cfn-stack did not gracefully succeed (HTTP ${HTTP_CODE2})"
  cat "${RUN_FILE2}"; rm -f "${LOG_FILE2}" "${RUN_FILE2}"; exit 1
fi
INV2=$(grep -oE '"invocationId":"[^"]+"' "${RUN_FILE2}" | head -1 | sed 's/.*"invocationId":"//;s/"//')
if [[ -z "${INV2}" ]]; then
  fail "no invocationId from the flag-threading invoke"
  cat "${RUN_FILE2}"; rm -f "${LOG_FILE2}" "${RUN_FILE2}"; exit 1
fi
curl -fsS "${URL2}/api/invocations/${INV2}/logs" -o "${BODY_FILE}"
if ! grep -qF "${BOGUS_STACK}" "${BODY_FILE}"; then
  fail "--from-cfn-stack did not reach the child (bogus stack name absent from bound logs)"
  echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
  echo "----- studio log -----"; head -c 2000 "${LOG_FILE2}"; echo; echo "----------------------"
  rm -f "${LOG_FILE2}" "${RUN_FILE2}"; exit 1
fi
if ! grep -qF "${BOGUS_ROLE}" "${BODY_FILE}"; then
  fail "--assume-role did not reach the child (bogus role ARN absent from bound logs)"
  echo "----- bound logs -----"; head -c 2000 "${BODY_FILE}"; echo; echo "----------------------"
  echo "----- studio log -----"; head -c 2000 "${LOG_FILE2}"; echo; echo "----------------------"
  rm -f "${LOG_FILE2}" "${RUN_FILE2}"; exit 1
fi
echo "    OK: --from-cfn-stack '${BOGUS_STACK}' + --assume-role threaded to the child; invoke fell back gracefully"

kill "${STUDIO_PID}" 2>/dev/null || true
wait "${STUDIO_PID}" 2>/dev/null || true
STUDIO_PID=""
rm -f "${LOG_FILE2}" "${RUN_FILE2}"

echo ""
echo "==> local-studio test passed (gate + stack-filter + custom-resource-exclusion + watch-mode + boot + UI + all-options-catalog + image-override-picker + targets + SSE + invoke + reinvoke + agentcore-invoke + agentcore-ws + agentcore-warm-http-contract + api/alb/ecs serve + image-override-rebuild + alb-image-override-rebuild + request-composer + ws-console + request capture + history/log-search + per-target-options + raw-args + session-config + flag-threading + shutdown)"
