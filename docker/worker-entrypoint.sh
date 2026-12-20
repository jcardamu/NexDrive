#!/bin/sh
set -eu

for dir in "${STORAGE_DIR:-/data/storage}" "${THUMBNAILS_DIR:-/data/thumbnails}" "${UPLOADS_DIR:-/data/uploads}" "${TEMP_JOBS_DIR:-/tmp/nexdrive-jobs}"; do
  if [ ! -d "$dir" ]; then
    mkdir -p "$dir"
  fi
  if [ ! -w "$dir" ]; then
    echo "ERROR: directory $dir is not writable by UID $(id -u) (expected 1000:1000). On host run: chown -R 1000:1000 ./data" >&2
    exit 1
  fi
done

export OMP_THREAD_LIMIT="${OMP_THREAD_LIMIT:-2}"
export MAGICK_THREAD_LIMIT="${MAGICK_THREAD_LIMIT:-2}"

exec /usr/local/bin/nexdrive "$@"
