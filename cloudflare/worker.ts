import { Container, getContainer } from '@cloudflare/containers';
import { GUEST_ENTITLEMENTS, SESSION_COOKIE } from '../src/core/guestAccount';
import { LIBRARY_PLACES_PATH } from '../src/core/librarySync/protocol';
import { PlaceRelay } from './placeRelay';
import {
  hoursSetting,
  isSignedByPaystack,
  RESTING_HEADER,
  restingResponse,
  ServerHours,
  type HoursRecord,
} from './serverHours';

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
  /** Hours this environment's server may be awake in any 31 days. See wrangler.jsonc. */
  SERVER_HOURS_PER_MONTH?: string;
  STORAGE_LIMIT_GB?: string;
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
    'STORAGE_LIMIT_GB',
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

const HOURS_KEY = 'marge:server-hours';
/** Longer than any real request takes, even a large upload on a slow phone. */
const QUIET_MS = 10 * 60_000;
const MAX_PAYMENT_BYTES = 256 * 1024;
const NOTES_PATH = /^\/api\/groups\/([^/]{1,200})\/annotations$/;
const NEWS_PATH = /^\/api\/groups\/([^/]{1,200})\/news$/;
/** Any address of one Circle: the server says when an answer there is news. */
const CIRCLE_PATH = /^\/api\/groups\/([^/]{1,200})(?:\/|$)/;
const newsKey = (circle: string) => `marge:news:${circle}`;

/**
 * One container, one SQLite writer. max_instances = 1 in wrangler.jsonc keeps the
 * single-writer invariant; the container idles out after 2 minutes of no traffic, since the
 * app only calls it to sync.
 * Litestream restores /data/marge.sqlite from R2 on every cold start.
 *
 * It also counts the hours the container is awake, and refuses to go past the limit.
 */
export class MargeContainer extends Container<Env> {
  defaultPort = 8787;
  sleepAfter = '2m';
  enableInternet = true;
  private hours: ServerHours;
  private savedAt = 0;
  /** A payment message let through while resting gets this long to finish. */
  private paymentUntil = 0;
  /** When this object last passed a request on. Null until it has. */
  private lastRequestAt: number | null = null;
  /** A live connection can be quiet and still in use, so only the hours limit ends it. */
  private hadLiveConnection = false;
  private relay: PlaceRelay;

  constructor(ctx: DurableObjectState<Env>, env: Env) {
    super(ctx, env);
    this.envVars = containerEnv(env);
    this.relay = new PlaceRelay(ctx.storage, env.LIBRARY_MASTER_KEY);
    const limit = hoursSetting(env.SERVER_HOURS_PER_MONTH);
    this.hours = new ServerHours(limit);
    void ctx.blockConcurrencyWhile(async () => {
      this.hours = new ServerHours(limit, await ctx.storage.get<HoursRecord>(HOURS_KEY));
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const now = Date.now();
    // Answered here, so it works while the server sleeps or rests, and never wakes it.
    if (new URL(request.url).pathname === LIBRARY_PLACES_PATH) return this.relay.handle(request, now);
    await this.countHours(now);
    if (this.hours.record.resting) {
      const payment = await this.paymentToLetThrough(request, now);
      if (!payment) return restingResponse(now, this.hours.resumesAt(now));
      request = payment;
    }
    if (!this.ctx.container?.running) {
      this.hours.begin(now);
      await this.saveHours(now);
    }
    const { pathname } = new URL(request.url);
    this.lastRequestAt = now;
    if (pathname === '/ws' || pathname.startsWith('/ws/')) this.hadLiveConnection = true;
    const response = await super.fetch(request);
    await this.relay
      .watch(request, response, now)
      .catch((err) => console.warn('[marge] Could not update the place relay:', err));
    const savedIn = NOTES_PATH.exec(pathname)?.[1];
    const circle =
      savedIn && request.method === 'POST' && response.ok
        ? savedIn
        : response.headers.has('x-marge-circle-news') && CIRCLE_PATH.exec(pathname)?.[1];
    if (circle) {
      await this.ctx.storage.put(newsKey(circle), crypto.randomUUID());
    }
    return response;
  }

  /**
   * Changes whenever a note is saved, someone joins, or the Circle is archived, so the app can ask "anything new?" while
   * someone reads. Never starts the container. Random, so it tells nothing about the notes.
   */
  async newsMarker(circle: string): Promise<string> {
    return (await this.ctx.storage.get<string>(newsKey(circle))) ?? '';
  }

  /** The library runs this at least every 3 minutes while the container is awake. */
  override async alarm(props: Parameters<Container<Env>['alarm']>[0]): Promise<void> {
    const now = Date.now();
    await this.countHours(now);
    // An open circle keeps the container from ever going idle, so it is stopped here.
    if (this.hours.record.resting && this.ctx.container?.running && now >= this.paymentUntil) {
      console.warn('[marge] Monthly server hours are used up. Stopping the server.');
      await this.stop();
    } else if (this.isForgotten(now)) {
      console.warn('[marge] No requests for 10 minutes. Stopping the server.');
      await this.stop();
    }
    return super.alarm(props);
  }

  /**
   * The library never sleeps while it thinks a request is open, and a request the reader cancels
   * while the server is starting can stay open in its count for good.
   */
  private isForgotten(now: number): boolean {
    return (
      this.ctx.container?.running === true &&
      !this.hadLiveConnection &&
      this.lastRequestAt !== null &&
      now - this.lastRequestAt >= QUIET_MS
    );
  }

  override async onStop(): Promise<void> {
    const now = Date.now();
    this.hadLiveConnection = false;
    this.hours.count(now, false);
    await this.saveHours(now);
  }

  /** For GET /api/server-hours. Never starts the container. */
  async hoursReport(): Promise<{ used_hours: number; limit_hours: number; resting: boolean }> {
    const now = Date.now();
    await this.countHours(now);
    return {
      used_hours: Math.round((this.hours.used(now) / 3_600_000) * 100) / 100,
      limit_hours: hoursSetting(this.env.SERVER_HOURS_PER_MONTH),
      resting: this.hours.record.resting,
    };
  }

  private async countHours(now: number): Promise<void> {
    const { countedTo, resting } = this.hours.record;
    this.hours.count(now, this.ctx.container?.running === true);
    const changed =
      resting !== this.hours.record.resting ||
      (countedTo === null) !== (this.hours.record.countedTo === null);
    // Nothing is lost in between: counting carries on from the last moment that was saved.
    if (changed || (this.hours.record.countedTo !== null && now - this.savedAt > 30_000)) {
      await this.saveHours(now);
    }
  }

  private async saveHours(now: number): Promise<void> {
    this.savedAt = now;
    await this.ctx.storage.put(HOURS_KEY, this.hours.record);
  }

  /** Paystack only retries for 72 hours, and a renewal it cannot deliver is a plan someone paid for. */
  private async paymentToLetThrough(request: Request, now: number): Promise<Request | null> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/api/paystack/webhook') {
      return null;
    }
    if (!this.hours.hasPaymentReserve(now)) return null;
    if (!(Number(request.headers.get('content-length')) <= MAX_PAYMENT_BYTES)) return null;
    const body = await request.arrayBuffer();
    const signature = request.headers.get('x-paystack-signature');
    if (!(await isSignedByPaystack(body, signature, this.env.PAYSTACK_SECRET_KEY))) return null;
    this.paymentUntil = now + 60_000;
    return new Request(request.url, { method: 'POST', headers: request.headers, body });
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
 * A person opening an invite. The preview tags are only read by chat apps, which do not say they
 * are opening a page, so a reader's browser gets the app from the edge and the container sleeps on.
 */
function isInviteOpenedByReader(request: Request, url: URL): boolean {
  return (
    request.method === 'GET' &&
    url.pathname === '/' &&
    url.searchParams.has('join') &&
    request.headers.get('sec-fetch-dest') === 'document' &&
    !/bot|crawl|spider|preview|facebookexternalhit|whatsapp/i.test(
      request.headers.get('user-agent') ?? ''
    )
  );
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

/** Someone with no session is a guest. Answering that here leaves the container asleep. */
function isGuestAccountCheck(request: Request, url: URL): boolean {
  return (
    request.method === 'GET' &&
    url.pathname === '/api/auth/me' &&
    !request.headers.has('authorization') &&
    !(request.headers.get('cookie') ?? '').includes(`${SESSION_COOKIE}=`)
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (isGuestAccountCheck(request, url)) {
      return Response.json(
        { user: null, entitlements: GUEST_ENTITLEMENTS },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (request.method === 'GET' && url.pathname === '/api/server-hours') {
      return Response.json(await getContainer(env.MARGE_CONTAINER).hoursReport(), {
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const newsCircle = NEWS_PATH.exec(url.pathname)?.[1];
    if (request.method === 'GET' && newsCircle) {
      const marker = await getContainer(env.MARGE_CONTAINER).newsMarker(newsCircle);
      return Response.json({ marker }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (isInviteOpenedByReader(request, url)) {
      return env.ASSETS.fetch(new Request(new URL('/', url), request));
    }

    if (isContainerRoute(url) || isContainerAsset(url)) {
      const container = getContainer(env.MARGE_CONTAINER);
      // WebSocket upgrades must go through untouched: rebuilding the Request can
      // drop the Upgrade/Connection handshake that ws needs.
      if (url.pathname === '/ws' || url.pathname.startsWith('/ws/')) {
        return container.fetch(request);
      }
      const response = await container.fetch(forContainer(request));
      // A shared link still opens the app while the server rests, without its own preview.
      if (url.pathname === '/' && response.headers.has(RESTING_HEADER)) {
        return env.ASSETS.fetch(new Request(new URL('/', url)));
      }
      return response;
    }

    // /assets/*, /icons/*, /fonts/*, /sw.js, /manifest.webmanifest, / and any
    // other build output are served from the nearest Cloudflare PoP (LOS
    // included) without waking the container.
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
