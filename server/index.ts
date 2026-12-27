import crypto from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as webpush from 'web-push';
import { WebSocket, WebSocketServer } from 'ws';
import { invitePath } from '../src/core/inviteLink';
import { matchMentionedMembers } from '../src/core/mentions';
import { isCompleteAnchor, sanitizeContinuation } from '../src/core/passage';
import { isDiscoverCategory } from '../src/core/discover';
import {
  createServerRepository,
  hashCircleCalendarToken,
  SESSION_TTL_MS,
  type GroupMode,
  type GroupRecord,
  type MemberRecord,
  type NotificationPrefsRecord,
  type NotificationRecord,
  type PaymentRecord,
  type PlanTier,
  type PublishedEditionRecord,
  type PushSubscriptionRecord,
  type RevisionMigrationItemInput,
  type RevisionMigrationRecord,
  type ServerRepository,
  type UserRecord,
} from './db';
import { parseMasterKey } from './libraryCrypto';
import {
  createDiskLibraryFiles,
  createLibraryRoutes,
  createR2LibraryFiles,
  type LibraryFiles,
} from './libraryRoutes';
import { signR2Request } from './r2Signer';
import { createStorageLimit, measureBucket, storageLimitBytes } from './storageLimit';
import { GUEST_ENTITLEMENTS, SESSION_COOKIE } from '../src/core/guestAccount';
import {
  buildCircleCalendarFeed,
  normalizeReadingPlan,
  validateSessionFields,
  SESSION_MAX_END_AT_MS,
} from './circleRhythm';
import {
  aggregatePromptResponses,
  assembleRevisionDigest,
  authorize,
  editDigest,
  isBlockUnlockedForReader,
  migratePassagePrompt,
  publishRevisionDigest,
  transitionReaderFeedback,
  validateDigestGrounding,
  type AuthorFeedbackRole,
  type DigestAssemblyInput,
  type PromptResponse,
  type PromptResponseType,
  type ReaderFeedbackRecord,
  type ReaderFeedbackStatus,
  type RevisionDigest,
} from '../src/core/authorFeedback';
import type { CanonicalDocument } from '../src/core/types';
import {
  feedbackStatusToApi,
  passagePromptToApi,
  passagePromptToCore,
  promptResponseToApi,
  promptResponseToCore,
  revisionDigestToApi,
  revisionDigestToCore,
  type FeedbackTargetKind,
  type PassagePromptRecord,
  type ReaderFeedbackStatusRecord,
} from './authorFeedbackDb';

export interface GoogleIdentity {
  sub: string;
  email: string;
  name?: string | null;
  picture?: string | null;
  aud?: string | null;
}

/** Everything needed to sign requests against a Cloudflare R2 / S3 bucket. */
export interface R2Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** R2 uses `auto`; S3 uses the bucket region. */
  region?: string;
}

/** R2's free/pro storage ceilings per Circle, in bytes. */
export const FREE_CIRCLE_STORAGE_BYTES = 50 * 1024 * 1024;
export const PRO_CIRCLE_STORAGE_BYTES = 500 * 1024 * 1024;

export interface MargeServerOptions {
  dbPath?: string;
  blobsDir?: string;
  port?: number;
  /**
   * Built SPA directory for single-process deployments. Defaults to ./dist when
   * SERVE_STATIC=1. When set, the server delivers index.html (with dynamic link
   * previews) and static assets for non-API routes.
   */
  staticDir?: string;
  paystackSecretKey?: string;
  openaiApiKey?: string;
  /**
   * Legacy worker-proxy bucket URL. Only meant for dev/worker-proxy setups: the
   * production path is signed R2 via `r2Config` / the R2_* environment variables.
   */
  r2BucketUrl?: string;
  /** Injectable R2 configuration for tests. Falls back to the R2_* env vars. */
  r2Config?: R2Config;
  /**
   * Seals every reader's library key: 32 bytes as base64 or hex. Falls back to
   * LIBRARY_MASTER_KEY. Without it, library sync is off.
   */
  libraryMasterKey?: string;
  /** Room for all stored files. Falls back to STORAGE_LIMIT_GB, then to 2 GB. */
  storageLimitBytes?: number;
  /** Per-IP sliding-window limit per minute on /api/* routes (0 disables). Default 300. */
  rateLimitPerMinute?: number;
  /**
   * WebSocket ping/pong heartbeat interval in milliseconds. Keeps mobile carrier
   * CGNATs from silently dropping reading sessions. 0 disables. Default 25_000.
   */
  wsHeartbeatMs?: number;
  /** Google OAuth web client id. Falls back to GOOGLE_CLIENT_ID. */
  googleClientId?: string;
  /** Injectable Google verifier for unit tests. Defaults to Google's tokeninfo endpoint. */
  googleTokenVerifier?: (idToken: string) => Promise<GoogleIdentity | null>;
  /** Resend API key. Falls back to RESEND_API_KEY. */
  resendApiKey?: string;
  /** Verified sender for OTP emails. Falls back to RESEND_FROM. */
  resendFrom?: string;
  /** Hosting a new Circle requires a signed-in session. Defaults to false for API compatibility. */
  requireAuth?: boolean;
  /** VAPID public key for Web Push. Falls back to VAPID_PUBLIC_KEY. */
  vapidPublicKey?: string;
  /** VAPID private key for Web Push. Falls back to VAPID_PRIVATE_KEY. */
  vapidPrivateKey?: string;
  /** VAPID subject (a mailto: or https: URL). Falls back to VAPID_SUBJECT. */
  vapidSubject?: string;
  /** Injectable push transport for tests, so no network request leaves the process. */
  pushDispatcher?: PushDispatcher;
  /**
   * TURN relay URLs for Live Voice (Cloudflare Calls, Metered TURN, …). Accepts an
   * array or a comma-separated string. Falls back to TURN_URLS.
   */
  turnServers?: string | string[];
  /** TURN credential username. Falls back to TURN_USERNAME. */
  turnUsername?: string;
  /** TURN credential (static secret or short-lived token). Falls back to TURN_CREDENTIAL. */
  turnCredential?: string;
}

/** One RTCIceServer entry as returned by GET /api/webrtc/ice-servers. */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** The payload the service worker turns into a visible notification. */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
  kind: string;
  groupId?: string | null;
}

export interface PushDispatchResult {
  ok: boolean;
  statusCode?: number;
  /** Set when the push service says the subscription no longer exists. */
  shouldPrune?: boolean;
}

export type PushDispatcher = (
  subscription: PushSubscriptionRecord,
  payload: PushPayload
) => Promise<PushDispatchResult> | PushDispatchResult;

/** What a notification event carries before it is stored. */
export interface NotificationEvent {
  kind: string;
  title: string;
  body: string;
  url: string;
  groupId?: string | null;
}

export type EntitlementTier = 'guest' | 'free' | 'book_club_pro';

export interface Entitlements {
  tier: EntitlementTier;
  pro_expires_at: number | null;
  max_hosted_circles: number;
  max_circle_members: number;
  max_voice_memos_per_circle: number;
}

export { GUEST_ENTITLEMENTS };

const FREE_ENTITLEMENTS: Omit<Entitlements, 'pro_expires_at'> = {
  tier: 'free',
  max_hosted_circles: 1,
  max_circle_members: 3,
  max_voice_memos_per_circle: 5,
};

const PRO_ENTITLEMENTS: Omit<Entitlements, 'pro_expires_at'> = {
  tier: 'book_club_pro',
  max_hosted_circles: 25,
  max_circle_members: 50,
  max_voice_memos_per_circle: 100,
};

function entitlementsFor(user: UserRecord | null, now = Date.now()): Entitlements {
  if (!user) return { ...GUEST_ENTITLEMENTS };
  const pro = user.pro_expires_at != null && user.pro_expires_at > now;
  if (pro) return { ...PRO_ENTITLEMENTS, pro_expires_at: user.pro_expires_at };
  return { ...FREE_ENTITLEMENTS, pro_expires_at: user.pro_expires_at ?? null };
}

/** Maps a notification kind onto the category toggle the reader controls. */
function notificationPrefAllows(prefs: NotificationPrefsRecord, kind: string): boolean {
  switch (kind) {
    case 'reply':
    case 'mention':
      return prefs.replies;
    case 'annotation':
      return prefs.circle_activity;
    case 'live_stage':
      return prefs.live_stage;
    case 'join_blocked':
    case 'revision':
      return prefs.host_alerts;
    default:
      return true;
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REQUEST_WINDOW_MS = 15 * 60 * 1000;
const OTP_REQUEST_MAX = 5;

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

/** True for /api/blobs/library and anything under it, however the slash is written. */
function isLibraryBlobPath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // A malformed address is judged as it stands.
  }
  return /^\/api\/blobs\/+library(?:[\\/]|$)/i.test(decoded);
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** Reported by /api/health. Reads package.json once, with an env override. */
function resolveAppVersion(): string {
  const fromEnv = process.env.MARGE_VERSION?.trim();
  if (fromEnv) return fromEnv;
  try {
    const pkg = JSON.parse(
      readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
    ) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // The image may not ship package.json (or cwd may differ in tests).
  }
  return process.env.npm_package_version ?? '0.1.0';
}

const APP_VERSION = resolveAppVersion();

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

async function defaultGoogleVerifier(idToken: string): Promise<GoogleIdentity | null> {
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
  );
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof data.sub !== 'string' || !data.sub) return null;
  if (typeof data.email !== 'string' || !data.email) return null;
  if (data.email_verified === false || data.email_verified === 'false') return null;
  return {
    sub: data.sub,
    email: data.email,
    name: typeof data.name === 'string' ? data.name : null,
    picture: typeof data.picture === 'string' ? data.picture : null,
    aud: typeof data.aud === 'string' ? data.aud : null,
  };
}

function otpEmailHtml(code: string): string {
  return `<div style="font-family:system-ui,sans-serif;color:#1c1917;line-height:1.5">
    <p>Your Marge sign-in code:</p>
    <p style="font-size:28px;letter-spacing:0.3em;font-weight:700">${code}</p>
    <p style="color:#78716c;font-size:13px">This code expires in 10 minutes. If you did not request it, ignore this email.</p>
  </div>`;
}

const PAYSTACK_PRICING_KOBO: Record<Exclude<PlanTier, 'free'>, number> = {
  book_club_pro: 200000, // ₦2,000/mo
  author_pass: 1500000, // ₦15,000/manuscript
};

const BOOK_CLUB_PRO_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const AUTHOR_PASS_PERIOD_MS = 90 * 24 * 60 * 60 * 1000;

/** Every paid SKU the server can fulfil. Prices are in kobo. */
export type BillingSku =
  | 'book_club_pro_monthly'
  | 'book_club_pro_yearly'
  | 'author_pass'
  | 'edition_purchase';

export const BILLING_SKU_PRICING_KOBO: Record<
  Exclude<BillingSku, 'edition_purchase'>,
  number
> = {
  book_club_pro_monthly: 200000, // ₦2,000 / 30 days
  book_club_pro_yearly: 2000000, // ₦20,000 / 365 days (2 months free)
  author_pass: 1500000, // ₦15,000 / manuscript
};

export const BILLING_SKU_DURATION_DAYS: Record<
  Exclude<BillingSku, 'edition_purchase'>,
  number
> = {
  book_club_pro_monthly: 30,
  book_club_pro_yearly: 365,
  author_pass: 90,
};

export const EDITION_PRICE_MIN_KOBO = 100000; // ₦1,000
export const EDITION_PRICE_MAX_KOBO = 1000000; // ₦10,000

/** Bank Transfer, OPay/PalmPay (mobile money), USSD and Cards all at once. */
export const PAYSTACK_CHANNELS = ['bank_transfer', 'card', 'ussd', 'mobile_money'];

function isBillingSku(value: unknown): value is BillingSku {
  return (
    value === 'book_club_pro_monthly' ||
    value === 'book_club_pro_yearly' ||
    value === 'author_pass' ||
    value === 'edition_purchase'
  );
}

function legacyTierSku(tier: unknown): Exclude<BillingSku, 'edition_purchase'> | null {
  if (tier === 'author_pass') return 'author_pass';
  if (tier === 'book_club_pro') return 'book_club_pro_monthly';
  return null;
}

function skuPlanTier(sku: BillingSku): PlanTier {
  if (sku === 'author_pass') return 'author_pass';
  if (sku === 'edition_purchase') return 'free';
  return 'book_club_pro';
}

function addDays(baseMs: number, days: number): number {
  return baseMs + days * 24 * 60 * 60 * 1000;
}

function sanitizeBlobKey(rawKey: string): string {
  const base = path.basename(decodeURIComponent(rawKey));
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error('Invalid blob key');
  }
  return safe;
}

const DEFAULT_JSON_MAX_BYTES = 512 * 1024;
const LARGE_BODY_MAX_BYTES = 25 * 1024 * 1024;

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function readRawBody(
  req: http.IncomingMessage,
  maxBytes = DEFAULT_JSON_MAX_BYTES
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new HttpError(413, 'Payload too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(record[k])}`).join(',')}}`;
}

async function verifyHostSignature(
  hostPublicJwkJson: string,
  payload: unknown,
  signatureHeader: string
): Promise<boolean> {
  try {
    const jwk = JSON.parse(hostPublicJwkJson) as JsonWebKey;
    const key = await crypto.webcrypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const padded =
      signatureHeader.replace(/-/g, '+').replace(/_/g, '/') +
      '==='.slice((signatureHeader.length + 3) % 4);
    const sigBytes = Buffer.from(padded, 'base64');
    const data = Buffer.from(canonicalStringify(payload), 'utf8');
    return await crypto.webcrypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBytes,
      data
    );
  } catch {
    return false;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(json);
}

/**
 * Tells the Worker that a Circle has changed in a way its readers should see soon, so their apps
 * ask again. Never for what an app sends on every sync, or apps would go on waking each other.
 */
function markCircleNews(res: http.ServerResponse): void {
  res.setHeader('x-marge-circle-news', '1');
}

/** Escapes text for safe use in HTML attributes and inline SVG text. */
function escapeHtmlAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A Circle or Living Edition reduced to the facts a link preview may reveal. */
interface LinkPreview {
  kind: 'circle' | 'edition';
  /** Group or edition id, used to build the og:image URL. */
  id: string;
  bookTitle: string;
  title: string;
  description: string;
  memberCount?: number;
  noteCount: number;
  creatorName?: string;
  priceLabel?: string;
}

const OG_IMAGE_WIDTH = 1200;
const OG_IMAGE_HEIGHT = 630;

/** Greedy word wrap for SVG headlines. Long single words are clipped, not split. */
function wrapSvgText(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= maxChars || !line) {
      line = candidate;
      continue;
    }
    lines.push(line);
    line = word;
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === 0) lines.push('Untitled');
  const lastIndex = lines.length - 1;
  if (lines[lastIndex].length > maxChars) {
    lines[lastIndex] = `${lines[lastIndex].slice(0, Math.max(1, maxChars - 1))}…`;
  }
  // Anything that did not fit is replaced by an ellipsis on the final line.
  const consumed = lines.reduce((total, current) => total + current.length, 0) + lines.length - 1;
  const whole = words.join(' ').length;
  if (consumed < whole && !lines[lastIndex].endsWith('…')) {
    lines[lastIndex] = `${lines[lastIndex].replace(/\s+\S*$/, '')}…`;
  }
  return lines;
}

/** Formats kobo as a compact Naira label without depending on ICU locale data. */
function formatNaira(kobo: number): string {
  const naira = Math.round(kobo / 100);
  return `₦${naira.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

/** The editorial 1200×630 SVG card served by /api/og-image. */
function renderOgImageSvg(preview: LinkPreview): string {
  const label =
    preview.kind === 'circle' ? 'MARGE · BOOK CLUB' : 'MARGE · LIVING EDITION';
  const titleLines = wrapSvgText(preview.bookTitle, 26, 3);
  const titleMarkup = titleLines
    .map(
      (line, index) =>
        `<text x="96" y="${244 + index * 78}" font-family="Georgia, 'Times New Roman', serif" font-size="68" font-weight="600" fill="#1C1917">${escapeHtmlAttr(line)}</text>`
    )
    .join('');

  const statLine =
    preview.kind === 'circle'
      ? `${preview.memberCount ?? 0} ${(preview.memberCount ?? 0) === 1 ? 'reader' : 'readers'} · ${preview.noteCount} margin ${preview.noteCount === 1 ? 'note' : 'notes'}`
      : `${preview.creatorName ?? 'A creator'} · ${preview.noteCount} ${preview.noteCount === 1 ? 'note' : 'notes'} · ${preview.priceLabel ?? 'Free'}`;
  const footNote =
    preview.kind === 'circle'
      ? 'Spoilers stay locked until you reach the page.'
      : 'A commentary track you can read beside the book.';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" viewBox="0 0 ${OG_IMAGE_WIDTH} ${OG_IMAGE_HEIGHT}" role="img" aria-label="${escapeHtmlAttr(preview.title)}">
  <rect width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="#FAF8F4"/>
  <rect x="40" y="40" width="${OG_IMAGE_WIDTH - 80}" height="${OG_IMAGE_HEIGHT - 80}" fill="none" stroke="#E7E0D5" stroke-width="2"/>
  <rect x="40" y="40" width="8" height="${OG_IMAGE_HEIGHT - 80}" fill="#B45309"/>
  <text x="96" y="128" font-family="'Helvetica Neue', Arial, sans-serif" font-size="18" font-weight="600" letter-spacing="4" fill="#92400E">${escapeHtmlAttr(label)}</text>
  ${titleMarkup}
  <line x1="96" y1="474" x2="${OG_IMAGE_WIDTH - 96}" y2="474" stroke="#E7E0D5" stroke-width="2"/>
  <text x="96" y="524" font-family="Georgia, 'Times New Roman', serif" font-size="30" fill="#44403C">${escapeHtmlAttr(statLine)}</text>
  <text x="96" y="566" font-family="'Helvetica Neue', Arial, sans-serif" font-size="20" fill="#78716C">${escapeHtmlAttr(footNote)}</text>
  <text x="${OG_IMAGE_WIDTH - 96}" y="566" text-anchor="end" font-family="'Helvetica Neue', Arial, sans-serif" font-size="20" font-weight="600" fill="#92400E">marge.app</text>
</svg>`;
}

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
};

export const WS_PROTOCOL = 'marge.v1';
const WS_CAPABILITY_PREFIX = 'cap.';
/** Close code for a socket refused for missing sign-in or membership. */
export const WS_CLOSE_UNAUTHORIZED = 4401;

/** Reads a guest capability offered as a `cap.<token>` WebSocket subprotocol. */
export function capabilityFromProtocols(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return null;
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value.startsWith(WS_CAPABILITY_PREFIX) && value.length > WS_CAPABILITY_PREFIX.length) {
      return value.slice(WS_CAPABILITY_PREFIX.length);
    }
  }
  return null;
}

/**
 * Parses a single `bytes=` range. Returns null when there is no usable range header
 * (serve the whole file), or 'unsatisfiable' when it starts past the end.
 */
export function parseByteRange(
  header: string | undefined,
  size: number
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  if (start >= size) return 'unsatisfiable';
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (end < start) return null;
  return { start, end };
}

function staticContentType(filePath: string): string {
  return STATIC_CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/** Replaces one meta tag (matched by property or name) and inserts the new value. */
function upsertMetaTag(html: string, key: string, content: string): string {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<meta\\b[^>]*(?:property|name)\\s*=\\s*["']${escapedKey}["'][^>]*>\\s*`,
    'gi'
  );
  const cleaned = html.replace(pattern, '');
  const tag = `<meta property="${escapeHtmlAttr(key)}" content="${escapeHtmlAttr(content)}" />`;
  if (/<\/head>/i.test(cleaned)) {
    return cleaned.replace(/<\/head>/i, `    ${tag}\n  </head>`);
  }
  return `${cleaned}\n${tag}`;
}

/** Swaps the document title for the preview's title. */
function replaceDocumentTitle(html: string, title: string): string {
  const tag = `<title>${escapeHtmlAttr(title)}</title>`;
  if (/<title\b[^>]*>[\s\S]*?<\/title>/i.test(html)) {
    return html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, tag);
  }
  return html.replace(/<\/head>/i, `    ${tag}\n  </head>`);
}

/** Injects accurate Open Graph tags into the app shell for one shared link. */
function injectLinkPreview(html: string, preview: LinkPreview | null, imageUrl: string | null): string {
  if (!preview || !imageUrl) return html;
  let output = replaceDocumentTitle(html, preview.title);
  output = upsertMetaTag(output, 'og:title', preview.title);
  output = upsertMetaTag(output, 'og:description', preview.description);
  output = upsertMetaTag(output, 'og:image', imageUrl);
  output = upsertMetaTag(output, 'og:image:width', String(OG_IMAGE_WIDTH));
  output = upsertMetaTag(output, 'og:image:height', String(OG_IMAGE_HEIGHT));
  output = upsertMetaTag(output, 'twitter:card', 'summary_large_image');
  output = upsertMetaTag(output, 'twitter:title', preview.title);
  output = upsertMetaTag(output, 'twitter:description', preview.description);
  output = upsertMetaTag(output, 'twitter:image', imageUrl);
  return output;
}

/**
 * CORS for cookie-backed sessions. A wildcard origin cannot carry credentials,
 * so reflect a concrete Origin, allow credentials and vary on Origin. The
 * wildcard is only safe when the caller sent no Origin at all.
 */
function corsHeaders(req: http.IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  const methods = 'GET, POST, PUT, DELETE, OPTIONS';
  const headers = 'Content-Type, Authorization, x-paystack-signature, x-marge-sig, x-marge-group-id';
  if (!origin) {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': methods,
      'Access-Control-Allow-Headers': headers,
    };
  }

  const configured = process.env.CORS_ORIGIN?.trim();
  if (configured && configured !== origin) {
    return {
      Vary: 'Origin',
      'Access-Control-Allow-Methods': methods,
      'Access-Control-Allow-Headers': headers,
    };
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': headers,
    Vary: 'Origin',
  };
}

const DISPLAY_NAME_MAX_LENGTH = 40;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const DISCOVER_DESCRIPTION_MAX_LENGTH = 240;

/** Returns an error message when an optional Discover category is not on the allowlist. */
function validateDiscoverCategory(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (!isDiscoverCategory(value)) {
    return 'category must be one of the Discover categories';
  }
  return null;
}

/** Returns an error message when an optional Discover description is too long. */
function validateDiscoverDescription(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') {
    return 'description must be a string';
  }
  if (value.trim().length > DISCOVER_DESCRIPTION_MAX_LENGTH) {
    return `description must be at most ${DISCOVER_DESCRIPTION_MAX_LENGTH} characters`;
  }
  return null;
}

/** Trimmed description, or null when absent. Assumes validateDiscoverDescription passed. */
function normalizeDiscoverDescription(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Returns an error message when optional member fields are present but invalid. */
function validateMemberFields(input: { display_name?: unknown; color?: unknown }): string | null {
  if (input.display_name != null) {
    if (
      typeof input.display_name !== 'string' ||
      input.display_name.length > DISPLAY_NAME_MAX_LENGTH
    ) {
      return `display_name must be a string of at most ${DISPLAY_NAME_MAX_LENGTH} characters`;
    }
  }
  if (input.color != null) {
    if (typeof input.color !== 'string' || !COLOR_PATTERN.test(input.color)) {
      return 'color must be a hex value like #A1B2C3';
    }
  }
  return null;
}

function normalizeProgressPct(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

/** Host controls and hand raises relayed to the Circle over STAGE_CONTROL. */
export type StageControlPayload =
  | { action: 'SYNC_PAGE'; chapterIndex: number; blockIndex: number; hostName: string }
  | { action: 'MUTE_ALL'; hostName: string }
  | { action: 'RAISE_HAND'; raised: boolean; userName: string };

const STAGE_NAME_MAX_LENGTH = 60;

function clampStageName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, STAGE_NAME_MAX_LENGTH) || fallback;
}

/** Validates a client STAGE_CONTROL payload, or null when it is malformed. */
function normalizeStageControl(payload: unknown): StageControlPayload | null {
  if (!payload || typeof payload !== 'object') return null;
  const input = payload as Record<string, unknown>;
  if (input.action === 'SYNC_PAGE') {
    if (typeof input.chapterIndex !== 'number' || !Number.isFinite(input.chapterIndex)) return null;
    if (typeof input.blockIndex !== 'number' || !Number.isFinite(input.blockIndex)) return null;
    return {
      action: 'SYNC_PAGE',
      chapterIndex: Math.max(0, Math.floor(input.chapterIndex)),
      blockIndex: Math.max(0, Math.floor(input.blockIndex)),
      hostName: clampStageName(input.hostName, 'the host'),
    };
  }
  if (input.action === 'MUTE_ALL') {
    return { action: 'MUTE_ALL', hostName: clampStageName(input.hostName, 'the host') };
  }
  if (input.action === 'RAISE_HAND') {
    if (typeof input.raised !== 'boolean') return null;
    return {
      action: 'RAISE_HAND',
      raised: input.raised,
      userName: clampStageName(input.userName, 'A reader'),
    };
  }
  return null;
}

/** Splits TURN_URLS-style configuration into clean, non-empty entries. */
function parseTurnServerUrls(raw: string | string[] | undefined): string[] {
  const entries = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return entries.map((entry) => entry.trim()).filter(Boolean);
}

export function createMargeServer(options: MargeServerOptions = {}) {
  const startedAt = Date.now();
  const repo: ServerRepository = createServerRepository(options.dbPath);
  const blobsDir = options.blobsDir ?? path.resolve(process.cwd(), 'server/blobs');
  mkdirSync(blobsDir, { recursive: true });
  const requireAuth = options.requireAuth ?? false;
  const staticDir =
    options.staticDir ??
    (process.env.SERVE_STATIC === '1' ? path.resolve(process.cwd(), 'dist') : undefined);

  // Cloudflare R2 / S3 configuration. When the four secrets are present we sign
  // every blob PUT/GET ourselves; otherwise the legacy bucket URL or local disk
  // is used.
  const envR2 =
    process.env.R2_ENDPOINT &&
    process.env.R2_BUCKET &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY
      ? {
          endpoint: process.env.R2_ENDPOINT,
          bucket: process.env.R2_BUCKET,
          accessKeyId: process.env.R2_ACCESS_KEY_ID,
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
          region: process.env.R2_REGION ?? 'auto',
        }
      : null;
  const r2Config: R2Config | null = options.r2Config ?? envR2;

  /** Path-style object URL: <endpoint>/<bucket>/<key>. */
  function r2ObjectUrl(key: string): string {
    if (!r2Config) throw new Error('R2 is not configured');
    return `${r2Config.endpoint.replace(/\/$/, '')}/${encodeURIComponent(
      r2Config.bucket
    )}/${encodeURIComponent(key)}`;
  }

  /** Like r2ObjectUrl, but "/" in the key stays a separator instead of becoming %2F. */
  function r2NestedObjectUrl(key: string): string {
    if (!r2Config) throw new Error('R2 is not configured');
    return `${r2Config.endpoint.replace(/\/$/, '')}/${encodeURIComponent(
      r2Config.bucket
    )}/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  /** Signs an R2 request and strips Host, which the HTTP client sets itself. */
  function signedR2Headers(
    method: string,
    targetUrl: string,
    body: Buffer | null,
    contentType?: string | null
  ): Record<string, string> {
    if (!r2Config) throw new Error('R2 is not configured');
    const signed = signR2Request({
      method,
      url: targetUrl,
      accessKeyId: r2Config.accessKeyId,
      secretAccessKey: r2Config.secretAccessKey,
      region: r2Config.region ?? 'auto',
      body,
      contentType,
    });
    const headers: Record<string, string> = { ...signed };
    delete headers.Host;
    return headers;
  }

  // Live Voice ICE configuration: Google STUN is always available, TURN is added
  // only when the deployment supplies relay URLs (Cloudflare Calls, Metered, …).
  const turnServerUrls = parseTurnServerUrls(options.turnServers ?? process.env.TURN_URLS);
  const turnUsername = options.turnUsername ?? process.env.TURN_USERNAME;
  const turnCredential = options.turnCredential ?? process.env.TURN_CREDENTIAL;
  const iceServers: IceServerConfig[] = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (turnServerUrls.length > 0) {
    const turnEntry: IceServerConfig = { urls: turnServerUrls };
    if (typeof turnUsername === 'string' && turnUsername.trim()) {
      turnEntry.username = turnUsername.trim();
    }
    if (typeof turnCredential === 'string' && turnCredential.trim()) {
      turnEntry.credential = turnCredential.trim();
    }
    iceServers.push(turnEntry);
  }

  // Web Push configuration. Keys are optional: without them notifications still
  // land in the in-app inbox, only the browser delivery is skipped.
  const vapidPublicKey = options.vapidPublicKey ?? process.env.VAPID_PUBLIC_KEY ?? null;
  const vapidPrivateKey = options.vapidPrivateKey ?? process.env.VAPID_PRIVATE_KEY ?? null;
  const vapidSubject =
    options.vapidSubject ?? process.env.VAPID_SUBJECT ?? 'mailto:support@marge.app';

  let webPushReady = false;
  if (vapidPublicKey && vapidPrivateKey) {
    try {
      webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
      webPushReady = true;
    } catch (err) {
      console.error('[marge-push] Invalid VAPID configuration', err);
    }
  }

  const defaultPushDispatcher: PushDispatcher = async (subscription, payload) => {
    if (!webPushReady) return { ok: false };
    try {
      const result = await webpush.sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        JSON.stringify(payload)
      );
      return { ok: true, statusCode: result.statusCode };
    } catch (err) {
      const statusCode = (err as { statusCode?: number }).statusCode ?? 0;
      return {
        ok: false,
        statusCode,
        shouldPrune: statusCode === 404 || statusCode === 410,
      };
    }
  };

  const dispatchPush = options.pushDispatcher ?? defaultPushDispatcher;

  /**
   * Spoiler-safe dispatch: the caller decides the wording. This helper always
   * stores the inbox row and then pushes to every live subscription, pruning
   * endpoints the push service reports as gone (404/410).
   */
  async function notifyUser(
    userId: string,
    event: NotificationEvent
  ): Promise<NotificationRecord | null> {
    if (!userId) return null;
    const prefs = repo.getNotificationPrefs(userId);
    if (!notificationPrefAllows(prefs, event.kind)) return null;

    const record = repo.createNotification({
      user_id: userId,
      kind: event.kind,
      title: event.title,
      body: event.body,
      url: event.url,
      group_id: event.groupId ?? null,
    });

    const subscriptions = repo.listPushSubscriptions(userId);
    await Promise.all(
      subscriptions.map(async (subscription) => {
        try {
          const result = await dispatchPush(subscription, {
            title: event.title,
            body: event.body,
            url: event.url,
            kind: event.kind,
            groupId: event.groupId ?? null,
          });
          if (
            result.shouldPrune ||
            result.statusCode === 404 ||
            result.statusCode === 410
          ) {
            repo.deletePushSubscription(subscription.endpoint);
          }
        } catch {
          // A failing push transport must never break the triggering request.
        }
      })
    );
    return record;
  }

  /** Fire-and-forget wrapper so request handlers never wait on the push network. */
  function dispatchNotification(userId: string, event: NotificationEvent): void {
    void notifyUser(userId, event).catch((err) => {
      console.error('[marge-notifications] dispatch failed', err);
    });
  }

  /** A member's circle-facing name, falling back to their account name. */
  function memberDisplayName(member: MemberRecord): string {
    const fromMember = member.display_name?.trim();
    if (fromMember) return fromMember;
    return repo.getUserById(member.user_id)?.display_name?.trim() ?? '';
  }

  /** Circle members explicitly @mentioned in `text`, author excluded. */
  function mentionTargets(groupId: string, text: string, authorId: string): MemberRecord[] {
    if (!text.includes('@')) return [];
    const candidates = repo
      .listMembers(groupId)
      .map((member) => ({
        ...member,
        display_name: memberDisplayName(member) || null,
      }))
      .filter((member) => member.user_id !== authorId);
    return matchMentionedMembers(text, candidates) as MemberRecord[];
  }

  /**
   * Sends a targeted mention notification. The title never carries note/message
   * text; a reader ahead of the mention gets a catch-up prompt instead of a
   * chapter, block or excerpt.
   */
  function notifyMentioned(
    group: NonNullable<ReturnType<typeof repo.getGroup>>,
    member: MemberRecord,
    authorName: string,
    safe: boolean
  ): void {
    const bookUrl = `/#read/${encodeURIComponent(group.cts_hash)}`;
    dispatchNotification(member.user_id, {
      kind: 'mention',
      title: safe
        ? `${authorName} mentioned you in ${group.title}`
        : `${authorName} mentioned you ahead in ${group.title} — catch up to unlock`,
      body: safe ? 'Tap to open the thread.' : 'Tap to catch up without spoilers.',
      url: safe ? bookUrl : '/',
      groupId: group.id,
    });
  }

  /**
   * Fans a new annotation out to the other members of the Circle. The wording
   * depends on each reader's watermark: notes ahead of it stay generic so the
   * push payload never leaks a chapter, block or note body.
   */
  function notifyAnnotationCreated(
    groupId: string,
    payload: Record<string, unknown>,
    authorId: string
  ): void {
    const group = repo.getGroup(groupId);
    if (!group) return;
    const members = repo.listMembers(groupId);
    const authorName =
      (typeof payload.author_name === 'string' && payload.author_name.trim()) ||
      members.find((member) => member.user_id === authorId)?.display_name?.trim() ||
      'A reader';
    const anchor = payload.anchor as { block_index?: unknown } | undefined;
    const firstBlock =
      typeof anchor?.block_index === 'number' && Number.isFinite(anchor.block_index)
        ? anchor.block_index
        : 0;
    // "Safe" means the reader has reached the last block of the passage.
    const noteBlock = Math.max(
      firstBlock,
      ...(sanitizeContinuation(payload.continuation) ?? []).map((piece) => piece.block_index)
    );
    const noteLabel = payload.type === 'voice' ? 'a voice memo' : 'a note';
    const bookUrl = `/#notes/${encodeURIComponent(group.cts_hash)}`;
    const alreadyNotified = new Set<string>([authorId]);

    // Notes from before their writer was in the Circle arrive many at a time. They are one piece
    // of news, and anyone they mention or answer was not meant then.
    const author = members.find((member) => member.user_id === authorId);
    const since = authorId === group.host_user_id ? group.created_at : author?.joined_at;
    if (typeof payload.created_at === 'number' && since != null && payload.created_at < since) {
      const now = Date.now();
      for (const member of members) {
        if (!member.user_id || member.user_id === authorId) continue;
        // Counted for each friend, so one who has only just joined hears of them too.
        const key = `${groupId}|${authorId}|${member.user_id}`;
        if (now - (earlierNotesNotifiedAt.get(key) ?? 0) < EARLIER_NOTES_WINDOW_MS) continue;
        earlierNotesNotifiedAt.set(key, now);
        dispatchNotification(member.user_id, {
          kind: 'annotation',
          title: `${authorName} left you their earlier notes in ${group.title}`,
          body: 'Each one waits until you reach it.',
          url: bookUrl,
          groupId: group.id,
        });
      }
      return;
    }

    // Explicit mentions get a targeted notification instead of the generic one.
    const noteText =
      typeof payload.body_text === 'string' ? payload.body_text : '';
    const mentioned = new Map(
      mentionTargets(groupId, noteText, authorId).map((member) => [member.user_id, member])
    );
    for (const member of mentioned.values()) {
      const safe = noteBlock <= (member.high_water_block ?? 0);
      notifyMentioned(group, member, authorName, safe);
    }

    const parentId = typeof payload.parent_id === 'string' ? payload.parent_id : null;
    if (parentId) {
      const parent = repo.getAnnotation(parentId);
      if (parent && parent.author_id && parent.author_id !== authorId) {
        alreadyNotified.add(parent.author_id);
        dispatchNotification(parent.author_id, {
          kind: 'reply',
          title: `${authorName} replied to your note in ${group.title}`,
          body: 'Open the thread to reply back.',
          url: bookUrl,
          groupId: group.id,
        });
      }
    }

    for (const member of members) {
      if (!member.user_id || alreadyNotified.has(member.user_id)) continue;
      // Mentioned readers already received the targeted mention above.
      if (mentioned.has(member.user_id)) continue;
      const highWater = member.high_water_block ?? 0;
      const safe = noteBlock <= highWater;
      dispatchNotification(member.user_id, {
        kind: 'annotation',
        title: safe
          ? `${authorName} left ${noteLabel} in ${group.title}`
          : `New notes waiting ahead in ${group.title}`,
        body: safe ? 'Tap to open the thread.' : 'Tap to catch up without spoilers.',
        url: safe ? bookUrl : '/',
        groupId: group.id,
      });
    }
  }

  const EARLIER_NOTES_WINDOW_MS = 15 * 60 * 1000;
  const earlierNotesNotifiedAt = new Map<string, number>();

  const LIVE_STAGE_NOTIFY_WINDOW_MS = 15 * 60 * 1000;
  const liveStageNotifiedAt = new Map<string, number>();

  /** The first Live Stage frame in fifteen minutes wakes the Circle once. */
  function notifyLiveStageStarted(groupId: string, senderUserId: string): void {
    const now = Date.now();
    if (now - (liveStageNotifiedAt.get(groupId) ?? 0) < LIVE_STAGE_NOTIFY_WINDOW_MS) return;
    liveStageNotifiedAt.set(groupId, now);
    const group = repo.getGroup(groupId);
    if (!group) return;
    for (const member of repo.listMembers(groupId)) {
      if (!member.user_id || member.user_id === senderUserId) continue;
      dispatchNotification(member.user_id, {
        kind: 'live_stage',
        title: `${group.title} circle is Live on Stage`,
        body: 'Tap to join the session.',
        url: `/#read/${encodeURIComponent(group.cts_hash)}`,
        groupId,
      });
    }
  }

  /** The public access facts every group response carries. Blocked join requests name
   * other readers, so they are host-only in auth mode (legacy dev mode keeps them). */
  function groupAccessFields(groupId: string, req?: http.IncomingMessage) {
    const group = repo.getGroup(groupId);
    const actorId = req ? requestActorId(req, groupId) : null;
    const showBlocked = !requireAuth || (group != null && actorId === group.host_user_id);
    return {
      entitlements: repo.resolveGroupEntitlements(groupId),
      archived_at: group?.archived_at ?? null,
      set_down_at: group?.set_down_at ?? null,
      /** So a reader on a new device can be let back into a Circle that takes no one new. */
      has_seat: group != null && isMemberActor(group, actorId),
      blocked_join_requests: showBlocked
        ? repo.listJoinAttempts(groupId).map((attempt) => ({
            id: attempt.id,
            user_id: attempt.requester_user_id,
            display_name: attempt.display_name,
            attempted_at: attempt.attempted_at,
          }))
        : [],
    };
  }

  /** The open Circles that fill a Free host's one slot, not counting any about to be set down. */
  function circlesFillingSlot(host: UserRecord, settingDown: string[] = []): GroupRecord[] {
    if (host.pro_expires_at != null && host.pro_expires_at > Date.now()) return [];
    if (repo.countGroupsHostedBy(host.id) === 0) return [];
    return repo
      .listGroupsHostedBy(host.id)
      .filter((group) => group.set_down_at == null && !settingDown.includes(group.id));
  }

  function sendCircleLimit(res: http.ServerResponse, open: GroupRecord[]): void {
    sendJson(res, 403, {
      error: 'Free accounts can host one active Circle. Upgrade for unlimited Circles.',
      code: 'FREE_CIRCLE_LIMIT',
      // An author's manuscript Circle cannot be set down, so there is nothing to offer.
      open_circles: open.every((group) => group.mode === 'byo_epub')
        ? open.map(({ id, title }) => ({ id, title }))
        : [],
    });
  }

  /** Pseudonymous per-reader telemetry key (never the raw user id). */
  function telemetryReaderKey(req: http.IncomingMessage, groupId: string, installId?: string): string {
    const pepper = process.env.MARGE_TELEMETRY_PEPPER ?? repo.telemetryPepper();
    const actorId = requestActorId(req, groupId);
    const subject = actorId ?? (installId ? `install:${installId}` : 'dev-anon');
    return crypto.createHash('sha256').update(`${pepper}|${groupId}|${subject}`).digest('hex').slice(0, 32);
  }

  function medianValue(values: number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  }

  function hostDisplayName(groupId: string): string {
    const group = repo.getGroup(groupId);
    if (!group) return 'the host';
    const hostUser = repo.getUserById(group.host_user_id);
    if (hostUser?.display_name) return hostUser.display_name;
    const hostMember = repo.listMembers(groupId).find((m) => m.user_id === group.host_user_id);
    return hostMember?.display_name?.trim() || 'the host';
  }

  /** Counts live (non-tombstone) margin notes on a Circle. */
  function countCircleNotes(groupId: string): number {
    return repo.listAnnotations(groupId).filter((row) => {
      try {
        const payload = JSON.parse(row.payload_json) as { deleted_at?: unknown };
        return !payload.deleted_at;
      } catch {
        return true;
      }
    }).length;
  }

  /**
   * The public facts behind a shared link. Only the book title, headline counts,
   * creator name and price are exposed — never note bodies or reader identities.
   */
  function buildLinkPreview(params: URLSearchParams): LinkPreview | null {
    const joinId = (params.get('join') ?? '').trim();
    if (joinId) {
      const group = repo.getGroup(joinId);
      if (!group) return null;
      const memberCount = repo.listMembers(joinId).length;
      const noteCount = countCircleNotes(joinId);
      return {
        kind: 'circle',
        id: group.id,
        bookTitle: group.title,
        title: `Join "${group.title}" Book Club on Marge`,
        description: `${memberCount} ${memberCount === 1 ? 'reader' : 'readers'} · ${noteCount} margin ${noteCount === 1 ? 'note' : 'notes'} (spoilers locked until you reach the page)`,
        memberCount,
        noteCount,
      };
    }
    const editionId = (params.get('edition') ?? '').trim();
    if (editionId) {
      const edition = repo.getEdition(editionId);
      if (!edition) return null;
      const priceLabel = edition.price_kobo > 0 ? formatNaira(edition.price_kobo) : 'Free';
      return {
        kind: 'edition',
        id: edition.id,
        bookTitle: edition.title,
        title: `"${edition.title}" — a Living Edition by ${edition.creator_name}`,
        description: `${edition.creator_name} · ${edition.annotation_count} margin ${edition.annotation_count === 1 ? 'note' : 'notes'} · ${priceLabel}`,
        noteCount: edition.annotation_count,
        creatorName: edition.creator_name,
        priceLabel,
      };
    }
    return null;
  }

  /** The absolute og:image URL a crawler should fetch for this link. */
  function linkPreviewImageUrl(preview: LinkPreview, req: http.IncomingMessage): string {
    const forwardedHost = req.headers['x-forwarded-host'];
    const hostHeader = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost;
    const host = hostHeader ?? req.headers.host ?? 'localhost';
    const forwardedProto = req.headers['x-forwarded-proto'];
    const protoHeader = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
    const proto = protoHeader?.split(',')[0]?.trim() || 'http';
    const query =
      preview.kind === 'circle'
        ? `join=${encodeURIComponent(preview.id)}`
        : `edition=${encodeURIComponent(preview.id)}`;
    return `${proto}://${host}/api/og-image?${query}`;
  }

  function applyPaidPlan(groupId: string, tier: Exclude<PlanTier, 'free'>, reference?: string | null) {
    const now = Date.now();
    const group = repo.getGroup(groupId);
    if (!group) return null;
    const planExpiresAt =
      tier === 'author_pass'
        ? now + AUTHOR_PASS_PERIOD_MS
        : now + BOOK_CLUB_PRO_PERIOD_MS;
    const updated = repo.updateGroupPlan(groupId, tier, reference ?? null, planExpiresAt);
    if (tier === 'book_club_pro') {
      repo.setUserProExpiresAt(group.host_user_id, now + BOOK_CLUB_PRO_PERIOD_MS);
    }
    return updated;
  }

  /** Adds days to a user's Pro window, stacking on any remaining time. */
  function extendUserPro(userId: string, days: number, now = Date.now()): UserRecord | null {
    const user = repo.getUserById(userId);
    if (!user) return null;
    const base = Math.max(now, user.pro_expires_at ?? 0);
    return repo.setUserProExpiresAt(userId, addDays(base, days));
  }

  /** Activates or extends an Author Pass on a Circle, stacking on remaining time. */
  function extendAuthorPass(
    groupId: string,
    days: number,
    now = Date.now()
  ): ReturnType<ServerRepository['updateGroupPlan']> {
    const group = repo.getGroup(groupId);
    if (!group) return null;
    const base =
      group.plan_tier === 'author_pass'
        ? Math.max(now, group.plan_expires_at ?? 0)
        : now;
    return repo.updateGroupPlan(groupId, 'author_pass', null, addDays(base, days));
  }

  /**
   * Applies the entitlement for a paid SKU. Callers must only invoke this after
   * `markPaymentPaid` reports a fresh transition, which is what makes verify and
   * webhook deliveries idempotent.
   */
  function fulfillPayment(payment: PaymentRecord): Record<string, unknown> {
    const now = Date.now();
    const sku = payment.sku;
    const group = payment.group_id ? repo.getGroup(payment.group_id) : null;

    if (sku === 'book_club_pro_monthly' || sku === 'book_club_pro_yearly') {
      const days = BILLING_SKU_DURATION_DAYS[sku];
      const targetUserId = group?.host_user_id ?? payment.user_id;
      if (!targetUserId) {
        return { applied: false, reason: 'no_target_user' };
      }
      const user = extendUserPro(targetUserId, days, now);
      return {
        applied: Boolean(user),
        sku,
        days,
        user_id: targetUserId,
        pro_expires_at: user?.pro_expires_at ?? null,
      };
    }

    if (sku === 'author_pass') {
      if (!payment.group_id) {
        return { applied: false, reason: 'no_group' };
      }
      const updated = extendAuthorPass(
        payment.group_id,
        BILLING_SKU_DURATION_DAYS.author_pass,
        now
      );
      return {
        applied: Boolean(updated),
        sku,
        plan_tier: updated?.plan_tier ?? null,
        plan_expires_at: updated?.plan_expires_at ?? null,
      };
    }

    if (sku === 'edition_purchase') {
      if (!payment.user_id || !payment.edition_id) {
        return { applied: false, reason: 'no_edition_or_user' };
      }
      const entitlement = repo.grantEditionEntitlement(
        payment.user_id,
        payment.edition_id,
        payment.reference,
        now
      );
      return { applied: true, sku, ...entitlement };
    }

    return { applied: false, reason: 'unknown_sku' };
  }

  /** Serves a stored .marge/audio blob from signed R2, a legacy proxy, or disk. */
  async function serveBlob(key: string, res: http.ServerResponse): Promise<void> {
    if (r2Config) {
      const targetUrl = r2ObjectUrl(key);
      const r2Res = await fetch(targetUrl, {
        method: 'GET',
        headers: signedR2Headers('GET', targetUrl, null),
      });
      if (!r2Res.ok) {
        sendJson(res, 404, { error: 'Blob not found' });
        return;
      }
      const arr = Buffer.from(await r2Res.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': r2Res.headers.get('content-type') ?? 'application/octet-stream',
        'Content-Length': String(arr.byteLength),
      });
      res.end(arr);
      return;
    }

    const r2Url = options.r2BucketUrl ?? process.env.R2_BUCKET_URL;
    if (r2Url) {
      const targetUrl = `${r2Url.replace(/\/$/, '')}/${encodeURIComponent(key)}`;
      const r2Res = await fetch(targetUrl);
      if (!r2Res.ok) {
        sendJson(res, 404, { error: 'Blob not found' });
        return;
      }
      const arr = Buffer.from(await r2Res.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': r2Res.headers.get('content-type') ?? 'application/octet-stream',
        'Content-Length': String(arr.byteLength),
      });
      res.end(arr);
      return;
    }

    const blobPath = path.join(blobsDir, key);
    if (!existsSync(blobPath)) {
      sendJson(res, 404, { error: 'Blob not found' });
      return;
    }
    const buf = readFileSync(blobPath);
    const contentType = key.endsWith('.opus')
      ? 'audio/ogg'
      : key.endsWith('.epub')
        ? 'application/epub+zip'
        : 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(buf.byteLength),
    });
    res.end(buf);
  }

  /** Marks a reference paid once and fulfils it, returning whether it was fresh. */
  function settlePayment(
    reference: string,
    patch: Parameters<ServerRepository['markPaymentPaid']>[1],
    legacyTier?: Exclude<PlanTier, 'free'> | null
  ): { payment: PaymentRecord; alreadyPaid: boolean; fulfillment: Record<string, unknown> | null } | null {
    const marked = repo.markPaymentPaid(reference, patch);
    if (!marked || marked.alreadyPaid) return marked ? { ...marked, fulfillment: null } : null;
    // Legacy tier metadata keeps the old Circle-level plan switch for older clients.
    // It already updates the host's Pro window, so do not also run the SKU fulfiller.
    if (legacyTier && marked.payment.group_id) {
      applyPaidPlan(marked.payment.group_id, legacyTier, reference);
      return { ...marked, fulfillment: { applied: true, legacy: true } };
    }
    const fulfillment = fulfillPayment(marked.payment);
    return { ...marked, fulfillment };
  }

  const rooms = new Map<string, Set<{ ws: WebSocket; userId: string }>>();

  function broadcastToGroup(groupId: string, senderWs: WebSocket | null, message: unknown): void {
    const clients = rooms.get(groupId);
    if (!clients) return;
    const encoded = JSON.stringify(message);
    for (const client of clients) {
      if (client.ws !== senderWs && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(encoded);
      }
    }
  }

  /** De-duplicated, sorted userIds with at least one open socket in the room. */
  function onlineUserIds(groupId: string): string[] {
    const clients = rooms.get(groupId);
    if (!clients) return [];
    return Array.from(new Set(Array.from(clients, (c) => c.userId))).sort();
  }

  /** Sends a final frame and closes every socket belonging to one reader in a room. */
  function disconnectUserFromRoom(groupId: string, userId: string, frame?: unknown): void {
    const clients = rooms.get(groupId);
    if (!clients) return;
    const encoded = frame === undefined ? null : JSON.stringify(frame);
    for (const client of [...clients]) {
      if (client.userId !== userId) continue;
      if (encoded && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(encoded);
      }
      client.ws.close(4001, 'member removed');
      clients.delete(client);
    }
    if (clients.size === 0) rooms.delete(groupId);
  }

  /** Sends a final frame and closes every socket in a room. */
  function disconnectRoom(groupId: string, frame?: unknown): void {
    const clients = rooms.get(groupId);
    if (!clients) return;
    const encoded = frame === undefined ? null : JSON.stringify(frame);
    for (const client of [...clients]) {
      if (encoded && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(encoded);
      }
      client.ws.close(4100, 'circle archived');
    }
    rooms.delete(groupId);
  }

  let libraryMasterKey: Buffer | null = null;
  try {
    libraryMasterKey = parseMasterKey(options.libraryMasterKey ?? process.env.LIBRARY_MASTER_KEY);
  } catch (err) {
    console.error('[marge-library] Library sync is off:', (err as Error).message);
  }

  /** The container's own disk is wiped when it sleeps, so production keeps books in R2 or nowhere. */
  function libraryFiles(): LibraryFiles | null {
    if (r2Config) {
      return createR2LibraryFiles({
        url: r2NestedObjectUrl,
        headers: (method, targetUrl, body) => signedR2Headers(method, targetUrl, body),
      });
    }
    if (options.r2BucketUrl ?? process.env.R2_BUCKET_URL) return null;
    if (isProduction()) return null;
    return createDiskLibraryFiles(blobsDir);
  }

  const storageLimit = createStorageLimit({
    limitBytes: options.storageLimitBytes ?? storageLimitBytes(process.env.STORAGE_LIMIT_GB),
    recorded: () => repo.sumAllBlobBytes() + repo.library.sumAllBookBytes(),
    measure: r2Config
      ? () =>
          measureBucket(
            `${r2Config.endpoint.replace(/\/$/, '')}/${encodeURIComponent(r2Config.bucket)}`,
            (targetUrl) => signedR2Headers('GET', targetUrl, null)
          )
      : null,
  });

  const libraryRoutes = createLibraryRoutes({
    storage: storageLimit,
    store: repo.library,
    masterKey: libraryMasterKey,
    files: libraryFiles(),
    sessionUserId: (req) => userFromRequest(req)?.id ?? null,
    readBody: readRawBody,
  });
  // Finishes deletions that a restart interrupted.
  void libraryRoutes.drainTrash();

  const rateLimitPerMinute = options.rateLimitPerMinute ?? 300;
  const rateBuckets = new Map<string, number[]>();

  function isRateLimited(ip: string): boolean {
    if (rateLimitPerMinute <= 0) return false;
    const now = Date.now();
    const cutoff = now - 60_000;
    const existing = rateBuckets.get(ip) ?? [];
    const fresh = existing.filter((t) => t > cutoff);
    if (fresh.length >= rateLimitPerMinute) {
      rateBuckets.set(ip, fresh);
      return true;
    }
    fresh.push(now);
    rateBuckets.set(ip, fresh);
    if (rateBuckets.size > 1000) {
      for (const [k, times] of rateBuckets) {
        if (times.every((t) => t <= cutoff)) rateBuckets.delete(k);
      }
    }
    return false;
  }

  // Per-email OTP request throttling: 5 codes per 15 minutes.
  const otpRequestBuckets = new Map<string, number[]>();

  function isOtpRequestLimited(email: string): boolean {
    const now = Date.now();
    const cutoff = now - OTP_REQUEST_WINDOW_MS;
    const fresh = (otpRequestBuckets.get(email) ?? []).filter((t) => t > cutoff);
    if (fresh.length >= OTP_REQUEST_MAX) {
      otpRequestBuckets.set(email, fresh);
      return true;
    }
    fresh.push(now);
    otpRequestBuckets.set(email, fresh);
    return false;
  }

  /** Session token from the HttpOnly cookie, or a Bearer token for tests/API clients. */
  function sessionTokenFrom(req: http.IncomingMessage): string | null {
    const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (cookie) return cookie;
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      const token = auth.slice(7).trim();
      if (token) return token;
    }
    return null;
  }

  function userFromRequest(req: http.IncomingMessage): UserRecord | null {
    const token = sessionTokenFrom(req);
    if (!token) return null;
    const session = repo.getSession(hashSessionToken(token));
    if (!session) return null;
    return repo.getUserById(session.user_id);
  }

  /** Guest capability token (`x-marge-capability`) issued at putMember, resolved to a user id. */
  function capabilityUserId(req: http.IncomingMessage, groupId: string): string | null {
    const header = req.headers['x-marge-capability'];
    const token = Array.isArray(header) ? header[0] : header;
    if (!token) return null;
    return repo.verifyCapability(groupId, token);
  }

  /** The authenticated actor for a Circle request: session user, else capability holder. */
  function requestActorId(req: http.IncomingMessage, groupId?: string): string | null {
    const sessionUser = userFromRequest(req);
    if (sessionUser) return sessionUser.id;
    if (groupId) return capabilityUserId(req, groupId);
    return null;
  }

  function isHostActor(group: GroupRecord, actorId: string | null): boolean {
    return actorId != null && actorId === group.host_user_id;
  }

  /** Session-only actor. Host/editorial gates must use this, never a capability. */
  function sessionActorId(req: http.IncomingMessage): string | null {
    return userFromRequest(req)?.id ?? null;
  }

  function isMemberActor(group: GroupRecord, actorId: string | null): boolean {
    if (!actorId) return false;
    if (actorId === group.host_user_id) return true;
    if (group.archived_at != null) return false;
    if (group.access_until != null && group.access_until <= Date.now()) return false;
    return repo.isMember(group.id, actorId);
  }

  /**
   * Circle Rhythm read gate (reading plan, scheduled sessions): in auth mode
   * only current members pass, resolved exactly like annotations/checkpoints
   * (session member or capability guest). Archived Circles therefore read as
   * NOT_A_MEMBER for non-hosts (isMemberActor is false) and stay readable by
   * the host. Legacy requireAuth:false flows keep the open milestone reads.
   */
  function requireCircleRhythmRead(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    group: GroupRecord
  ): boolean {
    if (!requireAuth) return true;
    const actorId = requestActorId(req, group.id);
    if (!actorId) {
      sendJson(res, 401, {
        error: 'Sign in to view this Circle rhythm',
        code: 'AUTH_REQUIRED',
      });
      return false;
    }
    if (!isMemberActor(group, actorId)) {
      sendJson(res, 403, {
        error: 'Only Circle members can view this Circle rhythm',
        code: 'NOT_A_MEMBER',
      });
      return false;
    }
    return true;
  }

  /**
   * Circle Rhythm host-write gate, following the milestone endpoints:
   * session-only (a capability guest token never counts as the host), so in
   * auth mode signed-out callers get 401 and signed-in non-hosts 403.
   * Legacy requireAuth:false with no session may proceed, and the returned
   * effective host id falls back to the Circle host (dev/test convention).
   * Returns the effective host user id, or null after writing the error.
   */
  function requireCircleRhythmHost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    group: GroupRecord,
    action: string
  ): string | null {
    const sessionUser = userFromRequest(req);
    if (requireAuth && !sessionUser) {
      sendJson(res, 401, {
        error: 'Sign in to ' + action,
        code: 'AUTH_REQUIRED',
      });
      return null;
    }
    if (sessionUser && sessionUser.id !== group.host_user_id) {
      sendJson(res, 403, {
        error: 'Only the Circle host can ' + action,
        code: 'HOST_ONLY',
      });
      return null;
    }
    return sessionUser?.id ?? group.host_user_id;
  }

  /** Archived Circles reject Circle Rhythm writes with 410, like joins and annotation posts. */
  function circleRhythmArchived(res: http.ServerResponse, group: GroupRecord): boolean {
    if (group.archived_at == null) return false;
    sendJson(res, 410, {
      error: 'This Circle has been archived',
      code: 'CIRCLE_ARCHIVED',
    });
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* Author Feedback Loop helpers                                      */
  /*                                                                     */
  /* Server resolution feeding the pure policy in                       */
  /* src/core/authorFeedback/policy.ts: session host = editor ('host'), */
  /* active member rows (session or capability) = 'member', anyone     */
  /* else = 'guest'/'none'. Banned readers resolve to 'removed'.       */
  /* Spoiler unlock uses the reader's stored progress high-water       */
  /* block (monotonic furthest-ever) and fails closed with no row.     */
  /* ---------------------------------------------------------------- */

  type AfMembership = 'active' | 'removed' | 'none';

  interface AfActor {
    userId: string;
    role: AuthorFeedbackRole;
    membershipStatus: AfMembership;
    isEditor: boolean;
    isCapability: boolean;
  }

  function afActor(req: http.IncomingMessage, group: GroupRecord): AfActor | null {
    const sessionUser = userFromRequest(req);
    const capabilityId = sessionUser ? null : capabilityUserId(req, group.id);
    const userId = sessionUser?.id ?? capabilityId;
    if (!userId) return null;
    const isEditor = sessionUser?.id === group.host_user_id;
    const banned = repo.isBannedFromGroup(group.id, userId);
    const accessClosed = group.access_until != null && group.access_until <= Date.now();
    const memberRow = userId === group.host_user_id || repo.isMember(group.id, userId);
    let membershipStatus: AfMembership = 'none';
    if (banned) membershipStatus = 'removed';
    else if (memberRow && (isEditor || !accessClosed)) membershipStatus = 'active';
    return {
      userId,
      role: isEditor ? 'host' : memberRow ? 'member' : 'guest',
      membershipStatus,
      isEditor,
      isCapability: capabilityId != null,
    };
  }

  function afCoreActor(actor: AfActor): { userId: string; role: AuthorFeedbackRole } {
    return { userId: actor.userId, role: actor.role };
  }

  /**
   * Spoiler unlock for an anchored prompt. Block indices are edition-relative,
   * so the stored high-water block is only compared when the reader's progress
   * row is for the same revision (matching cts_hash). Across editions or draft
   * revisions, unlock uses edition-independent whole-book progress against the
   * prompt block's share of the prompt revision's stored block map (cumulative
   * words through that block); missing progress_pct or block map fails closed.
   */
  function afIsUnlocked(
    group: GroupRecord,
    userId: string,
    prompt: Pick<PassagePromptRecord, 'block_index' | 'revision_id'>
  ): boolean {
    const row = repo.listProgress(group.id).find((p) => p.user_id === userId);
    if (!row) return false;
    const revisionRef = typeof prompt.revision_id === 'string' ? prompt.revision_id.trim() : '';
    if (!revisionRef) return false;
    const revision = afResolveRevision(group, revisionRef);
    if (!revision || !revision.ctsHash) return false;
    if (row.cts_hash && row.cts_hash === revision.ctsHash) {
      return isBlockUnlockedForReader(prompt.block_index, {
        furthestBlockIndex: row.high_water_block,
      });
    }
    const pct = row.progress_pct;
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return false;
    const blocks = repo.listRevisionBlocks(group.id, revision.ctsHash);
    if (blocks.length === 0) return false;
    const promptPos = blocks.findIndex((b) => b.block_index === prompt.block_index);
    if (promptPos < 0) return false;
    const blockWords = (b: { word_count: number }): number =>
      Number.isFinite(b.word_count) && b.word_count > 0 ? b.word_count : 0;
    const totalWords = blocks.reduce((sum, b) => sum + blockWords(b), 0);
    const promptFraction =
      totalWords > 0
        ? blocks.slice(0, promptPos + 1).reduce((sum, b) => sum + blockWords(b), 0) / totalWords
        : (promptPos + 1) / blocks.length;
    if (!Number.isFinite(promptFraction) || promptFraction <= 0) return false;
    const readerFraction = Math.min(1, Math.max(0, pct / 100));
    return readerFraction >= promptFraction;
  }

  /** Canonical revision resolution: numeric revision id, revision_number, or the legacy group cts_hash. */
  function afResolveRevision(
    group: GroupRecord,
    raw: unknown
  ): { revisionId: string; ctsHash: string; revisionNumber: number | null } | null {
    const revisions = repo.listRevisions(group.id);
    if (raw != null && String(raw).trim().length > 0) {
      const value = String(raw).trim();
      // Always prefer a real revision row so hash and numeric aliases resolve
      // to the same canonical numeric revisionId (including the current
      // revision, whose hash mirrors groups.cts_hash).
      const byCts = revisions.find((r) => r.cts_hash === value);
      if (byCts) {
        return { revisionId: String(byCts.id), ctsHash: byCts.cts_hash, revisionNumber: byCts.revision_number };
      }
      if (/^\d+$/.test(value)) {
        const numeric = Number(value);
        const byId = revisions.find((r) => r.id === numeric);
        if (byId) {
          return { revisionId: String(byId.id), ctsHash: byId.cts_hash, revisionNumber: byId.revision_number };
        }
        const byNumber = revisions.find((r) => r.revision_number === numeric);
        if (byNumber) {
          return {
            revisionId: String(byNumber.id),
            ctsHash: byNumber.cts_hash,
            revisionNumber: byNumber.revision_number,
          };
        }
      }
      // Legacy Circles with no revision rows still address their document by
      // the denormalised group cts_hash.
      if (value === group.cts_hash) {
        return { revisionId: value, ctsHash: value, revisionNumber: null };
      }
      return null;
    }
    const current = repo.getCurrentRevision(group.id);
    if (current) {
      return {
        revisionId: String(current.id),
        ctsHash: current.cts_hash,
        revisionNumber: current.revision_number,
      };
    }
    return { revisionId: group.cts_hash, ctsHash: group.cts_hash, revisionNumber: null };
  }

  function afPreviousRevisionId(
    group: GroupRecord,
    revisionId: string,
    explicit: unknown
  ): { previousRevisionId: string | null } | { error: string } {
    if (explicit !== undefined) {
      if (explicit === null) return { previousRevisionId: null };
      const resolved = afResolveRevision(group, explicit);
      if (!resolved) return { error: 'previous_revision_id does not belong to this Circle' };
      return { previousRevisionId: resolved.revisionId };
    }
    const revisions = repo.listRevisions(group.id);
    const index = revisions.findIndex((r) => String(r.id) === revisionId);
    if (index > 0) return { previousRevisionId: String(revisions[index - 1].id) };
    return { previousRevisionId: null };
  }

  async function afRequireEditor(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    group: GroupRecord,
    body: unknown
  ): Promise<string | null> {
    const ok = await requireHostMutation(req, res, group, body, {
      editorial: group.mode === 'author_beta',
      failClosed: group.mode === 'author_beta',
    });
    if (!ok) return null;
    return sessionActorId(req) ?? group.host_user_id;
  }

  function afArchivedWrite(res: http.ServerResponse, group: GroupRecord): boolean {
    if (group.archived_at == null) return false;
    sendJson(res, 410, { error: 'This Circle has been archived', code: 'CIRCLE_ARCHIVED' });
    return true;
  }

  function afDenyReasonStatus(reason: string): { status: number; code: string } {
    switch (reason) {
      case 'prompt_not_open':
        return { status: 409, code: 'PROMPT_NOT_OPEN' };
      case 'prompt_unresolved':
        return { status: 409, code: 'PROMPT_UNRESOLVED' };
      case 'spoiler_locked':
        return { status: 403, code: 'SPOILER_LOCKED' };
      case 'draft':
        return { status: 403, code: 'DRAFT' };
      case 'digest_not_published':
        return { status: 403, code: 'DIGEST_NOT_PUBLISHED' };
      case 'not_respondent':
        return { status: 403, code: 'NOT_RESPONDENT' };
      case 'forbidden_role':
        return { status: 403, code: 'FORBIDDEN_ROLE' };
      case 'guest':
      case 'not_member':
      case 'removed':
        return { status: 403, code: 'NOT_A_MEMBER' };
      case 'archived':
        return { status: 410, code: 'CIRCLE_ARCHIVED' };
      case 'archived_read':
        return { status: 403, code: 'NOT_A_MEMBER' };
      default:
        return { status: 403, code: 'FORBIDDEN' };
    }
  }

  const AF_RESPONSE_TYPES: readonly PromptResponseType[] = [
    'text',
    'voice',
    'single_choice',
    'multi_choice',
    'rating',
  ];

  function afValidateChoiceOptions(raw: unknown): { options: string[] } | { error: string } {
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > 20) {
      return { error: 'options must be an array of 2-20 choices' };
    }
    const options: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 200) {
        return { error: 'each option must be a nonempty string of at most 200 characters' };
      }
      if (options.includes(entry)) return { error: 'options must be unique' };
      options.push(entry);
    }
    return { options };
  }

  function afValidatePromptConfig(input: {
    responseType: unknown;
    options: unknown;
    ratingMin: unknown;
    ratingMax: unknown;
  }): { responseType: PromptResponseType; options: string[] | null; ratingMin: number | null; ratingMax: number | null } | { error: string } {
    if (
      typeof input.responseType !== 'string' ||
      !AF_RESPONSE_TYPES.includes(input.responseType as PromptResponseType)
    ) {
      return { error: 'response_type must be one of ' + AF_RESPONSE_TYPES.join(', ') };
    }
    const responseType = input.responseType as PromptResponseType;
    const hasOptions = input.options !== undefined && input.options !== null &&
      !(Array.isArray(input.options) && input.options.length === 0);
    let options: string[] | null = null;
    if (responseType === 'single_choice' || responseType === 'multi_choice') {
      const checked = afValidateChoiceOptions(input.options);
      if ('error' in checked) return checked;
      options = checked.options;
    } else if (hasOptions) {
      return { error: 'options only apply to single_choice and multi_choice prompts' };
    }
    let ratingMin: number | null = null;
    let ratingMax: number | null = null;
    if (responseType === 'rating') {
      ratingMin = input.ratingMin == null ? 1 : Number(input.ratingMin);
      ratingMax = input.ratingMax == null ? 5 : Number(input.ratingMax);
      if (!Number.isFinite(ratingMin) || !Number.isFinite(ratingMax) || !(ratingMin < ratingMax)) {
        return { error: 'rating_min must be less than rating_max' };
      }
      if (ratingMin < -1000 || ratingMax > 1000) {
        return { error: 'rating bounds must stay within -1000..1000' };
      }
    }
    return { responseType, options, ratingMin, ratingMax };
  }

  function afValidateResponseValue(
    prompt: PassagePromptRecord,
    raw: unknown,
    flat: Record<string, unknown>
  ): { value: PromptResponse['value'] } | { error: string } {
    let candidate: Record<string, unknown> = {};
    if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) {
      candidate = raw as Record<string, unknown>;
    } else if (flat.text !== undefined || flat.choice !== undefined) {
      candidate = flat;
    } else if (flat.rating !== undefined) {
      candidate = flat;
    } else if (flat.choices !== undefined) {
      candidate = flat;
    } else if (flat.audio_ref !== undefined || flat.audioRef !== undefined || flat.transcript !== undefined) {
      candidate = flat;
    }
    const kind = (candidate.kind as string | undefined) ?? prompt.response_type;
    if (kind !== prompt.response_type) {
      return { error: 'value kind must match the prompt response_type' };
    }
    switch (prompt.response_type) {
      case 'text': {
        const text = candidate.text;
        if (typeof text !== 'string' || text.trim().length === 0) {
          return { error: 'text response must be nonempty' };
        }
        if (text.length > 5000) return { error: 'text response exceeds 5000 characters' };
        return { value: { kind: 'text', text } };
      }
      case 'voice': {
        const audioRef = (candidate.audio_ref ?? candidate.audioRef) as unknown;
        const transcript = candidate.transcript as unknown;
        const durationMs = (candidate.duration_ms ?? candidate.durationMs) as unknown;
        if (audioRef != null && (typeof audioRef !== 'string' || audioRef.length > 2000)) {
          return { error: 'audio_ref must be a string of at most 2000 characters' };
        }
        if (transcript != null && (typeof transcript !== 'string' || transcript.length > 10000)) {
          return { error: 'transcript must be a string of at most 10000 characters' };
        }
        if (audioRef == null && transcript == null) {
          return { error: 'voice response needs audio_ref or transcript' };
        }
        if (
          durationMs != null &&
          (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 3_600_000)
        ) {
          return { error: 'duration_ms must be between 0 and 3600000' };
        }
        return {
          value: {
            kind: 'voice',
            ...(typeof audioRef === 'string' ? { audioRef } : {}),
            ...(typeof transcript === 'string' ? { transcript } : {}),
            ...(typeof durationMs === 'number' ? { durationMs } : {}),
          },
        };
      }
      case 'single_choice': {
        const choice = candidate.choice;
        if (typeof choice !== 'string' || !(prompt.options ?? []).includes(choice)) {
          return { error: 'choice must be one of the prompt options' };
        }
        return { value: { kind: 'single_choice', choice } };
      }
      case 'multi_choice': {
        const choices = candidate.choices;
        if (!Array.isArray(choices) || choices.length === 0) {
          return { error: 'choices must be a nonempty array' };
        }
        if (choices.length > (prompt.options ?? []).length) {
          return { error: 'choices must not exceed the prompt options' };
        }
        const seen = new Set<string>();
        for (const choice of choices) {
          if (typeof choice !== 'string' || !(prompt.options ?? []).includes(choice)) {
            return { error: 'each choice must be one of the prompt options' };
          }
          if (seen.has(choice)) return { error: 'choices must be unique' };
          seen.add(choice);
        }
        return { value: { kind: 'multi_choice', choices: choices as string[] } };
      }
      case 'rating': {
        const rating = candidate.rating;
        const min = prompt.rating_min ?? 1;
        const max = prompt.rating_max ?? 5;
        if (typeof rating !== 'number' || !Number.isFinite(rating) || rating < min || rating > max) {
          return { error: `rating must be between ${min} and ${max}` };
        }
        return { value: { kind: 'rating', rating } };
      }
    }
  }

  function afFeedbackToCore(record: ReaderFeedbackStatusRecord): ReaderFeedbackRecord {
    return {
      id: record.id,
      groupId: record.group_id,
      readerId: record.reader_id,
      revisionId: record.revision_id,
      ...(record.prompt_id ? { promptId: record.prompt_id } : {}),
      ...(record.response_id ? { responseId: record.response_id } : {}),
      ...(record.note_id ? { noteId: record.note_id } : {}),
      status: record.status,
      history: record.history,
    };
  }

  function afTriageStatusToFeedback(status: string | null): ReaderFeedbackStatus {
    if (status === 'addressed') return 'addressed';
    if (status === 'verified') return 'retested';
    if (status === 'retest_requested') return 'retest_requested';
    return 'open';
  }

  /**
   * Build the grounded assembly input for a digest from server-resolved
   * sources (annotation triage sidecars, prompt-response feedback
   * records, prompts of this revision) plus validated caller-supplied
   * diff hunks / retests / old-new texts. Optional id filters restrict
   * the server sources; unknown filter ids are an error, never silently
   * widened. Foreign caller sources are rejected here; anything else
   * foreign is excluded by the core assembler and then fails grounding
   * when a supplied digest cites it.
   */
  function afDigestAssemblyInput(
    group: GroupRecord,
    revisionId: string,
    previousRevisionId: string | null,
    opts: {
      diffHunks?: unknown;
      retests?: unknown;
      oldText?: unknown;
      newText?: unknown;
      triageNoteIds?: unknown;
      promptIds?: unknown;
      feedbackIds?: unknown;
      digestId?: string;
      createdAt?: number;
    }
  ): DigestAssemblyInput | { error: string } {
    const groupId = group.id;
    const stringIdList = (raw: unknown, field: string): string[] | { error: string } => {
      if (raw === undefined) return [];
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string' || v.trim().length === 0)) {
        return { error: field + ' must be an array of nonempty strings' };
      }
      return raw as string[];
    };
    const triageFilter = stringIdList(opts.triageNoteIds, 'triage_note_ids');
    if ('error' in triageFilter) return triageFilter;
    const promptFilter = stringIdList(opts.promptIds, 'prompt_ids');
    if ('error' in promptFilter) return promptFilter;
    const feedbackFilter = stringIdList(opts.feedbackIds, 'feedback_ids');
    if ('error' in feedbackFilter) return feedbackFilter;

    let diffHunks: DigestAssemblyInput['diffHunks'];
    if (opts.diffHunks !== undefined) {
      if (!Array.isArray(opts.diffHunks)) return { error: 'diff_hunks must be an array' };
      for (const hunk of opts.diffHunks) {
        const h = hunk as Record<string, unknown> | null;
        if (!h || typeof h !== 'object' || typeof h.id !== 'string' || h.id.trim().length === 0) {
          return { error: 'each diff_hunk needs a nonempty id' };
        }
        if (h.groupId !== undefined && h.groupId !== groupId) {
          return { error: 'diff_hunk belongs to another Circle' };
        }
        if (h.group_id !== undefined && h.group_id !== groupId) {
          return { error: 'diff_hunk belongs to another Circle' };
        }
        if (h.revisionId !== undefined && h.revisionId !== revisionId) {
          return { error: 'diff_hunk belongs to another revision' };
        }
        if (h.revision_id !== undefined && String(h.revision_id) !== revisionId) {
          return { error: 'diff_hunk belongs to another revision' };
        }
      }
      diffHunks = opts.diffHunks as DigestAssemblyInput['diffHunks'];
    }
    let retests: DigestAssemblyInput['retests'];
    if (opts.retests !== undefined) {
      if (!Array.isArray(opts.retests)) return { error: 'retests must be an array' };
      for (const retest of opts.retests) {
        const r = retest as Record<string, unknown> | null;
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || r.id.trim().length === 0) {
          return { error: 'each retest needs a nonempty id' };
        }
        if (r.verdict !== 'passed' && r.verdict !== 'failed' && r.verdict !== 'pending') {
          return { error: 'retest verdict must be passed, failed, or pending' };
        }
        const rg = (r.groupId ?? r.group_id) as unknown;
        if (rg !== undefined && rg !== groupId) return { error: 'retest belongs to another Circle' };
        const rr = (r.revisionId ?? r.revision_id) as unknown;
        if (rr !== undefined && String(rr) !== revisionId) {
          return { error: 'retest belongs to another revision' };
        }
      }
      retests = opts.retests as DigestAssemblyInput['retests'];
    }
    if (opts.oldText !== undefined && typeof opts.oldText !== 'string') {
      return { error: 'old_text must be a string' };
    }
    if (opts.newText !== undefined && typeof opts.newText !== 'string') {
      return { error: 'new_text must be a string' };
    }

    const triageAll = repo.listAnnotationTriage(groupId);
    if (triageFilter.length > 0) {
      const known = new Set(triageAll.map((t) => t.annotation_id));
      const missing = triageFilter.find((id) => !known.has(id));
      if (missing) return { error: 'triage note not found in this Circle: ' + missing };
    }
    const triageNotes = triageAll
      .filter((t) => triageFilter.length === 0 || triageFilter.includes(t.annotation_id))
      .map((t) => ({
        id: t.annotation_id,
        groupId,
        status: afTriageStatusToFeedback(t.triage_status),
        ...(t.triage_note ? { text: t.triage_note } : {}),
      }));

    const feedbackAll = repo.listFeedbackStatus(groupId);
    if (feedbackFilter.length > 0) {
      const known = new Set(feedbackAll.map((f) => f.id));
      const missing = feedbackFilter.find((id) => !known.has(id));
      if (missing) return { error: 'feedback record not found in this Circle: ' + missing };
    }
    const feedbackRecords = feedbackAll
      .filter((f) => f.target_kind === 'prompt_response')
      .filter((f) => feedbackFilter.length === 0 || feedbackFilter.includes(f.id))
      .map((f) => afFeedbackToCore(f));

    const promptsAll = repo.listPassagePrompts(groupId);
    if (promptFilter.length > 0) {
      const known = new Set(promptsAll.map((p) => p.id));
      const missing = promptFilter.find((id) => !known.has(id));
      if (missing) return { error: 'prompt not found in this Circle: ' + missing };
    }
    const promptOutcomes = promptsAll
      .filter((p) => p.revision_id === revisionId)
      .filter((p) => promptFilter.length === 0 || promptFilter.includes(p.id))
      .map((p) => ({
        id: p.id,
        groupId,
        promptId: p.id,
        revisionId: p.revision_id,
        status: p.status,
        responseCount: repo.listPromptResponses(groupId, p.id, p.revision_id).length,
      }));

    return {
      groupId,
      revisionId,
      previousRevisionId,
      ...(opts.digestId !== undefined ? { digestId: opts.digestId } : {}),
      ...(opts.createdAt !== undefined ? { createdAt: opts.createdAt } : {}),
      ...(diffHunks !== undefined ? { diffHunks } : {}),
      ...(typeof opts.oldText === 'string' ? { oldText: opts.oldText } : {}),
      ...(typeof opts.newText === 'string' ? { newText: opts.newText } : {}),
      triageNotes,
      feedbackRecords,
      promptOutcomes,
      ...(retests !== undefined ? { retests } : {}),
    };
  }

  /** Host/editor gate for read surfaces that must never leak to peers (session host only). */
  function afEditorReadGate(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    group: GroupRecord,
    action: string
  ): boolean {
    if (!requireAuth) return true;
    const sessionUser = userFromRequest(req);
    if (!sessionUser && !afActor(req, group)) {
      sendJson(res, 401, { error: 'Sign in to ' + action, code: 'AUTH_REQUIRED' });
      return false;
    }
    if (!sessionUser || sessionUser.id !== group.host_user_id) {
      sendJson(res, 403, { error: 'Only the Circle host can ' + action, code: 'HOST_ONLY' });
      return false;
    }
    return true;
  }

  /**
   * Host-mutation gate shared by revisions/checkpoints/forms/triage.
   * If the Circle enrolled a host signing key, a valid ECDSA signature is required.
   * Otherwise the caller's session must be the host. With neither credential the
   * mutation fails closed when `failClosed` is set (author_beta editorial writes)
   * or when the server requires auth; legacy dev/test flows stay open otherwise.
   * Returns true when the mutation may proceed; writes the error response itself.
   */
  async function requireHostMutation(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    group: GroupRecord,
    body: unknown,
    options: { editorial?: boolean; failClosed?: boolean } = {}
  ): Promise<boolean> {
    if (group.host_public_jwk) {
      const sig = req.headers['x-marge-sig'];
      if (typeof sig !== 'string' || !sig) {
        sendJson(res, 401, { error: 'Missing host signature' });
        return false;
      }
      if (!(await verifyHostSignature(group.host_public_jwk, body, sig))) {
        sendJson(res, 403, { error: 'Invalid host signature' });
        return false;
      }
    } else {
      const sessionUser = userFromRequest(req);
      if (sessionUser) {
        if (sessionUser.id !== group.host_user_id) {
          sendJson(res, 403, { error: 'Only the Circle host can do that', code: 'HOST_ONLY' });
          return false;
        }
      } else if (options.failClosed || requireAuth) {
        sendJson(res, 401, { error: 'Sign in as the Circle host to continue', code: 'AUTH_REQUIRED' });
        return false;
      }
      // Dev-only legacy path (requireAuth=false, no JWK, no session): allowed.
    }
    if (options.editorial) {
      const entitlements = repo.resolveGroupEntitlements(group.id);
      if (!entitlements || !entitlements.editorialAllowed) {
        sendJson(res, 403, {
          error: 'An active Author Pass is required for Editorial Beta Studio actions',
          code: 'UPGRADE_REQUIRED',
        });
        return false;
      }
    }
    return true;
  }

  function sessionCookie(token: string): string {
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${
      isProduction() ? '; Secure' : ''
    }`;
  }

  function clearedSessionCookie(): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${
      isProduction() ? '; Secure' : ''
    }`;
  }

  function issueSession(userId: string): { token: string; cookie: string } {
    const token = crypto.randomBytes(32).toString('base64url');
    repo.createSession(userId, hashSessionToken(token));
    return { token, cookie: sessionCookie(token) };
  }

  async function sendOtpEmail(email: string, code: string): Promise<void> {
    const apiKey = options.resendApiKey ?? process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.log(`[marge-auth] OTP for ${email}: ${code}`);
      return;
    }
    const from = options.resendFrom ?? process.env.RESEND_FROM ?? 'Marge <onboarding@resend.dev>';
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'Your Marge sign-in code',
        text: `Your Marge sign-in code is ${code}. It expires in 10 minutes.`,
        html: otpEmailHtml(code),
      }),
    });
    if (!res.ok) {
      console.error('[marge-auth] Resend rejected the OTP email', res.status);
      throw new HttpError(502, 'Could not send the sign-in email');
    }
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    for (const [name, value] of Object.entries(corsHeaders(req))) {
      res.setHeader(name, value);
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/') && isRateLimited(req.socket.remoteAddress ?? 'unknown')) {
      res.setHeader('Retry-After', '60');
      sendJson(res, 429, { error: 'Too many requests' });
      return;
    }

    try {
      // Health check. The DB round-trip is what turns a container that is still
      // booting (or has lost its data volume) into a 503 for the edge/proxy.
      if (method === 'GET' && pathname === '/api/health') {
        let dbOk = false;
        try {
          dbOk = repo.ping();
        } catch {
          dbOk = false;
        }
        sendJson(res, dbOk ? 200 : 503, {
          ok: dbOk,
          uptime_s: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
          db: dbOk ? 'ok' : 'error',
          active_ws_clients: wss.clients.size,
          version: APP_VERSION,
        });
        return;
      }

      // GET /api/og-image?join=<groupId> | ?edition=<editionId>
      // Editorial 1200×630 SVG card for rich link previews. Public by design:
      // it carries only the shared book's public headline facts.
      if (method === 'GET' && pathname === '/api/og-image') {
        const hasTarget = Boolean(
          (url.searchParams.get('join') ?? '').trim() ||
            (url.searchParams.get('edition') ?? '').trim()
        );
        if (!hasTarget) {
          sendJson(res, 400, { error: 'Provide a join or edition id' });
          return;
        }
        const preview = buildLinkPreview(url.searchParams);
        if (!preview) {
          sendJson(res, 404, { error: 'No preview found for that link' });
          return;
        }
        const svg = renderOgImageSvg(preview);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
        });
        res.end(svg);
        return;
      }

      // POST /api/auth/otp/request
      if (method === 'POST' && pathname === '/api/auth/otp/request') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as { email?: unknown };
        const email = normalizeEmail(body.email);
        if (!email) {
          sendJson(res, 400, { error: 'Enter a valid email address' });
          return;
        }
        if (isOtpRequestLimited(email)) {
          sendJson(res, 429, {
            error: 'Too many sign-in codes requested. Try again in a few minutes.',
          });
          return;
        }

        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        repo.createOtp(email, code);
        await sendOtpEmail(email, code);

        sendJson(res, 200, {
          ok: true,
          ...(isProduction() ? {} : { devCode: code }),
        });
        return;
      }

      // POST /api/auth/otp/verify
      if (method === 'POST' && pathname === '/api/auth/otp/verify') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          email?: unknown;
          code?: unknown;
          guestUserId?: unknown;
          displayName?: unknown;
          color?: unknown;
        };
        const email = normalizeEmail(body.email);
        if (!email) {
          sendJson(res, 400, { error: 'Enter a valid email address' });
          return;
        }
        if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code.trim())) {
          sendJson(res, 400, { error: 'Enter the 6-digit code from your email' });
          return;
        }
        if (
          body.guestUserId != null &&
          (typeof body.guestUserId !== 'string' || !body.guestUserId.trim())
        ) {
          sendJson(res, 400, { error: 'guestUserId must be a non-empty string' });
          return;
        }
        const displayName =
          typeof body.displayName === 'string' && body.displayName.trim()
            ? body.displayName.trim()
            : null;
        const color = typeof body.color === 'string' ? body.color : null;
        const fieldError = validateMemberFields({
          display_name: displayName,
          color,
        });
        if (fieldError) {
          sendJson(res, 400, { error: fieldError });
          return;
        }

        const result = repo.verifyOtp(email, body.code.trim());
        if (!result.ok) {
          if (result.reason === 'locked') {
            sendJson(res, 429, {
              error: 'Too many incorrect attempts. Request a new code.',
            });
          } else if (result.reason === 'expired') {
            sendJson(res, 400, { error: 'That code expired. Request a new one.' });
          } else if (result.reason === 'not_found') {
            sendJson(res, 400, { error: 'No sign-in code found. Request a new one.' });
          } else {
            sendJson(res, 400, {
              error: 'Incorrect code',
              attempts_left: result.attempts_left,
            });
          }
          return;
        }

        const user = repo.upsertUserByEmail({
          email,
          display_name: displayName,
          color,
        });
        if (typeof body.guestUserId === 'string' && body.guestUserId.trim()) {
          repo.linkGuestUser(body.guestUserId.trim(), user.id);
        }
        const session = issueSession(user.id);
        res.setHeader('Set-Cookie', session.cookie);
        sendJson(res, 200, { user, token: session.token });
        return;
      }

      // POST /api/auth/google
      if (method === 'POST' && pathname === '/api/auth/google') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          idToken?: unknown;
          guestUserId?: unknown;
        };
        if (typeof body.idToken !== 'string' || !body.idToken.trim()) {
          sendJson(res, 400, { error: 'Missing Google idToken' });
          return;
        }
        if (
          body.guestUserId != null &&
          (typeof body.guestUserId !== 'string' || !body.guestUserId.trim())
        ) {
          sendJson(res, 400, { error: 'guestUserId must be a non-empty string' });
          return;
        }

        const verifier = options.googleTokenVerifier ?? defaultGoogleVerifier;
        let identity: GoogleIdentity | null = null;
        try {
          identity = await verifier(body.idToken.trim());
        } catch {
          identity = null;
        }
        if (!identity || !identity.sub) {
          sendJson(res, 401, { error: 'Invalid Google sign-in token' });
          return;
        }
        const clientId = options.googleClientId ?? process.env.GOOGLE_CLIENT_ID;
        if (clientId && identity.aud !== clientId) {
          sendJson(res, 401, { error: 'Google token was issued for another app' });
          return;
        }
        const email = normalizeEmail(identity.email);
        if (!email) {
          sendJson(res, 401, { error: 'Google account has no usable email' });
          return;
        }

        const existingGoogle = repo.getUserByGoogleSub(identity.sub);
        const user = repo.upsertUserByEmail({
          email: existingGoogle?.email ?? email,
          google_sub: identity.sub,
          display_name:
            typeof identity.name === 'string' && identity.name.trim()
              ? identity.name.trim()
              : null,
        });
        if (typeof body.guestUserId === 'string' && body.guestUserId.trim()) {
          repo.linkGuestUser(body.guestUserId.trim(), user.id);
        }
        const session = issueSession(user.id);
        res.setHeader('Set-Cookie', session.cookie);
        sendJson(res, 200, { user, token: session.token });
        return;
      }

      // GET /api/auth/me
      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = userFromRequest(req);
        sendJson(res, 200, { user, entitlements: entitlementsFor(user) });
        return;
      }

      // POST /api/auth/logout
      if (method === 'POST' && pathname === '/api/auth/logout') {
        const token = sessionTokenFrom(req);
        if (token) repo.deleteSession(hashSessionToken(token));
        res.setHeader('Set-Cookie', clearedSessionCookie());
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET /api/push/vapid-key
      if (method === 'GET' && pathname === '/api/push/vapid-key') {
        sendJson(res, 200, { publicKey: vapidPublicKey });
        return;
      }

      // GET /api/webrtc/ice-servers
      // Public by design: ICE server entries carry no reader data, only relay config.
      if (method === 'GET' && pathname === '/api/webrtc/ice-servers') {
        sendJson(res, 200, { iceServers });
        return;
      }

      // POST /api/push/subscribe
      if (method === 'POST' && pathname === '/api/push/subscribe') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to enable push notifications',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          endpoint?: unknown;
          keys?: { p256dh?: unknown; auth?: unknown };
          p256dh?: unknown;
          auth?: unknown;
        };
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
        const p256dh =
          typeof body.keys?.p256dh === 'string'
            ? body.keys.p256dh
            : typeof body.p256dh === 'string'
              ? body.p256dh
              : '';
        const auth =
          typeof body.keys?.auth === 'string'
            ? body.keys.auth
            : typeof body.auth === 'string'
              ? body.auth
              : '';
        if (!endpoint || !p256dh || !auth) {
          sendJson(res, 400, {
            error: 'A push subscription needs an endpoint and p256dh/auth keys',
          });
          return;
        }
        const saved = repo.savePushSubscription(user.id, { endpoint, p256dh, auth });
        sendJson(res, 201, saved);
        return;
      }

      // DELETE /api/push/subscribe
      if (method === 'DELETE' && pathname === '/api/push/subscribe') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to manage push notifications',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as { endpoint?: unknown };
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
        if (!endpoint) {
          sendJson(res, 400, { error: 'Missing endpoint' });
          return;
        }
        const removed = repo.deletePushSubscription(endpoint, user.id);
        sendJson(res, 200, { ok: true, removed });
        return;
      }

      // GET /api/notifications
      if (method === 'GET' && pathname === '/api/notifications') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to view notifications',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        sendJson(res, 200, repo.listNotifications(user.id, 50));
        return;
      }

      // POST /api/notifications/read
      if (method === 'POST' && pathname === '/api/notifications/read') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to update notifications',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          id?: unknown;
          ids?: unknown;
          all?: unknown;
        };
        let ids: string[] | null = null;
        if (typeof body.id === 'string' && body.id.trim()) {
          ids = [body.id.trim()];
        } else if (Array.isArray(body.ids)) {
          ids = body.ids.filter(
            (value): value is string => typeof value === 'string' && value.length > 0
          );
        } else if (body.all !== true && body.id === undefined && body.ids === undefined) {
          ids = null;
        }
        const marked = repo.markNotificationsRead(user.id, ids);
        const { unread_count } = repo.listNotifications(user.id, 1);
        sendJson(res, 200, { ok: true, marked, unread_count });
        return;
      }

      // GET/PUT /api/notifications/prefs
      if (pathname === '/api/notifications/prefs') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to manage notification settings',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        if (method === 'GET') {
          sendJson(res, 200, repo.getNotificationPrefs(user.id));
          return;
        }
        if (method === 'PUT') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
          const patch: Partial<Omit<NotificationPrefsRecord, 'user_id'>> = {};
          for (const key of [
            'replies',
            'circle_activity',
            'live_stage',
            'host_alerts',
          ] as const) {
            if (typeof body[key] === 'boolean') patch[key] = body[key] as boolean;
          }
          sendJson(res, 200, repo.updateNotificationPrefs(user.id, patch));
          return;
        }
      }

      // GET/POST /api/safety/blocks — the signed-in reader's personal block list.
      if (pathname === '/api/safety/blocks') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to manage blocked readers',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        if (method === 'GET') {
          sendJson(res, 200, { blocked_user_ids: repo.listBlockedUserIds(user.id) });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as { user_id?: unknown };
          const targetId = typeof body.user_id === 'string' ? body.user_id.trim() : '';
          if (!targetId) {
            sendJson(res, 400, { error: 'Missing user_id' });
            return;
          }
          if (targetId === user.id) {
            sendJson(res, 400, {
              error: 'You cannot block yourself',
              code: 'SELF_BLOCK',
            });
            return;
          }
          repo.blockUser(user.id, targetId);
          sendJson(res, 201, {
            ok: true,
            blocked_user_ids: repo.listBlockedUserIds(user.id),
          });
          return;
        }
      }

      // DELETE /api/safety/blocks/:userId
      const unblockMatch = pathname.match(/^\/api\/safety\/blocks\/([^/]+)$/);
      if (method === 'DELETE' && unblockMatch) {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to manage blocked readers',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const targetId = decodeURIComponent(unblockMatch[1]);
        const removed = repo.unblockUser(user.id, targetId);
        sendJson(res, 200, {
          ok: true,
          removed,
          blocked_user_ids: repo.listBlockedUserIds(user.id),
        });
        return;
      }

      // POST /api/safety/reports — report spam, harassment, spoilers or illegal content.
      if (method === 'POST' && pathname === '/api/safety/reports') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, {
            error: 'Sign in to report content',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          target_kind?: unknown;
          target_id?: unknown;
          group_id?: unknown;
          reason?: unknown;
          details?: unknown;
        };
        const targetKinds = new Set(['user', 'annotation', 'message', 'group', 'edition']);
        const targetKind = typeof body.target_kind === 'string' ? body.target_kind.trim() : '';
        if (!targetKinds.has(targetKind)) {
          sendJson(res, 400, {
            error: 'target_kind must be user, annotation, message, group, or edition',
          });
          return;
        }
        const targetId = typeof body.target_id === 'string' ? body.target_id.trim() : '';
        if (!targetId || targetId.length > 200) {
          sendJson(res, 400, { error: 'Missing or invalid target_id' });
          return;
        }
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (reason.length < 1 || reason.length > 80) {
          sendJson(res, 400, { error: 'reason must be between 1 and 80 characters' });
          return;
        }
        const details = typeof body.details === 'string' ? body.details.trim() : null;
        if (details !== null && details.length > 1000) {
          sendJson(res, 400, { error: 'details must be 1,000 characters or fewer' });
          return;
        }
        const groupId =
          typeof body.group_id === 'string' && body.group_id.trim()
            ? body.group_id.trim().slice(0, 200)
            : null;
        const report = repo.createAbuseReport({
          reporter_user_id: user.id,
          target_kind: targetKind,
          target_id: targetId,
          group_id: groupId,
          reason,
          details,
        });
        sendJson(res, 201, { id: report.id, status: report.status });
        return;
      }

      // POST /api/groups
      if (method === 'POST' && pathname === '/api/groups') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          id?: string;
          mode?: GroupMode;
          title?: string;
          cts_hash?: string;
          shingle_signature?: number[];
          host_user_id?: string;
          author_epub_key?: string | null;
          host_public_jwk?: string | null;
          is_public?: boolean;
          category?: string | null;
          description?: string | null;
          /** The host's own Circles to set down as this one starts. */
          set_down?: unknown;
        };

        if (
          (body.mode !== 'byo_epub' && body.mode !== 'author_beta') ||
          !body.title ||
          !body.cts_hash ||
          !Array.isArray(body.shingle_signature) ||
          !body.host_user_id
        ) {
          sendJson(res, 400, { error: 'Invalid group creation payload' });
          return;
        }

        if (body.mode === 'author_beta' && !body.author_epub_key) {
          sendJson(res, 400, { error: 'author_beta group requires author_epub_key' });
          return;
        }
        if (
          body.mode === 'author_beta' &&
          body.author_epub_key &&
          repo.findGroupsByBlobKey(body.author_epub_key).length > 0
        ) {
          sendJson(res, 409, { error: 'This manuscript key is already in use by another Circle', code: 'BLOB_KEY_IN_USE' });
          return;
        }

        const categoryError = validateDiscoverCategory(body.category);
        if (categoryError) {
          sendJson(res, 400, { error: categoryError });
          return;
        }
        const descriptionError = validateDiscoverDescription(body.description);
        if (descriptionError) {
          sendJson(res, 400, { error: descriptionError });
          return;
        }
        const isPublic = body.is_public === true;
        const category = isDiscoverCategory(body.category) ? body.category : null;
        const description = normalizeDiscoverDescription(body.description);

        const sessionUser = userFromRequest(req);
        if (requireAuth && !sessionUser) {
          sendJson(res, 401, {
            error: 'Sign in free to host a Reading Circle',
            code: 'AUTH_REQUIRED',
          });
          return;
        }

        const hostUserId = sessionUser?.id ?? body.host_user_id;
        const settingDown = (Array.isArray(body.set_down) ? body.set_down : []).filter(
          (id): id is string => {
            const own = typeof id === 'string' ? repo.getGroup(id) : null;
            return own?.mode === 'byo_epub' && isHostActor(own, sessionUser?.id ?? null);
          }
        );
        if (sessionUser) {
          // Free accounts get one active hosted Circle. Pro and Author Pass hosts are unlimited.
          const open = circlesFillingSlot(sessionUser, settingDown);
          if (open.length > 0) {
            sendCircleLimit(res, open);
            return;
          }
        }

        const id = body.id?.trim() || crypto.randomUUID().slice(0, 8);
        const group = repo.createGroup({
          id,
          mode: body.mode,
          title: body.title,
          cts_hash: body.cts_hash,
          shingle_signature: body.shingle_signature,
          host_user_id: hostUserId,
          author_epub_key: body.mode === 'byo_epub' ? null : body.author_epub_key,
          // Paid tiers are only granted by Paystack settlement or promo redemption.
          plan_tier: 'free',
          host_public_jwk: typeof body.host_public_jwk === 'string' ? body.host_public_jwk : null,
          is_public: isPublic,
          category: isPublic ? category : null,
          description: isPublic ? description : null,
        });
        if (group.author_epub_key) repo.claimBlobKey(group.author_epub_key, group.id);
        // Only once the new Circle exists, so a failure leaves the old one open.
        for (const oldId of settingDown) repo.setGroupDown(oldId, true);

        sendJson(res, 201, { ...group, ...groupAccessFields(group.id, req) });
        return;
      }

      // GET /api/groups/summary?ids=a,b&since=a:1700000000000,b:...
      // Must stay above GET /api/groups/:id so "summary" is not treated as a group id.
      if (method === 'GET' && pathname === '/api/groups/summary') {
        const ids = [
          ...new Set(
            (url.searchParams.get('ids') ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          ),
        ];
        if (ids.length > 50) {
          sendJson(res, 400, { error: 'At most 50 group ids are allowed' });
          return;
        }

        const sinceByGroup = new Map<string, number>();
        for (const entry of (url.searchParams.get('since') ?? '').split(',').map((s) => s.trim())) {
          if (!entry) continue;
          const sep = entry.lastIndexOf(':');
          const value = sep > 0 ? Number(entry.slice(sep + 1)) : Number.NaN;
          if (!Number.isFinite(value) || value < 0) {
            sendJson(res, 400, { error: 'since must be a list of groupId:epochMs pairs' });
            return;
          }
          sinceByGroup.set(entry.slice(0, sep), value);
        }

        // exclude=id1,id2 drops the caller's own notes from new_annotation_count (max 20 ids).
        const excludeAuthors = [
          ...new Set(
            (url.searchParams.get('exclude') ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          ),
        ];
        if (excludeAuthors.length > 20) {
          sendJson(res, 400, { error: 'At most 20 exclude ids are allowed' });
          return;
        }

        const summary: Record<string, unknown> = {};
        for (const groupId of ids) {
          if (!repo.getGroup(groupId)) continue;
          const stats = repo.summarizeGroup(
            groupId,
            sinceByGroup.get(groupId) ?? 0,
            excludeAuthors
          );
          summary[groupId] = {
            ...stats,
            online_user_ids: onlineUserIds(groupId),
            ...groupAccessFields(groupId, req),
          };
        }
        sendJson(res, 200, summary);
        return;
      }

      // PUT /api/groups/:id/members/me
      const membersMeMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members\/me$/);
      if (method === 'PUT' && membersMeMatch) {
        const groupId = decodeURIComponent(membersMeMatch[1]);
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          user_id?: unknown;
          display_name?: string | null;
          color?: string | null;
          invite_token?: unknown;
          role?: unknown;
          confidentiality_ack_at?: unknown;
          device_id?: unknown;
        };
        const deviceId =
          typeof body.device_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.device_id)
            ? body.device_id
            : 'default';
        const BETA_ROLES = ['reader', 'developmental', 'sensitivity', 'proof', 'target'];
        const memberRole =
          typeof body.role === 'string' && BETA_ROLES.includes(body.role) ? body.role : null;
        const ackAt =
          typeof body.confidentiality_ack_at === 'number' && body.confidentiality_ack_at > 0
            ? Math.trunc(body.confidentiality_ack_at)
            : null;
        if (typeof body.user_id !== 'string' || !body.user_id) {
          sendJson(res, 400, { error: 'Missing user_id' });
          return;
        }
        const fieldError = validateMemberFields(body);
        if (fieldError) {
          sendJson(res, 400, { error: fieldError });
          return;
        }
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (group.archived_at != null) {
          sendJson(res, 410, {
            error: 'This Circle has been archived',
            code: 'CIRCLE_ARCHIVED',
          });
          return;
        }
        const sessionUser = userFromRequest(req);
        // The seat belongs to whoever the server will later take this reader to be. The app sends
        // its device's id, which an account's notes and progress are never filed under.
        const seatId = requestActorId(req, groupId) ?? body.user_id;
        if (
          repo.isBannedFromGroup(groupId, body.user_id) ||
          repo.isBannedFromGroup(groupId, seatId)
        ) {
          sendJson(res, 403, {
            error: 'You were removed from this Circle',
            code: 'BANNED_FROM_CIRCLE',
          });
          return;
        }
        if (sessionUser) repo.adoptGuestSeat(groupId, body.user_id, sessionUser.id);
        const entitlements = repo.resolveGroupEntitlements(groupId);
        const members = repo.listMembers(groupId);
        const alreadyMember = members.some((m) => m.user_id === seatId);
        const isHost =
          seatId === group.host_user_id ||
          (sessionUser != null && sessionUser.id === group.host_user_id);
        if (
          !alreadyMember &&
          !isHost &&
          group.access_until != null &&
          group.access_until <= Date.now()
        ) {
          sendJson(res, 403, { error: 'This beta cohort has closed', code: 'ACCESS_CLOSED' });
          return;
        }
        if (!alreadyMember && !isHost && group.set_down_at != null) {
          sendJson(res, 403, {
            error: 'This Circle has set its book down and is not taking new readers',
            code: 'CIRCLE_SET_DOWN',
          });
          return;
        }
        // A rotated invite link requires the token. A never-rotated link stays backward
        // compatible with older invitees who arrive without a token.
        if (!alreadyMember && !isHost && group.invite_token) {
          if (body.invite_token !== undefined) {
            if (
              typeof body.invite_token !== 'string' ||
              body.invite_token !== group.invite_token
            ) {
              sendJson(res, 403, {
                error: 'This invite link is no longer valid',
                code: 'INVALID_INVITE_TOKEN',
              });
              return;
            }
          } else if (group.invite_rotated_at != null) {
            sendJson(res, 403, {
              error: 'This Circle now requires a fresh invite link',
              code: 'INVITE_TOKEN_REQUIRED',
            });
            return;
          }
        }
        if (
          entitlements &&
          !alreadyMember &&
          members.length >= entitlements.maxMembers
        ) {
          const attempt = repo.recordJoinAttempt(
            groupId,
            seatId,
            body.display_name ?? null
          );
          const displayName = attempt.display_name?.trim() || 'A reader';
          dispatchNotification(group.host_user_id ?? 'the-host', {
            kind: 'join_blocked',
            title: `${displayName} tried to join ${group?.title ?? 'your Circle'}`,
            body: 'Unlock up to 50 seats for ₦2,000/mo.',
            url: `/?upgrade=circle&group=${encodeURIComponent(groupId)}`,
            groupId,
          });
          broadcastToGroup(groupId, null, {
            type: 'JOIN_BLOCKED',
            groupId,
            payload: {
              displayName,
              memberCount: members.length,
              maxMembers: entitlements.maxMembers,
            },
            timestamp: Date.now(),
          });
          markCircleNews(res);
          sendJson(res, 403, {
            error: 'This Circle is full',
            code: 'CIRCLE_FULL',
            member_count: members.length,
            max_members: entitlements.maxMembers,
            host_name: hostDisplayName(groupId),
          });
          return;
        }
        if (!alreadyMember) markCircleNews(res);
        const member = repo.upsertMember(groupId, seatId, {
          display_name: body.display_name ?? null,
          color: body.color ?? null,
          role: memberRole,
          confidentiality_ack_at: ackAt,
        });
        // Capability issuance is proof-bound: session self, a brand-new member
        // row, or a valid prior capability for the same identity. Claiming the
        // host identity (or an existing member) without proof mints nothing —
        // and host powers additionally require a session (see sessionActorId).
        const claimedUserId = seatId;
        const sessionId = sessionUser?.id ?? null;
        const priorCapabilityUser = capabilityUserId(req, groupId);
        const claimingHost = claimedUserId === group.host_user_id && sessionId !== group.host_user_id;
        const canIssueCapability =
          !claimingHost &&
          (sessionId === claimedUserId || !alreadyMember || priorCapabilityUser === claimedUserId);
        const capability_token = canIssueCapability
          ? repo.issueCapability(groupId, claimedUserId, deviceId)
          : null;
        sendJson(res, 200, capability_token ? { ...member, capability_token } : member);
        return;
      }

      // GET /api/groups/:id/members
      const membersMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members$/);
      if (method === 'GET' && membersMatch) {
        const groupId = decodeURIComponent(membersMatch[1]);
        if (!repo.getGroup(groupId)) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const online = new Set(onlineUserIds(groupId));
        const members = repo.listMembers(groupId).map((m) => ({
          user_id: m.user_id,
          display_name: m.display_name,
          color: m.color,
          joined_at: m.joined_at,
          last_seen_at: m.last_seen_at,
          progress_pct: m.progress_pct,
          high_water_block: m.high_water_block,
          total_blocks: m.total_blocks,
          role: m.role,
          confidentiality_ack_at: m.confidentiality_ack_at,
          online: online.has(m.user_id),
        }));
        sendJson(res, 200, members);
        return;
      }

      // DELETE /api/groups/:id/members/:userId — self-leave, or host kick (?ban=1)
      const memberDeleteMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members\/([^/]+)$/);
      if (method === 'DELETE' && memberDeleteMatch) {
        const groupId = decodeURIComponent(memberDeleteMatch[1]);
        const targetUserId = decodeURIComponent(memberDeleteMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const sessionUser = userFromRequest(req);
        if (!sessionUser) {
          sendJson(res, 401, {
            error: 'Sign in to manage Circle membership',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const isSelf = sessionUser.id === targetUserId;
        const isHost = sessionUser.id === group.host_user_id;
        if (!isSelf && !isHost) {
          sendJson(res, 403, {
            error: 'Only the Circle host can remove another reader',
            code: 'HOST_ONLY',
          });
          return;
        }
        if (isSelf && targetUserId === group.host_user_id) {
          sendJson(res, 403, {
            error: 'You host this Circle, so set the book down instead of leaving',
            code: 'HOST_CANNOT_LEAVE',
          });
          return;
        }
        const ban =
          isHost &&
          !isSelf &&
          ['1', 'true', 'yes'].includes(
            (url.searchParams.get('ban') ?? '').toLowerCase()
          );
        const removed = repo.removeMember(groupId, targetUserId, ban);
        repo.revokeCapability(groupId, targetUserId);
        broadcastToGroup(groupId, null, {
          type: 'MEMBER_REMOVED',
          groupId,
          userId: sessionUser.id,
          payload: {
            userId: targetUserId,
            banned: ban,
            removed_by: sessionUser.id,
          },
          timestamp: Date.now(),
        });
        disconnectUserFromRoom(groupId, targetUserId);
        sendJson(res, 200, { ok: true, removed, banned: ban, user_id: targetUserId });
        return;
      }

      // POST /api/groups/:id/invite/rotate — host-only invite link rotation
      const inviteRotateMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/invite\/rotate$/
      );
      if (method === 'POST' && inviteRotateMatch) {
        const groupId = decodeURIComponent(inviteRotateMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const sessionUser = userFromRequest(req);
        if (!sessionUser || sessionUser.id !== group.host_user_id) {
          sendJson(res, 403, {
            error: 'Only the Circle host can rotate the invite link',
            code: 'HOST_ONLY',
          });
          return;
        }
        const rotated = repo.rotateGroupInviteToken(groupId);
        sendJson(res, 200, {
          ok: true,
          invite_token: rotated?.invite_token ?? null,
          invite_rotated_at: rotated?.invite_rotated_at ?? null,
        });
        return;
      }

      // POST /api/groups/:id/join-attempts/dismiss
      const joinDismissMatch = pathname.match(/^\/api\/groups\/([^/]+)\/join-attempts\/dismiss$/);
      if (method === 'POST' && joinDismissMatch) {
        const groupId = decodeURIComponent(joinDismissMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          attempt_ids?: unknown;
        };
        const sessionUser = userFromRequest(req);
        const requesterId = sessionUser?.id ?? null;
        if (!requesterId || requesterId !== group.host_user_id) {
          sendJson(res, 403, { error: 'Only the Circle host can dismiss join requests' });
          return;
        }
        const attemptIds = Array.isArray(body.attempt_ids)
          ? body.attempt_ids.filter((id): id is string => typeof id === 'string')
          : [];
        const dismissed = repo.dismissJoinAttempts(groupId, attemptIds);
        sendJson(res, 200, { ok: true, dismissed });
        return;
      }

      // GET /api/groups/:id
      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (method === 'GET' && groupMatch) {
        const groupId = decodeURIComponent(groupMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        // Auth mode: non-members get a preview only — never the manuscript blob
        // key, invite token, or (for beta Circles) the text fingerprint. A book club's
        // fingerprint is what lets a friend's own edition be matched before they take a seat.
        const actorId = requestActorId(req, groupId);
        const memberView = !requireAuth || isMemberActor(group, actorId);
        sendJson(res, 200, {
          id: group.id,
          title: group.title,
          mode: group.mode,
          cts_hash: memberView ? group.cts_hash : group.mode === 'author_beta' ? null : group.cts_hash,
          shingle_signature:
            memberView || group.mode !== 'author_beta' ? group.shingle_signature : [],
          host_user_id: group.host_user_id,
          plan_tier: group.plan_tier,
          plan_expires_at: group.plan_expires_at,
          author_epub_key: memberView ? group.author_epub_key : null,
          invite_token: memberView ? group.invite_token : null,
          access_until: group.access_until,
          is_public: group.is_public,
          category: group.category,
          description: group.description,
          created_at: group.created_at,
          current_revision: (() => {
            if (!memberView) return null;
            const rev = repo.getCurrentRevision(group.id);
            return rev
              ? {
                  id: rev.id,
                  revision_number: rev.revision_number,
                  cts_hash: rev.cts_hash,
                  label: rev.label,
                  created_at: rev.created_at,
                }
              : null;
          })(),
          ...groupAccessFields(group.id, req),
        });
        return;
      }

      // POST /api/groups/:id/set-down: the host frees their slot, and everyone reads on.
      const setDownMatch = pathname.match(/^\/api\/groups\/([^/]+)\/set-down$/);
      if (method === 'POST' && setDownMatch) {
        const groupId = decodeURIComponent(setDownMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const sessionUser = userFromRequest(req);
        if (!sessionUser || !isHostActor(group, sessionUser.id)) {
          sendJson(res, 403, {
            error: 'Only the Circle host can set the book down',
            code: 'HOST_ONLY',
          });
          return;
        }
        if (circleRhythmArchived(res, group)) return;
        if (group.mode !== 'byo_epub') {
          sendJson(res, 400, { error: 'Only a book club can be set down', code: 'NOT_A_BOOK_CLUB' });
          return;
        }
        const raw = await readRawBody(req);
        const down = (JSON.parse(raw.toString('utf8') || '{}') as { down?: unknown }).down !== false;
        if (!down && group.set_down_at != null) {
          const open = circlesFillingSlot(sessionUser);
          if (open.length > 0) {
            sendCircleLimit(res, open);
            return;
          }
        }
        const updated = repo.setGroupDown(groupId, down);
        sendJson(res, 200, { ok: true, set_down_at: updated?.set_down_at ?? null });
        return;
      }

      // POST /api/groups/:id/next: a reader tells friends from this Circle about one they started.
      // It is this Circle's news, because this is the Circle their apps already watch.
      const nextMatch = pathname.match(/^\/api\/groups\/([^/]+)\/next$/);
      if (method === 'POST' && nextMatch) {
        const groupId = decodeURIComponent(nextMatch[1]);
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          group_id?: unknown;
          user_ids?: unknown;
        };
        const group = repo.getGroup(groupId);
        const next = typeof body.group_id === 'string' ? repo.getGroup(body.group_id) : null;
        if (!group || !next || group.id === next.id) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const actorId = sessionActorId(req);
        if (!actorId || !isMemberActor(group, actorId) || !isHostActor(next, actorId)) {
          sendJson(res, 403, {
            error: 'Only a reader of this Circle can ask it into one they host',
            code: 'NOT_A_MEMBER',
          });
          return;
        }
        if (
          group.mode !== 'byo_epub' ||
          next.mode !== 'byo_epub' ||
          next.archived_at != null ||
          next.set_down_at != null
        ) {
          sendJson(res, 400, { error: 'That Circle is not taking readers', code: 'NOT_OPEN' });
          return;
        }
        const members = repo.listMembers(groupId);
        const self = members.find((member) => member.user_id === actorId);
        const from =
          (self && memberDisplayName(self)) ||
          repo.getUserById(actorId)?.display_name?.trim() ||
          'A friend';
        const url = invitePath({
          groupId: next.id,
          token: next.invite_token,
          keyB64: null,
          personal: { from, book: next.title, line: null },
        });
        const blockedByMe = repo.listBlockedUserIds(actorId);
        // Whoever is left out is not explained: a block must not show.
        const told = [...new Set(Array.isArray(body.user_ids) ? body.user_ids : [])]
          .slice(0, 50)
          .filter(
            (id): id is string =>
              typeof id === 'string' &&
              id !== actorId &&
              (id === group.host_user_id || members.some((member) => member.user_id === id)) &&
              // A guest has no inbox.
              repo.getUserById(id) != null &&
              !blockedByMe.includes(id) &&
              !repo.listBlockedUserIds(id).includes(actorId)
          );
        for (const id of told) {
          const asked = repo
            .listNotifications(id, 50)
            .notifications.some((n) => n.kind === 'next_book' && n.group_id === next.id);
          if (asked || repo.isMember(next.id, id)) continue;
          dispatchNotification(id, {
            kind: 'next_book',
            title: `${from} saved you a seat in ${next.title}`,
            body: 'Bring your own copy, and read this one together too.',
            url,
            groupId: next.id,
          });
        }
        if (told.length > 0) markCircleNews(res);
        sendJson(res, 200, { ok: true, told });
        return;
      }

      // DELETE /api/groups/:id — host-only archive (soft delete)
      const groupDeleteMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (method === 'DELETE' && groupDeleteMatch) {
        const groupId = decodeURIComponent(groupDeleteMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const sessionUser = userFromRequest(req);
        if (!sessionUser || sessionUser.id !== group.host_user_id) {
          sendJson(res, 403, {
            error: 'Only the Circle host can archive it',
            code: 'HOST_ONLY',
          });
          return;
        }
        const archived = repo.archiveGroup(groupId);
        repo.revokeAllCapabilities(groupId);
        disconnectRoom(groupId, {
          type: 'ERROR',
          code: 'CIRCLE_ARCHIVED',
          groupId,
          userId: sessionUser.id,
          payload: { archived_at: archived?.archived_at ?? Date.now() },
          timestamp: Date.now(),
        });
        markCircleNews(res);
        sendJson(res, 200, {
          ok: true,
          archived_at: archived?.archived_at ?? null,
        });
        return;
      }

      // GET /api/groups/:id/news. On Cloudflare the Worker answers this without waking the server.
      const newsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/news$/);
      if (newsMatch && method === 'GET') {
        const { latest_seq } = repo.listAnnotationsSince(
          decodeURIComponent(newsMatch[1]),
          Number.MAX_SAFE_INTEGER
        );
        sendJson(res, 200, { marker: String(latest_seq) });
        return;
      }

      // GET/POST /api/groups/:id/annotations
      const annMatch = pathname.match(/^\/api\/groups\/([^/]+)\/annotations$/);
      if (annMatch) {
        const groupId = decodeURIComponent(annMatch[1]);
        if (method === 'GET') {
          if (requireAuth) {
            const annGroup = repo.getGroup(groupId);
            if (!annGroup) {
              sendJson(res, 404, { error: 'Group not found' });
              return;
            }
            const actorId = requestActorId(req, groupId);
            // Said before the sign-in check: archiving ends every guest's access, and their app
            // needs to tell that apart from being removed, so that it keeps the margin.
            if (annGroup.archived_at != null && !isHostActor(annGroup, actorId)) {
              sendJson(res, 410, { error: 'This Circle has been archived', code: 'CIRCLE_ARCHIVED' });
              return;
            }
            if (!actorId) {
              sendJson(res, 401, { error: 'Sign in to read this Circle’s notes', code: 'AUTH_REQUIRED' });
              return;
            }
            if (!isMemberActor(annGroup, actorId)) {
              sendJson(res, 403, { error: 'Only Circle members can read annotations', code: 'NOT_A_MEMBER' });
              return;
            }
          }
          // A signed-in reader never receives margin notes from readers they blocked.
          const viewer = userFromRequest(req);
          const blockedAuthors = new Set(
            viewer ? repo.listBlockedUserIds(viewer.id) : []
          );
          const sinceParam = url.searchParams.get('since_seq');
          if (sinceParam !== null) {
            const sinceSeq = Number(sinceParam);
            if (!Number.isFinite(sinceSeq) || sinceSeq < 0) {
              sendJson(res, 400, { error: 'since_seq must be a non-negative number' });
              return;
            }
            const { rows, latest_seq } = repo.listAnnotationsSince(groupId, sinceSeq);
            const annotations = rows
              .filter((r) => !blockedAuthors.has(r.author_id))
              .map((r) => ({
                ...(JSON.parse(r.payload_json) as Record<string, unknown>),
                seq: r.seq,
              }));
            sendJson(res, 200, { annotations, latest_seq });
            return;
          }
          const rows = repo.listAnnotations(groupId);
          const annotations = rows
            .filter((r) => !blockedAuthors.has(r.author_id))
            .map((r) => JSON.parse(r.payload_json) as Record<string, unknown>);
          const latestSeq = rows.reduce((max, r) => Math.max(max, r.seq), 0);
          sendJson(res, 200, { annotations, latest_seq: latestSeq });
          return;
        }
        if (method === 'POST') {
          // Auth mode: member/capability actors only, archived Circles reject
          // every write (host included), and the stored author is always the
          // resolved actor — a body author_id is ignored. Legacy
          // requireAuth:false flows keep the body-author behaviour.
          let forcedAuthorId: string | null = null;
          if (requireAuth) {
            const annGroup = repo.getGroup(groupId);
            if (!annGroup) {
              sendJson(res, 404, { error: 'Group not found' });
              return;
            }
            const actorId = requestActorId(req, groupId);
            if (!actorId) {
              sendJson(res, 401, { error: 'Sign in to post in this Circle', code: 'AUTH_REQUIRED' });
              return;
            }
            if (annGroup.archived_at != null) {
              sendJson(res, 410, {
                error: 'This Circle has been archived',
                code: 'CIRCLE_ARCHIVED',
              });
              return;
            }
            if (!isMemberActor(annGroup, actorId)) {
              sendJson(res, 403, { error: 'Only Circle members can post annotations', code: 'NOT_A_MEMBER' });
              return;
            }
            forcedAuthorId = actorId;
          }
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}') as {
            id?: string;
            doc_hash?: string;
            author_id?: string;
            created_at?: number;
            hlc?: string;
            updated_at?: number;
          };
          if (forcedAuthorId) {
            // A reaction sends the whole note again; that does not make it the sender's own.
            const writer = payload.id ? repo.getAnnotation(payload.id)?.author_id : undefined;
            payload.author_id =
              writer && !repo.isGuestIdOf(writer, forcedAuthorId) ? writer : forcedAuthorId;
          }
          if (!payload.id || !payload.doc_hash || !payload.author_id) {
            sendJson(res, 400, { error: 'Annotation payload missing id, doc_hash, or author_id' });
            return;
          }
          // Older apps stop at a note they cannot store, so one of these would block the Circle.
          const { anchor, deleted_at } = payload as { anchor?: unknown; deleted_at?: unknown };
          if (!deleted_at && !(isCompleteAnchor(anchor) && Number.isFinite(payload.created_at))) {
            sendJson(res, 400, { error: 'This note does not say where it belongs', code: 'INVALID_NOTE' });
            return;
          }
          const annotationType = (payload as { type?: unknown }).type;
          const isNewAnnotation = !repo.hasAnnotation(payload.id);
          if (annotationType === 'voice' && isNewAnnotation) {
            const entitlements = repo.resolveGroupEntitlements(groupId);
            if (
              entitlements &&
              entitlements.maxVoiceMemos !== null &&
              repo.countVoiceMemos(groupId) >= entitlements.maxVoiceMemos
            ) {
              sendJson(res, 403, {
                error: 'This Free Circle has used all of its voice memos',
                code: 'VOICE_MEMO_LIMIT',
                limit: entitlements.maxVoiceMemos,
              });
              return;
            }
          }
          const saved = repo.upsertAnnotation(
            groupId,
            payload.doc_hash,
            payload.author_id,
            payload.id,
            payload,
            payload.created_at ?? Date.now(),
            typeof payload.hlc === 'string' ? payload.hlc : null,
            typeof payload.updated_at === 'number' ? payload.updated_at : null
          );
          if (
            isNewAnnotation &&
            !(payload as { deleted_at?: unknown }).deleted_at
          ) {
            notifyAnnotationCreated(
              groupId,
              payload as unknown as Record<string, unknown>,
              payload.author_id
            );
          }
          sendJson(res, 200, { ok: true, id: saved.id, seq: saved.seq });
          return;
        }
      }

      // POST/GET /api/groups/:id/progress
      const progressMatch = pathname.match(/^\/api\/groups\/([^/]+)\/progress$/);
      if (progressMatch) {
        const groupId = decodeURIComponent(progressMatch[1]);
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            user_id?: string;
            high_water_block?: number;
            total_blocks?: number;
            progress_pct?: number;
            chapter_index?: number;
            display_name?: string | null;
            color?: string | null;
          };
          if (!body.user_id || typeof body.high_water_block !== 'number') {
            sendJson(res, 400, { error: 'Missing user_id or high_water_block' });
            return;
          }
          const chapterIndex =
            typeof body.chapter_index === 'number' &&
            Number.isInteger(body.chapter_index) &&
            body.chapter_index >= 0
              ? body.chapter_index
              : null;
          const fieldError = validateMemberFields(body);
          if (fieldError) {
            sendJson(res, 400, { error: fieldError });
            return;
          }
          // Authenticated/capability actors cannot be spoofed via body user_id.
          const effectiveUserId = requestActorId(req, groupId) ?? body.user_id;
          // Member upsert first so the returned snapshot carries the current name/color.
          // A progress ping must not become a back door past the Circle's seat cap,
          // an archived Circle, or a host's ban.
          const progressGroup = repo.getGroup(groupId);
          if (
            progressGroup &&
            progressGroup.archived_at == null &&
            !repo.isBannedFromGroup(groupId, effectiveUserId)
          ) {
            const entitlements = repo.resolveGroupEntitlements(groupId);
            const members = repo.listMembers(groupId);
            const alreadyMember = members.some((m) => m.user_id === effectiveUserId);
            const hasRoom =
              progressGroup.set_down_at == null || isHostActor(progressGroup, effectiveUserId)
                ? !entitlements || members.length < entitlements.maxMembers
                : false;
            if (alreadyMember || hasRoom) {
              repo.upsertMember(groupId, effectiveUserId, {
                display_name: body.display_name ?? null,
                color: body.color ?? null,
              });
            }
          }
          const snap = repo.upsertProgress(
            groupId,
            effectiveUserId,
            body.high_water_block,
            Math.max(1, body.total_blocks ?? 1),
            normalizeProgressPct(body.progress_pct),
            chapterIndex,
            typeof (body as { cts_hash?: unknown }).cts_hash === 'string'
              ? ((body as { cts_hash?: string }).cts_hash as string)
              : null
          );
          sendJson(res, 200, snap);
          return;
        }
        if (method === 'GET') {
          const rows = repo.listProgress(groupId);
          const snapshots = rows.map((r, idx) => {
            const percent = Math.min(
              100,
              Math.round(((r.high_water_block + 1) / Math.max(1, r.total_blocks)) * 100)
            );
            return {
              // Kept for older clients; Chapter Pulse prefers display_name.
              reader_label: `Reader ${idx + 1}`,
              high_water_block: r.high_water_block,
              total_blocks: r.total_blocks,
              percent,
              user_id: r.user_id,
              display_name: r.display_name,
              color: r.color,
              // Falls back to the block-derived percent for clients that never sent progress_pct.
              progress_pct: r.progress_pct ?? percent,
              updated_at: r.updated_at,
            };
          });
          sendJson(res, 200, { snapshots });
          return;
        }
      }

      // GET/POST /api/groups/:id/revisions
      const revMatch = pathname.match(/^\/api\/groups\/([^/]+)\/revisions$/);
      if (revMatch) {
        const groupId = decodeURIComponent(revMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          if (requireAuth && !isMemberActor(group, requestActorId(req, groupId))) {
            sendJson(res, 403, { error: 'Only Circle members can list revisions', code: 'NOT_A_MEMBER' });
            return;
          }
          sendJson(res, 200, { revisions: repo.listRevisions(groupId) });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            cts_hash?: string;
            shingle_signature?: number[];
            author_epub_key?: string;
            label?: string | null;
          };
          if (group.mode !== 'author_beta') {
            sendJson(res, 403, { error: 'Revisions belong to Author Beta Circles only', code: 'NOT_AUTHOR_BETA' });
            return;
          }
          if (!(await requireHostMutation(req, res, group, body, { editorial: true, failClosed: true }))) {
            return;
          }
          if (!body.cts_hash || !Array.isArray(body.shingle_signature) || !body.author_epub_key) {
            sendJson(res, 400, { error: 'Missing cts_hash, shingle_signature, or author_epub_key' });
            return;
          }
          // Fresh keys only — unless this is an idempotent retry of the same draft.
          const sameDraftRetry = repo
            .listRevisions(groupId)
            .some(
              (r) => r.cts_hash === body.cts_hash && r.author_epub_key === body.author_epub_key
            );
          if (!sameDraftRetry && repo.findGroupsByBlobKey(body.author_epub_key).length > 0) {
            sendJson(res, 409, { error: 'This manuscript key is already in use', code: 'BLOB_KEY_IN_USE' });
            return;
          }
          const created = repo.createRevision({
            group_id: groupId,
            cts_hash: body.cts_hash,
            shingle_signature: body.shingle_signature,
            author_epub_key: body.author_epub_key,
            label: body.label ?? null,
          });
          repo.claimBlobKey(body.author_epub_key, groupId);
          // Author Feedback: a fresh revision supersedes older digests.
          if (!sameDraftRetry) {
            repo.markOlderDigestsStale(groupId, String(created.id));
          }
          const actor = userFromRequest(req);
          for (const member of repo.listMembers(groupId)) {
            if (!member.user_id || member.user_id === group.host_user_id) continue;
            if (actor && member.user_id === actor.id) continue;
            dispatchNotification(member.user_id, {
              kind: 'revision',
              title: `New draft uploaded for ${group.title}`,
              body: body.label?.trim()
                ? body.label.trim()
                : 'A new revision is ready to read.',
              url: `/#read/${encodeURIComponent(created.cts_hash)}`,
              groupId,
            });
          }
          sendJson(res, 201, created);
          return;
        }
      }

      // POST/GET /api/groups/:id/revisions/:rev/migration — persisted Draft-N
      // migration summary + per-annotation sidecars (statuses only; triage is
      // a separate host action and is never auto-set here).
      const revMigrationMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/revisions\/(\d+)\/migration$/
      );
      if (revMigrationMatch) {
        const groupId = decodeURIComponent(revMigrationMatch[1]);
        const revisionId = Number(revMigrationMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const revision = repo.listRevisions(groupId).find((r) => r.id === revisionId);
        if (!revision) {
          sendJson(res, 404, { error: 'Revision not found' });
          return;
        }
        if (method === 'GET') {
          if (requireAuth) {
            const actorId = sessionActorId(req);
            const entitlements = repo.resolveGroupEntitlements(groupId);
            if (!isHostActor(group, actorId) || !entitlements?.editorialAllowed) {
              sendJson(res, 403, { error: 'Migration summaries are host/editorial only', code: 'UPGRADE_REQUIRED' });
              return;
            }
          }
          sendJson(res, 200, { migration: repo.getRevisionMigration(groupId, revisionId) });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            summary?: RevisionMigrationRecord['summary'];
            items?: RevisionMigrationItemInput[];
          };
          if (!(await requireHostMutation(req, res, group, body, { editorial: true, failClosed: true }))) {
            return;
          }
          if (!body.summary || !Array.isArray(body.items)) {
            sendJson(res, 400, { error: 'Missing summary or items' });
            return;
          }
          const result = repo.saveRevisionMigration({
            group_id: groupId,
            to_revision_id: revisionId,
            summary: {
              total: Number(body.summary.total ?? 0),
              unchanged: Number(body.summary.unchanged ?? 0),
              edited: Number(body.summary.edited ?? 0),
              orphaned: Number(body.summary.orphaned ?? body.summary.resolved_or_removed ?? 0),
              resolved_or_removed: Number(body.summary.resolved_or_removed ?? body.summary.orphaned ?? 0),
            },
            items: body.items.filter(
              (i) =>
                i &&
                typeof i.annotation_id === 'string' &&
                ['unchanged', 'edited', 'orphaned'].includes(i.status)
            ),
            created_by: userFromRequest(req)?.id ?? group.host_user_id,
          });
          sendJson(res, 201, result);
          return;
        }
      }

      // PATCH /api/groups/:id/annotations/:aid/triage — host triage sidecars.
      const triageMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/annotations\/([^/]+)\/triage$/
      );
      if (method === 'PATCH' && triageMatch) {
        const groupId = decodeURIComponent(triageMatch[1]);
        const annotationId = decodeURIComponent(triageMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          status?: string | null;
          note?: string | null;
        };
        const editorial = group.mode === 'author_beta';
        if (
          !(await requireHostMutation(req, res, group, body, {
            editorial,
            failClosed: editorial,
          }))
        ) {
          return;
        }
        const allowed = ['open', 'discuss', 'addressed', 'verified', 'still_broken', 'intentional'];
        let status: string | null | undefined;
        if (body.status !== undefined) {
          if (body.status === null) status = null;
          else if (typeof body.status === 'string' && allowed.includes(body.status.toLowerCase())) {
            status = body.status.toLowerCase();
          } else {
            sendJson(res, 400, { error: `status must be one of ${allowed.join(', ')}` });
            return;
          }
        }
        // Intentional requires a reader-visible rationale (editor rule).
        if (status === 'intentional' && !body.note?.trim()) {
          sendJson(res, 400, { error: 'Intentional triage requires a note explaining why' });
          return;
        }
        const ok = repo.setAnnotationTriage(
          groupId,
          annotationId,
          { status, note: body.note ?? undefined },
          userFromRequest(req)?.id ?? group.host_user_id
        );
        if (!ok) {
          sendJson(res, 404, { error: 'Annotation not found in this Circle' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET/POST /api/groups/:id/telemetry
      const telMatch = pathname.match(/^\/api\/groups\/([^/]+)\/telemetry$/);
      if (telMatch) {
        const groupId = decodeURIComponent(telMatch[1]);
        const telGroup = repo.getGroup(groupId);
        if (!telGroup) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          if (requireAuth) {
            const actorId = sessionActorId(req);
            const entitlements = repo.resolveGroupEntitlements(groupId);
            if (!isHostActor(telGroup, actorId) || !entitlements?.editorialAllowed) {
              sendJson(res, 403, { error: 'Reading-time aggregates are host/editorial only', code: 'UPGRADE_REQUIRED' });
              return;
            }
          }
          sendJson(res, 200, { blocks: repo.listTelemetry(groupId) });
          return;
        }
        if (method === 'POST') {
          if (requireAuth && !isMemberActor(telGroup, requestActorId(req, groupId))) {
            sendJson(res, 403, { error: 'Only Circle members can share reading time', code: 'NOT_A_MEMBER' });
            return;
          }
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            entries?: Array<{
              block_index: number;
              chapter_index?: number;
              word_count?: number;
              dwell_ms: number;
              reread_count: number;
            }>;
            cts_hash?: string;
            batch_id?: string;
            session_id?: string;
            install_id?: string;
          };
          if (!Array.isArray(body.entries)) {
            sendJson(res, 400, { error: 'Missing telemetry entries' });
            return;
          }
          if (body.batch_id && body.cts_hash) {
            const readerKey = telemetryReaderKey(req, groupId, body.install_id);
            const sessionKey = crypto
              .createHash('sha256')
              .update(`${readerKey}|${body.session_id ?? body.batch_id}`)
              .digest('hex')
              .slice(0, 32);
            const applied = repo.upsertTelemetryV2({
              group_id: groupId,
              reader_key: readerKey,
              batch_id: body.batch_id,
              session_key: sessionKey,
              day_key: new Date().toISOString().slice(0, 10),
              cts_hash: body.cts_hash,
              entries: body.entries
                .filter(
                  (e) =>
                    e != null &&
                    Number.isFinite(e.block_index) &&
                    e.block_index >= 0 &&
                    e.block_index <= 1_000_000
                )
                .slice(0, 5000)
                .map((e) => ({
                  block_index: Math.trunc(e.block_index),
                  chapter_index: Math.min(10_000, Math.max(0, Math.trunc(e.chapter_index ?? 0) || 0)),
                  word_count: Math.min(100_000, Math.max(0, Math.trunc(e.word_count ?? 0) || 0)),
                  dwell_ms: Math.min(900_000, Math.max(0, Math.trunc(e.dwell_ms || 0))),
                  reread_count: Math.min(100, Math.max(0, Math.trunc(e.reread_count || 0))),
                })),
            });
            if (applied) {
              // Dual-write the legacy aggregate so older pulse views keep working.
              repo.upsertTelemetry(groupId, body.entries);
            }
            sendJson(res, 200, { ok: true, applied });
            return;
          }
          repo.upsertTelemetry(groupId, body.entries);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // DELETE /api/groups/:id/telemetry/me — purge this reader's v2 rows (opt-out).
      const telMeMatch = pathname.match(/^\/api\/groups\/([^/]+)\/telemetry\/me$/);
      if (method === 'DELETE' && telMeMatch) {
        const groupId = decodeURIComponent(telMeMatch[1]);
        const telMeGroup = repo.getGroup(groupId);
        if (!telMeGroup) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth) {
          const actorId = requestActorId(req, groupId);
          if (!actorId) {
            sendJson(res, 401, { error: 'Sign in to delete your reading time', code: 'AUTH_REQUIRED' });
            return;
          }
          if (!isMemberActor(telMeGroup, actorId)) {
            sendJson(res, 403, { error: 'Only Circle members can delete their telemetry', code: 'NOT_A_MEMBER' });
            return;
          }
        }
        const readerKey = telemetryReaderKey(req, groupId);
        repo.deleteTelemetryForReader(groupId, readerKey);
        sendJson(res, 200, { ok: true });
        return;
      }

      // POST/GET /api/groups/:id/revision-blocks — host-uploaded block map
      // (chapter + word counts + hashes only; never manuscript text).
      const revBlocksMatch = pathname.match(/^\/api\/groups\/([^/]+)\/revision-blocks$/);
      if (revBlocksMatch) {
        const groupId = decodeURIComponent(revBlocksMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          if (requireAuth && !isMemberActor(group, requestActorId(req, groupId))) {
            sendJson(res, 403, { error: 'Only Circle members can read the block map', code: 'NOT_A_MEMBER' });
            return;
          }
          const ctsHash = url.searchParams.get('cts_hash') ?? group.cts_hash;
          sendJson(res, 200, { blocks: repo.listRevisionBlocks(groupId, ctsHash) });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            cts_hash?: string;
            blocks?: Array<{
              block_index: number;
              chapter_index: number;
              word_count: number;
              block_hash?: string | null;
            }>;
          };
          if (!(await requireHostMutation(req, res, group, body, { editorial: true, failClosed: true }))) {
            return;
          }
          if (!body.cts_hash || !Array.isArray(body.blocks)) {
            sendJson(res, 400, { error: 'Missing cts_hash or blocks' });
            return;
          }
          const saved = repo.saveRevisionBlocks(groupId, body.cts_hash, body.blocks);
          sendJson(res, 200, { ok: true, saved });
          return;
        }
      }

      // GET /api/groups/:id/triage — host editorial list of migrated/triaged notes.
      const triageListMatch = pathname.match(/^\/api\/groups\/([^/]+)\/triage$/);
      if (method === 'GET' && triageListMatch) {
        const groupId = decodeURIComponent(triageListMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth && !isHostActor(group, sessionActorId(req))) {
          sendJson(res, 403, { error: 'Only the Circle host can triage notes', code: 'HOST_ONLY' });
          return;
        }
        sendJson(res, 200, { items: repo.listAnnotationTriage(groupId) });
        return;
      }

      // GET /api/groups/:id/forms + POST (host) — structured beta feedback forms.
      const formsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/forms$/);
      if (formsMatch) {
        const groupId = decodeURIComponent(formsMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          if (requireAuth && !isMemberActor(group, requestActorId(req, groupId))) {
            sendJson(res, 403, { error: 'Only Circle members can list forms', code: 'NOT_A_MEMBER' });
            return;
          }
          sendJson(res, 200, {
            forms: repo.listForms(groupId, requestActorId(req, groupId)),
          });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            id?: string;
            kind?: string;
            chapter_index?: number | null;
            title?: string | null;
            questions?: unknown;
          };
          if (!(await requireHostMutation(req, res, group, body, { editorial: group.mode === 'author_beta', failClosed: group.mode === 'author_beta' }))) {
            return;
          }
          const kind = body.kind === 'final' ? 'final' : body.kind === 'chapter' ? 'chapter' : 'custom';
          if (!Array.isArray(body.questions) || body.questions.length === 0) {
            sendJson(res, 400, { error: 'A form needs at least one question' });
            return;
          }
          const created = repo.createForm({
            id: body.id?.trim() || crypto.randomUUID().slice(0, 12),
            group_id: groupId,
            kind,
            chapter_index:
              typeof body.chapter_index === 'number' ? Math.max(0, Math.trunc(body.chapter_index)) : null,
            title: typeof body.title === 'string' ? body.title.slice(0, 160) : null,
            schema: { questions: body.questions },
          });
          sendJson(res, 201, created);
          return;
        }
      }

      // POST /api/groups/:id/forms/:fid/respond + GET responses (host).
      const formRespondMatch = pathname.match(/^\/api\/groups\/([^/]+)\/forms\/([^/]+)\/respond$/);
      const formResponsesMatch = pathname.match(/^\/api\/groups\/([^/]+)\/forms\/([^/]+)\/responses$/);
      if (formRespondMatch && method === 'POST') {
        const groupId = decodeURIComponent(formRespondMatch[1]);
        const formId = decodeURIComponent(formRespondMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group || !repo.listForms(groupId).some((f) => f.id === formId)) {
          sendJson(res, 404, { error: 'Form not found' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          user_id?: string;
          answers?: unknown;
        };
        const actorId = requestActorId(req, groupId);
        if (requireAuth && !isMemberActor(group, actorId)) {
          sendJson(res, 403, { error: 'Only Circle members can answer forms', code: 'NOT_A_MEMBER' });
          return;
        }
        const effectiveUserId = actorId ?? body.user_id;
        if (!effectiveUserId) {
          sendJson(res, 400, { error: 'Missing user_id' });
          return;
        }
        repo.respondForm(formId, effectiveUserId, body.answers ?? {});
        sendJson(res, 200, { ok: true });
        return;
      }
      if (formResponsesMatch && method === 'GET') {
        const groupId = decodeURIComponent(formResponsesMatch[1]);
        const formId = decodeURIComponent(formResponsesMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth && !isHostActor(group, sessionActorId(req))) {
          sendJson(res, 403, { error: 'Only the Circle host can read form responses', code: 'HOST_ONLY' });
          return;
        }
        sendJson(res, 200, { responses: repo.listFormResponses(groupId, formId) });
        return;
      }

      // GET /api/groups/:id/dossier — host editorial aggregation (funnel,
      // chapter friction from v2 telemetry, checkpoints, triage, migration).
      const dossierMatch = pathname.match(/^\/api\/groups\/([^/]+)\/dossier$/);
      if (method === 'GET' && dossierMatch) {
        const groupId = decodeURIComponent(dossierMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth) {
          const actorId = sessionActorId(req);
          const entitlements = repo.resolveGroupEntitlements(groupId);
          if (!isHostActor(group, actorId) || !entitlements?.editorialAllowed) {
            sendJson(res, 403, { error: 'The dossier is a host/editorial surface', code: 'UPGRADE_REQUIRED' });
            return;
          }
        }
        const ctsHash = group.cts_hash;
        const revBlocks = repo.listRevisionBlocks(groupId, ctsHash);
        const blockMeta = new Map(revBlocks.map((b) => [b.block_index, b]));
        const telRows = repo.listTelemetryV2(groupId, ctsHash);
        // Per-block per-reader totals (sessions/days summed into the reader).
        const byBlock = new Map<number, Map<string, { dwell: number; rereads: number; chapter: number; words: number }>>();
        for (const row of telRows) {
          const meta = blockMeta.get(row.block_index);
          const chapter = meta?.chapter_index ?? row.chapter_index;
          const words = meta?.word_count ?? row.word_count;
          let perReader = byBlock.get(row.block_index);
          if (!perReader) {
            perReader = new Map();
            byBlock.set(row.block_index, perReader);
          }
          const cur = perReader.get(row.reader_key) ?? { dwell: 0, rereads: 0, chapter, words };
          cur.dwell += row.dwell_ms;
          cur.rereads += row.reread_count;
          cur.chapter = chapter;
          if (words > 0) cur.words = words;
          perReader.set(row.reader_key, cur);
        }
        interface BlockStat {
          block_index: number;
          chapter_index: number;
          word_count: number;
          readers: number;
          median_sec_per_100w: number | null;
          reread_share: number | null;
          suppressed: boolean;
          flag: 'lengthened' | 'quick' | 'reread' | null;
        }
        const blockStats: BlockStat[] = [];
        const blockMedians: Array<{ block: number; median: number }> = [];
        for (const [blockIndex, perReader] of [...byBlock.entries()].sort((a, b) => a[0] - b[0])) {
          const readers = [...perReader.values()];
          const words = readers[0]?.words ?? 0;
          const chapter = readers[0]?.chapter ?? 0;
          const n = readers.length;
          const perReaderRates = words > 0 ? readers.map((r) => (r.dwell / 1000 / words) * 100) : [];
          const median = medianValue(perReaderRates);
          const rereadShare = n > 0 ? readers.filter((r) => r.rereads >= 1).length / n : null;
          if (n >= 3 && words >= 20 && median != null) blockMedians.push({ block: blockIndex, median });
          blockStats.push({
            block_index: blockIndex,
            chapter_index: chapter,
            word_count: words,
            readers: n,
            median_sec_per_100w: n >= 3 ? median : null,
            reread_share: n >= 3 ? rereadShare : null,
            suppressed: n < 3,
            flag: null,
          });
        }
        const baseline = medianValue(blockMedians.map((b) => b.median));
        for (const stat of blockStats) {
          if (stat.readers < 5 || stat.word_count < 20 || baseline == null || stat.median_sec_per_100w == null) continue;
          if (stat.median_sec_per_100w >= 1.75 * baseline && stat.median_sec_per_100w >= baseline + 10) stat.flag = 'lengthened';
          else if (stat.median_sec_per_100w <= 0.4 * baseline && baseline - stat.median_sec_per_100w >= 8) stat.flag = 'quick';
          else if (stat.reread_share != null && stat.reread_share >= 1 / 3) stat.flag = 'reread';
        }
        // Chapter friction: per-reader rates over chapters with >=100 exposed words.
        const byChapterReader = new Map<string, { chapter: number; dwell: number; words: Map<number, number>; rereads: number }>();
        for (const row of telRows) {
          const meta = blockMeta.get(row.block_index);
          const chapter = meta?.chapter_index ?? row.chapter_index;
          const key = `${row.reader_key}|${chapter}`;
          const cur = byChapterReader.get(key) ?? { chapter, dwell: 0, words: new Map<number, number>(), rereads: 0 };
          cur.dwell += row.dwell_ms;
          cur.rereads += row.reread_count;
          // Dedupe by BLOCK (not word count): two 100w blocks are 200 exposed words.
          cur.words.set(row.block_index, meta?.word_count ?? row.word_count);
          byChapterReader.set(key, cur);
        }
        const chapterReaderWords = new Map<string, number>();
        for (const [key, v] of byChapterReader) {
          let total = 0;
          for (const w of v.words.values()) total += w;
          chapterReaderWords.set(key, total);
        }
        const chapterStats = new Map<number, { rates: number[]; rereads: number; exposedWords: number }>();
        for (const [key, v] of byChapterReader) {
          const exposed = chapterReaderWords.get(key) ?? 0;
          if (exposed < 100) continue;
          const entry = chapterStats.get(v.chapter) ?? { rates: [], rereads: 0, exposedWords: 0 };
          entry.rates.push(v.dwell / 1000 / exposed * 100);
          entry.rereads += v.rereads;
          entry.exposedWords += exposed;
          chapterStats.set(v.chapter, entry);
        }
        const chapters = [...chapterStats.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([chapterIndex, s]) => ({
            chapter_index: chapterIndex,
            readers: s.rates.length,
            median_sec_per_100w: s.rates.length >= 3 ? medianValue(s.rates) : null,
            rereads_per_1k_words:
              s.rates.length >= 3 && s.exposedWords > 0 ? (s.rereads / s.exposedWords) * 1000 : null,
            suppressed: s.rates.length < 3,
          }));
        // Funnel (joined excludes the host; started/reached require current-revision rows).
        const members = repo.listMembers(groupId).filter((m) => m.user_id !== group.host_user_id);
        const progress = repo
          .listProgress(groupId)
          .filter((p) => p.user_id !== group.host_user_id && p.cts_hash === ctsHash);
        const pctOf = (p: (typeof progress)[number]) =>
          p.progress_pct ?? Math.min(100, ((p.high_water_block + 1) / Math.max(1, p.total_blocks)) * 100);
        const funnel = {
          joined: members.length,
          started: progress.length,
          reached_25: progress.filter((p) => pctOf(p) >= 25).length,
          reached_50: progress.filter((p) => pctOf(p) >= 50).length,
          reached_75: progress.filter((p) => pctOf(p) >= 75).length,
          reached_end: progress.filter((p) => pctOf(p) >= 99.5).length,
        };
        const triageItems = repo.listAnnotationTriage(groupId);
        const triageCounts: Record<string, number> = {};
        for (const item of triageItems) {
          const key = item.triage_status ?? 'open';
          triageCounts[key] = (triageCounts[key] ?? 0) + 1;
        }
        const currentRevision = repo.getCurrentRevision(groupId);
        const testimonials: Array<{ quote: string; form_id: string }> = [];
        for (const form of repo.listForms(groupId)) {
          if (form.kind !== 'final') continue;
          for (const resp of repo.listFormResponses(groupId, form.id)) {
            const answers = resp.answers as Record<string, unknown>;
            const perm = answers?.testimonial_permission;
            const quote = answers?.testimonial_quote;
            if ((perm === true || perm === 'yes') && typeof quote === 'string' && quote.trim()) {
              testimonials.push({ quote: quote.trim(), form_id: form.id });
            }
          }
        }
        sendJson(res, 200, {
          group_id: groupId,
          mode: group.mode,
          title: group.title,
          cts_hash: ctsHash,
          access_until: group.access_until,
          current_revision: currentRevision
            ? { id: currentRevision.id, revision_number: currentRevision.revision_number, label: currentRevision.label }
            : null,
          funnel,
          chapters,
          blocks: blockStats,
          baseline_sec_per_100w: baseline,
          checkpoints: repo.listCheckpoints(groupId),
          triage: { total: triageItems.length, by_status: triageCounts },
          migration: currentRevision ? repo.getRevisionMigration(groupId, currentRevision.id) : null,
          progress: progress.map((p) => ({
            user_id: p.user_id,
            display_name: p.display_name,
            percent: pctOf(p),
            updated_at: p.updated_at,
          })),
          testimonials,
        });
        return;
      }

      // PATCH /api/groups/:id/settings — host: access window + member roles.
      const settingsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/settings$/);
      if (method === 'PATCH' && settingsMatch) {
        const groupId = decodeURIComponent(settingsMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          access_until?: number | null;
          member_roles?: Array<{ user_id: string; role: string }>;
        };
        if (!(await requireHostMutation(req, res, group, body, { editorial: group.mode === 'author_beta', failClosed: group.mode === 'author_beta' }))) {
          return;
        }
        const BETA_ROLES = ['reader', 'developmental', 'sensitivity', 'proof', 'target'];
        const validRoles = (Array.isArray(body.member_roles) ? body.member_roles : []).filter(
          (entry) =>
            entry &&
            typeof entry.user_id === 'string' &&
            typeof entry.role === 'string' &&
            BETA_ROLES.includes(entry.role)
        );
        const applied = repo.applyCircleSettings(groupId, {
          ...(body.access_until !== undefined
            ? { access_until: body.access_until == null ? null : Math.trunc(Number(body.access_until)) }
            : {}),
          member_roles: validRoles,
        });
        if (
          applied.access_until != null &&
          applied.access_until <= Date.now()
        ) {
          repo.revokeAllCapabilities(groupId);
        }
        sendJson(res, 200, { ok: true, ...applied });
        return;
      }

      // POST /api/groups/:id/nudge — host sends a spoiler-safe pacing nudge.
      const nudgeMatch = pathname.match(/^\/api\/groups\/([^/]+)\/nudge$/);
      if (method === 'POST' && nudgeMatch) {
        const groupId = decodeURIComponent(nudgeMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth && !isHostActor(group, sessionActorId(req))) {
          sendJson(res, 403, { error: 'Only the Circle host can nudge readers', code: 'HOST_ONLY' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as { user_id?: string };
        const targetId = body.user_id?.trim();
        if (!targetId || !repo.listMembers(groupId).some((m) => m.user_id === targetId)) {
          sendJson(res, 404, { error: 'Reader not found in this Circle' });
          return;
        }
        dispatchNotification(targetId, {
          kind: 'nudge',
          title: `A gentle nudge from ${group.title}`,
          body: 'The host is checking in on reading pace. Tap to continue.',
          url: `/#read/${encodeURIComponent(group.cts_hash)}`,
          groupId,
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET /api/groups/:id/retest — addressed notes awaiting reader verdicts.
      const retestListMatch = pathname.match(/^\/api\/groups\/([^/]+)\/retest$/);
      if (method === 'GET' && retestListMatch) {
        const groupId = decodeURIComponent(retestListMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth && !isMemberActor(group, requestActorId(req, groupId))) {
          sendJson(res, 403, { error: 'Only Circle members can retest passages', code: 'NOT_A_MEMBER' });
          return;
        }
        const items = repo
          .listAnnotationTriage(groupId)
          .filter((i) => i.triage_status === 'addressed');
        sendJson(res, 200, { items });
        return;
      }

      // POST /api/groups/:id/annotations/:aid/retest — reader verdict; the
      // author can never self-verify (editor rule).
      const retestMatch = pathname.match(/^\/api\/groups\/([^/]+)\/annotations\/([^/]+)\/retest$/);
      if (method === 'POST' && retestMatch) {
        const groupId = decodeURIComponent(retestMatch[1]);
        const annotationId = decodeURIComponent(retestMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          user_id?: string;
          verdict?: string;
        };
        const actorId = requestActorId(req, groupId) ?? (requireAuth ? null : body.user_id);
        if (!actorId) {
          sendJson(res, 400, { error: 'Missing user_id' });
          return;
        }
        if (requireAuth && !isMemberActor(group, actorId)) {
          sendJson(res, 403, { error: 'Only Circle members can retest passages', code: 'NOT_A_MEMBER' });
          return;
        }
        if (actorId === group.host_user_id) {
          sendJson(res, 403, { error: 'The author cannot verify their own fix', code: 'HOST_CANNOT_VERIFY' });
          return;
        }
        const currentItem = repo
          .listAnnotationTriage(groupId)
          .find((i) => i.annotation_id === annotationId);
        if (!currentItem) {
          sendJson(res, 404, { error: 'Annotation not found in this Circle' });
          return;
        }
        if (currentItem.triage_status !== 'addressed') {
          sendJson(res, 409, { error: 'Only addressed notes can be retested', code: 'NOT_ADDRESSED' });
          return;
        }
        if (body.verdict !== 'fixed' && body.verdict !== 'still_broken') {
          sendJson(res, 400, { error: "verdict must be 'fixed' or 'still_broken'" });
          return;
        }
        const ok = repo.setAnnotationTriage(
          groupId,
          annotationId,
          { status: body.verdict === 'fixed' ? 'verified' : 'still_broken' },
          actorId
        );
        if (!ok) {
          sendJson(res, 404, { error: 'Annotation not found in this Circle' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET/POST /api/groups/:id/milestones — reading goals and Circle pacing.
      const milestoneMatch = pathname.match(/^\/api\/groups\/([^/]+)\/milestones$/);
      if (milestoneMatch) {
        const groupId = decodeURIComponent(milestoneMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          sendJson(res, 200, { milestones: repo.listMilestones(groupId) });
          return;
        }
        if (method === 'POST') {
          const sessionUser = userFromRequest(req);
          if (requireAuth && !sessionUser) {
            sendJson(res, 401, {
              error: 'Sign in to manage reading goals',
              code: 'AUTH_REQUIRED',
            });
            return;
          }
          if (sessionUser && sessionUser.id !== group.host_user_id) {
            sendJson(res, 403, {
              error: 'Only the Circle host can manage reading goals',
              code: 'HOST_ONLY',
            });
            return;
          }
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            id?: string;
            title?: unknown;
            target_chapter_index?: unknown;
            target_block_index?: unknown;
            due_at?: unknown;
          };
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          if (!title || title.length > 120) {
            sendJson(res, 400, { error: 'title must be 1–120 characters' });
            return;
          }
          if (
            typeof body.target_chapter_index !== 'number' ||
            !Number.isInteger(body.target_chapter_index) ||
            body.target_chapter_index < 0
          ) {
            sendJson(res, 400, { error: 'target_chapter_index must be an integer of 0 or more' });
            return;
          }
          if (
            typeof body.due_at !== 'number' ||
            !Number.isFinite(body.due_at) ||
            body.due_at <= 0
          ) {
            sendJson(res, 400, { error: 'due_at must be a positive epoch timestamp' });
            return;
          }
          if (
            body.target_block_index != null &&
            (typeof body.target_block_index !== 'number' ||
              !Number.isInteger(body.target_block_index) ||
              body.target_block_index < 0)
          ) {
            sendJson(res, 400, { error: 'target_block_index must be an integer of 0 or more' });
            return;
          }

          const milestone = repo.createMilestone({
            id: typeof body.id === 'string' ? body.id : undefined,
            group_id: groupId,
            title,
            target_chapter_index: body.target_chapter_index,
            target_block_index:
              typeof body.target_block_index === 'number' ? body.target_block_index : null,
            due_at: body.due_at,
          });

          // Every other reader in the Circle hears about the new goal. The host
          // set it, so they do not need their own notification.
          for (const member of repo.listMembers(groupId)) {
            if (!member.user_id || member.user_id === group.host_user_id) continue;
            if (sessionUser && member.user_id === sessionUser.id) continue;
            dispatchNotification(member.user_id, {
              kind: 'milestone',
              title: `New reading goal in ${group.title}: ${milestone.title}`,
              body: 'Open the Circle to see what to read next.',
              url: `/#read/${encodeURIComponent(group.cts_hash)}`,
              groupId,
            });
          }
          sendJson(res, 201, milestone);
          return;
        }
      }

      // DELETE /api/groups/:id/milestones/:mid — host-only.
      const milestoneDeleteMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/milestones\/([^/]+)$/
      );
      if (method === 'DELETE' && milestoneDeleteMatch) {
        const groupId = decodeURIComponent(milestoneDeleteMatch[1]);
        const milestoneId = decodeURIComponent(milestoneDeleteMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const sessionUser = userFromRequest(req);
        if (requireAuth && !sessionUser) {
          sendJson(res, 401, {
            error: 'Sign in to manage reading goals',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        if (sessionUser && sessionUser.id !== group.host_user_id) {
          sendJson(res, 403, {
            error: 'Only the Circle host can manage reading goals',
            code: 'HOST_ONLY',
          });
          return;
        }
        const deleted = repo.deleteMilestone(groupId, milestoneId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Reading goal not found' });
          return;
        }
        sendJson(res, 200, { ok: true, deleted: true });
        return;
      }


      // GET /api/calendar/:token.ics — Circle Rhythm feed subscription.
      // The token is the only credential (no login); only its SHA-256 hash is
      // stored. Every failure (invalid, revoked, removed member, banned,
      // access-closed, archived or missing Circle) is the same 404 so the
      // endpoint is not an oracle. Feed events carry only titles, scope and
      // times — never notes, annotations, member names or reading pace.
      const calendarFeedMatch = pathname.match(/^\/api\/calendar\/([^/]+)\.ics$/);
      if (method === 'GET' && calendarFeedMatch) {
        const feedNotFound = () =>
          sendJson(res, 404, { error: 'Calendar feed not found', code: 'CALENDAR_FEED_NOT_FOUND' });
        let rawToken = '';
        try {
          rawToken = decodeURIComponent(calendarFeedMatch[1]);
        } catch {
          feedNotFound();
          return;
        }
        try {
          if (!rawToken || rawToken.length > 200) {
            feedNotFound();
            return;
          }
          const presentedHash = hashCircleCalendarToken(rawToken);
          const record = repo.getCalendarTokenByHash(presentedHash);
          if (!record || record.revoked_at != null) {
            feedNotFound();
            return;
          }
          const storedDigest = Buffer.from(record.token_hash, 'hex');
          const presentedDigest = Buffer.from(presentedHash, 'hex');
          if (
            storedDigest.length !== presentedDigest.length ||
            !crypto.timingSafeEqual(storedDigest, presentedDigest)
          ) {
            feedNotFound();
            return;
          }
          const feedGroup = repo.getGroup(record.group_id);
          if (!feedGroup || feedGroup.archived_at != null) {
            feedNotFound();
            return;
          }
          if (
            repo.isBannedFromGroup(feedGroup.id, record.user_id) ||
            !isMemberActor(feedGroup, record.user_id)
          ) {
            feedNotFound();
            return;
          }
          const planRecord = repo.getReadingPlan(feedGroup.id);
          const ics = buildCircleCalendarFeed({
            groupId: feedGroup.id,
            plan: planRecord ? planRecord.plan : null,
            planVersion: planRecord ? planRecord.version : 0,
            sessions: repo.listScheduledSessions(feedGroup.id),
            nowUtcMs: Date.now(),
          });
          res.writeHead(200, {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Disposition': 'attachment; filename="marge-circle-calendar.ics"',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(ics);
        } catch {
          // Never log the token-bearing path here: the outer catch prints it.
          console.error('[marge-calendar] failed to build feed');
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Could not build calendar feed' });
          }
        }
        return;
      }

      // GET/PUT/DELETE /api/groups/:id/reading-plan — Circle Rhythm plan.
      // One active host-authored plan per Circle (generated client-side from
      // src/core/circles; the server only validates and stores it). GET is
      // member-readable and returns plan:null when unset; writes are
      // host-only, bump version, and reject archived Circles with 410.
      const readingPlanMatch = pathname.match(/^\/api\/groups\/([^/]+)\/reading-plan$/);
      if (readingPlanMatch) {
        const groupId = decodeURIComponent(readingPlanMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          if (!requireCircleRhythmRead(req, res, group)) return;
          const record = repo.getReadingPlan(groupId);
          sendJson(
            res,
            200,
            record
              ? {
                  group_id: record.group_id,
                  plan: record.plan,
                  version: record.version,
                  updated_by: record.updated_by,
                  updated_at: record.updated_at,
                }
              : {
                  group_id: groupId,
                  plan: null,
                  version: 0,
                  updated_by: null,
                  updated_at: null,
                }
          );
          return;
        }
        if (method === 'PUT') {
          const updatedBy = requireCircleRhythmHost(req, res, group, 'manage the reading plan');
          if (!updatedBy) return;
          if (circleRhythmArchived(res, group)) return;
          const raw = await readRawBody(req);
          let body: unknown;
          try {
            body = JSON.parse(raw.toString('utf8') || '{}') as unknown;
          } catch {
            sendJson(res, 400, { error: 'Request body must be valid JSON', code: 'INVALID_JSON' });
            return;
          }
          const candidate: unknown =
            body !== null &&
            typeof body === 'object' &&
            !Array.isArray(body) &&
            'plan' in (body as Record<string, unknown>)
              ? (body as Record<string, unknown>).plan
              : body;
          const normalized = normalizeReadingPlan(candidate);
          if (!normalized.ok) {
            sendJson(res, 400, {
              error: 'Invalid reading plan',
              code: 'INVALID_READING_PLAN',
              errors: normalized.errors,
            });
            return;
          }
          const saved = repo.putReadingPlan(groupId, normalized.plan, updatedBy);
          sendJson(res, 200, {
            group_id: saved.group_id,
            plan: saved.plan,
            version: saved.version,
            updated_by: saved.updated_by,
            updated_at: saved.updated_at,
          });
          return;
        }
        if (method === 'DELETE') {
          const updatedBy = requireCircleRhythmHost(req, res, group, 'manage the reading plan');
          if (!updatedBy) return;
          if (circleRhythmArchived(res, group)) return;
          const deleted = repo.deleteReadingPlan(groupId);
          if (!deleted) {
            sendJson(res, 404, { error: 'Reading plan not found', code: 'READING_PLAN_NOT_FOUND' });
            return;
          }
          sendJson(res, 200, { ok: true, deleted: true });
          return;
        }
      }

      // GET/POST /api/groups/:id/sessions and PATCH/DELETE .../sessions/:sid.
      // Host-only writes, member-readable lists. DELETE soft-cancels: the row
      // is kept, sequence increments, and the feed publishes STATUS:CANCELLED
      // under the stable UID. Re-deleting a cancelled session is idempotent.
      const sessionsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/sessions$/);
      const sessionItemMatch = pathname.match(/^\/api\/groups\/([^/]+)\/sessions\/([^/]+)$/);
      if (sessionsMatch || sessionItemMatch) {
        const groupId = decodeURIComponent((sessionsMatch ?? sessionItemMatch)![1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (sessionsMatch && method === 'GET') {
          if (!requireCircleRhythmRead(req, res, group)) return;
          sendJson(res, 200, { sessions: repo.listScheduledSessions(groupId) });
          return;
        }
        if (sessionsMatch && method === 'POST') {
          const createdBy = requireCircleRhythmHost(req, res, group, 'schedule live sessions');
          if (!createdBy) return;
          if (circleRhythmArchived(res, group)) return;
          const raw = await readRawBody(req);
          let body: unknown;
          try {
            body = JSON.parse(raw.toString('utf8') || '{}') as unknown;
          } catch {
            sendJson(res, 400, { error: 'Request body must be valid JSON', code: 'INVALID_JSON' });
            return;
          }
          const validated = validateSessionFields(body, 'create');
          if (!validated.ok) {
            sendJson(res, 400, {
              error: 'Invalid session',
              code: 'INVALID_SESSION',
              errors: validated.errors,
            });
            return;
          }
          const session = repo.createScheduledSession({
            group_id: groupId,
            title: validated.fields.title as string,
            starts_at: validated.fields.starts_at as number,
            duration_minutes: validated.fields.duration_minutes as number,
            spoiler_scope_fraction: validated.fields.spoiler_scope_fraction ?? null,
            scope_label: validated.fields.scope_label ?? null,
            created_by: createdBy,
          });
          sendJson(res, 201, session);
          return;
        }
        if (sessionItemMatch && method === 'PATCH') {
          const sessionId = decodeURIComponent(sessionItemMatch[2]);
          const updatedBy = requireCircleRhythmHost(req, res, group, 'schedule live sessions');
          if (!updatedBy) return;
          if (circleRhythmArchived(res, group)) return;
          const existing = repo.getScheduledSession(groupId, sessionId);
          if (!existing) {
            sendJson(res, 404, { error: 'Session not found', code: 'SESSION_NOT_FOUND' });
            return;
          }
          if (existing.cancelled_at != null) {
            sendJson(res, 409, { error: 'This session has been cancelled', code: 'SESSION_CANCELLED' });
            return;
          }
          const raw = await readRawBody(req);
          let body: unknown;
          try {
            body = JSON.parse(raw.toString('utf8') || '{}') as unknown;
          } catch {
            sendJson(res, 400, { error: 'Request body must be valid JSON', code: 'INVALID_JSON' });
            return;
          }
          const validated = validateSessionFields(body, 'patch');
          if (!validated.ok) {
            sendJson(res, 400, {
              error: 'Invalid session',
              code: 'INVALID_SESSION',
              errors: validated.errors,
            });
            return;
          }
          const mergedStart = validated.fields.starts_at ?? existing.starts_at;
          const mergedDuration = validated.fields.duration_minutes ?? existing.duration_minutes;
          if (mergedStart + mergedDuration * 60_000 > SESSION_MAX_END_AT_MS) {
            sendJson(res, 400, {
              error: 'Invalid session',
              code: 'INVALID_SESSION',
              errors: ['Session must end by 2100.'],
            });
            return;
          }
          const updated = repo.updateScheduledSession(groupId, sessionId, validated.fields);
          if (!updated) {
            sendJson(res, 409, { error: 'This session has been cancelled', code: 'SESSION_CANCELLED' });
            return;
          }
          sendJson(res, 200, updated);
          return;
        }
        if (sessionItemMatch && method === 'DELETE') {
          const sessionId = decodeURIComponent(sessionItemMatch[2]);
          const updatedBy = requireCircleRhythmHost(req, res, group, 'schedule live sessions');
          if (!updatedBy) return;
          if (circleRhythmArchived(res, group)) return;
          const cancelled = repo.cancelScheduledSession(groupId, sessionId);
          if (!cancelled) {
            sendJson(res, 404, { error: 'Session not found', code: 'SESSION_NOT_FOUND' });
            return;
          }
          sendJson(res, 200, { ok: true, cancelled: true, session: cancelled });
          return;
        }
      }

      // POST /api/groups/:id/calendar-token — mint a feed token for oneself.
      // DELETE .../calendar-token revokes all of the caller's tokens;
      // DELETE .../calendar-token/:tokenId revokes one token (own tokens, or
      // any token when the caller is the Circle host session). Revocation is
      // allowed on archived Circles. The raw token is returned exactly once.
      const calendarTokenMatch = pathname.match(/^\/api\/groups\/([^/]+)\/calendar-token$/);
      const calendarTokenItemMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/calendar-token\/([^/]+)$/
      );
      if (calendarTokenMatch || calendarTokenItemMatch) {
        const groupId = decodeURIComponent((calendarTokenMatch ?? calendarTokenItemMatch)![1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const resolveTokenActor = async (): Promise<string | null> => {
          const actorId = requestActorId(req, groupId);
          if (actorId) return actorId;
          if (requireAuth) return null;
          // Legacy dev flow: fall back to a body user_id, like putMember.
          try {
            const raw = await readRawBody(req);
            const parsed = JSON.parse(raw.toString('utf8') || '{}') as { user_id?: unknown };
            return typeof parsed.user_id === 'string' && parsed.user_id.trim()
              ? parsed.user_id.trim()
              : null;
          } catch (err) {
            if (err instanceof HttpError) throw err;
            return null;
          }
        };
        if (calendarTokenMatch && method === 'POST') {
          const actorId = await resolveTokenActor();
          if (requireAuth && !actorId) {
            sendJson(res, 401, { error: 'Sign in to create a calendar feed', code: 'AUTH_REQUIRED' });
            return;
          }
          if (!actorId) {
            sendJson(res, 400, { error: 'Missing user_id' });
            return;
          }
          if (!isMemberActor(group, actorId)) {
            sendJson(res, 403, { error: 'Only Circle members can create a calendar feed', code: 'NOT_A_MEMBER' });
            return;
          }
          if (circleRhythmArchived(res, group)) return;
          const created = repo.createCalendarToken(groupId, actorId);
          sendJson(res, 201, {
            token_id: created.id,
            token: created.token,
            feed_path: '/api/calendar/' + created.token + '.ics',
            group_id: created.group_id,
            user_id: created.user_id,
            created_at: created.created_at,
          });
          return;
        }
        if (calendarTokenMatch && method === 'DELETE') {
          const actorId = await resolveTokenActor();
          if (requireAuth && !actorId) {
            sendJson(res, 401, { error: 'Sign in to revoke a calendar feed', code: 'AUTH_REQUIRED' });
            return;
          }
          if (!actorId) {
            sendJson(res, 400, { error: 'Missing user_id' });
            return;
          }
          if (!isMemberActor(group, actorId)) {
            sendJson(res, 403, { error: 'Only Circle members can revoke a calendar feed', code: 'NOT_A_MEMBER' });
            return;
          }
          const revoked = repo.revokeAllCalendarTokensForUser(groupId, actorId);
          sendJson(res, 200, { ok: true, revoked });
          return;
        }
        if (calendarTokenItemMatch && method === 'DELETE') {
          const tokenId = decodeURIComponent(calendarTokenItemMatch[2]);
          const actorId = await resolveTokenActor();
          if (requireAuth && !actorId) {
            sendJson(res, 401, { error: 'Sign in to revoke a calendar feed', code: 'AUTH_REQUIRED' });
            return;
          }
          if (!actorId) {
            sendJson(res, 400, { error: 'Missing user_id' });
            return;
          }
          if (!isMemberActor(group, actorId)) {
            sendJson(res, 403, { error: 'Only Circle members can revoke a calendar feed', code: 'NOT_A_MEMBER' });
            return;
          }
          const existingToken = repo.getCalendarTokenById(tokenId);
          const sessionHost = sessionActorId(req);
          const canRevokeAny = sessionHost != null && sessionHost === group.host_user_id;
          if (
            !existingToken ||
            existingToken.group_id !== groupId ||
            (existingToken.user_id !== actorId && !canRevokeAny)
          ) {
            sendJson(res, 404, { error: 'Calendar token not found', code: 'CALENDAR_TOKEN_NOT_FOUND' });
            return;
          }
          if (existingToken.revoked_at != null) {
            sendJson(res, 200, { ok: true, revoked: false, already_revoked: true, token_id: tokenId });
            return;
          }
          repo.revokeCalendarToken(groupId, tokenId);
          sendJson(res, 200, { ok: true, revoked: true, token_id: tokenId });
          return;
        }
      }

      // GET/POST /api/groups/:id/messages — spoiler-gated Chapter Lounge.
      const loungeMatch = pathname.match(/^\/api\/groups\/([^/]+)\/messages$/);
      if (loungeMatch) {
        const groupId = decodeURIComponent(loungeMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }

        if (method === 'GET') {
          const parseChapter = (raw: string | null): number | null | undefined => {
            if (raw == null || raw === '') return null;
            const value = Number(raw);
            return Number.isInteger(value) && value >= 0 ? value : undefined;
          };
          const chapter = parseChapter(url.searchParams.get('chapter'));
          const maxChapter = parseChapter(url.searchParams.get('max_chapter'));
          if (chapter === undefined || maxChapter === undefined) {
            sendJson(res, 400, {
              error: 'chapter and max_chapter must be non-negative integers',
            });
            return;
          }

          // Read the whole set server-side so locked chapters can be counted
          // without ever sending their bodies. Readers never see messages from
          // people they blocked.
          const viewer = userFromRequest(req);
          const blockedAuthors = new Set(
            viewer ? repo.listBlockedUserIds(viewer.id) : []
          );
          const all = repo
            .listGroupMessages(groupId, null, 5000)
            .filter((message) => !blockedAuthors.has(message.author_id));
          const counts = new Map<number, number>();
          for (const message of all) {
            counts.set(message.chapter_index, (counts.get(message.chapter_index) ?? 0) + 1);
          }

          let visible = all;
          const ceiling = maxChapter ?? chapter;
          if (chapter != null && maxChapter != null && chapter > maxChapter) {
            // The ceiling wins: a reader may not pull a chapter past max_chapter
            // by also naming it in `chapter`.
            visible = [];
          } else if (chapter != null) {
            visible = all.filter((message) => message.chapter_index === chapter);
          } else if (maxChapter != null) {
            visible = all.filter((message) => message.chapter_index <= maxChapter);
          }
          // A busy lounge shows its most recent hundred messages.
          if (visible.length > 100) visible = visible.slice(-100);

          const lockedChapterCounts: Record<number, number> = {};
          if (ceiling != null) {
            for (const [chapterIndex, count] of counts) {
              if (chapterIndex > ceiling && count > 0) {
                lockedChapterCounts[chapterIndex] = count;
              }
            }
          }

          sendJson(res, 200, {
            messages: visible,
            locked_chapter_counts: lockedChapterCounts,
          });
          return;
        }

        if (method === 'POST') {
          const sessionUser = userFromRequest(req);
          if (requireAuth && !sessionUser) {
            sendJson(res, 401, {
              error: 'Sign in to post in the Chapter Lounge',
              code: 'AUTH_REQUIRED',
            });
            return;
          }
          if (group.archived_at != null) {
            sendJson(res, 410, {
              error: 'This Circle has been archived',
              code: 'CIRCLE_ARCHIVED',
            });
            return;
          }

          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            chapter_index?: unknown;
            body?: unknown;
            author_id?: unknown;
            author_name?: unknown;
            author_color?: unknown;
          };
          const chapterIndex = body.chapter_index;
          if (
            typeof chapterIndex !== 'number' ||
            !Number.isInteger(chapterIndex) ||
            chapterIndex < 0
          ) {
            sendJson(res, 400, { error: 'chapter_index must be an integer of 0 or more' });
            return;
          }
          const messageBody = typeof body.body === 'string' ? body.body.trim() : '';
          if (!messageBody) {
            sendJson(res, 400, { error: 'Write a message first' });
            return;
          }
          if (messageBody.length > 2000) {
            sendJson(res, 400, { error: 'Lounge messages are limited to 2,000 characters' });
            return;
          }
          const authorId =
            typeof body.author_id === 'string' && body.author_id.trim()
              ? body.author_id.trim()
              : sessionUser?.id ?? '';
          if (!authorId) {
            sendJson(res, 400, { error: 'Missing author_id' });
            return;
          }
          if (sessionUser && authorId !== sessionUser.id) {
            sendJson(res, 403, {
              error: 'A signed-in reader can only post as themselves',
              code: 'AUTHOR_MISMATCH',
            });
            return;
          }
          const fieldError = validateMemberFields({
            display_name:
              typeof body.author_name === 'string' ? body.author_name : undefined,
            color: typeof body.author_color === 'string' ? body.author_color : undefined,
          });
          if (fieldError) {
            sendJson(res, 400, { error: fieldError });
            return;
          }

          const isHost = authorId === group.host_user_id;
          const members = repo.listMembers(groupId);
          const member = members.find((item) => item.user_id === authorId) ?? null;
          if ((requireAuth || sessionUser) && !isHost && !member) {
            sendJson(res, 403, {
              error: 'Join this Circle before posting in the Lounge',
              code: 'NOT_A_MEMBER',
            });
            return;
          }

          const sessionName = sessionUser?.display_name?.trim() || '';
          const memberName = member?.display_name?.trim() || '';
          const authorName =
            (typeof body.author_name === 'string' && body.author_name.trim()) ||
            sessionName ||
            memberName ||
            null;
          const authorColor =
            (typeof body.author_color === 'string' && body.author_color) ||
            member?.color ||
            sessionUser?.color ||
            null;

          const message = repo.createGroupMessage({
            group_id: groupId,
            chapter_index: chapterIndex,
            author_id: authorId,
            author_name: authorName,
            author_color: authorColor,
            body: messageBody,
          });

          broadcastToGroup(groupId, null, {
            type: 'LOUNGE_MESSAGE',
            groupId,
            userId: authorId,
            payload: message,
            timestamp: Date.now(),
          });

          // Targeted, spoiler-safe mentions. A reader whose chapter frontier is
          // behind this message is only told to catch up.
          const authorLabel = authorName || 'A reader';
          for (const target of mentionTargets(groupId, messageBody, authorId)) {
            const safe = chapterIndex <= (target.high_water_chapter ?? 0);
            notifyMentioned(group, target, authorLabel, safe);
          }

          sendJson(res, 201, message);
          return;
        }
      }

      // DELETE /api/groups/:id/messages/:mid — author or host only.
      const loungeDeleteMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/messages\/([^/]+)$/
      );
      if (method === 'DELETE' && loungeDeleteMatch) {
        const groupId = decodeURIComponent(loungeDeleteMatch[1]);
        const messageId = decodeURIComponent(loungeDeleteMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const sessionUser = userFromRequest(req);
        if (!sessionUser) {
          sendJson(res, 401, {
            error: 'Sign in to delete a Lounge message',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        const message = repo
          .listGroupMessages(groupId, null, 5000)
          .find((item) => item.id === messageId);
        if (!message) {
          sendJson(res, 404, { error: 'Message not found' });
          return;
        }
        const canDelete =
          message.author_id === sessionUser.id || sessionUser.id === group.host_user_id;
        if (!canDelete) {
          sendJson(res, 403, {
            error: 'Only the author or the Circle host can delete this message',
            code: 'MESSAGE_DELETE_FORBIDDEN',
          });
          return;
        }
        repo.deleteGroupMessage(groupId, messageId);
        sendJson(res, 200, { ok: true, deleted: true });
        return;
      }

      // POST /api/groups/:id/checkpoints/:cid/respond
      const cpRespondMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/checkpoints\/([^/]+)\/respond$/
      );
      if (method === 'POST' && cpRespondMatch) {
        const groupId = decodeURIComponent(cpRespondMatch[1]);
        const cid = decodeURIComponent(cpRespondMatch[2]);
        const cpGroup = repo.getGroup(groupId);
        if (!cpGroup) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (!repo.listCheckpoints(groupId).some((c) => c.id === cid)) {
          sendJson(res, 404, { error: 'Checkpoint not found in this Circle' });
          return;
        }
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          user_id?: string;
          choice?: string;
          note_text?: string | null;
        };
        if (!body.user_id || !body.choice) {
          sendJson(res, 400, { error: 'Missing user_id or choice' });
          return;
        }
        // Auth mode: member actor only (session or capability); body id is ignored.
        const actorId = requestActorId(req, groupId);
        if (requireAuth && !isMemberActor(cpGroup, actorId)) {
          sendJson(res, 403, { error: 'Only Circle members can answer checkpoints', code: 'NOT_A_MEMBER' });
          return;
        }
        const effectiveUserId = actorId ?? body.user_id;
        repo.respondCheckpoint(cid, effectiveUserId, body.choice, body.note_text ?? null);
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET /api/groups/:id/checkpoints/:cid/responses — host-only verbatim
      // responses (incl. free-text notes). Generic checkpoint lists stay tallies-only.
      const cpResponsesMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/checkpoints\/([^/]+)\/responses$/
      );
      if (method === 'GET' && cpResponsesMatch) {
        const groupId = decodeURIComponent(cpResponsesMatch[1]);
        const cid = decodeURIComponent(cpResponsesMatch[2]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (requireAuth && !isHostActor(group, sessionActorId(req))) {
          sendJson(res, 403, { error: 'Only the Circle host can read responses', code: 'HOST_ONLY' });
          return;
        }
        const checkpoints = repo.listCheckpoints(groupId);
        if (!checkpoints.some((c) => c.id === cid)) {
          sendJson(res, 404, { error: 'Checkpoint not found' });
          return;
        }
        sendJson(res, 200, { responses: repo.listCheckpointResponses(groupId, cid) });
        return;
      }

      // GET/POST /api/groups/:id/checkpoints
      const cpMatch = pathname.match(/^\/api\/groups\/([^/]+)\/checkpoints$/);
      if (cpMatch) {
        const groupId = decodeURIComponent(cpMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          if (requireAuth) {
            const actorId = requestActorId(req, groupId);
            if (!actorId) {
              sendJson(res, 401, { error: 'Sign in to view this Circle’s checkpoints', code: 'AUTH_REQUIRED' });
              return;
            }
            if (!isMemberActor(group, actorId)) {
              sendJson(res, 403, { error: 'Only Circle members can list checkpoints', code: 'NOT_A_MEMBER' });
              return;
            }
          }
          sendJson(res, 200, { checkpoints: repo.listCheckpoints(groupId) });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            id?: string;
            chapter_index?: number;
            prompt_text?: string;
            options?: string[];
          };
          if (!(await requireHostMutation(req, res, group, body))) {
            return;
          }
          if (typeof body.chapter_index !== 'number' || !body.prompt_text) {
            sendJson(res, 400, { error: 'Missing chapter_index or prompt_text' });
            return;
          }
          const created = repo.createCheckpoint({
            id: body.id?.trim() || crypto.randomUUID().slice(0, 8),
            group_id: groupId,
            chapter_index: body.chapter_index,
            prompt_text: body.prompt_text.trim(),
            options:
              Array.isArray(body.options) && body.options.length > 0
                ? body.options
                : ['Landed well', 'Confusing', 'Felt rushed'],
          });
          sendJson(res, 201, created);
          return;
        }
      }

      /* ---------------------------------------------------------------- */
      /* Author Feedback Loop: passage prompts, private responses,       */
      /* grounded revision digests, reader feedback status.              */
      /*                                                                 */
      /* Identity is always server-resolved (session host = editor;      */
      /* session/capability members = readers); body actor fields are    */
      /* ignored. Visibility follows src/core/authorFeedback/policy.ts   */
      /* via authorize(): members see only open/closed prompts whose     */
      /* anchored block their stored progress has unlocked (fail         */
      /* closed with no progress row) and only published digests;        */
      /* response lists/aggregates are host-only. Archived Circles:      */
      /* writes 410, member reads 403, host reads work.                  */
      /* ---------------------------------------------------------------- */

      const afJsonBody = async (req: http.IncomingMessage): Promise<Record<string, any>> => {
        const raw = await readRawBody(req);
        if (raw.length === 0) return {};
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, any>;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      };

      const afGroupOr404 = (groupId: string): GroupRecord | null => repo.getGroup(groupId);

      const afPromptOr404 = (
        res: http.ServerResponse,
        group: GroupRecord,
        promptId: string
      ): PassagePromptRecord | null => {
        const prompt = repo.getPassagePrompt(group.id, promptId);
        if (!prompt) {
          sendJson(res, 404, { error: 'Passage prompt not found in this Circle' });
          return null;
        }
        return prompt;
      };

      const afCanViewPrompt = (
        res: http.ServerResponse,
        group: GroupRecord,
        actor: AfActor,
        prompt: PassagePromptRecord
      ): boolean => {
        const decision = authorize('prompt.view', {
          actor: afCoreActor(actor),
          groupId: group.id,
          membershipStatus: actor.membershipStatus,
          circleArchived: group.archived_at != null,
          isBlockUnlocked: actor.isEditor ? undefined : afIsUnlocked(group, actor.userId, prompt),
          prompt: passagePromptToCore(prompt),
        });
        if (decision.allowed) return true;
        const mapped = afDenyReasonStatus(decision.reason);
        sendJson(res, mapped.status, { error: 'This prompt is not visible to you', code: mapped.code, reason: decision.reason });
        return false;
      };

      // POST/GET /api/groups/:id/passage-prompts
      const afPromptsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/passage-prompts$/);
      if (afPromptsMatch) {
        const groupId = decodeURIComponent(afPromptsMatch[1]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'POST') {
          let body: Record<string, any>;
          try {
            body = await afJsonBody(req);
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          const editorId = await afRequireEditor(req, res, group, body);
          if (!editorId) return;
          if (afArchivedWrite(res, group)) return;
          const resolved = afResolveRevision(group, body.revision_id ?? body.revisionId);
          if (!resolved) {
            sendJson(res, 400, { error: 'revision_id does not belong to this Circle' });
            return;
          }
          const question = typeof body.question === 'string' ? body.question.trim() : '';
          if (!question || question.length > 1000) {
            sendJson(res, 400, { error: 'question must be 1-1000 characters' });
            return;
          }
          const config = afValidatePromptConfig({
            responseType: body.response_type ?? body.responseType,
            options: body.options,
            ratingMin: body.rating_min ?? body.ratingMin,
            ratingMax: body.rating_max ?? body.ratingMax,
          });
          if ('error' in config) {
            sendJson(res, 400, { error: config.error });
            return;
          }
          const anchorRaw = (body.anchor ?? {}) as Record<string, any>;
          const blockIndex = Number(anchorRaw.block_index ?? anchorRaw.blockIndex);
          const start = Number(anchorRaw.start_offset ?? anchorRaw.start);
          const end = Number(anchorRaw.end_offset ?? anchorRaw.end);
          const exact = anchorRaw.exact as unknown;
          const prefix = (anchorRaw.prefix ?? '') as unknown;
          const suffix = (anchorRaw.suffix ?? '') as unknown;
          if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex > 1_000_000) {
            sendJson(res, 400, { error: 'anchor.block_index must be a nonnegative integer' });
            return;
          }
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
            sendJson(res, 400, { error: 'anchor offsets must satisfy 0 <= start < end' });
            return;
          }
          if (typeof exact !== 'string' || exact.length === 0 || exact.length > 5000) {
            sendJson(res, 400, { error: 'anchor.exact must be 1-5000 characters' });
            return;
          }
          if (end - start !== exact.length) {
            sendJson(res, 400, { error: 'anchor offsets must span exactly the anchor text' });
            return;
          }
          if (typeof prefix !== 'string' || prefix.length > 1000 || typeof suffix !== 'string' || suffix.length > 1000) {
            sendJson(res, 400, { error: 'anchor prefix/suffix must be strings of at most 1000 characters' });
            return;
          }
          const blockText = (body.block_text ?? anchorRaw.block_text) as unknown;
          if (blockText !== undefined) {
            if (typeof blockText !== 'string' || blockText.length > 200000) {
              sendJson(res, 400, { error: 'block_text must be a string of at most 200000 characters' });
              return;
            }
            if (blockText.slice(start, end) !== exact) {
              sendJson(res, 400, { error: 'anchor does not match block_text at the given offsets' });
              return;
            }
            if (prefix.length > 0 && !blockText.slice(0, start).endsWith(prefix)) {
              sendJson(res, 400, { error: 'anchor prefix does not precede the anchored text' });
              return;
            }
            if (suffix.length > 0 && !blockText.slice(end).startsWith(suffix)) {
              sendJson(res, 400, { error: 'anchor suffix does not follow the anchored text' });
              return;
            }
          }
          const storedBlocks = repo.listRevisionBlocks(groupId, resolved.ctsHash);
          if (storedBlocks.length > 0 && !storedBlocks.some((b) => b.block_index === blockIndex)) {
            sendJson(res, 400, { error: 'anchor block is not in the revision block map' });
            return;
          }
          const id =
            typeof body.id === 'string' && body.id.trim().length > 0 && body.id.length <= 200
              ? body.id.trim()
              : crypto.randomUUID();
          if (repo.getPassagePrompt(groupId, id)) {
            sendJson(res, 409, { error: 'A prompt with this id already exists', code: 'PROMPT_EXISTS' });
            return;
          }
          const created = repo.createPassagePrompt({
            id,
            group_id: groupId,
            revision_id: resolved.revisionId,
            block_index: blockIndex,
            start_offset: start,
            end_offset: end,
            exact,
            prefix,
            suffix,
            question,
            response_type: config.responseType,
            options: config.options,
            rating_min: config.ratingMin,
            rating_max: config.ratingMax,
            required: body.required === true,
            created_by: editorId,
          });
          sendJson(res, 201, passagePromptToApi(created));
          return;
        }
        if (method === 'GET') {
          let actor: AfActor;
          if (requireAuth) {
            const resolvedActor = afActor(req, group);
            if (!resolvedActor) {
              sendJson(res, 401, { error: 'Sign in to view passage prompts', code: 'AUTH_REQUIRED' });
              return;
            }
            actor = resolvedActor;
          } else {
            actor = {
              userId: sessionActorId(req) ?? group.host_user_id,
              role: 'host',
              membershipStatus: 'active',
              isEditor: true,
              isCapability: false,
            };
          }
          if (actor.membershipStatus !== 'active' && !actor.isEditor) {
            sendJson(res, 403, { error: 'Only Circle members can view passage prompts', code: 'NOT_A_MEMBER' });
            return;
          }
          if (group.archived_at != null && !actor.isEditor) {
            sendJson(res, 403, { error: 'Only Circle members can view passage prompts', code: 'NOT_A_MEMBER' });
            return;
          }
          const revisionParam = url.searchParams.get('revision_id') ?? url.searchParams.get('revisionId');
          let revisionFilter: string | null = null;
          if (revisionParam) {
            const resolved = afResolveRevision(group, revisionParam);
            if (!resolved) {
              sendJson(res, 400, { error: 'revision_id does not belong to this Circle' });
              return;
            }
            revisionFilter = resolved.revisionId;
          }
          const visible = repo
            .listPassagePrompts(groupId, revisionFilter)
            .filter((prompt) =>
              authorize('prompt.view', {
                actor: afCoreActor(actor),
                groupId,
                membershipStatus: actor.membershipStatus,
                circleArchived: group.archived_at != null,
                isBlockUnlocked: actor.isEditor
                  ? undefined
                  : afIsUnlocked(group, actor.userId, prompt),
                prompt: passagePromptToCore(prompt),
              }).allowed
            );
          sendJson(res, 200, { prompts: visible.map(passagePromptToApi) });
          return;
        }
      }

      // PUT/POST/GET/DELETE /api/groups/:id/passage-prompts/:pid/responses/me
      const afResponseMeMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/passage-prompts\/([^/]+)\/responses\/me$/
      );
      if (afResponseMeMatch && (method === 'PUT' || method === 'POST' || method === 'GET' || method === 'DELETE')) {
        const groupId = decodeURIComponent(afResponseMeMatch[1]);
        const promptId = decodeURIComponent(afResponseMeMatch[2]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const prompt = afPromptOr404(res, group, promptId);
        if (!prompt) return;
        let body: Record<string, any> = {};
        if (method === 'PUT' || method === 'POST') {
          try {
            body = await afJsonBody(req);
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          const actor = afActor(req, group);
          if (requireAuth && !actor) {
            sendJson(res, 401, { error: 'Sign in to respond to this prompt', code: 'AUTH_REQUIRED' });
            return;
          }
          const readerId = actor?.userId ?? (requireAuth ? null : (body.user_id ?? body.reader_id));
          if (!readerId || typeof readerId !== 'string') {
            sendJson(res, 400, { error: 'Missing user_id' });
            return;
          }
          if (afArchivedWrite(res, group)) return;
          const effectiveActor: AfActor = actor ?? {
            userId: readerId,
            role: 'member',
            membershipStatus: repo.isMember(groupId, readerId) ? 'active' : 'none',
            isEditor: false,
            isCapability: false,
          };
          const decision = authorize('prompt.respond', {
            actor: afCoreActor(effectiveActor),
            groupId,
            membershipStatus: effectiveActor.membershipStatus,
            isBlockUnlocked: afIsUnlocked(group, readerId, prompt),
            prompt: passagePromptToCore(prompt),
            response: { readerId },
          });
          if (!decision.allowed) {
            const mapped = afDenyReasonStatus(decision.reason);
            sendJson(res, mapped.status, {
              error: 'You cannot respond to this prompt',
              code: mapped.code,
              reason: decision.reason,
            });
            return;
          }
          const validated = afValidateResponseValue(prompt, body.value ?? body, body);
          if ('error' in validated) {
            sendJson(res, 400, { error: validated.error });
            return;
          }
          const { record, created } = repo.upsertPromptResponse({
            prompt_id: prompt.id,
            group_id: groupId,
            reader_id: readerId,
            revision_id: prompt.revision_id,
            value: validated.value,
          });
          // Every prompt response opens a feedback-status record for its reader.
          const existingFeedback = repo.getFeedbackStatusByTarget(
            groupId,
            readerId,
            'prompt_response',
            record.id
          );
          if (!existingFeedback) {
            repo.createFeedbackStatusRecord({
              id: crypto.randomUUID(),
              group_id: groupId,
              reader_id: readerId,
              revision_id: prompt.revision_id,
              target_kind: 'prompt_response',
              target_id: record.id,
              prompt_id: prompt.id,
              response_id: record.id,
              actor_id: readerId,
            });
          }
          sendJson(res, created ? 201 : 200, promptResponseToApi(record));
          return;
        }
        // GET / DELETE own response
        const actor = afActor(req, group);
        if (requireAuth && !actor) {
          sendJson(res, 401, { error: 'Sign in to manage your response', code: 'AUTH_REQUIRED' });
          return;
        }
        const readerId = actor?.userId ?? group.host_user_id;
        if (group.archived_at != null && !actor?.isEditor && requireAuth) {
          sendJson(res, 403, { error: 'Only Circle members can view passage prompts', code: 'NOT_A_MEMBER' });
          return;
        }
        if (actor && actor.membershipStatus !== 'active' && !actor.isEditor && requireAuth) {
          sendJson(res, 403, { error: 'Only Circle members can manage responses', code: 'NOT_A_MEMBER' });
          return;
        }
        const revisionParam = url.searchParams.get('revision_id') ?? url.searchParams.get('revisionId');
        let revisionId: string | undefined;
        if (revisionParam) {
          const resolved = afResolveRevision(group, revisionParam);
          if (!resolved) {
            sendJson(res, 400, { error: 'revision_id does not belong to this Circle' });
            return;
          }
          revisionId = resolved.revisionId;
        }
        if (method === 'GET') {
          const own = repo.getPromptResponse(groupId, prompt.id, readerId, revisionId ?? prompt.revision_id);
          if (!own) {
            sendJson(res, 404, { error: 'No response yet', code: 'NO_RESPONSE' });
            return;
          }
          const decision = authorize('response.view', {
            actor: afCoreActor(actor ?? { userId: readerId, role: 'member', membershipStatus: 'active', isEditor: false, isCapability: false }),
            groupId,
            membershipStatus: actor?.membershipStatus ?? 'active',
            circleArchived: group.archived_at != null,
            response: promptResponseToCore(own),
          });
          if (!decision.allowed) {
            const mapped = afDenyReasonStatus(decision.reason);
            sendJson(res, mapped.status, { error: 'You cannot view this response', code: mapped.code, reason: decision.reason });
            return;
          }
          sendJson(res, 200, promptResponseToApi(own));
          return;
        }
        // DELETE withdraw own response
        if (group.archived_at != null) {
          sendJson(res, 410, { error: 'This Circle has been archived', code: 'CIRCLE_ARCHIVED' });
          return;
        }
        const removed = repo.deletePromptResponse(groupId, prompt.id, readerId, revisionId ?? prompt.revision_id);
        if (!removed) {
          sendJson(res, 404, { error: 'No response yet', code: 'NO_RESPONSE' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET /api/groups/:id/passage-prompts/:pid/responses + /aggregate (host only)
      const afPromptTriageMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/passage-prompts\/([^/]+)\/(responses|aggregate)$/
      );
      if (afPromptTriageMatch && method === 'GET') {
        const groupId = decodeURIComponent(afPromptTriageMatch[1]);
        const promptId = decodeURIComponent(afPromptTriageMatch[2]);
        const surface = afPromptTriageMatch[3];
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (!afEditorReadGate(req, res, group, surface === 'aggregate' ? 'view prompt aggregates' : 'view prompt responses')) {
          return;
        }
        const prompt = afPromptOr404(res, group, promptId);
        if (!prompt) return;
        const revisionParam = url.searchParams.get('revision_id') ?? url.searchParams.get('revisionId');
        let revisionId = prompt.revision_id;
        if (revisionParam) {
          const resolved = afResolveRevision(group, revisionParam);
          if (!resolved) {
            sendJson(res, 400, { error: 'revision_id does not belong to this Circle' });
            return;
          }
          revisionId = resolved.revisionId;
        }
        const records = repo.listPromptResponses(groupId, prompt.id, revisionId);
        if (surface === 'responses') {
          sendJson(res, 200, { responses: records.map(promptResponseToApi) });
          return;
        }
        const eligibleReaderIds = repo
          .listMembers(groupId)
          .map((m) => m.user_id)
          .filter((id) => id !== group.host_user_id);
        const aggregation = aggregatePromptResponses(
          passagePromptToCore(prompt),
          records.map(promptResponseToCore),
          eligibleReaderIds
        );
        sendJson(res, 200, {
          aggregate: {
            ...aggregation,
            responses: records.map(promptResponseToApi),
          },
        });
        return;
      }

      // POST /api/groups/:id/passage-prompts/:pid/migrate (host only)
      const afPromptMigrateMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/passage-prompts\/([^/]+)\/migrate$/
      );
      if (afPromptMigrateMatch && method === 'POST') {
        const groupId = decodeURIComponent(afPromptMigrateMatch[1]);
        const promptId = decodeURIComponent(afPromptMigrateMatch[2]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        let body: Record<string, any>;
        try {
          body = await afJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const editorId = await afRequireEditor(req, res, group, body);
        if (!editorId) return;
        if (afArchivedWrite(res, group)) return;
        const prompt = afPromptOr404(res, group, promptId);
        if (!prompt) return;
        const targetRaw = body.target_revision_id ?? body.to_revision_id ?? body.revision_id ?? body.targetRevisionId;
        if (targetRaw == null) {
          sendJson(res, 400, { error: 'target_revision_id is required' });
          return;
        }
        const target = afResolveRevision(group, targetRaw);
        if (!target) {
          sendJson(res, 400, { error: 'target_revision_id does not belong to this Circle' });
          return;
        }
        const rawBlocks = (body.blocks ?? body.document?.blocks ?? body.document_blocks) as unknown;
        if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
          sendJson(res, 400, {
            error: 'Migration requires the target revision block texts (the server stores block hashes only)',
            code: 'MIGRATION_TEXTS_REQUIRED',
          });
          return;
        }
        if (rawBlocks.length > 10000) {
          sendJson(res, 400, { error: 'too many blocks to migrate against' });
          return;
        }
        const blocks: CanonicalDocument['blocks'] = [];
        for (let i = 0; i < rawBlocks.length; i++) {
          const entry = rawBlocks[i] as Record<string, any> | null;
          if (!entry || typeof entry.text !== 'string') {
            sendJson(res, 400, { error: 'each migration block needs text' });
            return;
          }
          blocks.push({
            block_index: typeof entry.block_index === 'number' ? entry.block_index : i,
            text: entry.text,
            normalized_text: '',
            chapter_index: typeof entry.chapter_index === 'number' ? entry.chapter_index : 0,
          });
        }
        const newDocument: CanonicalDocument = {
          cts_hash: target.ctsHash,
          shingle_signature: [],
          title: '',
          total_blocks: blocks.length,
          blocks,
        };
        const result = migratePassagePrompt(passagePromptToCore(prompt), {
          newRevisionId: target.revisionId,
          newDocument,
        });
        const updated = repo.updatePassagePrompt(groupId, prompt.id, {
          anchor: {
            revision_id: result.prompt.revisionId,
            previous_revision_id: result.previousRevisionId,
            block_index: result.prompt.anchor.blockIndex,
            start_offset: result.prompt.anchor.start,
            end_offset: result.prompt.anchor.end,
            exact: result.prompt.anchor.exact,
            prefix: result.prompt.anchor.prefix,
            suffix: result.prompt.anchor.suffix,
            status: result.prompt.status,
            migration_reason: result.status === 'unresolved' ? result.reason : null,
          },
        });
        if (!updated) {
          sendJson(res, 404, { error: 'Passage prompt not found in this Circle' });
          return;
        }
        sendJson(res, 200, {
          prompt: passagePromptToApi(updated),
          migration: {
            status: result.status,
            previous_revision_id: result.previousRevisionId,
            ...(result.status === 'mapped'
              ? { matched_block_index: result.matchedBlockIndex }
              : { reason: result.reason }),
          },
        });
        return;
      }

      // GET/PATCH/DELETE /api/groups/:id/passage-prompts/:pid
      const afPromptSingleMatch = pathname.match(/^\/api\/groups\/([^/]+)\/passage-prompts\/([^/]+)$/);
      if (afPromptSingleMatch && (method === 'GET' || method === 'PATCH' || method === 'DELETE')) {
        const groupId = decodeURIComponent(afPromptSingleMatch[1]);
        const promptId = decodeURIComponent(afPromptSingleMatch[2]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          const prompt = afPromptOr404(res, group, promptId);
          if (!prompt) return;
          let actor: AfActor;
          if (requireAuth) {
            const resolvedActor = afActor(req, group);
            if (!resolvedActor) {
              sendJson(res, 401, { error: 'Sign in to view this prompt', code: 'AUTH_REQUIRED' });
              return;
            }
            actor = resolvedActor;
          } else {
            actor = {
              userId: sessionActorId(req) ?? group.host_user_id,
              role: 'host',
              membershipStatus: 'active',
              isEditor: true,
              isCapability: false,
            };
          }
          if (!afCanViewPrompt(res, group, actor, prompt)) return;
          sendJson(res, 200, passagePromptToApi(prompt));
          return;
        }
        if (method === 'DELETE') {
          // Optional JSON body; an empty DELETE canonicalizes to {} so a
          // host signature over {} verifies consistently with other routes.
          let body: Record<string, any>;
          try {
            body = await afJsonBody(req);
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
          const editorId = await afRequireEditor(req, res, group, body);
          if (!editorId) return;
          if (afArchivedWrite(res, group)) return;
          const prompt = afPromptOr404(res, group, promptId);
          if (!prompt) return;
          repo.deletePassagePrompt(groupId, prompt.id);
          sendJson(res, 200, { ok: true });
          return;
        }
        // PATCH editor edit/close
        let body: Record<string, any>;
        try {
          body = await afJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const editorId = await afRequireEditor(req, res, group, body);
        if (!editorId) return;
        if (afArchivedWrite(res, group)) return;
        const prompt = afPromptOr404(res, group, promptId);
        if (!prompt) return;
        const patch: Parameters<typeof repo.updatePassagePrompt>[2] = {};
        if (body.question !== undefined) {
          const question = typeof body.question === 'string' ? body.question.trim() : '';
          if (!question || question.length > 1000) {
            sendJson(res, 400, { error: 'question must be 1-1000 characters' });
            return;
          }
          patch.question = question;
        }
        if (body.required !== undefined) {
          if (typeof body.required !== 'boolean') {
            sendJson(res, 400, { error: 'required must be a boolean' });
            return;
          }
          patch.required = body.required;
        }
        if (body.status !== undefined) {
          if (body.status !== 'open' && body.status !== 'closed') {
            sendJson(res, 400, { error: 'status must be open or closed (unresolved comes from migration)' });
            return;
          }
          if (body.status === 'open' && prompt.status === 'unresolved') {
            sendJson(res, 409, {
              error: 'An unresolved prompt cannot be reopened without remapping its anchor',
              code: 'PROMPT_UNRESOLVED',
            });
            return;
          }
          patch.status = body.status;
        }
        const touchesConfig =
          body.response_type !== undefined || body.responseType !== undefined ||
          body.options !== undefined || body.rating_min !== undefined || body.ratingMin !== undefined ||
          body.rating_max !== undefined || body.ratingMax !== undefined;
        if (touchesConfig) {
          const config = afValidatePromptConfig({
            responseType: body.response_type ?? body.responseType ?? prompt.response_type,
            options: body.options !== undefined ? body.options : prompt.options,
            ratingMin:
              body.rating_min !== undefined ? body.rating_min : body.ratingMin !== undefined ? body.ratingMin : prompt.rating_min,
            ratingMax:
              body.rating_max !== undefined ? body.rating_max : body.ratingMax !== undefined ? body.ratingMax : prompt.rating_max,
          });
          if ('error' in config) {
            sendJson(res, 400, { error: config.error });
            return;
          }
          patch.response_type = config.responseType;
          patch.options = config.options;
          patch.rating_min = config.ratingMin;
          patch.rating_max = config.ratingMax;
        }
        const updated = repo.updatePassagePrompt(groupId, prompt.id, patch);
        if (!updated) {
          sendJson(res, 404, { error: 'Passage prompt not found in this Circle' });
          return;
        }
        sendJson(res, 200, passagePromptToApi(updated));
        return;
      }

      // POST /api/groups/:id/digests/:did/publish (idempotent)
      const afDigestPublishMatch = pathname.match(/^\/api\/groups\/([^/]+)\/digests\/([^/]+)\/publish$/);
      if (afDigestPublishMatch && method === 'POST') {
        const groupId = decodeURIComponent(afDigestPublishMatch[1]);
        const digestId = decodeURIComponent(afDigestPublishMatch[2]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        let body: Record<string, any> = {};
        try {
          body = await afJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const editorId = await afRequireEditor(req, res, group, body);
        if (!editorId) return;
        if (afArchivedWrite(res, group)) return;
        const digest = repo.getRevisionDigest(groupId, digestId);
        if (!digest) {
          sendJson(res, 404, { error: 'Digest not found in this Circle' });
          return;
        }
        if (digest.status === 'stale') {
          sendJson(res, 409, { error: 'A stale digest cannot be published', code: 'DIGEST_STALE' });
          return;
        }
        if (digest.status === 'published') {
          sendJson(res, 200, revisionDigestToApi(digest));
          return;
        }
        const input = afDigestAssemblyInput(group, digest.revision_id, digest.previous_revision_id, {
          diffHunks: digest.sources.diff_hunks,
          retests: digest.sources.retests,
          oldText: digest.sources.old_text,
          newText: digest.sources.new_text,
          triageNoteIds: digest.sources.triage_note_ids,
          promptIds: digest.sources.prompt_ids,
          feedbackIds: digest.sources.feedback_ids,
          digestId: digest.id,
        });
        if ('error' in input) {
          sendJson(res, 400, { error: input.error });
          return;
        }
        const now = Date.now();
        const result = publishRevisionDigest(revisionDigestToCore(digest), {
          actor: { userId: editorId, role: 'host' },
          groupId,
          membershipStatus: 'active',
        }, { at: now, groundingInput: input });
        if (!result.ok) {
          if (result.reason === 'invalid_grounding') {
            sendJson(res, 422, {
              error: 'Digest is not grounded in its sources',
              code: 'DIGEST_NOT_GROUNDED',
              errors: result.errors ?? [],
            });
          } else if (result.reason === 'stale') {
            sendJson(res, 409, { error: 'A stale digest cannot be published', code: 'DIGEST_STALE' });
          } else {
            const mapped = afDenyReasonStatus(result.reason);
            sendJson(res, mapped.status, { error: 'Digest cannot be published', code: mapped.code, reason: result.reason });
          }
          return;
        }
        const updated = repo.updateRevisionDigest(groupId, digest.id, {
          status: 'published',
          published_at: digest.published_at ?? now,
          published_by: digest.published_by ?? editorId,
          now,
        });
        sendJson(res, 200, revisionDigestToApi(updated ?? digest));
        return;
      }

      // GET/PATCH /api/groups/:id/digests/:did
      const afDigestSingleMatch = pathname.match(/^\/api\/groups\/([^/]+)\/digests\/([^/]+)$/);
      if (afDigestSingleMatch && (method === 'GET' || method === 'PATCH')) {
        const groupId = decodeURIComponent(afDigestSingleMatch[1]);
        const digestId = decodeURIComponent(afDigestSingleMatch[2]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          const digest = repo.getRevisionDigest(groupId, digestId);
          if (!digest) {
            sendJson(res, 404, { error: 'Digest not found in this Circle' });
            return;
          }
          let actor: AfActor;
          if (requireAuth) {
            const resolvedActor = afActor(req, group);
            if (!resolvedActor) {
              sendJson(res, 401, { error: 'Sign in to view this digest', code: 'AUTH_REQUIRED' });
              return;
            }
            actor = resolvedActor;
          } else {
            actor = {
              userId: sessionActorId(req) ?? group.host_user_id,
              role: 'host',
              membershipStatus: 'active',
              isEditor: true,
              isCapability: false,
            };
          }
          const decision = authorize('digest.view', {
            actor: afCoreActor(actor),
            groupId,
            membershipStatus: actor.membershipStatus,
            circleArchived: group.archived_at != null,
            digest: revisionDigestToCore(digest),
          });
          if (!decision.allowed) {
            const mapped = afDenyReasonStatus(decision.reason);
            sendJson(res, mapped.status, { error: 'This digest is not visible to you', code: mapped.code, reason: decision.reason });
            return;
          }
          sendJson(res, 200, revisionDigestToApi(digest));
          return;
        }
        // PATCH editor text edits (citations are immutable, per core editDigest)
        let body: Record<string, any>;
        try {
          body = await afJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const editorId = await afRequireEditor(req, res, group, body);
        if (!editorId) return;
        if (afArchivedWrite(res, group)) return;
        const digest = repo.getRevisionDigest(groupId, digestId);
        if (!digest) {
          sendJson(res, 404, { error: 'Digest not found in this Circle' });
          return;
        }
        if (digest.status === 'stale') {
          sendJson(res, 409, { error: 'A stale digest cannot be edited', code: 'DIGEST_STALE' });
          return;
        }
        let edits: Array<{ itemId: string; text: string }> = [];
        if (Array.isArray(body.edits)) {
          for (const entry of body.edits) {
            const e = entry as Record<string, any> | null;
            if (!e || typeof e !== 'object') {
              sendJson(res, 400, { error: 'each edit needs item_id and text' });
              return;
            }
            const itemId = (e.item_id ?? e.itemId ?? e.id) as unknown;
            if (typeof itemId !== 'string' || itemId.length === 0 || typeof e.text !== 'string') {
              sendJson(res, 400, { error: 'each edit needs item_id and text' });
              return;
            }
            edits.push({ itemId, text: e.text });
          }
        } else if (body.sections && typeof body.sections === 'object') {
          // Full-sections payloads: only item text is taken; citations never change.
          for (const sectionItems of Object.values(body.sections as Record<string, unknown>)) {
            if (!Array.isArray(sectionItems)) continue;
            for (const item of sectionItems) {
              const it = item as Record<string, any> | null;
              if (it && typeof it.id === 'string' && typeof it.text === 'string') {
                edits.push({ itemId: it.id, text: it.text });
              }
            }
          }
        }
        if (edits.length === 0) {
          sendJson(res, 400, { error: 'Provide edits: [{item_id, text}]' });
          return;
        }
        const now = Date.now();
        const result = editDigest(revisionDigestToCore(digest), edits, {
          actor: { userId: editorId, role: 'host' },
          groupId,
          membershipStatus: 'active',
        }, { at: now });
        if (!result.ok) {
          if (result.reason === 'stale') {
            sendJson(res, 409, { error: 'A stale digest cannot be edited', code: 'DIGEST_STALE' });
          } else if (result.reason === 'unknown_item' || result.reason === 'empty_text') {
            sendJson(res, 400, { error: 'Digest edit rejected: ' + result.reason, code: result.reason.toUpperCase() });
          } else {
            const mapped = afDenyReasonStatus(result.reason);
            sendJson(res, mapped.status, { error: 'Digest cannot be edited', code: mapped.code, reason: result.reason });
          }
          return;
        }
        const updated = repo.updateRevisionDigest(groupId, digest.id, {
          sections: result.digest.sections,
          counts: result.digest.counts,
          now,
        });
        sendJson(res, 200, revisionDigestToApi(updated ?? digest));
        return;
      }

      // POST/GET /api/groups/:id/digests
      const afDigestsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/digests$/);
      if (afDigestsMatch && (method === 'POST' || method === 'GET')) {
        const groupId = decodeURIComponent(afDigestsMatch[1]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (method === 'GET') {
          let actor: AfActor;
          if (requireAuth) {
            const resolvedActor = afActor(req, group);
            if (!resolvedActor) {
              sendJson(res, 401, { error: 'Sign in to view digests', code: 'AUTH_REQUIRED' });
              return;
            }
            actor = resolvedActor;
          } else {
            actor = {
              userId: sessionActorId(req) ?? group.host_user_id,
              role: 'host',
              membershipStatus: 'active',
              isEditor: true,
              isCapability: false,
            };
          }
          if (actor.membershipStatus !== 'active' && !actor.isEditor) {
            sendJson(res, 403, { error: 'Only Circle members can view digests', code: 'NOT_A_MEMBER' });
            return;
          }
          if (group.archived_at != null && !actor.isEditor) {
            sendJson(res, 403, { error: 'Only Circle members can view digests', code: 'NOT_A_MEMBER' });
            return;
          }
          const revisionParam = url.searchParams.get('revision_id') ?? url.searchParams.get('revisionId');
          let revisionFilter: string | null = null;
          if (revisionParam) {
            const resolved = afResolveRevision(group, revisionParam);
            if (!resolved) {
              sendJson(res, 400, { error: 'revision_id does not belong to this Circle' });
              return;
            }
            revisionFilter = resolved.revisionId;
          }
          const visible = repo
            .listRevisionDigests(groupId, revisionFilter)
            .filter((digest) =>
              authorize('digest.view', {
                actor: afCoreActor(actor),
                groupId,
                membershipStatus: actor.membershipStatus,
                circleArchived: group.archived_at != null,
                digest: revisionDigestToCore(digest),
              }).allowed
            );
          sendJson(res, 200, { digests: visible.map(revisionDigestToApi) });
          return;
        }
        // POST create draft (assemble, or validate supplied content)
        let body: Record<string, any>;
        try {
          body = await afJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const editorId = await afRequireEditor(req, res, group, body);
        if (!editorId) return;
        if (afArchivedWrite(res, group)) return;
        const resolved = afResolveRevision(group, body.revision_id ?? body.revisionId);
        if (!resolved) {
          sendJson(res, 400, { error: 'revision_id does not belong to this Circle' });
          return;
        }
        const previous = afPreviousRevisionId(group, resolved.revisionId, body.previous_revision_id ?? body.previousRevisionId);
        if ('error' in previous) {
          sendJson(res, 400, { error: previous.error });
          return;
        }
        const digestId =
          typeof body.id === 'string' && body.id.trim().length > 0 && body.id.length <= 200
            ? body.id.trim()
            : crypto.randomUUID();
        if (repo.getRevisionDigest(groupId, digestId)) {
          sendJson(res, 409, { error: 'A digest with this id already exists', code: 'DIGEST_EXISTS' });
          return;
        }
        const now = Date.now();
        const input = afDigestAssemblyInput(group, resolved.revisionId, previous.previousRevisionId, {
          diffHunks: body.diff_hunks ?? body.diffHunks,
          retests: body.retests,
          oldText: body.old_text ?? body.oldText,
          newText: body.new_text ?? body.newText,
          triageNoteIds: body.triage_note_ids ?? body.triageNoteIds,
          promptIds: body.prompt_ids ?? body.promptIds,
          feedbackIds: body.feedback_ids ?? body.feedbackIds,
          digestId,
          createdAt: now,
        });
        if ('error' in input) {
          sendJson(res, 400, { error: input.error });
          return;
        }
        const supplied = (body.digest ?? body.content) as Record<string, any> | undefined;
        const suppliedSections = (body.sections ?? supplied?.sections) as unknown;
        if (suppliedSections !== undefined) {
          const sections = suppliedSections as RevisionDigest['sections'];
          if (!sections || typeof sections !== 'object' || Array.isArray(sections)) {
            sendJson(res, 400, { error: 'digest sections must be an object' });
            return;
          }
          for (const section of ['what_changed', 'what_we_heard', 'still_open'] as const) {
            if (!Array.isArray((sections as Record<string, unknown>)[section])) {
              sendJson(res, 400, { error: 'digest section ' + section + ' must be an array' });
              return;
            }
          }
          const candidate: RevisionDigest = {
            id: digestId,
            groupId,
            revisionId: resolved.revisionId,
            previousRevisionId: previous.previousRevisionId,
            status: 'draft',
            sections,
            counts: (supplied?.counts ?? body.counts ?? {
              what_changed: sections.what_changed.length,
              what_we_heard: sections.what_we_heard.length,
              still_open: sections.still_open.length,
              total: sections.what_changed.length + sections.what_we_heard.length + sections.still_open.length,
            }) as RevisionDigest['counts'],
          };
          const validation = validateDigestGrounding(candidate, input);
          if (!validation.valid) {
            sendJson(res, 422, {
              error: 'Digest is not grounded in its sources',
              code: 'DIGEST_NOT_GROUNDED',
              errors: validation.errors,
            });
            return;
          }
          const created = repo.createRevisionDigest({
            id: digestId,
            group_id: groupId,
            revision_id: resolved.revisionId,
            previous_revision_id: previous.previousRevisionId,
            sections: candidate.sections,
            counts: candidate.counts,
            sources: {
              ...(Array.isArray(body.diff_hunks ?? body.diffHunks) ? { diff_hunks: (body.diff_hunks ?? body.diffHunks) as unknown[] } : {}),
              ...(Array.isArray(body.retests) ? { retests: body.retests as unknown[] } : {}),
              ...(typeof (body.old_text ?? body.oldText) === 'string' ? { old_text: (body.old_text ?? body.oldText) as string } : {}),
              ...(typeof (body.new_text ?? body.newText) === 'string' ? { new_text: (body.new_text ?? body.newText) as string } : {}),
              ...(Array.isArray(body.triage_note_ids ?? body.triageNoteIds) ? { triage_note_ids: (body.triage_note_ids ?? body.triageNoteIds) as string[] } : {}),
              ...(Array.isArray(body.prompt_ids ?? body.promptIds) ? { prompt_ids: (body.prompt_ids ?? body.promptIds) as string[] } : {}),
              ...(Array.isArray(body.feedback_ids ?? body.feedbackIds) ? { feedback_ids: (body.feedback_ids ?? body.feedbackIds) as string[] } : {}),
            },
            created_by: editorId,
            now,
          });
          sendJson(res, 201, revisionDigestToApi(created));
          return;
        }
        const assembled = assembleRevisionDigest(input);
        const created = repo.createRevisionDigest({
          id: digestId,
          group_id: groupId,
          revision_id: resolved.revisionId,
          previous_revision_id: previous.previousRevisionId,
          sections: assembled.sections,
          counts: assembled.counts,
          sources: {
            ...(Array.isArray(body.diff_hunks ?? body.diffHunks) ? { diff_hunks: (body.diff_hunks ?? body.diffHunks) as unknown[] } : {}),
            ...(Array.isArray(body.retests) ? { retests: body.retests as unknown[] } : {}),
            ...(typeof (body.old_text ?? body.oldText) === 'string' ? { old_text: (body.old_text ?? body.oldText) as string } : {}),
            ...(typeof (body.new_text ?? body.newText) === 'string' ? { new_text: (body.new_text ?? body.newText) as string } : {}),
            ...(Array.isArray(body.triage_note_ids ?? body.triageNoteIds) ? { triage_note_ids: (body.triage_note_ids ?? body.triageNoteIds) as string[] } : {}),
            ...(Array.isArray(body.prompt_ids ?? body.promptIds) ? { prompt_ids: (body.prompt_ids ?? body.promptIds) as string[] } : {}),
            ...(Array.isArray(body.feedback_ids ?? body.feedbackIds) ? { feedback_ids: (body.feedback_ids ?? body.feedbackIds) as string[] } : {}),
          },
          created_by: editorId,
          now,
        });
        sendJson(res, 201, revisionDigestToApi(created));
        return;
      }

      // GET /api/groups/:id/feedback-status/me
      const afFeedbackMeMatch = pathname.match(/^\/api\/groups\/([^/]+)\/feedback-status\/me$/);
      if (afFeedbackMeMatch && method === 'GET') {
        const groupId = decodeURIComponent(afFeedbackMeMatch[1]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const actor = afActor(req, group);
        if (requireAuth && !actor) {
          sendJson(res, 401, { error: 'Sign in to view your feedback status', code: 'AUTH_REQUIRED' });
          return;
        }
        const readerId = actor?.userId ?? group.host_user_id;
        if (requireAuth && actor && actor.membershipStatus !== 'active' && !actor.isEditor) {
          sendJson(res, 403, { error: 'Only Circle members can view feedback status', code: 'NOT_A_MEMBER' });
          return;
        }
        if (requireAuth && group.archived_at != null && actor && !actor.isEditor) {
          sendJson(res, 403, { error: 'Only Circle members can view feedback status', code: 'NOT_A_MEMBER' });
          return;
        }
        const records = repo.listFeedbackStatusForReader(groupId, readerId);
        sendJson(res, 200, { records: records.map(feedbackStatusToApi) });
        return;
      }

      // PATCH /api/groups/:id/feedback-status/:targetKind/:targetId
      const afFeedbackTargetMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/feedback-status\/([^/]+)\/([^/]+)$/
      );
      if (afFeedbackTargetMatch && method === 'PATCH') {
        const groupId = decodeURIComponent(afFeedbackTargetMatch[1]);
        const targetKindRaw = decodeURIComponent(afFeedbackTargetMatch[2]);
        const targetId = decodeURIComponent(afFeedbackTargetMatch[3]);
        const group = afGroupOr404(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        let body: Record<string, any>;
        try {
          body = await afJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const actor = afActor(req, group);
        if (requireAuth && !actor) {
          sendJson(res, 401, { error: 'Sign in to update feedback status', code: 'AUTH_REQUIRED' });
          return;
        }
        if (afArchivedWrite(res, group)) return;
        if (
          targetKindRaw !== 'prompt_response' &&
          targetKindRaw !== 'triage_note' &&
          targetKindRaw !== 'retest'
        ) {
          sendJson(res, 400, { error: 'targetKind must be prompt_response, triage_note, or retest' });
          return;
        }
        const targetKind = targetKindRaw as FeedbackTargetKind;
        const to = (body.status ?? body.to) as unknown;
        const allowedStatuses: ReaderFeedbackStatus[] = ['open', 'addressed', 'retest_requested', 'retested'];
        if (typeof to !== 'string' || !allowedStatuses.includes(to as ReaderFeedbackStatus)) {
          sendJson(res, 400, { error: 'status must be one of ' + allowedStatuses.join(', ') });
          return;
        }
        if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 1000)) {
          sendJson(res, 400, { error: 'note must be a string of at most 1000 characters' });
          return;
        }
        // Resolve the feedback target server-side; body reader fields never win.
        let readerId: string;
        let revisionId: string;
        let promptId: string | null = null;
        let responseId: string | null = null;
        let noteId: string | null = null;
        let existing = targetKind === 'retest' ? repo.getFeedbackStatusRecord(groupId, targetId) : null;
        if (targetKind === 'prompt_response') {
          const response = repo.getPromptResponseById(groupId, targetId);
          if (!response) {
            sendJson(res, 404, { error: 'Response not found in this Circle' });
            return;
          }
          readerId = response.reader_id;
          revisionId = response.revision_id;
          promptId = response.prompt_id;
          responseId = response.id;
          existing = repo.getFeedbackStatusByTarget(groupId, readerId, 'prompt_response', response.id);
        } else if (targetKind === 'triage_note') {
          const annotation = repo.getAnnotation(targetId);
          if (!annotation || annotation.group_id !== groupId) {
            sendJson(res, 404, { error: 'Note not found in this Circle' });
            return;
          }
          readerId = annotation.author_id;
          revisionId = afResolveRevision(group, null)?.revisionId ?? group.cts_hash;
          noteId = annotation.id;
          existing = repo.getFeedbackStatusByTarget(groupId, readerId, 'triage_note', annotation.id);
        } else {
          if (!existing) {
            sendJson(res, 404, { error: 'Feedback record not found in this Circle' });
            return;
          }
          readerId = existing.reader_id;
          revisionId = existing.revision_id;
          promptId = existing.prompt_id;
          responseId = existing.response_id;
          noteId = existing.note_id;
        }
        const now = Date.now();
        const transient: ReaderFeedbackRecord = existing
          ? afFeedbackToCore(existing)
          : {
              id: crypto.randomUUID(),
              groupId,
              readerId,
              revisionId,
              ...(promptId ? { promptId } : {}),
              ...(responseId ? { responseId } : {}),
              ...(noteId ? { noteId } : {}),
              status: 'open',
              history: [{ from: null, to: 'open', actorId: readerId, at: now }],
            };
        const effectiveActor: AfActor = actor ?? {
          userId: sessionActorId(req) ?? group.host_user_id,
          role: 'host',
          membershipStatus: 'active',
          isEditor: true,
          isCapability: false,
        };
        const result = transitionReaderFeedback(transient, to as ReaderFeedbackStatus, {
          actor: afCoreActor(effectiveActor),
          groupId,
          membershipStatus: effectiveActor.membershipStatus,
        }, { at: now, ...(typeof body.note === 'string' ? { note: body.note } : {}) });
        if (!result.ok) {
          if (result.reason === 'invalid_transition') {
            sendJson(res, 409, { error: 'That feedback transition is not allowed', code: 'INVALID_TRANSITION' });
          } else {
            const mapped = afDenyReasonStatus(result.reason);
            sendJson(res, mapped.status, { error: 'You cannot transition this feedback', code: mapped.code, reason: result.reason });
          }
          return;
        }
        let recordId = existing?.id;
        if (!existing) {
          const createdRecord = repo.createFeedbackStatusRecord({
            id: transient.id,
            group_id: groupId,
            reader_id: readerId,
            revision_id: revisionId,
            target_kind: targetKind,
            target_id: targetKind === 'prompt_response' ? (responseId as string) : targetKind === 'triage_note' ? (noteId as string) : targetId,
            prompt_id: promptId,
            response_id: responseId,
            note_id: noteId,
            actor_id: readerId,
            now,
          });
          recordId = createdRecord.id;
        }
        const updated = repo.transitionFeedbackStatus(
          groupId,
          recordId as string,
          to as ReaderFeedbackStatus,
          effectiveActor.userId,
          typeof body.note === 'string' ? body.note : null,
          now
        );
        if (!updated) {
          sendJson(res, 404, { error: 'Feedback record not found in this Circle' });
          return;
        }
        sendJson(res, 200, { record: feedbackStatusToApi(updated) });
        return;
      }
      // GET /api/discover?q=&category=&kind=all|clubs|editions
      // Public marketplace: only non-archived Open Book Clubs and published tracks.
      if (method === 'GET' && pathname === '/api/discover') {
        const query = (url.searchParams.get('q') ?? '').trim().slice(0, 120);
        const rawCategory = (url.searchParams.get('category') ?? '').trim();
        const category =
          rawCategory && rawCategory.toLowerCase() !== 'all' ? rawCategory : undefined;
        if (category && !isDiscoverCategory(category)) {
          sendJson(res, 400, { error: 'category must be one of the Discover categories' });
          return;
        }
        const rawKind = (url.searchParams.get('kind') ?? 'all').trim();
        if (rawKind !== 'all' && rawKind !== 'clubs' && rawKind !== 'editions') {
          sendJson(res, 400, { error: 'kind must be all, clubs, or editions' });
          return;
        }
        const kind = rawKind as 'all' | 'clubs' | 'editions';
        const user = userFromRequest(req);
        const blockedHosts = new Set(user ? repo.listBlockedUserIds(user.id) : []);

        const clubs =
          kind === 'editions'
            ? []
            : repo
                .listPublicGroups({ query, category, limit: 50 })
                .filter((club) => !blockedHosts.has(club.host_user_id))
                .map((club) => ({
                  id: club.id,
                  title: club.title,
                  description: club.description,
                  category: club.category,
                  mode: club.mode,
                  // Author Beta listings are preview-tier: no fingerprint, no invite token.
                  cts_hash: club.mode === 'author_beta' ? null : club.cts_hash,
                  host_name: hostDisplayName(club.id),
                  host_user_id: club.host_user_id,
                  member_count: repo.listMembers(club.id).length,
                  max_members: repo.resolveGroupEntitlements(club.id)?.maxMembers ?? 3,
                  invite_token: club.mode === 'author_beta' ? null : club.invite_token,
                  created_at: club.created_at,
                }));

        const editions =
          kind === 'clubs'
            ? []
            : repo.listEditions({ query, category }).map((edition) => ({
                ...edition,
                owned:
                  edition.price_kobo <= 0 ||
                  (user ? Boolean(repo.getEditionEntitlement(user.id, edition.id)) : false),
              }));

        sendJson(res, 200, { clubs, editions });
        return;
      }

      // GET/POST /api/editions
      if (pathname === '/api/editions') {
        if (method === 'GET') {
          const user = userFromRequest(req);
          const editions = repo.listEditions().map((edition) => ({
            ...edition,
            owned:
              edition.price_kobo <= 0 ||
              (user ? Boolean(repo.getEditionEntitlement(user.id, edition.id)) : false),
          }));
          sendJson(res, 200, { editions });
          return;
        }
        if (method === 'POST') {
          if (requireAuth) {
            const publisher = userFromRequest(req);
            const now = Date.now();
            const proActive =
              publisher?.pro_expires_at != null && publisher.pro_expires_at > now;
            const hostsAuthorPass = publisher
              ? repo
                  .listGroupsHostedBy(publisher.id, now)
                  .some(
                    (group) =>
                      repo.resolveGroupEntitlements(group.id, now)?.effectiveTier ===
                      'author_pass'
                  )
              : false;
            if (!proActive && !hostsAuthorPass) {
              sendJson(res, 403, {
                error:
                  'Book Club Pro or an active Author Pass is required to publish a Living Edition',
                code: 'UPGRADE_REQUIRED',
              });
              return;
            }
          }
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            id?: string;
            cts_hash?: string;
            title?: string;
            shingle_signature?: number[];
            creator_name?: string;
            edition_title?: string;
            description?: string | null;
            track_kind?: 'commentary' | 'study_guide' | 'club_archive';
            blob_key?: string;
            annotation_count?: number;
            price_kobo?: number;
            creator_subaccount?: string | null;
            category?: string | null;
          };
          if (
            !body.cts_hash ||
            !body.title ||
            !Array.isArray(body.shingle_signature) ||
            !body.creator_name ||
            !body.edition_title ||
            !body.blob_key
          ) {
            sendJson(res, 400, { error: 'Missing required edition fields' });
            return;
          }
          const priceKobo = body.price_kobo == null ? 0 : Math.trunc(Number(body.price_kobo));
          if (!Number.isFinite(priceKobo) || priceKobo < 0) {
            sendJson(res, 400, { error: 'price_kobo must be a non-negative integer' });
            return;
          }
          if (
            priceKobo !== 0 &&
            (priceKobo < EDITION_PRICE_MIN_KOBO || priceKobo > EDITION_PRICE_MAX_KOBO)
          ) {
            sendJson(res, 400, {
              error: `Paid editions must cost between ₦${EDITION_PRICE_MIN_KOBO / 100} and ₦${EDITION_PRICE_MAX_KOBO / 100}`,
              code: 'EDITION_PRICE_OUT_OF_RANGE',
            });
            return;
          }
          const editionCategoryError = validateDiscoverCategory(body.category);
          if (editionCategoryError) {
            sendJson(res, 400, { error: editionCategoryError });
            return;
          }
          const created = repo.publishEdition({
            id: body.id?.trim() || crypto.randomUUID().slice(0, 10),
            cts_hash: body.cts_hash,
            title: body.title,
            shingle_signature: body.shingle_signature,
            creator_name: body.creator_name,
            edition_title: body.edition_title,
            description: body.description ?? null,
            track_kind: body.track_kind ?? 'commentary',
            blob_key: body.blob_key,
            annotation_count: Number(body.annotation_count ?? 0),
            price_kobo: priceKobo,
            creator_subaccount:
              typeof body.creator_subaccount === 'string' && body.creator_subaccount.trim()
                ? body.creator_subaccount.trim()
                : null,
            category: isDiscoverCategory(body.category) ? body.category : null,
          });
          sendJson(res, 201, created);
          return;
        }
      }

      // GET /api/editions/:id/download — paid tracks require an entitlement.
      const editionDownloadMatch = pathname.match(/^\/api\/editions\/([^/]+)\/download$/);
      if (method === 'GET' && editionDownloadMatch) {
        const editionId = decodeURIComponent(editionDownloadMatch[1]);
        const edition = repo.getEdition(editionId);
        if (!edition) {
          sendJson(res, 404, { error: 'Edition not found' });
          return;
        }
        if (edition.price_kobo > 0) {
          const user = userFromRequest(req);
          if (!user) {
            sendJson(res, 401, {
              error: 'Sign in to download this commentary track',
              code: 'AUTH_REQUIRED',
            });
            return;
          }
          if (!repo.getEditionEntitlement(user.id, edition.id)) {
            sendJson(res, 403, {
              error: 'Unlock this commentary track before downloading it',
              code: 'EDITION_LOCKED',
              price_kobo: edition.price_kobo,
            });
            return;
          }
        }
        const key = sanitizeBlobKey(edition.blob_key);
        await serveBlob(key, res);
        return;
      }

      // GET/POST /api/vaults/:vaultId/ops
      const vaultMatch = pathname.match(/^\/api\/vaults\/([^/]+)\/ops$/);
      if (vaultMatch) {
        const vaultId = decodeURIComponent(vaultMatch[1]);
        if (method === 'GET') {
          const sinceSeq = Number(url.searchParams.get('since_seq') ?? '0');
          const { rows, latest_seq } = repo.listVaultOpsSince(
            vaultId,
            Number.isFinite(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0
          );
          sendJson(res, 200, { ops: rows, latest_seq });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            op_id?: string;
            hlc?: string;
            ciphertext_json?: string;
          };
          if (!body.op_id || !body.hlc || !body.ciphertext_json) {
            sendJson(res, 400, { error: 'Missing op_id, hlc, or ciphertext_json' });
            return;
          }
          const saved = repo.pushVaultOp(vaultId, body.op_id, body.hlc, body.ciphertext_json);
          sendJson(res, 200, { ok: true, seq: saved.seq });
          return;
        }
      }

      // POST /api/transcribe
      if (method === 'POST' && pathname === '/api/transcribe') {
        const openaiKey = options.openaiApiKey ?? process.env.OPENAI_API_KEY;
        const audioBuf = await readRawBody(req, LARGE_BODY_MAX_BYTES);
        if (!openaiKey || audioBuf.byteLength === 0) {
          sendJson(res, 200, { transcript: null, provider: 'none' });
          return;
        }
        try {
          const contentType = String(req.headers['content-type'] ?? 'audio/webm');
          const ext = contentType.includes('ogg') || contentType.includes('opus') ? 'ogg' : 'webm';
          const form = new FormData();
          form.append('model', 'whisper-1');
          form.append('file', new Blob([new Uint8Array(audioBuf)], { type: contentType }), `memo.${ext}`);
          const resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${openaiKey}` },
            body: form,
          });
          if (!resp.ok) {
            sendJson(res, 200, { transcript: null, provider: 'none' });
            return;
          }
          const data = (await resp.json()) as { text?: string };
          sendJson(res, 200, {
            transcript: typeof data.text === 'string' ? data.text.trim() : null,
            provider: 'openai',
          });
        } catch {
          sendJson(res, 200, { transcript: null, provider: 'none' });
        }
        return;
      }

      if (await libraryRoutes.handle(req, res, url)) return;

      // Synced books live beside the shared files but are private to one account. This route
      // answers anyone who knows a name, so it never touches them.
      if (isLibraryBlobPath(pathname)) {
        sendJson(res, 404, { error: 'Blob not found' });
        return;
      }

      // PUT/GET /api/blobs/:key
      const blobMatch = pathname.match(/^\/api\/blobs\/([^/]+)$/);
      if (blobMatch) {
        const key = sanitizeBlobKey(blobMatch[1]);
        const r2Url = options.r2BucketUrl ?? process.env.R2_BUCKET_URL;

        if (method === 'PUT') {
          // Validate the key and authorize from headers BEFORE reading the body,
          // so claimed keys don't leak via 409s and oversized bodies from
          // unauthorized callers are never buffered.
          let decodedKey = key;
          try {
            decodedKey = decodeURIComponent(blobMatch[1]);
          } catch {
            decodedKey = key;
          }
          if (decodedKey !== key) {
            sendJson(res, 400, { error: 'Invalid blob key', code: 'INVALID_BLOB_KEY' });
            return;
          }
          const groupIdHeader = req.headers['x-marge-group-id'];
          const hintedGroupId =
            (Array.isArray(groupIdHeader) ? groupIdHeader[0] : groupIdHeader)?.trim() ||
            url.searchParams.get('groupId')?.trim() ||
            null;
          // Server-authoritative attribution: a key already referenced by a
          // Circle/revision belongs to that Circle regardless of client hints.
          const resolvedGroups = repo.findGroupsByBlobKey(key);
          const groupId = hintedGroupId ?? resolvedGroups[0] ?? null;
          // Authorize against the OWNING group when the key is already claimed,
          // never the caller-hinted group (else unrelated members learn the
          // key-conflict state for someone else's manuscript).
          const authzGroupId = resolvedGroups[0] ?? hintedGroupId;
          const ownerUser = userFromRequest(req);

          if (requireAuth) {
            if (authzGroupId) {
              const group = repo.getGroup(authzGroupId);
              if (!group) {
                sendJson(res, 404, { error: 'Group not found' });
                return;
              }
              if (!isMemberActor(group, requestActorId(req, authzGroupId))) {
                sendJson(res, 403, { error: 'Only Circle members can upload to this Circle', code: 'NOT_A_MEMBER' });
                return;
              }
            } else if (!ownerUser) {
              sendJson(res, 401, { error: 'Sign in to upload', code: 'AUTH_REQUIRED' });
              return;
            }
          }
          const editionOwnsKey = repo.listEditions().some((e) => e.blob_key === key);
          if (resolvedGroups.length > 0 || editionOwnsKey) {
            sendJson(res, 409, { error: 'This blob key is already in use', code: 'BLOB_KEY_IN_USE' });
            return;
          }

          const buf = await readRawBody(req, LARGE_BODY_MAX_BYTES);
          const contentTypeHeader = req.headers['content-type'];
          const contentType =
            (Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader) ||
            'application/octet-stream';

          // Per-Circle storage quotas: Free 50 MB, Pro/Author Pass 500 MB.
          if (groupId) {
            const entitlements = repo.resolveGroupEntitlements(groupId);
            if (!entitlements) {
              sendJson(res, 404, { error: 'Group not found' });
              return;
            }
            const quotaBytes =
              entitlements.effectiveTier === 'free'
                ? FREE_CIRCLE_STORAGE_BYTES
                : PRO_CIRCLE_STORAGE_BYTES;
            const usedBytes = repo.sumBlobBytesForGroup(groupId);
            if (usedBytes + buf.byteLength > quotaBytes) {
              sendJson(res, 413, {
                error: 'Circle storage quota reached',
                code: 'STORAGE_QUOTA_EXCEEDED',
                used_bytes: usedBytes,
                quota_bytes: quotaBytes,
              });
              return;
            }
          }
          if (!(await storageLimit.reserve(buf.byteLength))) {
            sendJson(res, 507, {
              error: 'There is no room for new files right now',
              code: 'STORAGE_FULL',
            });
            return;
          }

          if (r2Config) {
            const targetUrl = r2ObjectUrl(key);
            const r2Res = await fetch(targetUrl, {
              method: 'PUT',
              headers: signedR2Headers('PUT', targetUrl, buf, contentType),
              body: new Uint8Array(buf),
            });
            if (!r2Res.ok) {
              sendJson(res, 502, { error: 'Failed to store blob in R2' });
              return;
            }
          } else if (r2Url) {
            const targetUrl = `${r2Url.replace(/\/$/, '')}/${encodeURIComponent(key)}`;
            const r2Res = await fetch(targetUrl, {
              method: 'PUT',
              headers: { 'Content-Type': contentType },
              body: new Uint8Array(buf),
            });
            if (!r2Res.ok) {
              sendJson(res, 502, { error: 'Failed to store blob in R2' });
              return;
            }
          } else {
            writeFileSync(path.join(blobsDir, key), buf);
          }

          repo.recordBlobObject({
            key,
            group_id: groupId,
            owner_user_id: ownerUser?.id ?? null,
            bytes: buf.byteLength,
            content_type: contentType,
          });
          sendJson(res, 200, {
            ok: true,
            key,
            bytes: buf.byteLength,
            url: `/api/blobs/${key}`,
          });
          return;
        }
        if (method === 'GET') {
          // A paid edition blob is only readable through the entitlement gate,
          // even if someone knows the raw blob key from the listing.
          const paidEdition = repo
            .listEditions()
            .find((edition) => edition.price_kobo > 0 && edition.blob_key === key);
          if (paidEdition) {
            const user = userFromRequest(req);
            if (!user) {
              sendJson(res, 401, {
                error: 'Sign in to download this commentary track',
                code: 'AUTH_REQUIRED',
              });
              return;
            }
            if (!repo.getEditionEntitlement(user.id, paidEdition.id)) {
              sendJson(res, 403, {
                error: 'Unlock this commentary track before downloading it',
                code: 'EDITION_LOCKED',
                price_kobo: paidEdition.price_kobo,
              });
              return;
            }
          }
          // Manuscript blobs (live group key or any revision key) are member-only
          // in auth mode — knowing the key is never sufficient.
          if (requireAuth && !paidEdition) {
            const resolvedGroups = repo
              .findGroupsByBlobKey(key)
              .map((id) => repo.getGroup(id))
              .filter((g): g is NonNullable<typeof g> => g != null && g.mode === 'author_beta');
            if (resolvedGroups.length > 0) {
              const allowed = resolvedGroups.some((g) => {
                const actorId = requestActorId(req, g.id);
                if (!isMemberActor(g, actorId)) return false;
                if (isHostActor(g, sessionActorId(req))) return true;
                return g.access_until == null || g.access_until > Date.now();
              });
              if (!allowed) {
                sendJson(res, 404, { error: 'Not found' });
                return;
              }
            }
            // Any other Circle-claimed blob (e.g. voice memos attributed at PUT)
            // is likewise member-only in auth mode.
            const claimed = repo.getBlobObject(key);
            if (claimed?.group_id) {
              const claimedGroup = repo.getGroup(claimed.group_id);
              if (
                claimedGroup &&
                !isMemberActor(claimedGroup, requestActorId(req, claimedGroup.id))
              ) {
                sendJson(res, 404, { error: 'Not found' });
                return;
              }
            }
          }
          await serveBlob(key, res);
          return;
        }
      }

      // POST /api/paystack/initialize
      if (method === 'POST' && pathname === '/api/paystack/initialize') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          sku?: string;
          tier?: Exclude<PlanTier, 'free'>;
          groupId?: string;
          sponsorGroupId?: string;
          editionId?: string;
          email?: string;
          callbackUrl?: string;
        };

        const secretKey = options.paystackSecretKey ?? process.env.PAYSTACK_SECRET_KEY;

        // Production must never silently grant paid plans without a real Paystack key.
        if (!secretKey && isProduction()) {
          sendJson(res, 503, {
            error: 'Billing is not configured',
            code: 'BILLING_UNAVAILABLE',
          });
          return;
        }

        // Legacy tier-shaped requests keep upgrading the Circle directly.
        if (!body.sku && (body.tier === 'book_club_pro' || body.tier === 'author_pass')) {
          if (!body.groupId || !body.email) {
            sendJson(res, 400, { error: 'Missing tier, groupId, or email' });
            return;
          }

          const group = repo.getGroup(body.groupId);
          if (!group) {
            sendJson(res, 404, { error: 'Group not found' });
            return;
          }

          const amountKobo = PAYSTACK_PRICING_KOBO[body.tier];

          if (!secretKey) {
            if (isProduction()) {
              sendJson(res, 503, {
                error: 'Billing is not configured',
                code: 'BILLING_UNAVAILABLE',
              });
              return;
            }
            const devRef = `dev_ref_${crypto.randomUUID()}`;
            applyPaidPlan(body.groupId, body.tier, devRef);
            sendJson(res, 200, {
              authorization_url: null,
              reference: devRef,
              devUpgraded: true,
              plan_tier: body.tier,
              sku: body.tier === 'author_pass' ? 'author_pass' : 'book_club_pro_monthly',
              amount_kobo: amountKobo,
            });
            return;
          }

          const payload: Record<string, unknown> = {
            email: body.email,
            amount: amountKobo,
            currency: 'NGN',
            channels: PAYSTACK_CHANNELS,
            metadata: { groupId: body.groupId, tier: body.tier },
          };
          if (body.callbackUrl) {
            payload.callback_url = body.callbackUrl;
          }
          if (body.tier === 'book_club_pro' && process.env.PAYSTACK_BOOK_CLUB_PLAN_CODE) {
            payload.plan = process.env.PAYSTACK_BOOK_CLUB_PLAN_CODE;
          }

          const psRes = await fetch('https://api.paystack.co/transaction/initialize', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${secretKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          });
          const psJson = (await psRes.json()) as {
            status?: boolean;
            message?: string;
            data?: { authorization_url?: string; reference?: string };
          };
          if (!psRes.ok || !psJson.status || !psJson.data?.reference) {
            sendJson(res, 502, { error: psJson.message ?? 'Paystack initialization failed' });
            return;
          }

          repo.updateGroupPlan(body.groupId, group.plan_tier, psJson.data.reference);
          sendJson(res, 200, {
            authorization_url: psJson.data.authorization_url ?? null,
            reference: psJson.data.reference,
            devUpgraded: false,
            plan_tier: group.plan_tier,
            sku: body.tier === 'author_pass' ? 'author_pass' : 'book_club_pro_monthly',
            amount_kobo: amountKobo,
          });
          return;
        }

        // SKU-shaped requests (new billing surface).
        if (!isBillingSku(body.sku)) {
          sendJson(res, 400, {
            error: 'Missing or unknown sku',
            code: 'INVALID_SKU',
            allowed_skus: [
              'book_club_pro_monthly',
              'book_club_pro_yearly',
              'author_pass',
              'edition_purchase',
            ],
          });
          return;
        }
        const sku = body.sku;
        const email = normalizeEmail(body.email);
        if (!email) {
          sendJson(res, 400, { error: 'Enter a valid email address' });
          return;
        }

        const targetGroupId = (body.groupId ?? body.sponsorGroupId ?? '').trim() || null;
        const group = targetGroupId ? repo.getGroup(targetGroupId) : null;
        if (targetGroupId && !group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        if (sku === 'author_pass' && !group) {
          sendJson(res, 400, { error: 'Author Pass requires a Circle' });
          return;
        }

        let edition: PublishedEditionRecord | null = null;
        let amountKobo: number;
        if (sku === 'edition_purchase') {
          if (!body.editionId) {
            sendJson(res, 400, { error: 'Missing editionId' });
            return;
          }
          edition = repo.getEdition(body.editionId);
          if (!edition) {
            sendJson(res, 404, { error: 'Edition not found' });
            return;
          }
          amountKobo = edition.price_kobo;
          if (amountKobo < EDITION_PRICE_MIN_KOBO || amountKobo > EDITION_PRICE_MAX_KOBO) {
            sendJson(res, 400, {
              error: 'This edition does not have a purchasable price',
              code: 'EDITION_NOT_PURCHASABLE',
            });
            return;
          }
        } else {
          amountKobo = BILLING_SKU_PRICING_KOBO[sku];
        }

        const sessionUser = userFromRequest(req);
        const buyer = sessionUser ?? repo.getUserByEmail(email);

        if (sku === 'edition_purchase' && !buyer) {
          sendJson(res, 401, {
            error: 'Sign in to unlock this commentary track',
            code: 'AUTH_REQUIRED',
          });
          return;
        }
        if (sku !== 'author_pass' && sku !== 'edition_purchase' && !group && !buyer) {
          sendJson(res, 400, {
            error: 'Include a Circle or sign in to renew Book Club Pro',
            code: 'NO_BILLING_TARGET',
          });
          return;
        }

        const metadata = {
          sku,
          groupId: group?.id ?? null,
          sponsorGroupId: body.sponsorGroupId ?? null,
          editionId: edition?.id ?? null,
          userId: buyer?.id ?? null,
          email,
        };

        // Dev mode fulfils immediately, but never in production.
        if (!secretKey) {
          if (isProduction()) {
            sendJson(res, 503, {
              error: 'Billing is not configured',
              code: 'BILLING_UNAVAILABLE',
            });
            return;
          }
          const devRef = `dev_ref_${crypto.randomUUID()}`;
          repo.createPayment({
            reference: devRef,
            user_id: buyer?.id ?? null,
            group_id: group?.id ?? null,
            edition_id: edition?.id ?? null,
            sku,
            amount_kobo: amountKobo,
            status: 'pending',
          });
          settlePayment(devRef, {});
          sendJson(res, 200, {
            authorization_url: null,
            reference: devRef,
            devUpgraded: true,
            plan_tier: skuPlanTier(sku),
            sku,
            amount_kobo: amountKobo,
          });
          return;
        }

        const reference = `marge_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
        const payload: Record<string, unknown> = {
          email,
          amount: amountKobo,
          currency: 'NGN',
          channels: PAYSTACK_CHANNELS,
          reference,
          metadata,
        };
        if (body.callbackUrl) {
          try {
            const callback = new URL(
              body.callbackUrl,
              `http://${req.headers.host ?? 'localhost'}`
            );
            callback.searchParams.set('paystack_ref', reference);
            payload.callback_url = callback.toString();
          } catch {
            // A malformed callback URL is simply omitted.
          }
        }
        if (sku === 'book_club_pro_monthly' && process.env.PAYSTACK_BOOK_CLUB_PLAN_CODE) {
          payload.plan = process.env.PAYSTACK_BOOK_CLUB_PLAN_CODE;
        }
        if (sku === 'book_club_pro_yearly' && process.env.PAYSTACK_BOOK_CLUB_YEARLY_PLAN_CODE) {
          payload.plan = process.env.PAYSTACK_BOOK_CLUB_YEARLY_PLAN_CODE;
        }
        if (sku === 'edition_purchase' && edition?.creator_subaccount) {
          // The subaccount carries percentage_charge 85 (creator), leaving 15% to Marge.
          payload.subaccount = edition.creator_subaccount;
        }

        const psRes = await fetch('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        const psJson = (await psRes.json()) as {
          status?: boolean;
          message?: string;
          data?: { authorization_url?: string; reference?: string };
        };
        if (!psRes.ok || !psJson.status || !psJson.data?.reference) {
          sendJson(res, 502, { error: psJson.message ?? 'Paystack initialization failed' });
          return;
        }

        repo.createPayment({
          reference: psJson.data.reference,
          user_id: buyer?.id ?? null,
          group_id: group?.id ?? null,
          edition_id: edition?.id ?? null,
          sku,
          amount_kobo: amountKobo,
          status: 'pending',
        });
        sendJson(res, 200, {
          authorization_url: psJson.data.authorization_url ?? null,
          reference: psJson.data.reference,
          devUpgraded: false,
          plan_tier: skuPlanTier(sku),
          sku,
          amount_kobo: amountKobo,
        });
        return;
      }

      // GET /api/paystack/verify/:reference
      const verifyMatch = pathname.match(/^\/api\/paystack\/verify\/([^/]+)$/);
      if (method === 'GET' && verifyMatch) {
        const reference = decodeURIComponent(verifyMatch[1]);
        const secretKey = options.paystackSecretKey ?? process.env.PAYSTACK_SECRET_KEY;

        if (!secretKey) {
          const payment = repo.getPayment(reference);
          if (payment) {
            const group = payment.group_id ? repo.getGroup(payment.group_id) : null;
            sendJson(res, 200, {
              verified: payment.status === 'success',
              status: payment.status,
              groupId: payment.group_id,
              plan_tier: group?.plan_tier ?? skuPlanTier(payment.sku as BillingSku),
              sku: payment.sku,
              edition_id: payment.edition_id,
              already_processed: payment.status === 'success',
            });
            return;
          }
          const group = repo.getGroupByPaystackReference(reference);
          if (!group) {
            sendJson(res, 404, { error: 'Reference not found' });
            return;
          }
          sendJson(res, 200, {
            verified: true,
            status: 'success',
            groupId: group.id,
            plan_tier: group.plan_tier,
          });
          return;
        }

        const psRes = await fetch(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
          {
            headers: { Authorization: `Bearer ${secretKey}` },
          }
        );
        const psJson = (await psRes.json()) as {
          status?: boolean;
          data?: {
            status?: string;
            amount?: number;
            reference?: string;
            metadata?: {
              sku?: string;
              groupId?: string;
              sponsorGroupId?: string;
              editionId?: string;
              userId?: string;
              tier?: PlanTier;
            };
          };
        };
        if (!psRes.ok || !psJson.status || !psJson.data) {
          sendJson(res, 502, { error: 'Paystack verification failed' });
          return;
        }

        const data = psJson.data;
        const existing = repo.getPayment(data.reference ?? reference);
        const metadata = data.metadata ?? {};
        const sku: BillingSku | null =
          existing && isBillingSku(existing.sku)
            ? existing.sku
            : isBillingSku(metadata.sku)
              ? metadata.sku
              : legacyTierSku(metadata.tier);
        let settled: ReturnType<typeof settlePayment> = null;
        if (data.status === 'success' && sku) {
          settled = settlePayment(data.reference ?? reference, {
            user_id: existing?.user_id ?? metadata.userId ?? null,
            group_id: existing?.group_id ?? metadata.groupId ?? metadata.sponsorGroupId ?? null,
            edition_id: existing?.edition_id ?? metadata.editionId ?? null,
            sku,
            amount_kobo: data.amount ?? existing?.amount_kobo ?? 0,
          }, legacyTierSku(metadata.tier) && !isBillingSku(metadata.sku) ? (metadata.tier as Exclude<PlanTier, 'free'>) : null);
        }

        const groupId = settled?.payment.group_id ?? existing?.group_id ?? metadata.groupId ?? null;
        const updatedGroup = groupId ? repo.getGroup(groupId) : null;
        sendJson(res, 200, {
          verified: data.status === 'success',
          status: data.status ?? 'unknown',
          groupId,
          plan_tier: updatedGroup?.plan_tier ?? (sku ? skuPlanTier(sku) : 'free'),
          sku: sku ?? null,
          edition_id: settled?.payment.edition_id ?? existing?.edition_id ?? metadata.editionId ?? null,
          already_processed: Boolean(settled?.alreadyPaid || (settled === null && existing?.status === 'success')),
        });
        return;
      }

      // POST /api/paystack/webhook
      if (method === 'POST' && pathname === '/api/paystack/webhook') {
        const rawBody = await readRawBody(req);
        const secretKey = options.paystackSecretKey ?? process.env.PAYSTACK_SECRET_KEY ?? '';
        const signatureHeader = req.headers['x-paystack-signature'];
        const sig = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;

        if (!secretKey || !sig) {
          sendJson(res, 401, { error: 'Missing Paystack signature or secret key' });
          return;
        }

        const expected = crypto
          .createHmac('sha512', secretKey)
          .update(rawBody)
          .digest('hex');

        const sigBuf = Buffer.from(sig, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          sendJson(res, 401, { error: 'Invalid Paystack signature' });
          return;
        }

        const event = JSON.parse(rawBody.toString('utf8') || '{}') as {
          event?: string;
          data?: {
            reference?: string;
            amount?: number;
            metadata?: {
              sku?: string;
              groupId?: string;
              sponsorGroupId?: string;
              editionId?: string;
              userId?: string;
              tier?: PlanTier;
            };
          };
        };

        if (event.event === 'charge.success' || event.event === 'subscription.create') {
          const data = event.data ?? {};
          const reference = data.reference;
          const metadata = data.metadata ?? {};
          const existing = reference ? repo.getPayment(reference) : null;
          const sku = existing?.sku
            ?? (isBillingSku(metadata.sku) ? metadata.sku : legacyTierSku(metadata.tier));
          const legacyTier =
            legacyTierSku(metadata.tier) && !isBillingSku(metadata.sku)
              ? (metadata.tier as Exclude<PlanTier, 'free'>)
              : null;
          if (reference && sku) {
            settlePayment(
              reference,
              {
                user_id: existing?.user_id ?? metadata.userId ?? null,
                group_id: existing?.group_id ?? metadata.groupId ?? metadata.sponsorGroupId ?? null,
                edition_id: existing?.edition_id ?? metadata.editionId ?? null,
                sku,
                amount_kobo: data.amount ?? existing?.amount_kobo ?? 0,
              },
              legacyTier
            );
          } else if (reference && metadata.groupId && legacyTier) {
            // Last-resort legacy path for older webhook payloads without a SKU.
            settlePayment(
              reference,
              {
                group_id: metadata.groupId,
                sku: legacyTier === 'author_pass' ? 'author_pass' : 'book_club_pro_monthly',
                amount_kobo: data.amount ?? 0,
              },
              legacyTier
            );
          }
        }

        sendJson(res, 200, { received: true });
        return;
      }

      // POST /api/billing/promo/redeem
      if (method === 'POST' && pathname === '/api/billing/promo/redeem') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          code?: unknown;
          groupId?: unknown;
        };
        if (typeof body.code !== 'string' || !body.code.trim()) {
          sendJson(res, 400, { error: 'Enter a promo code' });
          return;
        }
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, { error: 'Sign in to redeem a promo code', code: 'AUTH_REQUIRED' });
          return;
        }

        const redeemed = repo.redeemPromoCode(body.code.trim());
        if (!redeemed.ok) {
          if (redeemed.reason === 'not_found') {
            sendJson(res, 404, { error: 'That promo code was not found', code: 'PROMO_NOT_FOUND' });
          } else if (redeemed.reason === 'expired') {
            sendJson(res, 410, { error: 'That promo code has expired', code: 'PROMO_EXPIRED' });
          } else {
            sendJson(res, 409, {
              error: 'That promo code has been fully redeemed',
              code: 'PROMO_EXHAUSTED',
            });
          }
          return;
        }

        const days = redeemed.promo.duration_days;
        const updated = extendUserPro(user.id, days);
        if (redeemed.promo.sku === 'author_pass' && typeof body.groupId === 'string') {
          extendAuthorPass(body.groupId, days);
        }
        sendJson(res, 200, {
          ok: true,
          code: redeemed.promo.code,
          sku: redeemed.promo.sku,
          duration_days: days,
          uses: redeemed.promo.uses,
          max_uses: redeemed.promo.max_uses,
          pro_expires_at: updated?.pro_expires_at ?? null,
        });
        return;
      }

      // GET /api/billing/summary
      if (method === 'GET' && pathname === '/api/billing/summary') {
        const user = userFromRequest(req);
        if (!user) {
          sendJson(res, 401, { error: 'Sign in to view billing', code: 'AUTH_REQUIRED' });
          return;
        }
        const now = Date.now();
        const proActive = user.pro_expires_at != null && user.pro_expires_at > now;
        const hostedCircles = repo.countGroupsHostedBy(user.id, now);
        const receipts = repo.listPaymentsForUser(user.id, 50);
        const entitlements = entitlementsFor(user, now);
        sendJson(res, 200, {
          tier: entitlements.tier,
          plan: entitlements.tier,
          pro_expires_at: user.pro_expires_at,
          pro_active: proActive,
          hosted_circle_count: hostedCircles,
          hosted_circles: hostedCircles,
          entitlements,
          receipts,
          payments: receipts,
        });
        return;
      }

      // Static SPA delivery for single-process deployments. Every path is
      // resolved strictly inside staticDir, so an encoded ../ can never escape it.
      if (staticDir && (method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/')) {
        let decodedPath: string;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          sendJson(res, 400, { error: 'Malformed path' });
          return;
        }
        const root = path.resolve(staticDir);
        const hasExtension = Boolean(path.extname(decodedPath));
        const wantsHtml = decodedPath === '/' || decodedPath.endsWith('/') || !hasExtension;
        const indexPath = path.join(root, 'index.html');

        if (wantsHtml && existsSync(indexPath)) {
          const preview = buildLinkPreview(url.searchParams);
          let html = readFileSync(indexPath, 'utf8');
          if (preview) {
            html = injectLinkPreview(html, preview, linkPreviewImageUrl(preview, req));
          }
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.end(method === 'HEAD' ? undefined : html);
          return;
        }

        const candidate = path.resolve(root, `.${decodedPath}`);
        const insideRoot = candidate === root || candidate.startsWith(`${root}${path.sep}`);
        if (insideRoot && existsSync(candidate) && statSync(candidate).isFile()) {
          const body = readFileSync(candidate);
          const headers: Record<string, string> = {
            'Content-Type': staticContentType(candidate),
            'Accept-Ranges': 'bytes',
            'Cache-Control': decodedPath.startsWith('/assets/')
              ? 'public, max-age=31536000, immutable'
              : 'public, max-age=300',
          };
          // Safari will not play <video> from a server that ignores byte ranges.
          const range = parseByteRange(req.headers.range, body.byteLength);
          if (range === 'unsatisfiable') {
            res.writeHead(416, { ...headers, 'Content-Range': `bytes */${body.byteLength}` });
            res.end();
            return;
          }
          if (range) {
            const chunk = body.subarray(range.start, range.end + 1);
            res.writeHead(206, {
              ...headers,
              'Content-Range': `bytes ${range.start}-${range.end}/${body.byteLength}`,
              'Content-Length': String(chunk.byteLength),
            });
            res.end(method === 'HEAD' ? undefined : chunk);
            return;
          }
          res.writeHead(200, { ...headers, 'Content-Length': String(body.byteLength) });
          res.end(method === 'HEAD' ? undefined : body);
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('[marge-server] request failed', method, pathname, err);
      const statusCode = err instanceof HttpError ? err.statusCode : 500;
      sendJson(res, statusCode, {
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  });

  const wss = new WebSocketServer({
    noServer: true,
    // Browsers cannot set headers on a WebSocket, so a guest's capability token
    // rides in Sec-WebSocket-Protocol (`cap.<token>`) instead of the URL, which
    // proxies log. The server always answers with the plain `marge.v1` protocol.
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  // Mobile carriers often place readers behind CGNATs that drop idle TCP flows
  // without a FIN. A protocol-level ping every 25s keeps the session (and the
  // reading room) alive; sockets that miss a pong are terminated.
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 25_000;
  const wsLiveness = new WeakMap<WebSocket, { isAlive: boolean }>();
  let wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (wsHeartbeatMs > 0) {
    wsHeartbeatTimer = setInterval(() => {
      for (const ws of wss.clients) {
        const liveness = wsLiveness.get(ws);
        if (!liveness) continue;
        if (!liveness.isAlive) {
          ws.terminate();
          continue;
        }
        liveness.isAlive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }
    }, wsHeartbeatMs);
    // A heartbeat must never keep a draining process alive on its own.
    wsHeartbeatTimer.unref?.();
  }

  /** One explanatory frame, then close with 4401 so clients back off instead of hammering. */
  function rejectSocket(ws: WebSocket, groupId: string, code: 'AUTH_REQUIRED' | 'NOT_A_MEMBER'): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ERROR', code, groupId, payload: {}, timestamp: Date.now() }));
    }
    ws.close(WS_CLOSE_UNAUTHORIZED, code === 'AUTH_REQUIRED' ? 'sign in required' : 'not a member');
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const groupId = url.searchParams.get('groupId') ?? 'local-circle';
    // A signed-in session always wins over the client-supplied query param, so a
    // reader cannot claim to be the Circle host by editing the WebSocket URL.
    const sessionUser = userFromRequest(req);

    if (requireAuth) {
      // Production: the socket's identity comes only from a session or this Circle's
      // guest capability, and only members (or the host) may join the room. Without
      // this a stranger who knew a Circle id could take a seat, read live notes and
      // speak as any user id.
      const capabilityToken = capabilityFromProtocols(req.headers['sec-websocket-protocol']);
      const actorId =
        sessionUser?.id ??
        (capabilityToken ? repo.verifyCapability(groupId, capabilityToken) : null);
      const group = repo.getGroup(groupId);
      // Archived and banned keep their own explanatory frames in the connection handler.
      const passThrough =
        group != null &&
        actorId != null &&
        (group.archived_at != null || repo.isBannedFromGroup(groupId, actorId));
      if (!passThrough && (!group || !isMemberActor(group, actorId))) {
        wss.handleUpgrade(req, socket, head, (ws) => {
          rejectSocket(ws, groupId, actorId ? 'NOT_A_MEMBER' : 'AUTH_REQUIRED');
        });
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, groupId, actorId as string, Boolean(sessionUser));
      });
      return;
    }

    const userId = sessionUser?.id ?? url.searchParams.get('userId') ?? 'anonymous';
    const isAuthenticated = Boolean(sessionUser);

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, groupId, userId, isAuthenticated);
    });
  });

  wss.on(
    'connection',
    (
      ws: WebSocket,
      _req: http.IncomingMessage,
      groupId: string,
      userId: string,
      isAuthenticated: boolean
    ) => {
      // Archived Circles and banned readers get one explanatory frame, then the door.
      const connectionGroup = repo.getGroup(groupId);
      if (connectionGroup?.archived_at != null) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'ERROR',
              code: 'CIRCLE_ARCHIVED',
              groupId,
              userId,
              payload: { archived_at: connectionGroup.archived_at },
              timestamp: Date.now(),
            })
          );
        }
        ws.close(4100, 'circle archived');
        return;
      }
      if (repo.isBannedFromGroup(groupId, userId)) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'ERROR',
              code: 'BANNED_FROM_CIRCLE',
              groupId,
              userId,
              payload: {},
              timestamp: Date.now(),
            })
          );
        }
        ws.close(4403, 'banned from circle');
        return;
      }

      let room = rooms.get(groupId);
      if (!room) {
        room = new Set();
        rooms.set(groupId, room);
      }
      const client = { ws, userId };
      room.add(client);

      // A pong proves the carrier path survived; a missing one gets the socket
      // terminated by the heartbeat interval.
      const liveness = { isAlive: true };
      wsLiveness.set(ws, liveness);
      ws.on('pong', () => {
        liveness.isAlive = true;
      });

      if (repo.getGroup(groupId) && !repo.isBannedFromGroup(groupId, userId)) {
        // A socket may announce presence, but it must not take a seat past the Circle's cap.
        const entitlements = repo.resolveGroupEntitlements(groupId);
        const members = repo.listMembers(groupId);
        const alreadyMember = members.some((m) => m.user_id === userId);
        // In production a seat is only taken through PUT /members/me (invite token,
        // caps, beta gates). The socket just refreshes an existing member's last-seen.
        if (requireAuth ? alreadyMember : !entitlements || alreadyMember || members.length < entitlements.maxMembers) {
          repo.upsertMember(groupId, userId);
        }
      }
      broadcastToGroup(groupId, null, {
        type: 'PRESENCE',
        groupId,
        userId,
        payload: { online: onlineUserIds(groupId) },
        timestamp: Date.now(),
      });

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString()) as {
            type?: string;
            payload?: unknown;
          };
          const isLiveStageFrame =
            msg.type === 'LASER_HIGHLIGHT' ||
            msg.type === 'WEBRTC_SIGNAL' ||
            msg.type === 'STAGE_CONTROL';
          if (isLiveStageFrame) {
            const entitlements = repo.resolveGroupEntitlements(groupId);
            if (entitlements && !entitlements.liveStageAllowed) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'ERROR', code: 'UPGRADE_REQUIRED' }));
              }
              return;
            }
          }
          if (msg.type === 'STAGE_CONTROL') {
            const control = normalizeStageControl(msg.payload);
            if (!control) return;
            // Page sync and mute-all belong to the Circle host. Hand raises are
            // open to every member. Non-host attempts are dropped, not echoed.
            if (control.action !== 'RAISE_HAND') {
              const stageGroup = repo.getGroup(groupId);
              const senderIsHost =
                stageGroup != null &&
                userId === stageGroup.host_user_id &&
                (!requireAuth || isAuthenticated);
              if (!senderIsHost) return;
            }
            broadcastToGroup(groupId, ws, {
              type: 'STAGE_CONTROL',
              groupId,
              userId,
              payload: control,
              timestamp: Date.now(),
            });
            notifyLiveStageStarted(groupId, userId);
            return;
          }
          if (
            msg.type === 'ANNOTATION_UPSERT' ||
            msg.type === 'PROGRESS_UPDATE' ||
            msg.type === 'HOST_FOCUS' ||
            isLiveStageFrame
          ) {
            broadcastToGroup(groupId, ws, {
              type: msg.type,
              groupId,
              userId,
              payload: msg.payload,
              timestamp: Date.now(),
            });
          }
          if (isLiveStageFrame) {
            notifyLiveStageStarted(groupId, userId);
          }
        } catch {
          // Ignore malformed WS frames
        }
      });

      ws.on('close', () => {
        const before = onlineUserIds(groupId);
        room?.delete(client);
        if (room && room.size === 0) {
          rooms.delete(groupId);
          return;
        }
        const after = onlineUserIds(groupId);
        const changed =
          before.length !== after.length || before.some((id, i) => id !== after[i]);
        if (changed) {
          broadcastToGroup(groupId, null, {
            type: 'PRESENCE',
            groupId,
            userId,
            payload: { online: after },
            timestamp: Date.now(),
          });
        }
      });
    }
  );

  return {
    server,
    wss,
    repo,
    async start(port = options.port ?? Number(process.env.PORT ?? 8787)): Promise<number> {
      await new Promise<void>((resolve) => {
        server.listen(port, () => resolve());
      });
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async close(): Promise<void> {
      if (wsHeartbeatTimer) {
        clearInterval(wsHeartbeatTimer);
        wsHeartbeatTimer = null;
      }
      // Stop accepting new HTTP connections first, then let idle keep-alives go
      // so a rolling deploy does not wait on parked clients.
      const httpClosed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      // Close WebSockets cleanly (1001 = going away), but never let a stuck peer
      // hold the process past the graceful window.
      const wsForceTimer = setTimeout(() => {
        for (const client of wss.clients) client.terminate();
      }, 1_000);
      wsForceTimer.unref?.();
      for (const client of wss.clients) {
        try {
          client.close(1001, 'server shutting down');
        } catch {
          client.terminate();
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      clearTimeout(wsForceTimer);
      await httpClosed;
      repo.close();
    },
  };
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const instance = createMargeServer({ requireAuth: true });
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[marge-server] ${signal} received, closing gracefully`);

    // Cloudflare Containers sends SIGTERM on rollout. Close the listener + WS
    // clients + SQLite, but never exceed the platform's patience.
    const forceExit = setTimeout(() => {
      console.error('[marge-server] graceful shutdown timed out after 10s');
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    void instance
      .close()
      .then(() => {
        clearTimeout(forceExit);
        console.log('[marge-server] shutdown complete');
        process.exit(0);
      })
      .catch((err: unknown) => {
        clearTimeout(forceExit);
        console.error('[marge-server] shutdown failed', err);
        process.exit(1);
      });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  instance.start().then((port) => {
    console.log(`[marge-server] listening on http://localhost:${port}`);
  });
}
