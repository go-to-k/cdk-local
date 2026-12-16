#!/usr/bin/env bash
#
# A `CDK_DOCKER` shim for this fixture's verify.sh, wrapping every docker call
# cdkl makes in this run:
#   - appends the argv of each `docker run` to "${INTEG_ARGV_LOG}" (one
#     element per line, then a `----` separator), which verify.sh greps to
#     prove what reached the command line;
#   - appends the name of each container (`run` / `create` `--name`) and
#     network (`network create`) it creates to "${INTEG_CREATED_LOG}", the
#     run-specific marker cleanup removes by, so no other session's `cdkl-*`
#     resource is ever touched.
# Both files are temp files verify.sh deletes; they are never printed.
set -euo pipefail
if [ "${1:-}" = "run" ] && [ -n "${INTEG_ARGV_LOG:-}" ]; then
  printf '%s\n' "$@" >>"${INTEG_ARGV_LOG}"
  printf -- '----\n' >>"${INTEG_ARGV_LOG}"
fi
if [ -n "${INTEG_CREATED_LOG:-}" ]; then
  case "${1:-}" in
    run | create)
      prev=""
      for arg in "$@"; do
        if [ "${prev}" = "--name" ]; then printf 'container %s\n' "${arg}" >>"${INTEG_CREATED_LOG}"; fi
        case "${arg}" in --name=*) printf 'container %s\n' "${arg#--name=}" >>"${INTEG_CREATED_LOG}" ;; esac
        prev="${arg}"
      done
      ;;
    network)
      if [ "${2:-}" = "create" ]; then
        printf 'network %s\n' "${!#}" >>"${INTEG_CREATED_LOG}"
      fi
      ;;
  esac
fi
exec docker "$@"
