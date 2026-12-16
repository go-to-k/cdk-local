#!/usr/bin/env bash
#
# A `CDK_DOCKER` shim for this fixture's verify.sh, wrapping every docker call
# cdkl makes in this run:
#   - appends the argv of each `docker run` to "${INTEG_ARGV_LOG}" (one
#     element per line, then a `----` separator), which verify.sh greps to
#     prove what reached the command line;
#   - appends what each create made to "${INTEG_CREATED_LOG}", the run-specific
#     record cleanup removes by, so no other session's `cdkl-*` resource is
#     ever touched. Only a create that SUCCEEDED is recorded, by the ID docker
#     returns (`create`, `run -d`, `network create`). A foreground `run` returns
#     no ID before it ends, so its `--name` is recorded only when no container
#     holds that name beforehand: a name another session already uses makes
#     docker refuse the run, and is never recorded.
# Both files are temp files verify.sh deletes; they are never printed.
set -euo pipefail
if [ "${1:-}" = "run" ] && [ -n "${INTEG_ARGV_LOG:-}" ]; then
  printf '%s\n' "$@" >>"${INTEG_ARGV_LOG}"
  printf -- '----\n' >>"${INTEG_ARGV_LOG}"
fi
[ -n "${INTEG_CREATED_LOG:-}" ] || exec docker "$@"

# Run docker, pass its stdout through unchanged, and on success record the
# returned ID (the first line) as `<kind> <id>`.
record_returned_id() { # record_returned_id <kind> <docker args...>
  local kind="$1" out rc=0
  shift
  out=$(docker "$@") || rc=$?
  [ -z "${out}" ] || printf '%s\n' "${out}"
  if [ "${rc}" -eq 0 ] && [ -n "${out}" ]; then
    printf '%s %s\n' "${kind}" "$(printf '%s\n' "${out}" | head -1)" >>"${INTEG_CREATED_LOG}"
  fi
  return "${rc}"
}

name_of() { # name_of <docker args...>: the --name value, if any
  local prev=""
  for arg in "$@"; do
    if [ "${prev}" = "--name" ]; then printf '%s' "${arg}"; return; fi
    case "${arg}" in --name=*) printf '%s' "${arg#--name=}"; return ;; esac
    prev="${arg}"
  done
}

is_detached() { # is_detached <docker run args...>
  for arg in "$@"; do
    case "${arg}" in -d | --detach | --detach=true) return 0 ;; esac
  done
  return 1
}

case "${1:-}" in
  create)
    record_returned_id container "$@"
    exit $?
    ;;
  run)
    if is_detached "$@"; then
      record_returned_id container "$@"
      exit $?
    fi
    name="$(name_of "$@")"
    if [ -n "${name}" ] && ! docker container inspect "${name}" >/dev/null 2>&1; then
      printf 'container %s\n' "${name}" >>"${INTEG_CREATED_LOG}"
    fi
    ;;
  network)
    if [ "${2:-}" = "create" ]; then
      record_returned_id network "$@"
      exit $?
    fi
    ;;
esac
exec docker "$@"
