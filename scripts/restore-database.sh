#!/bin/sh
# Bring the database back from R2. Goes straight to the newest backup; if that is not possible,
# Litestream searches through all of them, which is slow but needs nothing from us.
# Fails rather than let the server start empty while backups exist.
set -eu

if [ -e "$DB_PATH" ]; then
  echo "[marge-restore] $DB_PATH is already here"
  exit 0
fi

generation="$(node backups.mjs newest || true)"

if [ -n "$generation" ]; then
  echo "[marge-restore] restoring the newest backup, $generation"
  litestream restore -config /app/litestream.yml -generation "$generation" "$DB_PATH" ||
    echo "[marge-restore] that backup could not be restored"
fi

if [ ! -e "$DB_PATH" ]; then
  echo "[marge-restore] searching all backups"
  rm -f "$DB_PATH".tmp*
  litestream restore -if-replica-exists -config /app/litestream.yml "$DB_PATH"
fi

if [ -n "$generation" ] && [ ! -e "$DB_PATH" ]; then
  echo "[marge-restore] backups exist but none was restored; not starting empty" >&2
  exit 1
fi
