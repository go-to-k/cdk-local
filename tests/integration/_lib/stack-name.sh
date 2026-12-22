#!/usr/bin/env bash
# Exported suffix (read by the CDK app) must not start with `CDK`: the cdk CLI maps `CDK*` env
# vars to options.

_integ_lib_dir() {
  ( cd "$(dirname "${BASH_SOURCE[0]}")" && pwd )
}

_integ_lane_root() {
  local lib_dir root
  lib_dir="$(_integ_lib_dir)"
  if root="$(git -C "${lib_dir}" rev-parse --show-toplevel 2>/dev/null)" && [ -n "${root}" ]; then
    printf '%s' "${root}"
    return 0
  fi
  ( cd "${lib_dir}/../../.." && pwd )
}

_integ_lane_hash() {
  local input="$1" digest=""
  if command -v shasum >/dev/null 2>&1; then
    digest="$(printf '%s' "${input}" | shasum -a 256 | cut -d' ' -f1)"
  elif command -v sha256sum >/dev/null 2>&1; then
    digest="$(printf '%s' "${input}" | sha256sum | cut -d' ' -f1)"
  elif command -v cksum >/dev/null 2>&1; then
    digest="$(printf '%s' "${input}" | cksum | awk '{printf "%08x", $1}')"
  else
    echo "[integ-lib] FATAL: no shasum / sha256sum / cksum on PATH to derive a lane suffix" >&2
    return 1
  fi
  printf '%s' "${digest}" | cut -c1-8
}

if [ -z "${INTEG_STACK_SUFFIX:-}" ]; then
  # Check the status: a bare `$(...)` could leave an empty suffix, giving every lane the same
  # un-suffixed names.
  _integ_suffix="$(_integ_lane_hash "$(_integ_lane_root)")" || _integ_suffix=""
  if [ -z "${_integ_suffix}" ]; then
    unset _integ_suffix
    echo "[integ-lib] FATAL: could not derive a lane suffix; refusing to fall back to a shared, un-suffixed name (issue #582)" >&2
    return 1 2>/dev/null || exit 1
  fi
  INTEG_STACK_SUFFIX="${_integ_suffix}"
  unset _integ_suffix
fi
export INTEG_STACK_SUFFIX

integ_stack_name() {
  printf '%s-%s' "$1" "${INTEG_STACK_SUFFIX}"
}

integ_scoped_name() {
  printf '%s-%s' "$1" "${INTEG_STACK_SUFFIX}"
}
