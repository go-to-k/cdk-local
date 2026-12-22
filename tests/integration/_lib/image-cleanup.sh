#!/usr/bin/env bash
# Lanes share one Docker daemon: remove only tags new since `init`. Call `init` after the daemon
# probe, before builds.

# A string, not an array: bash 3.2 errors on expanding an empty array under `set -u`.
INTEG_IMAGE_FILTERS=""

INTEG_IMAGES_BEFORE=""

integ_image_snapshot() {
  # `set -f`: the unquoted filter globs would otherwise expand against files in the cwd, narrowing
  # the snapshot.
  local f had_f=0 rc=0 acc
  case "$-" in *f*) had_f=1 ;; esac
  set -f

  # Check each filter: `for ... done | sort` hides earlier failures, and a partial baseline
  # deletes peers' tags.
  acc="$(mktemp)" || { [ "${had_f}" -eq 1 ] || set +f; return 1; }
  for f in ${INTEG_IMAGE_FILTERS}; do
    if ! docker images --filter "reference=${f}" --format '{{.Repository}}:{{.Tag}}' >> "${acc}"; then
      rc=1
      break
    fi
  done
  [ "${had_f}" -eq 1 ] || set +f
  if [ "${rc}" -ne 0 ]; then
    rm -f "${acc}"
    return 1
  fi
  sort "${acc}"
  rc=$?
  rm -f "${acc}"
  return "${rc}"
}

integ_image_cleanup_init() {
  if [ "$#" -eq 0 ]; then
    echo "integ_image_cleanup_init: at least one reference glob is required" >&2
    return 1
  fi
  INTEG_IMAGE_FILTERS="$*"
  local snap
  snap="$(mktemp)" || return 1
  # Write first, publish second: an empty baseline would make every tag in the namespace look new
  # and be deleted.
  if ! integ_image_snapshot > "${snap}"; then
    rm -f "${snap}"
    return 1
  fi
  INTEG_IMAGES_BEFORE="${snap}"
}

# Must stay safe to call twice: fixtures trap `EXIT INT TERM`.
integ_image_cleanup_run() {
  if [ -z "${INTEG_IMAGES_BEFORE:-}" ] || [ ! -f "${INTEG_IMAGES_BEFORE}" ]; then
    return 0
  fi
  local new
  new="$(integ_image_snapshot | comm -13 "${INTEG_IMAGES_BEFORE}" - || true)"
  if [ -n "${new}" ]; then
    echo "==> Removing image(s) built by this run:"
    echo "${new}" | sed 's/^/      /'
    echo "${new}" | xargs -r docker image rm >/dev/null 2>&1 || true
  fi
  rm -f "${INTEG_IMAGES_BEFORE}"
  INTEG_IMAGES_BEFORE=""
}

