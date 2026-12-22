#!/usr/bin/env bash
# Detects and prints a plan, NEVER deletes: a match may be a live run's, and delete order matters.
# Keep Bash 3.2 clean.

set -euo pipefail

EX_OK=0
EX_USAGE=1
EX_ORPHAN=2
EX_INDETERMINATE=3
EX_REPORT=4

SWEEP_LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
INTEG_DIR=$(cd "${SWEEP_LIB_DIR}/.." && pwd)

# Predicates and derivations must read `fixture_code`: a commented-out `cdk deploy` is not a
# deploy.
OWNER_RE='(^|[^[:alnum:]_])(cdk[^;&|]*[[:space:]]deploy|aws[[:space:]]+s3api[[:space:]]+create-bucket)([[:space:]]|$)'
BUCKET_OWNER_RE='aws[[:space:]]+s3api[[:space:]]+create-bucket'

# Must match the fixtures' region resolution, or the sweep looks in another region and reports
# clean.
REGION="${AWS_REGION:-us-east-1}"

fixture_code() { # fixture_code <path>
  grep -vE '^[[:space:]]*#' "$1" 2>/dev/null || true
}

app_code() { # app_code <fixture dir>
  cat "$1"/bin/*.ts "$1"/lib/*.ts 2>/dev/null | grep -vE '^[[:space:]]*(//|\*|/\*)' || true
}

app_bin_code() { # app_bin_code <fixture dir>
  cat "$1"/bin/*.ts 2>/dev/null | grep -vE '^[[:space:]]*(//|\*|/\*)' || true
}

say() { printf '[sweep] %s\n' "$*"; }
err() { printf '[sweep] %s\n' "$*" >&2; }

die() { # die <message>
  err "FATAL: $*"
  err "This is NOT a clean verdict: nothing was concluded."
  exit "${EX_USAGE}"
}

usage() {
  cat <<'USAGE_EOF'
Usage:
  aws-orphan-sweep.sh <fixture-name>   sweep one fixture, print a verdict
  aws-orphan-sweep.sh --list-owners    list the AWS-resource-owning fixtures
  aws-orphan-sweep.sh --help

Exit codes: 0 clean, 1 usage/internal, 2 orphan, 3 indeterminate,
4 report-only (an unattributable resource matched).
USAGE_EOF
}

list_owners() {
  local out
  # An empty owner list must fail: it would silently skip every sweep in the repo.
  out=""
  for f in "${INTEG_DIR}"/*/verify.sh; do
    [ -f "${f}" ] || continue
    if fixture_code "${f}" | grep -qE "${OWNER_RE}"; then
      out="${out}$(printf '%s' "${f}" | sed "s#^${INTEG_DIR}/##; s#/verify\.sh\$##")"$'\n'
    fi
  done
  if [ -n "${out}" ]; then
    printf '%s' "${out}" | grep -v '^$' | sort
    return 0
  fi
  return 1
}

fixture_owns_aws() { # fixture_owns_aws <verify.sh path>
  fixture_code "$1" | grep -qE "${OWNER_RE}"
}

fixture_creates_bucket() { # fixture_creates_bucket <verify.sh path>
  fixture_code "$1" | grep -qE "${BUCKET_OWNER_RE}"
}

derive_stack_bases() { # derive_stack_bases <fixture dir>
  {
    fixture_code "$1/verify.sh" \
      | grep -ohE "integ_stack_name [\"']?[A-Za-z][A-Za-z0-9-]*" \
      | sed -E "s/^integ_stack_name [\"']?//"
    app_bin_code "$1" \
      | grep -ohE "integStackName\('[A-Za-z][A-Za-z0-9-]*'\)" \
      | sed -E "s/integStackName\('([^']*)'\)/\1/"
  } | sort -u | grep -v '^$' || true
}

# Count unresolvable sites, not found-vs-derived: naming one base twice is normal and `sort -u`
# collapses it.
count_unresolvable_stack_sites() { # count_unresolvable_stack_sites <fixture dir>
  local sh_all sh_lit ts_all ts_lit
  sh_all=$(fixture_code "$1/verify.sh" | grep -oE "integ_stack_name" | grep -c . || true)
  sh_lit=$(fixture_code "$1/verify.sh" \
    | grep -oE "integ_stack_name [\"']?[A-Za-z][A-Za-z0-9-]*" | grep -c . || true)
  ts_all=$(app_bin_code "$1" | grep -oE "integStackName\(" | grep -c . || true)
  ts_lit=$(app_bin_code "$1" \
    | grep -oE "integStackName\('[A-Za-z][A-Za-z0-9-]*'\)" | grep -c . || true)
  printf '%s' "$(( (sh_all - sh_lit) + (ts_all - ts_lit) ))"
}

# Warn, don't die: SSM/export lookup ignores derived names, so an unresolved one only mislabels a
# finding.
count_unresolvable_scoped_sites() { # count_unresolvable_scoped_sites <fixture dir>
  local sh_all sh_lit ts_all ts_lit
  sh_all=$(fixture_code "$1/verify.sh" | grep -oE "integ_scoped_name" | grep -c . || true)
  sh_lit=$(fixture_code "$1/verify.sh" \
    | grep -oE "integ_scoped_name [\"']?[/A-Za-z][A-Za-z0-9/_.-]*" | grep -c . || true)
  ts_all=$(app_code "$1" | grep -oE "integScopedName\(" | grep -c . || true)
  ts_lit=$(app_code "$1" | grep -oE "integScopedName\('[^']*'\)" | grep -c . || true)
  printf '%s' "$(( (sh_all - sh_lit) + (ts_all - ts_lit) ))"
}

derive_scoped_bases() { # derive_scoped_bases <fixture dir>
  {
    fixture_code "$1/verify.sh" \
      | grep -ohE "integ_scoped_name [\"']?[/A-Za-z][A-Za-z0-9/_.-]*" \
      | sed -E "s/^integ_scoped_name [\"']?//"
    app_code "$1" \
      | grep -ohE "integScopedName\('[^']*'\)" \
      | sed -E "s/integScopedName\('([^']*)'\)/\1/"
  } | sort -u | grep -v '^$' || true
}

derive_bucket_prefixes() { # derive_bucket_prefixes <fixture dir>
  fixture_code "$1/verify.sh" \
    | grep -ohE '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*="cdkl-[^"$]*' \
    | sed -E 's/^[^"]*"//' | sort -u | grep -v '^$' || true
}

derive_lane_bucket_bases() { # derive_lane_bucket_bases <fixture dir>
  fixture_code "$1/verify.sh" \
    | grep -ohE '^[[:space:]]*[A-Za-z_]*BUCKET[A-Za-z0-9_]*="\$\(integ_scoped_name [\"'"'"']?cdkl-[a-z0-9-]*' \
    | sed -E 's/^.*integ_scoped_name [\"'"'"']?//' | sort -u | grep -v '^$' || true
}

AWS_OUT=""
AWS_ERR=""
AWS_RC=0
AWS_ERR_FILE=""

run_aws() { # run_aws <aws args...>
  AWS_OUT=""
  AWS_ERR=""
  AWS_RC=0
  # Never `2>/dev/null` an AWS query: "could not look" would read as clean.
  AWS_OUT=$(aws "$@" 2>"${AWS_ERR_FILE}") || AWS_RC=$?
  AWS_ERR=$(cat "${AWS_ERR_FILE}")
}

# Require `(ValidationError)` too: a broken `source_profile` also says "does not exist".
is_no_such_stack() { # is_no_such_stack <stderr text>
  case "$1" in
    *"(ValidationError)"*"does not exist"*) return 0 ;;
  esac
  return 1
}

verdict=0            # highest severity seen, in EX_* terms
orphan_stacks=""     # newline-separated, for the remediation plan
orphan_other=""      # SSM / export findings, for the remediation plan
report_only=""       # unattributable findings

raise() { # raise <exit code>
  # Precedence 3 > 2 > 4 > 0: a partial look cannot bound what it missed.
  local rank_new rank_cur
  case "$1" in
    "${EX_INDETERMINATE}") rank_new=3 ;;
    "${EX_ORPHAN}")        rank_new=2 ;;
    "${EX_REPORT}")        rank_new=1 ;;
    *)                     rank_new=0 ;;
  esac
  case "${verdict}" in
    "${EX_INDETERMINATE}") rank_cur=3 ;;
    "${EX_ORPHAN}")        rank_cur=2 ;;
    "${EX_REPORT}")        rank_cur=1 ;;
    *)                     rank_cur=0 ;;
  esac
  if [ "${rank_new}" -gt "${rank_cur}" ]; then verdict="$1"; fi
}

sweep_stacks() { # sweep_stacks <name>...
  local stack status
  for stack in "$@"; do
    [ -n "${stack}" ] || continue
    run_aws cloudformation describe-stacks --stack-name "${stack}" \
      --region "${REGION}" --output json
    if [ "${AWS_RC}" -eq 0 ]; then
      # No status filter: it would hide orphans such as `DELETE_IN_PROGRESS` stacks.
      status=$(printf '%s' "${AWS_OUT}" \
        | grep -oE '"StackStatus"[[:space:]]*:[[:space:]]*"[A-Z_]+"' \
        | head -1 | sed -E 's/.*"([A-Z_]+)"$/\1/') || status=""
      say "ORPHAN stack: ${stack} (status=${status:-unknown})"
      orphan_stacks="${orphan_stacks}${stack}"$'\n'
      raise "${EX_ORPHAN}"
    elif is_no_such_stack "${AWS_ERR}"; then
      say "clean: stack ${stack} does not exist"
    else
      err "INDETERMINATE: could not query stack ${stack} (aws rc=${AWS_RC})"
      err "  ${AWS_ERR}"
      raise "${EX_INDETERMINATE}"
    fi
  done
}

attributed_to_fixture() { # attributed_to_fixture <name> <derived names>
  local name="$1" d
  while IFS= read -r d; do
    [ -n "${d}" ] || continue
    case "${name}" in
      "${d}"|"${d}"/*) return 0 ;;
    esac
  done <<<"$2"
  return 1
}

sweep_ssm() { # sweep_ssm <derived scoped names>
  local derived="$1" name owner
  run_aws ssm describe-parameters --region "${REGION}" \
    --query "Parameters[?starts_with(Name,'/cdkl') && contains(Name,'-${INTEG_STACK_SUFFIX}')].Name" \
    --output text
  if [ "${AWS_RC}" -ne 0 ]; then
    err "INDETERMINATE: could not query SSM parameters (aws rc=${AWS_RC})"
    err "  ${AWS_ERR}"
    raise "${EX_INDETERMINATE}"
    return 0
  fi
  if [ -z "${AWS_OUT}" ] || [ "${AWS_OUT}" = "None" ]; then
    say "clean: no SSM parameter carries this lane's suffix"
    return 0
  fi
  for name in ${AWS_OUT}; do
    if attributed_to_fixture "${name}" "${derived}"; then
      owner="this fixture"
    else
      owner="this lane, another fixture"
    fi
    say "ORPHAN ssm-parameter: ${name} (${owner})"
    orphan_other="${orphan_other}ssm-parameter ${name}"$'\n'
    raise "${EX_ORPHAN}"
  done
}

sweep_exports() { # sweep_exports <derived scoped names>
  local derived="$1" name owner line
  run_aws cloudformation list-exports --region "${REGION}" \
    --query "Exports[?starts_with(Name,'cdkl') && contains(Name,'-${INTEG_STACK_SUFFIX}')].[Name,ExportingStackId]" \
    --output text
  if [ "${AWS_RC}" -ne 0 ]; then
    err "INDETERMINATE: could not query CloudFormation exports (aws rc=${AWS_RC})"
    err "  ${AWS_ERR}"
    raise "${EX_INDETERMINATE}"
    return 0
  fi
  if [ -z "${AWS_OUT}" ] || [ "${AWS_OUT}" = "None" ]; then
    say "clean: no CloudFormation export carries this lane's suffix"
    return 0
  fi
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    name=$(printf '%s' "${line}" | awk '{print $1}')
    if attributed_to_fixture "${name}" "${derived}"; then
      owner="this fixture"
    else
      owner="this lane, another fixture"
    fi
    say "ORPHAN cfn-export: ${line} (${owner})"
    orphan_other="${orphan_other}cfn-export ${line}"$'\n'
    raise "${EX_ORPHAN}"
  done <<<"${AWS_OUT}"
}

# froms3 bucket names carry no lane suffix and may be a peer's live bucket: report, never call
# them orphans.
sweep_buckets() { # sweep_buckets <literal prefixes>
  local prefixes="$1" p hits line
  run_aws s3 ls
  if [ "${AWS_RC}" -ne 0 ]; then
    err "INDETERMINATE: could not list S3 buckets (aws rc=${AWS_RC})"
    err "  ${AWS_ERR}"
    raise "${EX_INDETERMINATE}"
    return 0
  fi
  while IFS= read -r p; do
    [ -n "${p}" ] || continue
    hits=$(printf '%s\n' "${AWS_OUT}" | grep -F "${p}" || true)
    if [ -z "${hits}" ]; then
      say "clean: no bucket matching '${p}'"
      continue
    fi
    while IFS= read -r line; do
      [ -n "${line}" ] || continue
      say "REPORT (UNATTRIBUTABLE) bucket: ${line}"
      report_only="${report_only}bucket ${line}"$'\n'
    done <<<"${hits}"
    say "  ^ this name carries NO lane suffix, so it cannot be attributed to"
    say "    this lane or this run. It may be a concurrently running peer's"
    say "    LIVE bucket. Confirm no verify.sh is running before deleting."
    raise "${EX_REPORT}"
  done <<<"${prefixes}"
}

sweep_lane_buckets() { # sweep_lane_buckets <suffixed bucket names>
  local names="$1" name
  run_aws s3 ls
  if [ "${AWS_RC}" -ne 0 ]; then
    err "INDETERMINATE: could not list S3 buckets (aws rc=${AWS_RC})"
    err "  ${AWS_ERR}"
    raise "${EX_INDETERMINATE}"
    return 0
  fi
  while IFS= read -r name; do
    [ -n "${name}" ] || continue
    if printf '%s\n' "${AWS_OUT}" | awk -v n="${name}" '$3 == n { found = 1 } END { exit !found }'; then
      say "ORPHAN bucket: ${name} (this fixture)"
      orphan_other="${orphan_other}bucket ${name} (empty every object version and delete marker, then delete-bucket)"$'\n'
      raise "${EX_ORPHAN}"
    else
      say "clean: bucket ${name} does not exist"
    fi
  done <<<"${names}"
}

# Plan uses `delete-stack`, never `cdk destroy`, which exits 0 silently on a name the app never
# synthesized.

print_remediation() {
  local line
  [ -n "${orphan_stacks}${orphan_other}${report_only}" ] || return 0
  printf '\n'
  say "REMEDIATION PLAN -- read the two caveats first, then run it by hand."
  say ""
  say "  1. CONFIRM IT IS NOT A LIVE PEER. A name under this lane's suffix"
  say "     can also belong to a second run of the same fixture in the SAME"
  say "     worktree. Check for a running verify.sh before deleting anything."
  say "  2. These are the SUFFIXED names this sweep actually queried. Do not"
  say "     retype the base names: they match nothing and report success."
  if [ -n "${orphan_stacks}" ]; then
    say ""
    say "  Stacks -- in DEPENDENCY order (consumer before producer), so an"
    say "  export is released before its exporter goes. This script cannot"
    say "  derive that order from the fixture, so order these yourself; a"
    say "  wrong order fails the delete rather than silently half-working."
    say ""
    say "  NOT 'cdk destroy': it needs --app context this cwd does not"
    say "  provide, and it exits 0 SILENTLY on a name the app never"
    say "  synthesized -- which is what a fresh shell with no"
    say "  INTEG_STACK_SUFFIX produces."
    while IFS= read -r line; do
      [ -n "${line}" ] || continue
      say ""
      # Runnable lines carry no `[sweep] ` prefix so they can be pasted.
      printf '    aws cloudformation delete-stack --stack-name %s --region %s\n' "${line}" "${REGION}"
      printf '    aws cloudformation wait stack-delete-complete --stack-name %s --region %s\n' "${line}" "${REGION}"
    done <<<"${orphan_stacks}"
  fi
  if [ -n "${orphan_other}" ]; then
    say ""
    say "  Non-stack names found (an export goes only by destroying its"
    say "  exporting stack; an SSM parameter created by a stack goes with"
    say "  that stack):"
    while IFS= read -r line; do
      [ -n "${line}" ] || continue
      say "    ${line}"
    done <<<"${orphan_other}"
  fi
  if [ -n "${report_only}" ]; then
    say ""
    say "  Unattributable, reported only -- do NOT delete without checking:"
    while IFS= read -r line; do
      [ -n "${line}" ] || continue
      say "    ${line}"
    done <<<"${report_only}"
  fi
  say ""
  say "  3. RE-RUN THIS SWEEP afterwards. No delete command reports 'I"
  say "     matched nothing', so the only evidence the orphan is gone is"
  say "     this script exiting 0."
}

main() {
  case "${1:-}" in
    -h|--help)
      usage
      return "${EX_OK}"
      ;;
    '')
      usage >&2
      err "FATAL: no fixture name given"
      return "${EX_USAGE}"
      ;;
    --list-owners)
      list_owners || die "could not derive the AWS-owning fixture set under ${INTEG_DIR}"
      return "${EX_OK}"
      ;;
    -*)
      usage >&2
      die "unknown option '$1'"
      ;;
  esac

  local fixture="$1" dir verify bases scoped scoped_full prefixes stacks base
  local unresolvable unresolvable_scoped

  case "${fixture}" in
    */*|'') die "fixture name must be a single directory name under ${INTEG_DIR}, got '${fixture}'" ;;
  esac

  dir="${INTEG_DIR}/${fixture}"
  verify="${dir}/verify.sh"
  [ -d "${dir}" ] || die "no such fixture: ${dir}"
  [ -f "${verify}" ] || die "fixture has no verify.sh: ${verify}"

  if ! fixture_owns_aws "${verify}"; then
    say "${fixture} owns no real AWS resource (no stack deploy, no out-of-band bucket)."
    say "VERDICT: clean (nothing to sweep, no AWS call made)"
    return "${EX_OK}"
  fi

  # shellcheck source=./stack-name.sh
  source "${SWEEP_LIB_DIR}/stack-name.sh" \
    || die "could not source ${SWEEP_LIB_DIR}/stack-name.sh (no hasher on PATH?)"
  if [ -z "${INTEG_STACK_SUFFIX:-}" ]; then
    die "the lane suffix is empty; refusing to sweep with an account-wide filter (issue #582)"
  fi
  # May be pre-set, and goes into JMESPath and stack names; a 1-2 char value would match most of
  # the account.
  case "${INTEG_STACK_SUFFIX}" in
    *[!A-Za-z0-9-]*|-*|'')
      die "INTEG_STACK_SUFFIX='${INTEG_STACK_SUFFIX}' is not a plain token ([A-Za-z0-9-], not leading '-'); refusing to interpolate it into a name filter" ;;
  esac
  if [ "${#INTEG_STACK_SUFFIX}" -lt 4 ]; then
    die "INTEG_STACK_SUFFIX='${INTEG_STACK_SUFFIX}' is too short (< 4 characters); a contains() filter on it would select most of the account"
  fi

  say "fixture=${fixture} lane-suffix=${INTEG_STACK_SUFFIX} region=${REGION}"

  bases=$(derive_stack_bases "${dir}")
  scoped=$(derive_scoped_bases "${dir}")

  unresolvable=$(count_unresolvable_stack_sites "${dir}")
  if [ "${unresolvable}" -gt 0 ]; then
    die "${fixture}: ${unresolvable} stack name(s) are built from a variable or expression this sweep cannot resolve, so they could not be queried. Refusing to report on the $(printf '%s\n' "${bases}" | grep -c . || true) name(s) it CAN resolve while ${unresolvable} stay unlooked-at. Spell the base as a literal (integ_stack_name MyFixtureStack) in ${verify} or ${dir}/bin/*.ts."
  fi

  unresolvable_scoped=$(count_unresolvable_scoped_sites "${dir}")
  if [ "${unresolvable_scoped}" -gt 0 ]; then
    err "WARN: ${unresolvable_scoped} scoped-name call site(s) in ${fixture} are not literals; findings they own will be labelled 'this lane, another fixture'. The lane-wide filter still finds them."
  fi
  prefixes=""
  lane_buckets=""
  if fixture_creates_bucket "${verify}"; then
    prefixes=$(derive_bucket_prefixes "${dir}")
    lane_buckets=$(derive_lane_bucket_bases "${dir}")
    [ -n "${prefixes}${lane_buckets}" ] || die "${fixture} creates a bucket out of band but no literal bucket-name prefix could be derived from ${verify} (nor a lane-scoped bucket name built with integ_scoped_name); refusing to report a sweep that never looked"
  fi

  if [ -z "${bases}" ] && [ -z "${prefixes}" ]; then
    die "${fixture} owns AWS resources but no stack base name could be derived from ${verify} or ${dir}/bin/*.ts"
  fi

  command -v aws >/dev/null 2>&1 || {
    err "INDETERMINATE: 'aws' is not on PATH; nothing was queried"
    say "VERDICT: indeterminate"
    return "${EX_INDETERMINATE}"
  }

  AWS_ERR_FILE=$(mktemp)
  trap 'rm -f "${AWS_ERR_FILE}"' EXIT INT TERM

  run_aws sts get-caller-identity --region "${REGION}" --output text
  if [ "${AWS_RC}" -ne 0 ]; then
    err "INDETERMINATE: no usable AWS credentials (aws sts get-caller-identity rc=${AWS_RC})"
    err "  ${AWS_ERR}"
    say "VERDICT: indeterminate"
    return "${EX_INDETERMINATE}"
  fi

  stacks=""
  while IFS= read -r base; do
    [ -n "${base}" ] || continue
    stacks="${stacks}$(integ_stack_name "${base}")"$'\n'
  done <<<"${bases}"

  scoped_full=""
  while IFS= read -r base; do
    [ -n "${base}" ] || continue
    scoped_full="${scoped_full}$(integ_scoped_name "${base}")"$'\n'
  done <<<"${scoped}"

  if [ -n "${stacks}" ]; then
    # shellcheck disable=SC2086  # the name list must word-split
    sweep_stacks ${stacks}
  fi
  sweep_ssm "${scoped_full}"
  sweep_exports "${scoped_full}"
  if [ -n "${prefixes}" ]; then
    sweep_buckets "${prefixes}"
  fi
  if [ -n "${lane_buckets}" ]; then
    lane_bucket_full=""
    while IFS= read -r base; do
      [ -n "${base}" ] || continue
      lane_bucket_full="${lane_bucket_full}$(integ_scoped_name "${base}")"$'\n'
    done <<<"${lane_buckets}"
    sweep_lane_buckets "${lane_bucket_full}"
  fi

  print_remediation

  case "${verdict}" in
    "${EX_ORPHAN}")        say "VERDICT: orphan" ;;
    "${EX_INDETERMINATE}") say "VERDICT: indeterminate" ;;
    "${EX_REPORT}")        say "VERDICT: report-only" ;;
    *)                     say "VERDICT: clean" ;;
  esac
  return "${verdict}"
}

main "$@"
