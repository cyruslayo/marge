# Deploying Marge on 100% Cloudflare

Marge ships as one Cloudflare Worker that serves static assets at the edge and
forwards `/api/*`, `/ws` and dynamic share links to a single Cloudflare Container
running Node 22 + SQLite. Litestream continuously replicates the SQLite WAL to R2
and restores it on every cold start. No Fly.io, no VPS, no external database.

**What you need:** a Cloudflare account with Containers enabled, Docker running
locally, Node 22+, and this repo checked out.

## 1. Sign in and create the R2 bucket

```sh
npx wrangler login
npx wrangler r2 bucket create marge-blobs
```

Create an **R2 API token** (Dashboard → R2 → Manage R2 API Tokens → Create API
token) with Object Read & Write on `marge-blobs`. Note the access key id, secret
access key and S3 endpoint (`https://<account-id>.r2.cloudflarestorage.com`).

## 2. Generate credentials

```sh
npx web-push generate-vapid-keys
```

Copy the public/private keys. If you want relayed Live Voice calls, create
Cloudflare Calls TURN credentials and keep the URLs, username and credential
handy. Optional: a Paystack secret key, Resend API key, Google OAuth client id
and OpenAI key.

## 3. Set Worker secrets

The Worker forwards these into the container. Set only the ones you use:

```sh
npx wrangler secret put PAYSTACK_SECRET_KEY
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put RESEND_FROM
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT
npx wrangler secret put R2_ENDPOINT
npx wrangler secret put R2_BUCKET          # marge-blobs
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
# optional
npx wrangler secret put TURN_URLS
npx wrangler secret put TURN_USERNAME
npx wrangler secret put TURN_CREDENTIAL
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put MARGE_TELEMETRY_PEPPER   # optional; set before first Author Beta v2 telemetry, never rotate casually
```

Set `VITE_GOOGLE_CLIENT_ID` in your local `.env` before deploying so Vite bakes
it into the browser bundle.

## 4. Deploy everything in one command

```sh
npm run deploy     # npm run build && npx wrangler deploy
```

Wrangler builds `dist/`, uploads static assets, builds and pushes the container
image from `./Dockerfile`, applies the Durable Object migration, and routes
traffic. The first container provisioning can take a few minutes; `/api/health`
returns `503` until SQLite is reachable, then
`{ ok: true, db: "ok", active_ws_clients, uptime_s, version }`.

## 5. Wire the domain and Paystack

1. Dashboard → Workers & Pages → `marge` → Settings → Domains & Routes → add
   your custom domain (for example `marge.app`) and let Cloudflare manage DNS.
2. Paystack Dashboard → Settings → API Keys & Webhooks → set the webhook URL to
   `https://<your-domain>/api/paystack/webhook`.
3. Point the Google OAuth client's authorized origins at the same domain.

## Verify

```sh
curl https://<your-domain>/api/health
curl -I https://<your-domain>/            # served from the edge PoP
```

To test the image locally without R2 credentials (the image ships your local
`dist/`, so build first):

```sh
npm run build
docker build -t marge .
docker run --rm -p 8787:8787 -e NODE_ENV=production -e SERVE_STATIC=1 marge
```

SQLite lives at `/data/marge.sqlite`. With all four `R2_*` variables set, the
entrypoint restores the latest replica and runs the server under
`litestream replicate` with 7-day retention.

## Staging

Staging is a separate Worker (`marge-staging`), container, Durable Object and R2
bucket, defined under `env.staging` in `wrangler.jsonc`. It never reads or
writes production data or production's Litestream backups.

1. Create the bucket:

   ```sh
   npx wrangler r2 bucket create marge-blobs-staging
   ```

   Create an R2 API token scoped to `marge-blobs-staging` only.

2. Set secrets for the staging environment. Secrets are per environment, so
   every `secret put` needs `--env staging`:

   ```sh
   npx wrangler secret put R2_ENDPOINT --env staging
   npx wrangler secret put R2_BUCKET --env staging            # marge-blobs-staging
   npx wrangler secret put R2_ACCESS_KEY_ID --env staging
   npx wrangler secret put R2_SECRET_ACCESS_KEY --env staging
   npx wrangler secret put CORS_ORIGIN --env staging          # https://marge-staging.<account>.workers.dev
   npx wrangler secret put PAYSTACK_SECRET_KEY --env staging  # sk_test_...
   npx wrangler secret put VAPID_PUBLIC_KEY --env staging
   npx wrangler secret put VAPID_PRIVATE_KEY --env staging
   npx wrangler secret put VAPID_SUBJECT --env staging
   # optional
   npx wrangler secret put RESEND_API_KEY --env staging
   npx wrangler secret put RESEND_FROM --env staging
   npx wrangler secret put GOOGLE_CLIENT_ID --env staging
   npx wrangler secret put PAYSTACK_BOOK_CLUB_PLAN_CODE --env staging
   npx wrangler secret put PAYSTACK_BOOK_CLUB_YEARLY_PLAN_CODE --env staging
   ```

   **The four `R2_*` secrets are required.** Container disk is wiped whenever
   the container sleeps (after 30 idle minutes) or restarts; Litestream on R2
   is what brings the database back. Without them staging loses every account,
   Circle and note on each restart.

3. Put staging's browser build values in `.env.staging` (git-ignored), for
   example `VITE_GOOGLE_CLIENT_ID=...`, and add the staging URL to the Google
   OAuth client's authorized origins.

4. Deploy:

   ```sh
   npm run deploy:staging   # vite build --mode staging && wrangler deploy --env staging
   ```

   Check `https://marge-staging.<account>.workers.dev/api/health`.

**Sign-in without Resend.** If `RESEND_API_KEY` is not set, sign-in codes are
not emailed; the server prints them to its log instead. Read them with
`npx wrangler tail --env staging`. Never run production this way.

**Paid tiers on staging.** Use Paystack test mode (`sk_test_...`) and Paystack's
test cards. Point a test-mode webhook at
`https://<staging-host>/api/paystack/webhook`.

**Restore drill.** Run the `Restore drill` workflow once against the staging
bucket before relying on backups.
