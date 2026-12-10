#!/bin/sh
# Marge container entrypoint: restore SQLite from R2, then run the server under
# Litestream so every commit is replicated. Without R2 credentials it still
# starts (useful for local `docker run` smoke tests).
set -eu

DB_PATH="${DB_PATH:-/data/marge.sqlite}"
mkdir -p "$(dirname "$DB_PATH")"
mkdir -p /app/server/blobs

if [ -n "${R2_BUCKET:-}" ] && [ -n "${R2_ENDPOINT:-}" ] && \
   [ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ]; then
  echo "[marge-entrypoint] restoring $DB_PATH from R2 (if a replica exists)"
  litestream restore \
    -if-db-not-exists \
    -if-replica-exists \
    -config /app/litestream.yml \
    "$DB_PATH"

  echo "[marge-entrypoint] starting server under litestream replicate"
  exec litestream replicate -config /app/litestream.yml -exec "npx tsx server/index.ts"
fi

echo "[marge-entrypoint] R2 credentials absent; starting without Litestream"
exec npx tsx server/index.ts
