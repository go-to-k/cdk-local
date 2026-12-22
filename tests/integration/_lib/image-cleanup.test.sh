#!/usr/bin/env bash

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
LIB="${ROOT}/tests/integration/_lib/image-cleanup.sh"
pass=0
fail=0

ok()   { pass=$((pass+1)); echo "ok   $1"; }
bad()  { fail=$((fail+1)); echo "FAIL $1"; }
check(){ # check <desc> <actual> <expected>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 -- got [$2] want [$3]"; fi
}

[ -f "${LIB}" ] || { echo "FAIL library not found at ${LIB}"; exit 1; }

# The stub's output is deliberately unsorted so a missing `sort` before `comm` shows up.
STUB_DIR="$(mktemp -d)"
trap 'rm -rf "${STUB_DIR}"' EXIT
cat > "${STUB_DIR}/docker" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  images)
    glob=""
    for a in "$@"; do
      case "$a" in reference=*) glob="${a#reference=}" ;; esac
    done
    # A chosen filter can FAIL. Without this the stub always exits 0, so a
    # per-filter `docker images` failure is unreachable and the swallowed-status
    # fail-open (a `for ... done | sort` pipeline reports only its LAST
    # iteration) cannot be fenced at all.
    if [ -n "${STUB_FAIL_FILTER:-}" ] && [ "${glob}" = "${STUB_FAIL_FILTER}" ]; then
      echo "stub: simulated docker failure for ${glob}" >&2
      exit 1
    fi
    while IFS=' ' read -r g t; do
      [ -n "${g:-}" ] || continue
      [ "$g" = "$glob" ] || continue
      printf '%s\n' "$t"
    done < "${STUB_IMAGES_FILE}"
    ;;
  image)
    shift
    if [ "${1:-}" = "rm" ]; then
      shift
      for t in "$@"; do printf '%s\n' "$t" >> "${STUB_RM_LOG}"; done
    fi
    ;;
esac
exit 0
STUB
chmod +x "${STUB_DIR}/docker"
PATH="${STUB_DIR}:${PATH}"
export PATH
STUB_IMAGES_FILE="${STUB_DIR}/images.txt"
STUB_RM_LOG="${STUB_DIR}/rm.log"
STUB_FAIL_FILTER=""
export STUB_IMAGES_FILE STUB_RM_LOG STUB_FAIL_FILTER

set_images() { printf '%s\n' "$@" > "${STUB_IMAGES_FILE}"; }
removed()    { [ -f "${STUB_RM_LOG}" ] && sort "${STUB_RM_LOG}" | tr '\n' ' ' | sed 's/ $//' || true; }
reset_rm()   { : > "${STUB_RM_LOG}"; }

# shellcheck source=/dev/null
. "${LIB}"

echo "== 1. a snapshot that cannot be written never arms the cleanup"
set_images 'cdkl-x-* cdkl-x-peer1:local' 'cdkl-x-* cdkl-x-peer2:local'
old_delta="$(
  OLD_BEFORE="$(mktemp)"                 # path published FIRST
  false > "${OLD_BEFORE}" || true        # ...and the write then fails
  docker images --filter 'reference=cdkl-x-*' --format '{{.Repository}}:{{.Tag}}' \
    | sort | comm -13 "${OLD_BEFORE}" - | tr '\n' ' ' | sed 's/ $//'
)"
check "old shape would delete every peer tag" \
  "${old_delta}" "cdkl-x-peer1:local cdkl-x-peer2:local"

INTEG_IMAGES_BEFORE=""
reset_rm
(
  integ_image_snapshot() { return 1; }
  integ_image_cleanup_init 'cdkl-x-*'
  rc=$?
  printf '%s|%s\n' "${rc}" "${INTEG_IMAGES_BEFORE}" > "${STUB_DIR}/initres"
)
initres="$(cat "${STUB_DIR}/initres")"
check "new shape: init reports failure and arms nothing" "${initres}" "1|"

INTEG_IMAGES_BEFORE=""
reset_rm
integ_image_cleanup_run
check "new shape: unarmed cleanup removes nothing" "$(removed)" ""

echo "== 2. only tags that appeared after the baseline are removed"
INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-x-* cdkl-x-peer1:local' 'cdkl-x-* cdkl-x-peer2:local'
integ_image_cleanup_init 'cdkl-x-*'
check "init armed a baseline" "$([ -n "${INTEG_IMAGES_BEFORE}" ] && echo yes || echo no)" "yes"
set_images 'cdkl-x-* cdkl-x-peer1:local' 'cdkl-x-* cdkl-x-peer2:local' 'cdkl-x-* cdkl-x-mine:local'
integ_image_cleanup_run
check "removes only this run's tag" "$(removed)" "cdkl-x-mine:local"

echo "== 3. a second firing is a silent no-op"
reset_rm
integ_image_cleanup_run
rc=$?
check "second firing removes nothing" "$(removed)" ""
check "second firing exits 0" "${rc}" "0"

echo "== 4. every registered filter is snapshotted"
INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-a-* cdkl-a-old:latest' 'cdkl-b-* cdkl-b-old:latest'
integ_image_cleanup_init 'cdkl-a-*' 'cdkl-b-*'
set_images 'cdkl-a-* cdkl-a-old:latest' 'cdkl-a-* cdkl-a-new:latest' \
           'cdkl-b-* cdkl-b-old:latest' 'cdkl-b-* cdkl-b-new:latest'
integ_image_cleanup_run
check "both namespaces are cleaned" "$(removed)" "cdkl-a-new:latest cdkl-b-new:latest"

INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-a-* cdkl-a-old:latest' 'cdkl-b-* cdkl-b-old:latest'
integ_image_cleanup_init 'cdkl-a-*'
set_images 'cdkl-a-* cdkl-a-old:latest' 'cdkl-a-* cdkl-a-new:latest' \
           'cdkl-b-* cdkl-b-old:latest' 'cdkl-b-* cdkl-b-new:latest'
integ_image_cleanup_run
check "a one-filter arm leaves the other namespace alone" "$(removed)" "cdkl-a-new:latest"

echo "== 4b. the snapshot is SORTED, which comm requires"
# Keep this reverse-ordered: `comm` needs sorted input, and ordered data would hide a missing
# `sort`.
INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-s-* cdkl-s-zzz:latest' 'cdkl-s-* cdkl-s-mmm:latest' 'cdkl-s-* cdkl-s-aaa:latest'
integ_image_cleanup_init 'cdkl-s-*'
set_images 'cdkl-s-* cdkl-s-zzz:latest' 'cdkl-s-* cdkl-s-mmm:latest' \
           'cdkl-s-* cdkl-s-nnn:latest' 'cdkl-s-* cdkl-s-aaa:latest'
integ_image_cleanup_run
check "unordered daemon output still yields exactly the new tag" \
  "$(removed)" "cdkl-s-nnn:latest"

echo "== 4c. a cwd file matching a filter glob must not replace it"
INTEG_IMAGES_BEFORE=""
reset_rm
glob_cwd="$(mktemp -d)"
touch "${glob_cwd}/cdkl-g-decoy"
set_images 'cdkl-g-* cdkl-g-old:latest'
cd "${glob_cwd}" || exit 1
integ_image_cleanup_init 'cdkl-g-*'
set_images 'cdkl-g-* cdkl-g-old:latest' 'cdkl-g-* cdkl-g-mine:latest'
integ_image_cleanup_run
cd "${ROOT}" || exit 1
check "a decoy file in cwd does not narrow the snapshot" "$(removed)" "cdkl-g-mine:latest"
rm -rf "${glob_cwd}"

echo "== 4d. a tag REMOVED during the run is not resurrected into the delta"
INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-d-* cdkl-d-old:latest' 'cdkl-d-* cdkl-d-vanishes:latest'
integ_image_cleanup_init 'cdkl-d-*'
set_images 'cdkl-d-* cdkl-d-old:latest' 'cdkl-d-* cdkl-d-mine:latest'
integ_image_cleanup_run
check "a vanished baseline tag stays out of the delta" "$(removed)" "cdkl-d-mine:latest"

echo "== 4e. an armed-but-missing baseline file is a no-op, not a crash"
INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-e-* cdkl-e-old:latest'
integ_image_cleanup_init 'cdkl-e-*'
rm -f "${INTEG_IMAGES_BEFORE}"          # the baseline file disappears
set_images 'cdkl-e-* cdkl-e-old:latest' 'cdkl-e-* cdkl-e-new:latest'
# Assert on stderr: without the file guard, exit status and removals look identical.
err4e="$(integ_image_cleanup_run 2>&1 >/dev/null)"; rc=$?
check "a missing baseline file removes nothing" "$(removed)" ""
check "a missing baseline file still exits 0" "${rc}" "0"
check "a missing baseline file produces no error output" "${err4e}" ""

echo "== 4f. a failure on a NON-LAST filter fails the whole snapshot"
INTEG_IMAGES_BEFORE=""
reset_rm
set_images 'cdkl-p-* cdkl-p-peer:latest' 'cdkl-q-* cdkl-q-peer:latest'
STUB_FAIL_FILTER='cdkl-p-*'
integ_image_cleanup_init 'cdkl-p-*' 'cdkl-q-*'
rc=$?
STUB_FAIL_FILTER=''
check "init fails when the FIRST of two filters fails" "${rc}" "1"
check "init arms nothing when a filter failed" "${INTEG_IMAGES_BEFORE}" ""
integ_image_cleanup_run
check "nothing is deleted after a failed multi-filter snapshot" "$(removed)" ""

echo "== 5. init refuses with no filters"
INTEG_IMAGES_BEFORE=""
err="$(integ_image_cleanup_init 2>&1 >/dev/null)"; rc=$?
check "no-filter init exits non-zero" "$([ "${rc}" -ne 0 ] && echo yes || echo no)" "yes"
check "no-filter init explains itself" \
  "$(printf '%s' "${err}" | grep -c 'reference glob is required')" "1"
check "no-filter init arms nothing" "${INTEG_IMAGES_BEFORE}" ""

echo "== 6. every image-building fixture wires BOTH halves"
builders=""
for v in "${ROOT}"/tests/integration/*/verify.sh; do
  grep -q '_lib/image-cleanup.sh' "$v" || continue
  builders="${builders} $(basename "$(dirname "$v")")"
done
n=0
for b in ${builders}; do n=$((n+1)); done
check "population floor: at least 8 fixtures source the library" \
  "$([ "${n}" -ge 8 ] && echo yes || echo no)" "yes"
for b in ${builders}; do
  v="${ROOT}/tests/integration/${b}/verify.sh"
  check "${b}: calls integ_image_cleanup_init" \
    "$(grep -c 'integ_image_cleanup_init' "$v")" "1"
  check "${b}: calls integ_image_cleanup_run" \
    "$([ "$(grep -c 'integ_image_cleanup_run' "$v")" -ge 1 ] && echo yes || echo no)" "yes"
  src_ln="$(grep -n 'source .*_lib/image-cleanup.sh' "$v" | head -1 | cut -d: -f1)"
  cd_ln="$(grep -n '^cd "\$(dirname' "$v" | head -1 | cut -d: -f1)"
  check "${b}: sources the library before the cd" \
    "$([ -n "${cd_ln}" ] && [ "${src_ln}" -lt "${cd_ln}" ] && echo yes || echo no)" "yes"

  init_ln="$(grep -n 'integ_image_cleanup_init' "$v" | head -1 | cut -d: -f1)"
  dv_ln="$(grep -n 'docker version' "$v" | head -1 | cut -d: -f1)"
  check "${b}: init runs after the docker daemon probe" \
    "$([ -n "${dv_ln}" ] && [ "${init_ln}" -gt "${dv_ln}" ] && echo yes || echo no)" "yes"
done

echo "== 7. local-invoke-agentcore composes into its trap chain, never adds one"
AC="${ROOT}/tests/integration/local-invoke-agentcore/verify.sh"
traps="$(grep -c '^trap ' "$AC")"
composed="$(grep -c "; integ_image_cleanup_run' EXIT" "$AC")"
check "every EXIT trap carries the cleanup" "${composed}" "${traps}"
check "the chain still has its 8 progressive handlers" "${traps}" "8"
# Count `${VAR}` references: matching the call alone stays green when temp files are dropped from
# the trap.
last_trap="$(grep '^trap ' "$AC" | tail -1)"
first_trap="$(grep '^trap ' "$AC" | head -1)"
nlast="$(printf '%s' "${last_trap}" | grep -o '\${[A-Z0-9_]*}' | sort -u | wc -l | tr -d ' ')"
nfirst="$(printf '%s' "${first_trap}" | grep -o '\${[A-Z0-9_]*}' | sort -u | wc -l | tr -d ' ')"
check "the final trap lists the full accumulated temp-file set (8)" "${nlast}" "8"
check "the chain GREW: the first handler lists fewer files than the last" \
  "$([ "${nfirst}" -lt "${nlast}" ] && echo yes || echo no)" "yes"

echo
echo "pass: ${pass}  fail: ${fail}"
[ "${fail}" -eq 0 ]
