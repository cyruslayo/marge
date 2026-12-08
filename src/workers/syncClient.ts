import type { Annotation } from '../core/types';

export type GroupMode = 'byo_epub' | 'author_beta';
export type PlanTier = 'free' | 'book_club_pro' | 'author_pass';

export interface GroupMeta {
  id: string;
  title: string;
  mode: GroupMode;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  plan_tier: PlanTier;
  author_epub_key: string | null;
  created_at: number;
}

export interface CreateGroupRequest {
  id?: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  author_epub_key?: string | null;
}

export interface SyncedAnnotationWire extends Omit<Annotation, 'waveform_peaks'> {
  waveform_peaks?: number[] | Uint8Array;
  /** Present when the author deleted it; the content is left out. */
  deleted_at?: number;
}

export interface ProgressSnapshot {
  reader_label: string;
  high_water_block: number;
  total_blocks: number;
  percent: number;
  updated_at: number;
}

export interface DiscussionPrompt {
  topic_title: string;
  discussion_question: string;
  hands_on_nudge: string;
  cts_anchor: {
    block_index: number;
    exact: string;
  };
  referenced_annotation_ids: string[];
}

export interface EditorialInsight {
  category: 'confusion' | 'engagement' | 'pacing';
  title: string;
  detail: string;
  cts_anchor: {
    block_index: number;
    exact: string;
  };
  referenced_annotation_ids: string[];
}

export interface SynthesisResponse {
  mode: 'book_club' | 'author_editorial';
  chapter_title: string;
  provider: 'openai' | 'local';
  prompts: DiscussionPrompt[];
  editorial_summary?: string;
  insights?: EditorialInsight[];
}

export interface HotspotPayload {
  local_block_index: number;
  distinct_authors: number;
  annotation_count: number;
  sample_text?: string;
}

export interface PaystackInitResponse {
  authorization_url: string | null;
  reference: string;
  devUpgraded: boolean;
  plan_tier: PlanTier;
}

export interface PaystackVerifyResponse {
  verified: boolean;
  status: string;
  groupId: string | null;
  plan_tier: PlanTier;
}

export interface HostFocusPayload {
  chapterIndex: number;
  blockIndex: number;
  exact?: string;
}

/** Sent to the whole room on connect and disconnect. */
export interface PresencePayload {
  online: string[];
}

export interface WsMessage<T = unknown> {
  type: 'ANNOTATION_UPSERT' | 'PROGRESS_UPDATE' | 'HOST_FOCUS' | 'PRESENCE';
  groupId: string;
  userId: string;
  payload: T;
  timestamp: number;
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

/** Every reader id this device has used; the id is stable per device but may change after storage resets. */
export function getOwnUserIds(): string[] {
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

/** Forgets the circle a removed book belonged to. Nothing is sent to the group server. */
export function clearSavedGroupForDoc(ctsHash: string): void {
  try {
    window.localStorage.removeItem(`${DOC_GROUP_KEY_PREFIX}${ctsHash}`);
  } catch {
    // Ignore storage errors
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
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

export async function listGroupAnnotations(groupId: string): Promise<SyncedAnnotationWire[]> {
  const res = await fetchJson<{ annotations: SyncedAnnotationWire[] }>(
    `/api/groups/${encodeURIComponent(groupId)}/annotations`
  );
  return res.annotations;
}

export async function pushGroupAnnotation(
  groupId: string,
  annotation: SyncedAnnotationWire
): Promise<{ ok: boolean; id: string }> {
  return fetchJson<{ ok: boolean; id: string }>(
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
  contentType = 'application/octet-stream'
): Promise<{ ok: boolean; key: string; url: string }> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return fetchJson<{ ok: boolean; key: string; url: string }>(
    `/api/blobs/${encodeURIComponent(key)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: copy.buffer,
    }
  );
}

export async function downloadBlob(urlOrKey: string): Promise<ArrayBuffer> {
  const url = urlOrKey.startsWith('/api/')
    ? urlOrKey
    : `/api/blobs/${encodeURIComponent(urlOrKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch blob (${res.status})`);
  }
  return res.arrayBuffer();
}

export interface ProgressExtras {
  progress_pct?: number;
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
}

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
  profile: ReaderProfile
): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/members/me`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: userId,
      display_name: profile.display_name,
      color: profile.color,
    }),
  });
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

export async function synthesizeGroup(
  groupId: string,
  input: {
    mode: 'book_club' | 'author_editorial';
    chapterTitle: string;
    hotspots: HotspotPayload[];
  }
): Promise<SynthesisResponse> {
  return fetchJson<SynthesisResponse>(
    `/api/groups/${encodeURIComponent(groupId)}/synthesize`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }
  );
}

export async function initializePaystack(input: {
  tier: Exclude<PlanTier, 'free'>;
  groupId: string;
  email: string;
  callbackUrl: string;
}): Promise<PaystackInitResponse> {
  return fetchJson<PaystackInitResponse>('/api/paystack/initialize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function verifyPaystack(reference: string): Promise<PaystackVerifyResponse> {
  return fetchJson<PaystackVerifyResponse>(
    `/api/paystack/verify/${encodeURIComponent(reference)}`
  );
}

export type SocketStatus = 'offline' | 'connecting' | 'connected';

export class GroupSyncSocket {
  private ws: WebSocket | null = null;
  private closed = false;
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
    if (this.closed || typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      return;
    }

    this.onStatusChange?.('connecting');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws?groupId=${encodeURIComponent(this.groupId)}&userId=${encodeURIComponent(this.userId)}`;

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.attempt = 0;
        this.onStatusChange?.('connected');
      });

      ws.addEventListener('message', (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as WsMessage;
          if (parsed && parsed.type) {
            this.onMessage(parsed);
          }
        } catch {
          // Ignore malformed WS frames
        }
      });

      ws.addEventListener('close', () => {
        this.ws = null;
        if (!this.closed) {
          this.onStatusChange?.('offline');
          this.scheduleReconnect();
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

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const delayMs = Math.min(15000, 1000 * Math.pow(2, this.attempt));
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

  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.onStatusChange?.('offline');
  }
}
