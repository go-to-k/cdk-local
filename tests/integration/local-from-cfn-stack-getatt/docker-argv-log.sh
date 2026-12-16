#!/usr/bin/env bash
#
# A `CDK_DOCKER` shim for this fixture's verify.sh, wrapping every docker call
# cdkl makes in this run:
#   - appends the argv of each `docker run` to "${INTEG_ARGV_LOG}" (one
#     element per line, then a `----` separator), which verify.sh greps to
#     prove what reached the command line;
#   - appends what each create made to "${INTEG_CREATED_LOG}", the run-specific
#     record cleanup removes by, so no other session's `cdkl-*` resource is
#     ever touched. Only what docker actually CREATED is recorded, by its ID,
#     never by name: the ID `create` / `run -d` / `network create` returns, and
#     for a foreground `run` the ID docker writes to its `--cidfile` (injected
#     when the caller passed none) once the container exists; a caller's
#     cidfile that existed before the call is never read. A create that
#     fails (a name another session holds) writes no ID and records nothing.
# Both files are temp files verify.sh deletes; they are never printed.
set -euo pipefail
if [ "${1:-}" = "run" ] && [ -n "${INTEG_ARGV_LOG:-}" ]; then
  printf '%s\n' "$@" >>"${INTEG_ARGV_LOG}"
  printf -- '----\n' >>"${INTEG_ARGV_LOG}"
fi
[ -n "${INTEG_CREATED_LOG:-}" ] || exec docker "$@"

# Run docker with its argv, stdin and stdout byte-for-byte as given (stdout
# is teed, not re-printed), and on success record the returned ID (the first
# line) as `<kind> <id>`.
record_returned_id() { # record_returned_id <kind> <docker args...>
  local kind="$1" out rc
  shift
  out="$(mktemp "${TMPDIR:-/tmp}/integ-out.XXXXXX")"
  set +e
  docker "$@" | tee "${out}"
  rc=${PIPESTATUS[0]}
  set -e
  if [ "${rc}" -eq 0 ] && [ -s "${out}" ]; then
    printf '%s %s\n' "${kind}" "$(head -1 "${out}")" >>"${INTEG_CREATED_LOG}"
  fi
  rm -f "${out}"
  return "${rc}"
}

cidfile_of() { # cidfile_of <docker args...>: the caller's --cidfile, if any
  local prev=""
  for arg in "$@"; do
    if [ "${prev}" = "--cidfile" ]; then printf '%s' "${arg}"; return; fi
    case "${arg}" in --cidfile=*) printf '%s' "${arg#--cidfile=}"; return ;; esac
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
    # A foreground run: docker writes the container ID to the cidfile once it
    # has created the container. Run it as a child (stdin kept, signals
    # forwarded) and record the ID as soon as the file holds one.
    cid="$(cidfile_of "$@")"
    own_cid=0
    # A caller's cidfile that already exists is not this call's: docker
    # refuses to overwrite it, and its ID belongs to some other run.
    if [ -n "${cid}" ] && [ -e "${cid}" ]; then exec docker "$@"; fi
    if [ -z "${cid}" ]; then
      cid="$(mktemp -u "${TMPDIR:-/tmp}/integ-cid.XXXXXX")"
      own_cid=1
      set -- run --cidfile "${cid}" "${@:2}"
    fi
    docker "$@" <&0 &
    child=$!
    trap 'kill -TERM "${child}" 2>/dev/null || true' INT TERM
    recorded=0
    record_cid() {
      if [ "${recorded}" -eq 0 ] && [ -s "${cid}" ]; then
        printf 'container %s\n' "$(head -1 "${cid}")" >>"${INTEG_CREATED_LOG}"
        recorded=1
      fi
    }
    while kill -0 "${child}" 2>/dev/null; do
      record_cid
      [ "${recorded}" -eq 1 ] && break
      sleep 0.2
    done
    rc=0
    wait "${child}" || rc=$?
    record_cid
    [ "${own_cid}" -eq 0 ] || rm -f "${cid}"
    exit "${rc}"
    ;;
  network)
    if [ "${2:-}" = "create" ]; then
      record_returned_id network "$@"
      exit $?
    fi
    ;;
esac
exec docker "$@"
