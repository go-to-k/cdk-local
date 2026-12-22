#!/usr/bin/env bash
set -u

LIB_DIR=$(cd "$(dirname "$0")" && pwd)
INTEG_DIR=$(cd "${LIB_DIR}/.." && pwd)
LIB="${LIB_DIR}/stack-name.sh"
TS="${LIB_DIR}/stack-name.ts"
pass=0
fail=0

check() { # check <name> <ok:0|1> [detail]
  if [ "$2" -eq 0 ]; then
    pass=$((pass + 1))
    printf 'ok   %s\n' "$1"
  else
    fail=$((fail + 1))
    printf 'FAIL %s%s\n' "$1" "${3:+ -- $3}"
  fi
}

eq() { # eq <name> <expected> <actual>
  if [ "$2" = "$3" ]; then check "$1" 0; else check "$1" 1 "expected '$2', got '$3'"; fi
}

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

# Allow flags before `deploy`; `cdk` must match as a word, or `cdkl` in header comments matches
# too.
DEPLOY_RE='(^|[^[:alnum:]_])(cdk[^;&|]*[[:space:]]deploy|aws[[:space:]]+cloudformation[[:space:]]+(deploy|create-stack))([[:space:]]|$)'
# This floor may only be raised: a drop means the predicate stopped matching.
DEPLOYING_FLOOR=12

deploying=$(grep -lE "${DEPLOY_RE}" "${INTEG_DIR}"/*/verify.sh)
deploying_count=$(printf '%s\n' "${deploying}" | grep -c '.')

if [ "${deploying_count}" -ge "${DEPLOYING_FLOOR}" ]; then
  check "the deploying-fixture population is intact (${deploying_count} >= ${DEPLOYING_FLOOR})" 0
else
  check "the deploying-fixture population is intact" 1 \
    "matched ${deploying_count} verify.sh, expected >= ${DEPLOYING_FLOOR}; the detection predicate has gone stale and most of this suite is no longer generated"
fi

while IFS= read -r f; do
  [ -n "$f" ] || continue
  dir=$(dirname "$f")
  name=$(basename "${dir}")

  if grep -q '_lib/stack-name.sh' "$f"; then
    check "${name}: verify.sh sources the shared library" 0
  else
    check "${name}: verify.sh sources the shared library" 1 "no source line"
  fi

  sh_bases=$(grep -oE "integ_stack_name [\"']?[A-Za-z][A-Za-z0-9-]*" "$f" \
    | sed -E "s/^integ_stack_name [\"']?//" | sort -u)
  ts_bases=$(grep -ohE "integStackName\('[A-Za-z][A-Za-z0-9-]*'\)" "${dir}"/bin/*.ts \
    | sed -E "s/integStackName\('([^']*)'\)/\1/" | sort -u)
  if [ -z "${sh_bases}" ]; then
    check "${name}: verify.sh builds its stack name via integ_stack_name" 1 "none found"
  elif [ "${sh_bases}" = "${ts_bases}" ]; then
    check "${name}: verify.sh and bin/app.ts agree on the base name(s)" 0
  else
    check "${name}: verify.sh and bin/app.ts agree on the base name(s)" 1 \
      "sh=[$(echo "${sh_bases}" | tr '\n' ' ')] ts=[$(echo "${ts_bases}" | tr '\n' ' ')]"
  fi

  sh_scoped=$(grep -oE "integ_scoped_name [\"']?[/A-Za-z][A-Za-z0-9/_.-]*" "$f" \
    | sed -E "s/^integ_scoped_name [\"']?//" | sort -u)
  ts_scoped=$(cat "${dir}"/bin/*.ts "${dir}"/lib/*.ts 2>/dev/null \
    | grep -oE "integScopedName\('[^']*'\)" \
    | sed -E "s/integScopedName\('([^']*)'\)/\1/" | sort -u)
  if [ -z "${sh_scoped}" ]; then
    check "${name}: verify.sh names no scoped name (app-side only)" 0
  else
    scoped_missing=""
    while IFS= read -r b; do
      [ -n "$b" ] || continue
      printf '%s\n' "${ts_scoped}" | grep -Fxq -- "$b" || scoped_missing="${scoped_missing} ${b}"
    done <<<"${sh_scoped}"
    if [ -z "${scoped_missing}" ]; then
      check "${name}: verify.sh and bin|lib/*.ts agree on the scoped name(s)" 0
    else
      check "${name}: verify.sh and bin|lib/*.ts agree on the scoped name(s)" 1 \
        "in verify.sh but not in the app:${scoped_missing}; app has [$(echo "${ts_scoped}" | tr '\n' ' ')]"
    fi
  fi

  bare=$(grep -rnE "'/?cdkl-[A-Za-z0-9/_.-]*'" "${dir}"/bin "${dir}"/lib 2>/dev/null \
    | grep -v 'integScopedName(' || true)
  if [ -z "${bare}" ]; then
    check "${name}: no bare account-global 'cdkl-*' literal in the app" 0
  else
    check "${name}: no bare account-global 'cdkl-*' literal in the app" 1 \
      "$(echo "${bare}" | tr '\n' ' ')"
  fi
done <<<"${deploying}"

# shellcheck source=./stack-name.sh
source "${LIB}"

case "${INTEG_STACK_SUFFIX}" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
    check "suffix is 8 lowercase hex characters" 0 ;;
  *)
    check "suffix is 8 lowercase hex characters" 1 "got '${INTEG_STACK_SUFFIX}'" ;;
esac

eq "integ_stack_name is stable within a process" \
   "$(integ_stack_name Base)" "$(integ_stack_name Base)"

a=$(env -u INTEG_STACK_SUFFIX bash -c "source '${LIB}'; printf '%s' \"\${INTEG_STACK_SUFFIX}\"")
b=$(env -u INTEG_STACK_SUFFIX bash -c "source '${LIB}'; printf '%s' \"\${INTEG_STACK_SUFFIX}\"")
eq "suffix is stable across processes in one worktree" "$a" "$b"

declare -a suffixes=()
for lane in lane-one lane-two lane-three; do
  root="${TMP}/${lane}"
  mkdir -p "${root}/tests/integration/_lib"
  cp "${LIB}" "${root}/tests/integration/_lib/stack-name.sh"
  git -C "${root}" init -q 2>/dev/null || true
  s=$(env -u INTEG_STACK_SUFFIX bash -c \
      "source '${root}/tests/integration/_lib/stack-name.sh'; printf '%s' \"\${INTEG_STACK_SUFFIX}\"")
  suffixes+=("$s")
  s2=$(env -u INTEG_STACK_SUFFIX bash -c \
      "source '${root}/tests/integration/_lib/stack-name.sh'; printf '%s' \"\${INTEG_STACK_SUFFIX}\"")
  eq "${lane}: suffix is stable across repeated derivations" "$s" "$s2"
done
uniq_count=$(printf '%s\n' "${suffixes[@]}" "${INTEG_STACK_SUFFIX}" | sort -u | wc -l | tr -d ' ')
eq "four distinct trees produce four distinct suffixes" "4" "${uniq_count}"

forced=$(INTEG_STACK_SUFFIX=deadbeef bash -c "source '${LIB}'; integ_stack_name Base")
eq "a pre-set INTEG_STACK_SUFFIX is honored" "Base-deadbeef" "${forced}"
forced_scoped=$(INTEG_STACK_SUFFIX=deadbeef bash -c "source '${LIB}'; integ_scoped_name /cdkl-integ/p")
eq "a pre-set INTEG_STACK_SUFFIX is honored by integ_scoped_name" "/cdkl-integ/p-deadbeef" "${forced_scoped}"

exported=$(bash -c "source '${LIB}'; compgen -e | grep -c '^CDK' || true")
eq "the library exports no CDK-prefixed variable" "0" "${exported}"

clean=$(env -i PATH="$PATH" HOME="$HOME" bash -c "source '${LIB}'; integ_stack_name Base")
if [[ "${clean}" =~ ^Base-[0-9a-f]{8}$ ]]; then
  check "a CDK-free environment still derives an 8-hex suffix" 0
else
  check "a CDK-free environment still derives an 8-hex suffix" 1 "expected 'Base-<8hex>', got '${clean}'"
fi

stub_path() { # stub_path <dir> <tool>...
  local dir="$1" t p
  shift
  mkdir -p "${dir}"
  for t in "$@"; do
    p=$(command -v "$t" 2>/dev/null) && ln -s "$p" "${dir}/$t" 2>/dev/null
  done
}
# `env` and `bash` are re-run via the stubbed PATH; `shasum` / `sha256sum` are deliberately left
# out.
STUB_BASE_TOOLS="bash env cut awk dirname basename git sed grep"
# shellcheck disable=SC2086  # the tool list must word-split
stub_path "${TMP}/bin-cksum" ${STUB_BASE_TOOLS} cksum
# shellcheck disable=SC2086
stub_path "${TMP}/bin-nohash" ${STUB_BASE_TOOLS}

cksum_out=$(env -u INTEG_STACK_SUFFIX PATH="${TMP}/bin-cksum" \
  bash -c "source '${LIB}'; integ_stack_name Base" 2>/dev/null)
if [[ "${cksum_out}" =~ ^Base-[0-9a-f]{8}$ ]]; then
  check "the cksum fallback still yields a non-empty 8-hex suffix" 0
else
  check "the cksum fallback still yields a non-empty 8-hex suffix" 1 \
    "expected 'Base-<8hex>', got '${cksum_out}'"
fi

env -u INTEG_STACK_SUFFIX PATH="${TMP}/bin-nohash" \
  bash -c "source '${LIB}'" >/dev/null 2>&1
nohash_rc=$?
if [ "${nohash_rc}" -ne 0 ]; then
  check "with no hasher on PATH, sourcing the library FAILS" 0
else
  check "with no hasher on PATH, sourcing the library FAILS" 1 "source returned 0"
fi

nohash_out=$(env -u INTEG_STACK_SUFFIX PATH="${TMP}/bin-nohash" \
  bash -c "source '${LIB}'; integ_stack_name Base" 2>/dev/null)
if [ -z "${nohash_out}" ]; then
  check "with no hasher on PATH, no un-suffixed name is produced" 0
else
  check "with no hasher on PATH, no un-suffixed name is produced" 1 \
    "expected nothing, got '${nohash_out}' (an empty suffix is the shared-name defect)"
fi

NODE_TS_OPTS=""
ts_supported=0
if node --input-type=module -e "await import('file://${TS}');" >/dev/null 2>&1; then
  ts_supported=1
elif node --experimental-strip-types --input-type=module -e "await import('file://${TS}');" >/dev/null 2>&1; then
  ts_supported=1
  NODE_TS_OPTS="--experimental-strip-types"
fi

ts_eval() { # ts_eval <suffix|-> <js-expression over the module `m`>
  # shellcheck disable=SC2086  # NODE_TS_OPTS is "" or exactly one flag
  if [ "$1" = "-" ]; then
    env -u INTEG_STACK_SUFFIX node ${NODE_TS_OPTS} --input-type=module -e \
      "const m = await import('file://${TS}'); process.stdout.write(String($2));"
  else
    env "INTEG_STACK_SUFFIX=$1" node ${NODE_TS_OPTS} --input-type=module -e \
      "const m = await import('file://${TS}'); process.stdout.write(String($2));"
  fi
}

if [ "${ts_supported}" -eq 0 ]; then
  # Fail rather than skip: the pinned Node 24 strips types natively.
  for c in \
    "integStackName appends a pre-set suffix" \
    "integScopedName appends a pre-set suffix" \
    "integStackName falls back to the bare base" \
    "integScopedName falls back to the bare base" \
    "the TS and shell halves build the same name"; do
    check "${c}" 1 "node cannot run ${TS}: needs Node >= 22.6 (type stripping); .node-version pins 24"
  done
else
  eq "integStackName appends a pre-set suffix" \
     "B-deadbeef" "$(ts_eval deadbeef "m.integStackName('B')")"
  eq "integScopedName appends a pre-set suffix" \
     "/cdkl-integ/p-deadbeef" "$(ts_eval deadbeef "m.integScopedName('/cdkl-integ/p')")"
  eq "integStackName falls back to the bare base" \
     "B" "$(ts_eval - "m.integStackName('B')")"
  eq "integScopedName falls back to the bare base" \
     "/cdkl-integ/p" "$(ts_eval - "m.integScopedName('/cdkl-integ/p')")"
  eq "the TS and shell halves build the same name" \
     "$(INTEG_STACK_SUFFIX=deadbeef bash -c "source '${LIB}'; integ_stack_name Base")" \
     "$(ts_eval deadbeef "m.integStackName('Base')")"
fi

all_bases=$(grep -ohE "integ_stack_name [\"']?[A-Za-z][A-Za-z0-9-]*" "${INTEG_DIR}"/*/verify.sh \
  | sed -E "s/^integ_stack_name [\"']?//" | sort -u)
if [ -n "${all_bases}" ]; then
  check "the CFN-legality check has base names to check" 0
else
  check "the CFN-legality check has base names to check" 1 \
    "no integ_stack_name call sites found under ${INTEG_DIR}/*/verify.sh"
fi
bad=""
longest=0
while IFS= read -r base; do
  [ -n "${base}" ] || continue
  full="$(integ_stack_name "${base}")"
  [ "${#full}" -gt "${longest}" ] && longest=${#full}
  [[ "${full}" =~ ^[A-Za-z][A-Za-z0-9-]*$ ]] || bad="${bad} ${full}(charset)"
  [ "${#full}" -le 128 ] || bad="${bad} ${full}(len=${#full})"
done <<<"${all_bases}"
if [ -n "${all_bases}" ] && [ -z "${bad}" ]; then
  check "every suffixed stack name is CFN-legal and <= 128 chars (longest=${longest})" 0
elif [ -z "${all_bases}" ]; then
  check "every suffixed stack name is CFN-legal and <= 128 chars" 1 "nothing to check"
else
  check "every suffixed stack name is CFN-legal and <= 128 chars" 1 "${bad}"
fi


printf '\npass: %d  fail: %d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
