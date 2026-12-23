import { Container, getContainer } from '@cloudflare/containers';

/**
 * Edge bindings. `MARGE_CONTAINER` is the singleton Durable Object that owns the
 * Node/SQLite process; `ASSETS` is Workers Static Assets (./dist).
 *
 * The optional strings mirror `wrangler secret put` names and are forwarded into
 * the container process by `MargeContainer.envVars`.
 */
export interface Env {
  ASSETS: Fetcher;
  MARGE_CONTAINER: DurableObjectNamespace<MargeContainer>;
  MARGE_BLOBS: R2Bucket;
  NODE_ENV?: string;
  CORS_ORIGIN?: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_BOOK_CLUB_PLAN_CODE?: string;
  PAYSTACK_BOOK_CLUB_YEARLY_PLAN_CODE?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  GOOGLE_CLIENT_ID?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  R2_ENDPOINT?: string;
  R2_BUCKET?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  MARGE_TELEMETRY_PEPPER?: string;
  LIBRARY_MASTER_KEY?: string;
  TURN_URLS?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
  OPENAI_API_KEY?: string;
}

/** Secrets the Node process needs. Empty values are omitted, not sent blank. */
export function containerEnv(env: Env): Record<string, string> {
  const forwarded = [
    'CORS_ORIGIN',
    'PAYSTACK_SECRET_KEY',
    // Without the plan codes, Book Club Pro checkouts are one-off charges, not subscriptions.
    'PAYSTACK_BOOK_CLUB_PLAN_CODE',
    'PAYSTACK_BOOK_CLUB_YEARLY_PLAN_CODE',
    'RESEND_API_KEY',
    'RESEND_FROM',
    'GOOGLE_CLIENT_ID',
    'VAPID_PUBLIC_KEY',
    'VAPID_PRIVATE_KEY',
    'VAPID_SUBJECT',
    'R2_ENDPOINT',
    'R2_BUCKET',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'TURN_URLS',
    'TURN_USERNAME',
    'TURN_CREDENTIAL',
    'OPENAI_API_KEY',
    'MARGE_TELEMETRY_PEPPER',
    // Without it library sync is off. Changing it makes every synced library unreadable.
    'LIBRARY_MASTER_KEY',
  ] as const;

  const vars: Record<string, string> = {
    NODE_ENV: 'production',
    SERVE_STATIC: '1',
    PORT: '8787',
    DB_PATH: '/data/marge.sqlite',
  };
  for (const key of forwarded) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) vars[key] = value;
  }
  return vars;
}

/**
 * One container, one SQLite writer. max_instances = 1 in wrangler.jsonc keeps the
 * single-writer invariant; the container idles out after 30 minutes of no traffic.
 * Litestream restores /data/marge.sqlite from R2 on every cold start.
 */
export class MargeContainer extends Container<Env> {
  defaultPort = 8787;
  sleepAfter = '30m';
  enableInternet = true;

  constructor(ctx: DurableObjectState<Env>, env: Env) {
    super(ctx, env);
    this.envVars = containerEnv(env);
  }
}

/** True for everything that must hit the container instead of the asset store. */
function isContainerRoute(url: URL): boolean {
  const { pathname } = url;
  if (pathname === '/ws' || pathname.startsWith('/ws/')) return true;
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  // The app shell injects per-Circle / per-Edition Open Graph tags, so root
  // requests that carry a share target are rendered by the container too.
  if (pathname === '/' && (url.searchParams.has('join') || url.searchParams.has('edition'))) {
    return true;
  }
  return false;
}

/**
 * Wrangler caps one static asset at 25 MiB. The ONNX Runtime wasm for the
 * optional whisper worker is ~25.6 MiB, so Vite lists it in dist/.assetsignore
 * and we serve that one file from the container (which ships the full dist/).
 * Every other /assets/* file still comes straight from the edge.
 */
function isContainerAsset(url: URL): boolean {
  return /^\/assets\/ort-wasm-.*\.wasm$/.test(url.pathname);
}

/**
 * Adds the public URL headers the Node app uses to build absolute og:image URLs.
 * Cookies, Authorization, Origin and every other client header are preserved.
 */
function forContainer(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
  return new Request(request, { headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (isContainerRoute(url) || isContainerAsset(url)) {
      const container = getContainer(env.MARGE_CONTAINER);
      // WebSocket upgrades must go through untouched: rebuilding the Request can
      // drop the Upgrade/Connection handshake that ws needs.
      if (url.pathname === '/ws' || url.pathname.startsWith('/ws/')) {
        return container.fetch(request);
      }
      return container.fetch(forContainer(request));
    }

    // /assets/*, /icons/*, /fonts/*, /sw.js, /manifest.webmanifest, / and any
    // other build output are served from the nearest Cloudflare PoP (LOS
    // included) without waking the container.
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
