# Marge production image — Node 22 + SQLite (node:sqlite) + Litestream.
# Built by `npx wrangler deploy` for Cloudflare Containers (linux/amd64).
#
# dist/ is NOT rebuilt here: the image copies the exact build that Wrangler also
# uploads to the edge. A second build inside Docker cannot see .env, so a value
# like VITE_GOOGLE_CLIENT_ID changes the asset hashes and the container's
# index.html (served for ?join= / ?edition= share links) would point at scripts
# the edge does not have. Run `npm run build` (or a deploy script) first.

# ---------- runtime ----------
FROM node:22-slim
WORKDIR /app

ENV NODE_ENV=production \
    SERVE_STATIC=1 \
    PORT=8787 \
    DB_PATH=/data/marge.sqlite

# Static Litestream binary (v0.3.x config format used by litestream.yml).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-amd64.tar.gz \
      -o /tmp/litestream.tar.gz \
 && tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream \
 && rm -f /tmp/litestream.tar.gz \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY dist ./dist
COPY server ./server
COPY src/core ./src/core
# Compiled here, not at every start: the container wakes many times a day on 1/4 vCPU, and
# compiling TypeScript each time would take longer than Cloudflare waits for it.
RUN npx --no-install esbuild server/index.ts --bundle --platform=node --target=node22 \
      --format=esm --packages=external --outfile=server.mjs \
 && npx --no-install esbuild server/newestBackupMain.ts --bundle --platform=node --target=node22 \
      --format=esm --outfile=newest-backup.mjs
COPY litestream.yml ./litestream.yml
COPY scripts/docker-entrypoint.sh scripts/restore-database.sh ./scripts/

RUN chmod +x ./scripts/docker-entrypoint.sh ./scripts/restore-database.sh \
 && mkdir -p /data /app/server/blobs

EXPOSE 8787
ENTRYPOINT ["./scripts/docker-entrypoint.sh"]
