# Deploying Marge on 100% Cloudflare

Marge ships as one Cloudflare Worker that serves static assets at the edge and
forwards `/api/*`, `/ws` and dynamic share links to a single Cloudflare Container
running Node 22 + SQLite. Litestream continuously replicates the SQLite WAL to R2
and restores it on every cold start. No Fly.io, no VPS, no external database.

**What you need:** a Cloudflare account on the Workers Paid plan (Containers
require it), Node 22+, and this repo checked out. Wrangler builds the container
image with Docker, so either run Docker locally or use the GitHub Actions
workflow in [Deploying without local Docker](#deploying-without-local-docker-github-actions).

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

The Worker forwards these into the container. Set only the ones you use, but
**the four `R2_*` secrets, `CORS_ORIGIN`, and the Paystack secrets you rely on
must be set before deploying**:

```sh
# Required for persistence: Litestream restore + blob storage. Without these,
# container disk is wiped on every sleep/restart and the database is lost.
npx wrangler secret put R2_ENDPOINT
npx wrangler secret put R2_BUCKET          # marge-blobs
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
# Required in production: cookie-backed CORS allowlist (exact https origin).
# Empty reflects any origin with credentials, which is for local dev only.
npx wrangler secret put CORS_ORIGIN        # e.g. https://marge.app
# Billing. Plan codes are required for Book Club Pro subscriptions to renew;
# without them checkout is a one-off charge.
npx wrangler secret put PAYSTACK_SECRET_KEY
npx wrangler secret put PAYSTACK_BOOK_CLUB_PLAN_CODE
npx wrangler secret put PAYSTACK_BOOK_CLUB_YEARLY_PLAN_CODE
# Sign-in, email and push
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put RESEND_FROM
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT
# optional
npx wrangler secret put TURN_URLS
npx wrangler secret put TURN_USERNAME
npx wrangler secret put TURN_CREDENTIAL
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put LIBRARY_MASTER_KEY       # only with library sync, see below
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

No Docker on your machine? Use the [GitHub Actions workflow](#deploying-without-local-docker-github-actions) below.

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
`litestream replicate` with 7-day retention. Every start begins a new backup set (a Litestream
"generation"), so `scripts/restore-database.sh` asks R2 for the newest one instead of letting
Litestream check each in turn. If that fails, Litestream searches them all. If backups exist and none
can be restored, the server does not start, so an empty database never replaces a real one.

Litestream's own cleaning needs longer than the server is usually awake, so 20 seconds after each
start `server/backups.ts` deletes the sets last written over 7 days before the newest one. The newest
is always kept. Nothing is cleared while the server sleeps, so if nobody uses Marge for a while, old
sets go at the next start.

## Deploying without local Docker (GitHub Actions)

`.github/workflows/deploy.yml` builds and deploys from a GitHub-hosted
`ubuntu-latest` runner, which already has Docker. Nothing is built or stored
on your machine.

1. Create a Cloudflare API token: Dashboard → My Profile → API Tokens →
   Create Token → **Edit Cloudflare Workers** template, and add
   **Account → Workers Containers: Edit** if it is not included. Copy the token.
2. In the GitHub repo, go to Settings → Environments and create `staging` and
   `production` (optionally add required reviewers to `production`).
   For each environment add:
   - secret `CLOUDFLARE_API_TOKEN`
   - secret `CLOUDFLARE_ACCOUNT_ID`
   - variable `VITE_GOOGLE_CLIENT_ID` (baked into that environment's build)
   - variable `VITE_LIBRARY_SYNC`, set to `1` to turn library sync on (see [Library sync](#library-sync))
3. Run it from Actions → **Deploy** → Run workflow and pick the environment,
   or from the CLI:

   ```sh
   gh workflow run deploy.yml -f environment=staging
   gh workflow run deploy.yml -f environment=production
   ```

The workflow runs `npm ci`, builds with `npm run build:staging` for staging or
`npm run build` for production, then runs `wrangler deploy` (with
`--env staging` for staging). Buckets (`wrangler r2 bucket create`) and Worker
secrets (`wrangler secret put`) still need to be created once; those commands
do not need Docker.

## Staying inside the $5 plan

Cloudflare has no hard spending cap for Containers or R2: past the included amounts it bills. These
limits stop Marge first. The included amounts belong to the whole account, so staging and production
share them. `cloudflare/plan.test.ts` fails if both together could go past 90% of what is included.

**The server only wakes to sync.** Books, notes and progress are saved on the reader's device. An
open Circle book syncs when it is opened, about 30 seconds after a note is written, when the reader
leaves, and on a return if the last sync was over 15 minutes ago. While pages turn, the app asks at
most every 2 minutes whether the Circle has anything new. The Worker answers that itself
(`GET /api/groups/:id/news`), and the server wakes only if a friend's note is waiting. The shelf asks
about Circles and notifications at most every 15 minutes, and only when someone comes to it. Nothing
runs against the server on a timer while people read. The reading place is passed between a reader's
devices by the Worker's Durable Object (`POST /api/library/places`), which never starts the server. It
is at most about 120 small requests per hour of reading; the plan includes 1 million a month. The container sleeps 2 minutes after its last request, or within about 13 if a cancelled request
is still counted as open. Do not
turn on `liveStage` or `chapterLounge` without planning for this: they hold a connection open, and
an open connection keeps the server awake.

| Setting (`vars` in `wrangler.jsonc`) | Production | Staging |
| --- | --- | --- |
| `SERVER_HOURS_PER_MONTH` | 8 | 14 |
| `STORAGE_LIMIT_GB` | 6 | 2 |

Staging has the larger share while production is not running. Swap them back before it launches.

The server is Cloudflare's `basic` size (1 GiB of memory), so the 25 GiB-hours included are 25 hours
awake. A 512 MiB server would double that, but Cloudflare refuses custom sizes under 1 vCPU with the
scheduling this app uses. Its newer `durable_object` scheduling allows them, but needs a replacement
container application and Durable Object class.

- **At the hours limit** the server stays asleep until older days drop out of the count. Reading,
  notes and highlights go on working. Notes wait on the device and are sent later. Signed Paystack
  webhooks still get through, on 10% held back for them.
- **At the storage limit** new uploads are refused and everything else goes on working. One reader
  can keep at most 500 MB of synced books.
- `GET /api/server-hours` shows the hours used and the limit. Asking does not wake the server.

The meter starts at zero when first deployed, so it does not know about hours used before that. Add
a budget alert in the Cloudflare dashboard (Billing) as a second check.

## Library sync

Off unless both are set. The server alone changes nothing readers see.

1. `LIBRARY_MASTER_KEY`, a Worker secret of 32 random bytes in base64. Create it once per
   environment and never reuse staging's in production:

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   npx wrangler secret put LIBRARY_MASTER_KEY --env staging   # leave out --env for production
   ```

   **Save it in a password manager before anyone uses sync. Never change it afterwards.** It
   unlocks every reader's synced library and is not in the database or its backups. If it is lost,
   the synced copies cannot be opened again. Books on readers' devices are not affected.

2. `VITE_LIBRARY_SYNC=1` as a GitHub environment variable, or in `.env.staging` for a local
   deploy. It is baked in at build time, so deploy again after changing it.

It also needs the `R2_*` secrets: without them the server refuses book uploads. Update the
landing and privacy pages before turning it on in production: they say books are never uploaded.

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
   the container sleeps (after 2 idle minutes) or restarts; Litestream on R2
   is what brings the database back. Without them staging loses every account,
   Circle and note on each restart.

3. Put staging's browser build values in `.env.staging` (git-ignored), for
   example `VITE_GOOGLE_CLIENT_ID=...`, or set the `VITE_GOOGLE_CLIENT_ID`
   GitHub environment variable if deploying through the workflow. Add the
   staging URL to the Google OAuth client's authorized origins.

4. Deploy (choose one):

   ```sh
   npm run deploy:staging   # vite build --mode staging && wrangler deploy --env staging
   # or, without local Docker:
   gh workflow run deploy.yml -f environment=staging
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
