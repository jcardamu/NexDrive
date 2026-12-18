#!/bin/sh
set -eu

for dir in "${STORAGE_DIR:-/data/storage}" "${THUMBNAILS_DIR:-/data/thumbnails}" "${UPLOADS_DIR:-/data/uploads}" "${TEMP_JOBS_DIR:-/tmp/nexdrive-jobs}"; do
  mkdir -p "$dir"
  if [ "$(id -u)" -eq 0 ]; then
    if ! gosu nexdrive test -w "$dir" 2>/dev/null; then
      chown nexdrive:nexdrive "$dir" 2>/dev/null || true
      if ! gosu nexdrive test -w "$dir" 2>/dev/null; then
        chown -R nexdrive:nexdrive "$dir" 2>/dev/null || true
      fi
    fi
  fi
done

if [ "$(id -u)" -eq 0 ]; then
  exec gosu nexdrive /usr/local/bin/nexdrive "$@"
fi

exec /usr/local/bin/nexdrive "$@"
