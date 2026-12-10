# Marge production image — Node 22 + SQLite (node:sqlite) + Litestream.
# Built by `npx wrangler deploy` for Cloudflare Containers (linux/amd64).

# ---------- build ----------
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# ---------- runtime ----------
FROM node:22-slim AS runner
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

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/src/core ./src/core
COPY litestream.yml ./litestream.yml
COPY scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh

RUN chmod +x ./scripts/docker-entrypoint.sh \
 && mkdir -p /data /app/server/blobs

EXPOSE 8787
ENTRYPOINT ["./scripts/docker-entrypoint.sh"]
