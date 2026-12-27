import type { Annotation } from '../core/types';

export type GroupMode = 'byo_epub' | 'author_beta';
export type PlanTier = 'free' | 'book_club_pro' | 'author_pass';

export interface GroupEntitlements {
  effectiveTier: 'free' | 'book_club_pro' | 'author_pass';
  maxMembers: 3 | 50;
  /** Null means unlimited. */
  maxVoiceMemos: 5 | null;
  liveStageAllowed: boolean;
  editorialAllowed: boolean;
  isExpired: boolean;
}

export interface BlockedJoinRequest {
  id: string;
  user_id: string;
  display_name: string | null;
  attempted_at: number;
}

export interface GroupMeta {
  id: string;
  title: string;
  mode: GroupMode;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  plan_tier: PlanTier;
  plan_expires_at: number | null;
  author_epub_key: string | null;
  /** URL-safe invite token embedded in the share link; rotating it invalidates old links. */
  invite_token?: string | null;
  /** Epoch ms when the host archived the Circle. */
  archived_at?: number | null;
  /** Epoch ms when the host set the book down: no new readers, and everyone in it reads on. */
  set_down_at?: number | null;
  /** Whether the server knows this reader as one of the Circle's own. */
  has_seat?: boolean;
  /** Live manuscript revision for author_beta Circles; null for legacy/byo_epub. */
  current_revision?: {
    id: number;
    revision_number: number;
    cts_hash: string;
    label: string | null;
    created_at: number;
  } | null;
  /** Epoch ms when non-host manuscript access closes; null = open-ended. */
  access_until?: number | null;
  /** True when the Circle is listed in Discover as an Open Book Club. */
  is_public?: boolean;
  category?: string | null;
  description?: string | null;
  created_at: number;
  entitlements: GroupEntitlements | null;
  blocked_join_requests: BlockedJoinRequest[];
}

export interface CreateGroupRequest {
  id?: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  author_epub_key?: string | null;
  host_public_jwk?: string | null;
  /** List this Circle in Discover as an Open Book Club. */
  is_public?: boolean;
  category?: string | null;
  description?: string | null;
  /** The host's own Circles to set down as this one starts. */
  set_down?: string[];
}

export interface SyncedAnnotationWire extends Omit<Annotation, 'waveform_peaks'> {
  waveform_peaks?: number[] | Uint8Array;
  /** Present when the author deleted it; the content is left out. */
  deleted_at?: number;
  /** Monotonic server sequence number for delta sync. */
  seq?: number;
  /** Encrypted envelope when E2EE is active. */
  e2ee?: { v: 1; iv: string; ct: string };
  /**
   * The rest of a multi-block passage, sealed on its own. An older app that re-encrypts the
   * note leaves it out, and the server can then carry it over without reading it.
   */
  e2ee_continuation?: { v: 1; iv: string; ct: string };
}

export interface ProgressSnapshot {
  /** Positional "Reader N" label from the server. */
  reader_label: string;
  high_water_block: number;
  total_blocks: number;
  /** Whole-book progress derived from high_water_block / total_blocks. */
  percent: number;
  updated_at: number;
  user_id?: string;
  display_name?: string | null;
  color?: string | null;
}

export interface HostFocusPayload {
  chapterIndex: number;
  blockIndex: number;
  exact?: string;
}

export interface LaserHighlightPayload {
  anchor: import('../core/types').SyncedAnnotationAnchor;
  authorName?: string;
}

export interface WebRtcSignalPayload {
  targetUserId?: string;
  signalType: 'join' | 'offer' | 'answer' | 'ice';
  data: unknown;
}

/** Host controls and hand raises sent over the Circle socket. */
export type StageControlPayload =
  | { action: 'SYNC_PAGE'; chapterIndex: number; blockIndex: number; hostName: string }
  | { action: 'MUTE_ALL'; hostName: string }
  | { action: 'RAISE_HAND'; raised: boolean; userName: string };

/** One ICE server entry as returned by GET /api/webrtc/ice-servers. */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** The connectivity fallback when the relay configuration cannot be fetched. */
export const DEFAULT_ICE_SERVERS: IceServerConfig[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

/**
 * ICE servers for Live Voice: Google STUN plus any TURN relay the server
 * advertises. Never throws; an offline server keeps the STUN default.
 */
export async function getIceServers(): Promise<IceServerConfig[]> {
  try {
    const res = await fetchJson<{ iceServers?: IceServerConfig[] }>('/api/webrtc/ice-servers');
    if (Array.isArray(res.iceServers) && res.iceServers.length > 0) {
      return res.iceServers;
    }
  } catch {
    // Offline or misconfigured relay: fall back to STUN below.
  }
  return DEFAULT_ICE_SERVERS;
}

/** Sent to the whole room on connect and disconnect. */
export interface PresencePayload {
  online: string[];
}

export interface WsMessage<T = unknown> {
  type:
    | 'ANNOTATION_UPSERT'
    | 'PROGRESS_UPDATE'
    | 'HOST_FOCUS'
    | 'PRESENCE'
    | 'LASER_HIGHLIGHT'
    | 'WEBRTC_SIGNAL'
    | 'STAGE_CONTROL'
    | 'JOIN_BLOCKED'
    | 'MEMBER_REMOVED'
    | 'LOUNGE_MESSAGE'
    | 'ERROR';
  groupId: string;
  userId: string;
  payload: T;
  timestamp: number;
  /** Present on server ERROR frames (for example UPGRADE_REQUIRED). */
  code?: string;
}

/** Stable per-device reader id. Previously lived in sessionStorage (one id per tab). */
const USER_ID_KEY = 'marge:user-id';
const PROFILE_KEY = 'marge:profile';
const DOC_GROUP_KEY_PREFIX = 'marge:doc-group:';

const OWN_IDS_KEY = 'marge:own-user-ids';

const PROFILE_NAME_MAX = 40;

/** Accessible (>= 4.5:1 on white) colours offered for a reader's margin notes. */
export const PROFILE_COLORS: string[] = [
  '#b45309', // amber
  '#047857', // emerald
  '#0369a1', // sky
  '#7c3aed', // violet
  '#be123c', // rose
  '#0f766e', // teal
  '#a21caf', // fuchsia
  '#4d7c0f', // lime
];

export interface ReaderProfile {
  display_name: string;
  color: string;
}

/** Display names and colours for every member of a circle, keyed by user id. */
export type Roster = Record<string, { display_name: string; color: string }>;

/** A signed-in Marge account. Mirrors the server's UserRecord. */
export interface AuthUser {
  id: string;
  email: string;
  google_sub: string | null;
  display_name: string | null;
  color: string | null;
  pro_expires_at: number | null;
  created_at: number;
}

export type AuthTier = 'guest' | 'free' | 'book_club_pro';

export interface Entitlements {
  tier: AuthTier;
  pro_expires_at: number | null;
  max_hosted_circles: number;
  max_circle_members: number;
  max_voice_memos_per_circle: number;
}

export interface MeResponse {
  user: AuthUser | null;
  entitlements: Entitlements;
}

/** What a signed-out reader can do. Kept in step with the server's guest limits. */
export const GUEST_ENTITLEMENTS: Entitlements = {
  tier: 'guest',
  pro_expires_at: null,
  max_hosted_circles: 0,
  max_circle_members: 3,
  max_voice_memos_per_circle: 0,
};

const AUTH_CACHE_KEY = 'marge:auth-session';
const AUTH_CHECKED_KEY = 'marge:auth-checked';

/**
 * Every reader id this device has used, the signed-in account's among them: a circle files a
 * signed-in reader's notes under their account, and they are still the reader's own.
 */
export function getOwnUserIds(): string[] {
  const account = getCachedMe()?.user?.id;
  const stored = storedOwnIds();
  return account && !stored.includes(account) ? [...stored, account] : stored;
}

function storedOwnIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(OWN_IDS_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function getClientUserId(): string {
  try {
    let id = window.localStorage.getItem(USER_ID_KEY);
    if (!id) {
      // Migrate the id from the older per-tab sessionStorage slot on first run.
      id =
        window.sessionStorage.getItem(USER_ID_KEY) ??
        `reader-${globalThis.crypto.randomUUID().slice(0, 8)}`;
      window.localStorage.setItem(USER_ID_KEY, id);
    }
    const own = getOwnUserIds();
    if (!own.includes(id)) {
      window.localStorage.setItem(OWN_IDS_KEY, JSON.stringify([...own, id]));
    }
    return id;
  } catch {
    return 'reader-you';
  }
}

/** Deterministic colour for a user id, so a reader gets the same colour on every device. */
export function defaultProfileColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return PROFILE_COLORS[Math.abs(hash) % PROFILE_COLORS.length];
}

/** Read the local reader profile; null when absent, unparseable, or without a usable name. */
export function getProfile(): ReaderProfile | null {
  try {
    const raw = window.localStorage.getItem(PROFILE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const name = typeof record.display_name === 'string' ? record.display_name.trim() : '';
    if (!name) return null;
    const color =
      typeof record.color === 'string' && /^#[0-9a-f]{6}$/i.test(record.color)
        ? record.color
        : PROFILE_COLORS[0];
    return { display_name: name.slice(0, PROFILE_NAME_MAX), color };
  } catch {
    return null;
  }
}

export function setProfile(profile: ReaderProfile): void {
  const name = profile.display_name.trim().slice(0, PROFILE_NAME_MAX);
  try {
    window.localStorage.setItem(
      PROFILE_KEY,
      JSON.stringify({ display_name: name, color: profile.color })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function getSavedGroupForDoc(ctsHash: string): string | null {
  try {
    return window.localStorage.getItem(`${DOC_GROUP_KEY_PREFIX}${ctsHash}`);
  } catch {
    return null;
  }
}

export function setSavedGroupForDoc(ctsHash: string, groupId: string): void {
  try {
    window.localStorage.setItem(`${DOC_GROUP_KEY_PREFIX}${ctsHash}`, groupId);
  } catch {
    // Ignore storage quota errors
  }
}

/** Every circle a book on this device is shared with. */
export function savedGroupIds(): string[] {
  const ids = new Set<string>();
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      const id = key?.startsWith(DOC_GROUP_KEY_PREFIX) ? window.localStorage.getItem(key) : null;
      if (id && id !== 'local-circle') ids.add(id);
    }
  } catch {
    // Storage unavailable: no circles are known here.
  }
  return [...ids];
}

/** Forgets the circle a removed book belonged to. Nothing is sent to the group server. */
export function clearSavedGroupForDoc(ctsHash: string): void {
  try {
    window.localStorage.removeItem(`${DOC_GROUP_KEY_PREFIX}${ctsHash}`);
  } catch {
    // Ignore storage errors
  }
}

export class ApiError extends Error {
  status: number;
  code?: string;
  body: unknown;

  constructor(message: string, status: number, code?: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * True only when the server refused the request for lack of sign-in
 * (401). 403 (e.g. not a member) and 404 are not sign-in-fixable.
 */
export function isAuthRequiredError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

const CAPABILITY_KEY_PREFIX = 'marge:capability:';

const SEAT_KEY_PREFIX = 'marge:circle-seat:';

/** The id a Circle knows this reader by, as it answered when they took their seat. */
function rememberSeat(groupId: string, seatId: string): void {
  try {
    window.localStorage.setItem(`${SEAT_KEY_PREFIX}${groupId}`, seatId);
  } catch {
    // Asked for again on the next visit.
  }
}

/**
 * The id a Circle files this reader's notes under: their account when signed in, or the seat this
 * device was given. A note signed for any other id reaches friends as if it had been tampered with.
 */
export function circleAuthorId(groupId: string, userId: string): string {
  const account = getCachedMe()?.user?.id;
  if (account) return account;
  try {
    return window.localStorage.getItem(`${SEAT_KEY_PREFIX}${groupId}`) ?? userId;
  } catch {
    return userId;
  }
}

/** Per-Circle guest capability issued by putMember; lets signed-out readers act as members. */
export function storeCapability(groupId: string, token: string): void {
  try {
    window.localStorage.setItem(`${CAPABILITY_KEY_PREFIX}${groupId}`, token);
  } catch {
    // Storage unavailable; session-authenticated flows still work.
  }
}

export function getCapability(groupId: string): string | null {
  try {
    return window.localStorage.getItem(`${CAPABILITY_KEY_PREFIX}${groupId}`);
  } catch {
    return null;
  }
}

export function capabilityHeadersFor(url: string, base?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (base instanceof Headers) {
    base.forEach((value, key) => {
      headers[key] = value;
    });
  } else if (Array.isArray(base)) {
    for (const [key, value] of base) headers[key] = value;
  } else if (base) {
    Object.assign(headers, base);
  }
  const hasCapability = Object.keys(headers).some((k) => k.toLowerCase() === 'x-marge-capability');
  // Bare /api/groups/<id> (getGroup) must match too, not only sub-paths.
  const match = url.match(/^\/api\/groups\/([^/]+)(?:\/|$)/);
  if (match && !hasCapability) {
    const token = getCapability(decodeURIComponent(match[1]));
    if (token) headers['x-marge-capability'] = token;
  }
  return headers;
}

/** Fired once a visit when the server has used up its hours. The detail says when it is back. */
export const SERVER_RESTING = 'marge:server-resting';
const RESTING_RETRY_MS = 5 * 60_000;
let restingSeenAt: number | null = null;

function noteServerResting(message: string): void {
  const first = restingSeenAt === null;
  restingSeenAt = Date.now();
  if (first && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<string>(SERVER_RESTING, { detail: message }));
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = capabilityHeadersFor(url, init?.headers);
  const res = await fetch(url, {
    ...init,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!res.ok) {
    if (data.code === 'SERVER_RESTING' && data.error) noteServerResting(data.error);
    throw new ApiError(
      data.error || `Request failed (${res.status})`,
      res.status,
      data.code,
      data
    );
  }
  return data;
}

/** The last server answer, so a signed-in reader keeps their plan while offline. */
export function getCachedMe(): MeResponse | null {
  try {
    const raw = window.localStorage.getItem(AUTH_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Partial<MeResponse>;
    const entitlements = record.entitlements;
    if (
      !entitlements ||
      typeof entitlements !== 'object' ||
      (entitlements.tier !== 'guest' &&
        entitlements.tier !== 'free' &&
        entitlements.tier !== 'book_club_pro')
    ) {
      return null;
    }
    const user = record.user ?? null;
    return { user, entitlements: entitlements as Entitlements };
  } catch {
    return null;
  }
}

function cacheMe(me: MeResponse): void {
  try {
    // Kept after signing out, when the notes are still on this device.
    const stored = storedOwnIds();
    if (me.user?.id && !stored.includes(me.user.id)) {
      window.localStorage.setItem(OWN_IDS_KEY, JSON.stringify([...stored, me.user.id]));
    }
    window.localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify(me));
  } catch {
    // Ignore storage quota errors
  }
}

function isCheckDue(key: string): boolean {
  try {
    const age = Date.now() - Number(window.localStorage.getItem(key));
    return !(age >= 0 && age < 12 * 3_600_000);
  } catch {
    return true;
  }
}

/**
 * Reading needs no server, so the account is only checked now and then, a guest's too. Signing in,
 * paying, and signing out each ask at once.
 */
export function isAccountCheckDue(): boolean {
  return !getCachedMe() || isCheckDue(AUTH_CHECKED_KEY);
}

export function clearCachedMe(): void {
  try {
    window.localStorage.removeItem(AUTH_CACHE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/** Mirrors the server's tier rules when a fresh /me answer is unavailable. */
export function entitlementsForUser(user: AuthUser | null): Entitlements {
  if (!user) return { ...GUEST_ENTITLEMENTS };
  const pro = user.pro_expires_at != null && user.pro_expires_at > Date.now();
  if (pro) {
    return {
      tier: 'book_club_pro',
      pro_expires_at: user.pro_expires_at,
      max_hosted_circles: 50,
      max_circle_members: 50,
      max_voice_memos_per_circle: 1000,
    };
  }
  return {
    tier: 'free',
    pro_expires_at: user.pro_expires_at,
    max_hosted_circles: 1,
    max_circle_members: 3,
    max_voice_memos_per_circle: 5,
  };
}

/** Refreshes the account and caches it. Throws when the server cannot be reached. */
export async function getMe(): Promise<MeResponse> {
  const me = await fetchJson<MeResponse>('/api/auth/me', { credentials: 'include' });
  cacheMe(me);
  try {
    window.localStorage.setItem(AUTH_CHECKED_KEY, String(Date.now()));
  } catch {
    // Checked again next time.
  }
  return me;
}

export async function requestEmailOtp(
  email: string
): Promise<{ ok: boolean; devCode?: string }> {
  return fetchJson<{ ok: boolean; devCode?: string }>('/api/auth/otp/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email }),
  });
}

export interface EmailOtpVerifyInput {
  email: string;
  code: string;
  guestUserId?: string;
  displayName?: string;
  color?: string;
}

export interface AuthSessionResponse {
  user: AuthUser;
  token: string;
}

/** Makes sure the local cache has the fresh user and entitlements after a sign-in. */
async function refreshAuthCache(user: AuthUser): Promise<void> {
  try {
    await getMe();
  } catch {
    cacheMe({ user, entitlements: entitlementsForUser(user) });
  }
}

export async function verifyEmailOtp(
  input: EmailOtpVerifyInput
): Promise<AuthSessionResponse> {
  const session = await fetchJson<AuthSessionResponse>('/api/auth/otp/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      email: input.email,
      code: input.code,
      guestUserId: input.guestUserId,
      displayName: input.displayName,
      color: input.color,
    }),
  });
  await refreshAuthCache(session.user);
  return session;
}

export async function signInWithGoogle(
  idToken: string,
  guestUserId?: string
): Promise<AuthSessionResponse> {
  const session = await fetchJson<AuthSessionResponse>('/api/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ idToken, guestUserId }),
  });
  await refreshAuthCache(session.user);
  return session;
}

/** Clears the server session when reachable, and always forgets it locally. */
export async function logout(): Promise<void> {
  try {
    await fetchJson('/api/auth/logout', { method: 'POST', credentials: 'include' });
  } catch {
    // Signing out offline still forgets the cached account below.
  } finally {
    clearCachedMe();
  }
}

export async function createGroup(input: CreateGroupRequest): Promise<GroupMeta> {
  return fetchJson<GroupMeta>('/api/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function getGroup(groupId: string): Promise<GroupMeta> {
  return fetchJson<GroupMeta>(`/api/groups/${encodeURIComponent(groupId)}`);
}

export type BillingSku =
  | 'book_club_pro_monthly'
  | 'book_club_pro_yearly'
  | 'author_pass'
  | 'edition_purchase';

export interface PaystackInitializeResult {
  authorization_url: string | null;
  reference: string;
  devUpgraded: boolean;
  plan_tier: PlanTier;
  sku?: BillingSku;
  amount_kobo?: number;
}

export interface PaystackInitializeInput {
  sku?: BillingSku;
  /** Legacy Circle-level upgrade path. */
  tier?: Exclude<PlanTier, 'free'>;
  groupId?: string | null;
  /** A member paying for another Circle's host. */
  sponsorGroupId?: string | null;
  editionId?: string | null;
  email: string;
  callbackUrl?: string;
}

/** Starts a plan, sponsorship or edition purchase. Dev mode fulfils immediately. */
export async function initializePaystack(
  input: PaystackInitializeInput
): Promise<PaystackInitializeResult> {
  return fetchJson<PaystackInitializeResult>('/api/paystack/initialize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(input),
  });
}

export interface PaystackVerifyResult {
  verified: boolean;
  status: string;
  groupId?: string | null;
  plan_tier?: PlanTier;
  sku?: BillingSku | null;
  edition_id?: string | null;
  already_processed?: boolean;
}

export async function verifyPaystackReference(
  reference: string
): Promise<PaystackVerifyResult> {
  return fetchJson<PaystackVerifyResult>(
    `/api/paystack/verify/${encodeURIComponent(reference)}`,
    { credentials: 'include' }
  );
}

export interface PaymentReceipt {
  reference: string;
  user_id: string | null;
  group_id: string | null;
  edition_id: string | null;
  sku: string;
  amount_kobo: number;
  currency: string;
  status: string;
  created_at: number;
  paid_at: number | null;
}

export interface BillingSummary {
  tier: AuthTier;
  plan: AuthTier;
  pro_expires_at: number | null;
  pro_active: boolean;
  hosted_circle_count: number;
  hosted_circles: number;
  entitlements: Entitlements;
  receipts: PaymentReceipt[];
  payments: PaymentReceipt[];
}

export async function getBillingSummary(): Promise<BillingSummary> {
  return fetchJson<BillingSummary>('/api/billing/summary', { credentials: 'include' });
}

export interface PromoRedeemResponse {
  ok: boolean;
  code: string;
  sku: string;
  duration_days: number;
  uses: number;
  max_uses: number;
  pro_expires_at: number | null;
}

export async function redeemPromoCode(
  code: string,
  groupId?: string | null
): Promise<PromoRedeemResponse> {
  return fetchJson<PromoRedeemResponse>('/api/billing/promo/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ code, ...(groupId ? { groupId } : {}) }),
  });
}

export interface AppNotification {
  id: string;
  user_id: string;
  kind: string;
  title: string;
  body: string;
  url: string;
  group_id: string | null;
  read_at: number | null;
  created_at: number;
}

export interface NotificationListResponse {
  notifications: AppNotification[];
  unread_count: number;
}

export interface NotificationPrefs {
  user_id: string;
  replies: boolean;
  circle_activity: boolean;
  live_stage: boolean;
  host_alerts: boolean;
}

export async function getNotifications(): Promise<NotificationListResponse> {
  return fetchJson<NotificationListResponse>('/api/notifications', {
    credentials: 'include',
  });
}

export async function markNotificationsRead(
  input: { id?: string; all?: boolean } = {}
): Promise<{ ok: boolean; marked: number; unread_count: number }> {
  return fetchJson<{ ok: boolean; marked: number; unread_count: number }>(
    '/api/notifications/read',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    }
  );
}

export async function getNotificationPrefs(): Promise<NotificationPrefs> {
  return fetchJson<NotificationPrefs>('/api/notifications/prefs', {
    credentials: 'include',
  });
}

export async function updateNotificationPrefs(
  patch: Partial<Omit<NotificationPrefs, 'user_id'>>
): Promise<NotificationPrefs> {
  return fetchJson<NotificationPrefs>('/api/notifications/prefs', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(patch),
  });
}

/** Kinds of content a reader can report from the safety menu. */
export type ReportTargetKind = 'user' | 'annotation' | 'message' | 'group' | 'edition';

export interface SubmitReportInput {
  target_kind: ReportTargetKind;
  target_id: string;
  group_id?: string | null;
  reason: string;
  details?: string;
}

const BLOCKED_USERS_KEY = 'marge:blocked-user-ids';
/** Fired on `window` whenever the cached block list changes. */
export const BLOCKED_USERS_CHANGED = 'marge:blocked-users-changed';
/** Fired on `window` after a successful unblock resets the durable sync cursors to zero. */
export const SYNC_CURSORS_RESET = 'marge:sync-cursors-reset';

function readBlockedCache(): string[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(BLOCKED_USERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch {
    return [];
  }
}

function writeBlockedCache(ids: string[]): string[] {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(BLOCKED_USERS_KEY, JSON.stringify(unique));
      window.dispatchEvent(new Event(BLOCKED_USERS_CHANGED));
    }
  } catch {
    // Ignore storage failures; the in-memory callers still hide content.
  }
  return unique;
}

/** Synchronous view of the local block list, for filtering notes without a round trip. */
export function getCachedBlockedUserIds(): string[] {
  return readBlockedCache();
}

let blockCheck: Promise<string[]> | null = null;

/**
 * The block list, asked for now and then. Blocking someone here changes the cache at once; the
 * server is only needed to learn of a block made on another device. A guest has none there.
 */
export function refreshBlockedUsers(): Promise<string[]> {
  const user = getCachedMe()?.user;
  const key = `${BLOCKED_USERS_KEY}:checked:${user?.id}`;
  if (!user || !isCheckDue(key)) return Promise.resolve(readBlockedCache());
  blockCheck ??= getBlockedUsers()
    .then((ids) => {
      window.localStorage.setItem(key, String(Date.now()));
      return ids;
    })
    .finally(() => {
      blockCheck = null;
    });
  return blockCheck;
}

/** Refreshes the cache from the server. Throws only for real transport/server errors. */
export async function getBlockedUsers(): Promise<string[]> {
  const res = await fetchJson<{ blocked_user_ids?: unknown }>('/api/safety/blocks', {
    credentials: 'include',
  });
  const ids = Array.isArray(res.blocked_user_ids)
    ? res.blocked_user_ids.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    : [];
  return writeBlockedCache(ids);
}

export async function blockUser(userId: string): Promise<string[]> {
  const res = await fetchJson<{ blocked_user_ids?: unknown }>('/api/safety/blocks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ user_id: userId }),
  });
  const ids = Array.isArray(res.blocked_user_ids)
    ? res.blocked_user_ids.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    : [...readBlockedCache(), userId];
  return writeBlockedCache(ids);
}

export async function unblockUser(userId: string): Promise<string[]> {
  const res = await fetchJson<{ blocked_user_ids?: unknown }>(
    `/api/safety/blocks/${encodeURIComponent(userId)}`,
    { method: 'DELETE', credentials: 'include' }
  );
  const ids = Array.isArray(res.blocked_user_ids)
    ? res.blocked_user_ids.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    : readBlockedCache().filter((id) => id !== userId);
  return writeBlockedCache(ids);
}

export async function submitReport(
  input: SubmitReportInput
): Promise<{ id: string; status: string }> {
  return fetchJson<{ id: string; status: string }>('/api/safety/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(input),
  });
}

export async function getPushVapidKey(): Promise<{ publicKey: string | null }> {
  return fetchJson<{ publicKey: string | null }>('/api/push/vapid-key');
}

export async function savePushSubscription(input: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}): Promise<unknown> {
  return fetchJson<unknown>('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(input),
  });
}

export async function deletePushSubscription(
  endpoint: string
): Promise<{ ok: boolean; removed: boolean }> {
  return fetchJson<{ ok: boolean; removed: boolean }>('/api/push/subscribe', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ endpoint }),
  });
}

/** Clears the host's demand-pull banner after they have seen the blocked join requests. */
export async function dismissJoinAttempts(
  groupId: string,
  userId?: string
): Promise<{ ok: boolean; dismissed: number }> {
  return fetchJson<{ ok: boolean; dismissed: number }>(
    `/api/groups/${encodeURIComponent(groupId)}/join-attempts/dismiss`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(userId ? { user_id: userId } : {}),
    }
  );
}

export async function listGroupAnnotations(groupId: string): Promise<SyncedAnnotationWire[]> {
  const res = await fetchJson<{ annotations: SyncedAnnotationWire[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/annotations`
  );
  return res.annotations;
}

export async function listGroupAnnotationsDelta(
  groupId: string,
  sinceSeq: number
): Promise<{ annotations: SyncedAnnotationWire[]; latest_seq: number }> {
  const res = await fetchJson<{ annotations: SyncedAnnotationWire[]; latest_seq?: number }>(
    `/api/groups/${encodeURIComponent(groupId)}/annotations?since_seq=${encodeURIComponent(String(sinceSeq))}`
  );
  return {
    annotations: res.annotations,
    latest_seq: typeof res.latest_seq === 'number' ? res.latest_seq : sinceSeq,
  };
}

/** Changes whenever a note is saved in the Circle. Asking does not wake the server. */
export async function fetchCircleNews(groupId: string): Promise<string> {
  const res = await fetchJson<{ marker?: unknown }>(
    `/api/groups/${encodeURIComponent(groupId)}/news`
  );
  if (typeof res.marker !== 'string') throw new Error('No news marker');
  return res.marker;
}

export async function pushGroupAnnotation(
  groupId: string,
  annotation: SyncedAnnotationWire
): Promise<{ ok: boolean; id: string; seq?: number }> {
  return fetchJson<{ ok: boolean; id: string; seq?: number }>(
    `/api/groups/${encodeURIComponent(groupId)}/annotations`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(annotation),
    }
  );
}

export async function uploadBlob(
  key: string,
  data: ArrayBuffer | Uint8Array,
  contentType = 'application/octet-stream',
  groupId?: string
): Promise<{ ok: boolean; key: string; url: string }> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const headers: Record<string, string> = { 'Content-Type': contentType };
  if (groupId) {
    headers['x-marge-group-id'] = groupId;
    const token = getCapability(groupId);
    if (token) headers['x-marge-capability'] = token;
  }
  return fetchJson<{ ok: boolean; key: string; url: string }>(
    `/api/blobs/${encodeURIComponent(key)}`,
    {
      method: 'PUT',
      headers,
      credentials: 'include',
      body: copy.buffer,
    }
  );
}

export async function downloadBlob(urlOrKey: string, groupId?: string): Promise<ArrayBuffer> {
  const url = urlOrKey.startsWith('/api/')
    ? urlOrKey
    : `/api/blobs/${encodeURIComponent(urlOrKey)}`;
  const headers: Record<string, string> = {};
  if (groupId) {
    const token = getCapability(groupId);
    if (token) headers['x-marge-capability'] = token;
  }
  const res =
    Object.keys(headers).length > 0
      ? await fetch(url, { headers, credentials: 'include' })
      : await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch blob (${res.status})`);
  }
  return res.arrayBuffer();
}

export async function transcribeAudio(
  data: ArrayBuffer | Uint8Array,
  contentType = 'audio/webm'
): Promise<{ transcript: string | null; provider: 'openai' | 'none' }> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return fetchJson<{ transcript: string | null; provider: 'openai' | 'none' }>('/api/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: copy.buffer,
  });
}

export interface GroupRevision {
  id: number;
  group_id: string;
  revision_number: number;
  cts_hash: string;
  shingle_signature: number[];
  author_epub_key: string;
  label: string | null;
  created_at: number;
}

export async function listGroupRevisions(groupId: string): Promise<GroupRevision[]> {
  const res = await fetchJson<{ revisions: GroupRevision[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/revisions`
  );
  return res.revisions;
}

export async function createGroupRevision(
  groupId: string,
  input: { cts_hash: string; shingle_signature: number[]; author_epub_key: string; label?: string },
  signature?: string | null
): Promise<GroupRevision> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  return fetchJson<GroupRevision>(`/api/groups/${encodeURIComponent(groupId)}/revisions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
}

export interface RevisionMigrationItem {
  annotation_id: string;
  status: 'unchanged' | 'edited' | 'orphaned';
  resolved_block_index: number | null;
  resolved_start_offset?: number | null;
  resolved_end_offset?: number | null;
  score?: number | null;
}

export interface RevisionMigrationSummaryWire {
  total: number;
  unchanged: number;
  edited: number;
  orphaned: number;
  resolved_or_removed?: number;
}

/** Persists the Draft-N migration classification computed on the host device. */
export async function saveRevisionMigration(
  groupId: string,
  revisionId: number,
  input: { summary: RevisionMigrationSummaryWire; items: RevisionMigrationItem[] },
  signature?: string | null
): Promise<{ saved_items: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  return fetchJson<{ saved_items: number }>(
    `/api/groups/${encodeURIComponent(groupId)}/revisions/${revisionId}/migration`,
    { method: 'POST', headers, body: JSON.stringify(input) }
  );
}

export async function getRevisionMigration(
  groupId: string,
  revisionId: number
): Promise<{
  id: number;
  summary: RevisionMigrationSummaryWire;
  created_at: number;
} | null> {
  const res = await fetchJson<{
    migration: { id: number; summary: RevisionMigrationSummaryWire; created_at: number } | null;
  }>(
    `/api/groups/${encodeURIComponent(groupId)}/revisions/${revisionId}/migration`,
    { credentials: 'include' }
  );
  return res.migration;
}

export interface TelemetryAggBlock {
  group_id: string;
  block_index: number;
  total_dwell_ms: number;
  total_rereads: number;
  sample_count: number;
}

export interface TelemetryV2Entry {
  block_index: number;
  chapter_index: number;
  word_count: number;
  dwell_ms: number;
  reread_count: number;
}

export async function pushGroupTelemetry(
  groupId: string,
  entries: Array<{ block_index: number; dwell_ms: number; reread_count: number }>,
  v2?: { cts_hash: string; batch_id: string; session_id: string; install_id: string; entries: TelemetryV2Entry[] }
): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/telemetry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(
      v2
        ? {
            cts_hash: v2.cts_hash,
            batch_id: v2.batch_id,
            session_id: v2.session_id,
            install_id: v2.install_id,
            entries: v2.entries,
          }
        : { entries }
    ),
  });
}

/** Purges this reader's server-side v2 telemetry rows (opt-out). */
export async function deleteMyTelemetry(groupId: string): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/telemetry/me`, {
    method: 'DELETE',
    credentials: 'include',
  });
}

export async function saveRevisionBlocks(
  groupId: string,
  ctsHash: string,
  blocks: Array<{ block_index: number; chapter_index: number; word_count: number; block_hash?: string | null }>,
  signature?: string | null
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/revision-blocks`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ cts_hash: ctsHash, blocks }),
  });
}

export interface BetaDossier {
  group_id: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  access_until: number | null;
  current_revision: { id: number; revision_number: number; label: string | null } | null;
  funnel: {
    joined: number;
    started: number;
    reached_25: number;
    reached_50: number;
    reached_75: number;
    reached_end: number;
  };
  chapters: Array<{
    chapter_index: number;
    readers: number;
    median_sec_per_100w: number | null;
    rereads_per_1k_words: number | null;
    suppressed: boolean;
  }>;
  blocks: Array<{
    block_index: number;
    chapter_index: number;
    word_count: number;
    readers: number;
    median_sec_per_100w: number | null;
    reread_share: number | null;
    suppressed: boolean;
    flag: 'lengthened' | 'quick' | 'reread' | null;
  }>;
  baseline_sec_per_100w: number | null;
  checkpoints: GroupCheckpoint[];
  triage: { total: number; by_status: Record<string, number> };
  migration: unknown;
  progress: Array<{ user_id: string; display_name: string | null; percent: number; updated_at: number }>;
  testimonials: Array<{ quote: string; form_id: string }>;
}

export async function getBetaDossier(groupId: string): Promise<BetaDossier> {
  return fetchJson<BetaDossier>(`/api/groups/${encodeURIComponent(groupId)}/dossier`, {
    credentials: 'include',
  });
}

export interface BetaFormQuestion {
  id: string;
  label: string;
  type: 'scale' | 'choice' | 'multi' | 'text';
  options?: string[];
  required?: boolean;
}

export interface BetaForm {
  id: string;
  group_id: string;
  kind: string;
  chapter_index: number | null;
  title: string | null;
  schema: { questions: BetaFormQuestion[] };
  created_at: number;
  response_count: number;
  responded?: boolean;
}

export const BETA_CHAPTER_FORM_QUESTIONS: BetaFormQuestion[] = [
  { id: 'never_lost', label: 'I never felt lost or confused', type: 'scale', required: true },
  { id: 'read_on', label: 'I wanted to read on immediately', type: 'scale', required: true },
  { id: 'chapter_job', label: 'This chapter did what it needed to do', type: 'scale', required: true },
  {
    id: 'friction',
    label: 'What slowed you down? (pick any)',
    type: 'multi',
    options: ['Pacing sag', 'Unclear motivation', 'Implausible moment', 'POV confusion', 'Repetition', 'Dialogue hard to tell apart', 'None'],
  },
  { id: 'carrying_question', label: 'What are you wondering now?', type: 'text' },
];

export const BETA_FINAL_FORM_QUESTIONS: BetaFormQuestion[] = [
  { id: 'genre_promise', label: 'The book delivered on its genre promise', type: 'scale', required: true },
  { id: 'ending', label: 'The ending satisfied me', type: 'scale', required: true },
  { id: 'weakest_chapters', label: 'Weakest chapters (and why)', type: 'text' },
  { id: 'must_not_cut', label: 'The one strength the author must not cut', type: 'text' },
  { id: 'unclear_want', label: 'A character whose want stayed unclear', type: 'text' },
  { id: 'who_for', label: 'Who is this for? Who should not pick it up?', type: 'text' },
  { id: 'recommend_intention', label: 'Would you finish/buy the published version or follow the author?', type: 'text' },
  {
    id: 'testimonial_permission',
    label: 'May the author quote you? (yes/no)',
    type: 'choice',
    options: ['yes', 'no'],
  },
  { id: 'testimonial_quote', label: 'If yes, the exact quote we may use', type: 'text' },
];

export async function createBetaForm(
  groupId: string,
  input: { kind: 'chapter' | 'final' | 'custom'; chapter_index?: number | null; title?: string | null; questions: BetaFormQuestion[] },
  signature?: string | null
): Promise<BetaForm> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  return fetchJson<BetaForm>(`/api/groups/${encodeURIComponent(groupId)}/forms`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(input),
  });
}

export async function listBetaForms(groupId: string): Promise<BetaForm[]> {
  const res = await fetchJson<{ forms: BetaForm[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/forms`,
    { credentials: 'include' }
  );
  return Array.isArray(res.forms) ? res.forms : [];
}

export async function respondBetaForm(
  groupId: string,
  formId: string,
  userId: string,
  answers: Record<string, unknown>
): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/forms/${encodeURIComponent(formId)}/respond`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ user_id: userId, answers }),
  });
}

export async function listBetaFormResponses(
  groupId: string,
  formId: string
): Promise<Array<{ user_id: string; answers: Record<string, unknown>; created_at: number }>> {
  const res = await fetchJson<{
    responses: Array<{ user_id: string; answers: Record<string, unknown>; created_at: number }>;
  }>(`/api/groups/${encodeURIComponent(groupId)}/forms/${encodeURIComponent(formId)}/responses`, {
    credentials: 'include',
  });
  return Array.isArray(res.responses) ? res.responses : [];
}

export interface TriageItem {
  annotation_id: string;
  author_id: string;
  doc_hash: string;
  migration_status: string | null;
  target_revision_id: number | null;
  resolved_block_index: number | null;
  triage_status: string | null;
  triage_note: string | null;
  triaged_by: string | null;
  triaged_at: number | null;
}

export async function listAnnotationTriage(groupId: string): Promise<TriageItem[]> {
  const res = await fetchJson<{ items: TriageItem[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/triage`,
    { credentials: 'include' }
  );
  return Array.isArray(res.items) ? res.items : [];
}

export async function patchAnnotationTriage(
  groupId: string,
  annotationId: string,
  patch: { status?: string | null; note?: string | null },
  signature?: string | null
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  await fetchJson(
    `/api/groups/${encodeURIComponent(groupId)}/annotations/${encodeURIComponent(annotationId)}/triage`,
    {
      method: 'PATCH',
      headers,
      credentials: 'include',
      body: JSON.stringify(patch),
    }
  );
}

export async function getGroupTelemetry(groupId: string): Promise<TelemetryAggBlock[]> {
  const res = await fetchJson<{ blocks: TelemetryAggBlock[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/telemetry`
  );
  return res.blocks;
}

export interface GroupCheckpoint {
  id: string;
  group_id: string;
  chapter_index: number;
  prompt_text: string;
  options: string[];
  created_at: number;
  tallies: Record<string, number>;
  total_responses: number;
}

export async function listGroupCheckpoints(groupId: string): Promise<GroupCheckpoint[]> {
  const res = await fetchJson<{ checkpoints: GroupCheckpoint[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/checkpoints`
  );
  return Array.isArray(res.checkpoints) ? res.checkpoints : [];
}

export async function createGroupCheckpoint(
  groupId: string,
  input: { chapter_index: number; prompt_text: string; options?: string[] },
  signature?: string | null
): Promise<GroupCheckpoint> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  return fetchJson<GroupCheckpoint>(`/api/groups/${encodeURIComponent(groupId)}/checkpoints`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
}

export async function respondGroupCheckpoint(
  groupId: string,
  checkpointId: string,
  input: { user_id: string; choice: string; note_text?: string }
): Promise<void> {
  await fetchJson(
    `/api/groups/${encodeURIComponent(groupId)}/checkpoints/${encodeURIComponent(checkpointId)}/respond`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }
  );
}

export interface CheckpointResponse {
  user_id: string;
  choice: string;
  note_text: string | null;
  created_at: number;
}

/** Host-only verbatim checkpoint responses (incl. free-text notes). */
export async function listCheckpointResponses(
  groupId: string,
  checkpointId: string
): Promise<CheckpointResponse[]> {
  const res = await fetchJson<{ responses: CheckpointResponse[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/checkpoints/${encodeURIComponent(checkpointId)}/responses`,
    { credentials: 'include' }
  );
  return Array.isArray(res.responses) ? res.responses : [];
}

/** A message in a Circle's spoiler-gated Chapter Lounge. */
export interface GroupMessage {
  id: string;
  group_id: string;
  chapter_index: number;
  author_id: string;
  author_name: string | null;
  author_color: string | null;
  body: string;
  created_at: number;
}

export interface GroupMessageListResponse {
  messages: GroupMessage[];
  /** Chapter index -> message count for chapters ahead of the requested ceiling. */
  locked_chapter_counts: Record<number, number>;
}

/**
 * Lounge messages for one chapter, or every message at or before `maxChapter`.
 * Bodies from chapters past the ceiling are never returned.
 */
export async function listGroupMessages(
  groupId: string,
  options: { chapter?: number; maxChapter?: number } = {}
): Promise<GroupMessageListResponse> {
  const params = new URLSearchParams();
  if (typeof options.chapter === 'number') params.set('chapter', String(options.chapter));
  if (typeof options.maxChapter === 'number') {
    params.set('max_chapter', String(options.maxChapter));
  }
  const query = params.toString();
  const res = await fetchJson<GroupMessageListResponse>(
    `/api/groups/${encodeURIComponent(groupId)}/messages${query ? `?${query}` : ''}`
  );
  return {
    messages: Array.isArray(res.messages) ? res.messages : [],
    locked_chapter_counts: res.locked_chapter_counts ?? {},
  };
}

export async function postGroupMessage(
  groupId: string,
  input: {
    chapter_index: number;
    body: string;
    author_id: string;
    author_name?: string | null;
    author_color?: string | null;
  }
): Promise<GroupMessage> {
  return fetchJson<GroupMessage>(`/api/groups/${encodeURIComponent(groupId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(input),
  });
}

export async function deleteGroupMessage(
  groupId: string,
  messageId: string
): Promise<{ ok: boolean; deleted: boolean }> {
  return fetchJson<{ ok: boolean; deleted: boolean }>(
    `/api/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}`,
    { method: 'DELETE', credentials: 'include' }
  );
}

/** A host-set reading goal, mirrored from the server's `group_milestones` table. */
export interface GroupMilestone {
  id: string;
  group_id: string;
  title: string;
  /** Zero-based index of the chapter the Circle should finish. */
  target_chapter_index: number;
  target_block_index: number | null;
  due_at: number;
  created_at: number;
}

export interface CreateGroupMilestoneInput {
  title: string;
  target_chapter_index: number;
  target_block_index?: number | null;
  due_at: number;
}

export async function listGroupMilestones(groupId: string): Promise<GroupMilestone[]> {
  const res = await fetchJson<{ milestones: GroupMilestone[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/milestones`
  );
  return Array.isArray(res.milestones) ? res.milestones : [];
}

export async function createGroupMilestone(
  groupId: string,
  input: CreateGroupMilestoneInput
): Promise<GroupMilestone> {
  return fetchJson<GroupMilestone>(
    `/api/groups/${encodeURIComponent(groupId)}/milestones`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    }
  );
}

export async function deleteGroupMilestone(
  groupId: string,
  milestoneId: string
): Promise<{ ok: boolean; deleted: boolean }> {
  return fetchJson<{ ok: boolean; deleted: boolean }>(
    `/api/groups/${encodeURIComponent(groupId)}/milestones/${encodeURIComponent(milestoneId)}`,
    { method: 'DELETE', credentials: 'include' }
  );
}

export interface VaultOpWire {
  vault_id: string;
  seq: number;
  op_id: string;
  hlc: string;
  ciphertext_json: string;
  created_at: number;
}

export async function pullVaultOps(
  vaultId: string,
  sinceSeq: number
): Promise<{ ops: VaultOpWire[]; latest_seq: number }> {
  return fetchJson<{ ops: VaultOpWire[]; latest_seq: number }>(
    `/api/vaults/${encodeURIComponent(vaultId)}/ops?since_seq=${encodeURIComponent(String(sinceSeq))}`
  );
}

export async function pushVaultOp(
  vaultId: string,
  input: { op_id: string; hlc: string; ciphertext_json: string }
): Promise<{ ok: boolean; seq: number }> {
  return fetchJson<{ ok: boolean; seq: number }>(
    `/api/vaults/${encodeURIComponent(vaultId)}/ops`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }
  );
}

export interface PublishedEdition {
  id: string;
  cts_hash: string;
  title: string;
  shingle_signature: number[];
  creator_name: string;
  edition_title: string;
  description: string | null;
  track_kind: 'commentary' | 'study_guide' | 'club_archive';
  blob_key: string;
  annotation_count: number;
  /** Zero means free to attach. Stored in kobo. */
  price_kobo: number;
  creator_subaccount: string | null;
  /** Discover category chosen by the creator, or null when unlisted. */
  category: string | null;
  /** True when the signed-in reader already owns a paid track (or it is free). */
  owned?: boolean;
  created_at: number;
}

export async function listPublishedEditions(): Promise<PublishedEdition[]> {
  const res = await fetchJson<{ editions: PublishedEdition[] }>('/api/editions', {
    credentials: 'include',
  });
  return res.editions;
}

/** One public Open Book Club card in Discover. */
export interface DiscoverClub {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  mode: GroupMode;
  cts_hash: string;
  host_name: string;
  /** Host account id, so a reader can block the host from a club card. */
  host_user_id?: string;
  member_count: number;
  max_members: number;
  invite_token: string | null;
  created_at: number;
}

export interface DiscoverEdition extends PublishedEdition {
  owned: boolean;
}

export interface DiscoverCatalog {
  clubs: DiscoverClub[];
  editions: DiscoverEdition[];
}

export type DiscoverKind = 'all' | 'clubs' | 'editions';

/** Public marketplace search across Open Book Clubs and published Living Editions. */
export async function discoverCatalog(
  params: { q?: string; category?: string; kind?: DiscoverKind } = {}
): Promise<DiscoverCatalog> {
  const search = new URLSearchParams();
  const query = params.q?.trim();
  if (query) search.set('q', query);
  if (params.category && params.category !== 'All') {
    search.set('category', params.category);
  }
  if (params.kind && params.kind !== 'all') search.set('kind', params.kind);
  const suffix = search.toString();
  const data = await fetchJson<Partial<DiscoverCatalog>>(
    `/api/discover${suffix ? `?${suffix}` : ''}`,
    { credentials: 'include' }
  );
  return {
    clubs: Array.isArray(data.clubs) ? data.clubs : [],
    editions: Array.isArray(data.editions) ? data.editions : [],
  };
}

export async function publishEdition(input: {
  cts_hash: string;
  title: string;
  shingle_signature: number[];
  creator_name: string;
  edition_title: string;
  description?: string;
  track_kind: 'commentary' | 'study_guide' | 'club_archive';
  blob_key: string;
  annotation_count: number;
  price_kobo?: number;
  creator_subaccount?: string | null;
  category?: string | null;
}): Promise<PublishedEdition> {
  return fetchJson<PublishedEdition>('/api/editions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

/** Downloads an edition with entitlement enforcement on the server. */
export async function downloadEditionBlob(editionId: string): Promise<ArrayBuffer> {
  const res = await fetch(
    `/api/editions/${encodeURIComponent(editionId)}/download`,
    { credentials: 'include' }
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    throw new ApiError(
      data.error || `Failed to download edition (${res.status})`,
      res.status,
      data.code,
      data
    );
  }
  return res.arrayBuffer();
}

export interface ProgressExtras {
  progress_pct?: number;
  chapter_index?: number;
  cts_hash?: string;
  display_name?: string;
  color?: string;
}

export async function pushProgress(
  groupId: string,
  userId: string,
  highWaterBlock: number,
  totalBlocks: number,
  extras: ProgressExtras = {}
): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: userId,
      high_water_block: highWaterBlock,
      total_blocks: totalBlocks,
      ...extras,
    }),
  });
}

export interface GroupSummaryMember {
  user_id: string;
  display_name: string | null;
  color: string | null;
  progress_pct: number | null;
}

export interface GroupSummary {
  member_count: number;
  /** Top 5 members only. */
  members: GroupSummaryMember[];
  online_user_ids: string[];
  new_annotation_count: number;
  entitlements?: GroupEntitlements | null;
  archived_at?: number | null;
  set_down_at?: number | null;
  blocked_join_requests?: BlockedJoinRequest[];
}

export interface GroupMember {
  user_id: string;
  display_name: string | null;
  color: string | null;
  joined_at: number;
  last_seen_at: number | null;
  progress_pct: number | null;
  high_water_block: number | null;
  total_blocks: number | null;
  online: boolean;
  role?: string;
  confidentiality_ack_at?: number | null;
}

export type BetaReaderRole = 'reader' | 'developmental' | 'sensitivity' | 'proof' | 'target';

const SUMMARY_CHUNK_SIZE = 50;

/**
 * Summaries for several circles at once. `since` maps groupId to the epoch ms the reader last
 * looked at the notes; a group without an entry counts every note as new. Never throws: an
 * offline or failing server yields {} so the library still renders.
 */
export async function fetchGroupSummaries(
  ids: string[],
  since: Record<string, number>
): Promise<Record<string, GroupSummary>> {
  const unique = [...new Set(ids)];
  const result: Record<string, GroupSummary> = {};
  for (let i = 0; i < unique.length; i += SUMMARY_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SUMMARY_CHUNK_SIZE);
    const params = new URLSearchParams({ ids: chunk.join(',') });
    const sincePairs = chunk
      .filter((id) => typeof since[id] === 'number')
      .map((id) => `${id}:${since[id]}`);
    if (sincePairs.length > 0) params.set('since', sincePairs.join(','));
    // The server drops these authors' notes from new_annotation_count (at most 20 ids).
    const own = getOwnUserIds().slice(-20);
    if (own.length > 0) params.set('exclude', own.join(','));
    try {
      const data = await fetchJson<Record<string, GroupSummary>>(
        `/api/groups/summary?${params.toString()}`
      );
      Object.assign(result, data);
    } catch {
      // Offline or server error: this chunk stays empty.
    }
  }
  return result;
}

export async function fetchGroupMembers(groupId: string): Promise<GroupMember[]> {
  return fetchJson<GroupMember[]>(`/api/groups/${encodeURIComponent(groupId)}/members`);
}

/** Announces this reader's name and colour to the circle. */
export async function putMember(
  groupId: string,
  userId: string,
  profile: ReaderProfile,
  inviteToken?: string | null,
  extras?: { role?: BetaReaderRole; confidentiality_ack_at?: number }
): Promise<void> {
  const res = await fetchJson<{ capability_token?: string; user_id?: string }>(
    `/api/groups/${encodeURIComponent(groupId)}/members/me`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        user_id: userId,
        display_name: profile.display_name,
        color: profile.color,
        device_id: getClientUserId(),
        ...(inviteToken ? { invite_token: inviteToken } : {}),
        ...(extras?.role ? { role: extras.role } : {}),
        ...(extras?.confidentiality_ack_at
          ? { confidentiality_ack_at: extras.confidentiality_ack_at }
          : {}),
      }),
    }
  );
  if (res?.capability_token) storeCapability(groupId, res.capability_token);
  if (res?.user_id) rememberSeat(groupId, res.user_id);
}

export async function setCircleSettings(
  groupId: string,
  patch: {
    access_until?: number | null;
    member_roles?: Array<{ user_id: string; role: BetaReaderRole }>;
  },
  signature?: string | null
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['x-marge-sig'] = signature;
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/settings`, {
    method: 'PATCH',
    headers,
    credentials: 'include',
    body: JSON.stringify(patch),
  });
}

export async function nudgeMember(groupId: string, userId: string): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/nudge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ user_id: userId }),
  });
}

export async function listRetestItems(groupId: string): Promise<TriageItem[]> {
  const res = await fetchJson<{ items: TriageItem[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/retest`,
    { credentials: 'include' }
  );
  return Array.isArray(res.items) ? res.items : [];
}

export async function submitRetestVerdict(
  groupId: string,
  annotationId: string,
  userId: string,
  verdict: 'fixed' | 'still_broken'
): Promise<void> {
  await fetchJson(
    `/api/groups/${encodeURIComponent(groupId)}/annotations/${encodeURIComponent(annotationId)}/retest`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ user_id: userId, verdict }),
    }
  );
}

/** Self-leave (own user id) or host kick of another member. */
export async function removeGroupMember(
  groupId: string,
  userId: string,
  options: { ban?: boolean } = {}
): Promise<{ ok: boolean; removed: boolean; banned: boolean }> {
  const query = options.ban ? '?ban=1' : '';
  return fetchJson<{ ok: boolean; removed: boolean; banned: boolean }>(
    `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}${query}`,
    { method: 'DELETE', credentials: 'include' }
  );
}

export interface RotateInviteResponse {
  ok: boolean;
  invite_token: string | null;
  invite_rotated_at: number | null;
}

/** Host-only: replaces the invite token, invalidating every previously shared link. */
export async function rotateGroupInvite(groupId: string): Promise<RotateInviteResponse> {
  return fetchJson<RotateInviteResponse>(
    `/api/groups/${encodeURIComponent(groupId)}/invite/rotate`,
    { method: 'POST', credentials: 'include' }
  );
}

/** Host-only: soft-deletes the Circle, freeing a Free-plan hosting slot. */
export async function archiveGroup(
  groupId: string
): Promise<{ ok: boolean; archived_at: number | null }> {
  return fetchJson<{ ok: boolean; archived_at: number | null }>(
    `/api/groups/${encodeURIComponent(groupId)}`,
    { method: 'DELETE', credentials: 'include' }
  );
}

/** Host-only: sets the book down, which frees a Free-plan slot, or picks it back up. */
export async function setGroupDown(
  groupId: string,
  down: boolean
): Promise<{ ok: boolean; set_down_at: number | null }> {
  return fetchJson(`/api/groups/${encodeURIComponent(groupId)}/set-down`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ down }),
  });
}

/** Asks friends from one Circle into another this reader hosts. Answers with who was told. */
export async function askIntoNextBook(
  fromGroupId: string,
  groupId: string,
  userIds: string[]
): Promise<string[]> {
  const { told } = await fetchJson<{ told: string[] }>(
    `/api/groups/${encodeURIComponent(fromGroupId)}/next`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ group_id: groupId, user_ids: userIds }),
    }
  );
  return told;
}

const NOTES_SEEN_PREFIX = 'marge:notes-seen:';

/** When the reader last had this circle's notes open, or null if never. */
export function getLastViewedNotesAt(groupId: string): number | null {
  try {
    const raw = window.localStorage.getItem(`${NOTES_SEEN_PREFIX}${groupId}`);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function setLastViewedNotesAt(groupId: string, ms: number): void {
  try {
    window.localStorage.setItem(`${NOTES_SEEN_PREFIX}${groupId}`, String(ms));
  } catch {
    // Ignore storage quota errors
  }
}

/** Display names and colours from the member list. Members without a name are left out. */
export function rosterFromMembers(members: GroupMember[]): Roster {
  const roster: Roster = {};
  for (const member of members) {
    const name = member.display_name?.trim();
    if (!name) continue;
    roster[member.user_id] = {
      display_name: name,
      color:
        member.color && /^#[0-9a-fA-F]{6}$/.test(member.color)
          ? member.color
          : defaultProfileColor(member.user_id),
    };
  }
  return roster;
}

export async function getGroupProgress(groupId: string): Promise<ProgressSnapshot[]> {
  const res = await fetchJson<{ snapshots: ProgressSnapshot[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/progress`
  );
  return res.snapshots;
}

export type SocketStatus = 'offline' | 'connecting' | 'connected';

/** Must match the server's WS_PROTOCOL; it answers only this subprotocol. */
const WS_PROTOCOL = 'marge.v1';
/** Server close code for a socket refused for missing sign-in or membership. */
export const WS_CLOSE_UNAUTHORIZED = 4401;
const UNAUTHORIZED_RETRY_MS = 60_000;

export class GroupSyncSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private paused = false;
  private attempt = 0;
  private reconnectTimer: number | null = null;

  constructor(
    private readonly groupId: string,
    private readonly userId: string,
    private readonly onMessage: (msg: WsMessage) => void,
    private readonly onStatusChange?: (status: SocketStatus) => void
  ) {
    this.connect();
  }

  private connect(): void {
    if (this.closed || this.paused || typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      return;
    }

    this.onStatusChange?.('connecting');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws?groupId=${encodeURIComponent(this.groupId)}&userId=${encodeURIComponent(this.userId)}`;
    // A guest's capability goes in Sec-WebSocket-Protocol, never the URL (proxies log URLs).
    const capability = getCapability(this.groupId);
    const protocols = capability ? [WS_PROTOCOL, `cap.${capability}`] : [WS_PROTOCOL];

    try {
      const ws = new WebSocket(wsUrl, protocols);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.attempt = 0;
        this.onStatusChange?.('connected');
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        try {
          const parsed = JSON.parse(String(event.data)) as WsMessage;
          if (parsed && parsed.type) {
            this.onMessage(parsed);
          }
        } catch {
          // Ignore malformed WS frames
        }
      });

      ws.addEventListener('close', (event) => {
        // A late close from before a pause must not touch the connection made after it.
        if (this.ws !== ws) return;
        this.ws = null;
        if (!this.closed) {
          this.onStatusChange?.('offline');
          // Refused for sign-in or membership: retry slowly, since signing in or
          // finishing the join can fix it, but never hammer the server.
          const code = (event as { code?: number } | undefined)?.code;
          this.scheduleReconnect(code === WS_CLOSE_UNAUTHORIZED ? UNAUTHORIZED_RETRY_MS : undefined);
        }
      });

      ws.addEventListener('error', () => {
        ws.close();
      });
    } catch {
      this.onStatusChange?.('offline');
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(minDelayMs?: number): void {
    if (this.closed || this.paused || this.reconnectTimer !== null) return;
    const resting = restingSeenAt !== null && Date.now() - restingSeenAt < RESTING_RETRY_MS;
    const floorMs = resting ? RESTING_RETRY_MS : (minDelayMs ?? 0);
    const delayMs = Math.max(floorMs, Math.min(15000, 1000 * Math.pow(2, this.attempt)));
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  send(type: WsMessage['type'], payload: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify({ type, payload }));
    return true;
  }

  /** Lets the server sleep while the reader is away. `resume` connects again at once. */
  pause(): void {
    if (this.closed || this.paused) return;
    this.paused = true;
    this.disconnect();
  }

  resume(): void {
    if (this.closed || !this.paused) return;
    this.paused = false;
    this.attempt = 0;
    this.connect();
  }

  close(): void {
    this.closed = true;
    this.disconnect();
  }

  private disconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.onStatusChange?.('offline');
  }
}
