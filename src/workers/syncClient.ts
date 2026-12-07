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

export interface WsMessage<T = unknown> {
  type: 'ANNOTATION_UPSERT' | 'PROGRESS_UPDATE' | 'HOST_FOCUS';
  groupId: string;
  userId: string;
  payload: T;
  timestamp: number;
}

const USER_ID_SESSION_KEY = 'marge:user-id';
const DOC_GROUP_KEY_PREFIX = 'marge:doc-group:';

const OWN_IDS_KEY = 'marge:own-user-ids';

/** Every reader id this device has used; the session id changes with each new tab. */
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
    let id = window.sessionStorage.getItem(USER_ID_SESSION_KEY);
    if (!id) {
      id = `reader-${globalThis.crypto.randomUUID().slice(0, 8)}`;
      window.sessionStorage.setItem(USER_ID_SESSION_KEY, id);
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

export async function pushProgress(
  groupId: string,
  userId: string,
  highWaterBlock: number,
  totalBlocks: number
): Promise<void> {
  await fetchJson(`/api/groups/${encodeURIComponent(groupId)}/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: userId,
      high_water_block: highWaterBlock,
      total_blocks: totalBlocks,
    }),
  });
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
