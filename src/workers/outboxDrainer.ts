import type { OutboxEntry } from './rpcTypes';
import type { SyncedAnnotationWire } from './syncClient';

export interface OutboxStorageAdapter {
  listDueOutbox(input: { group_id: string; now?: number }): Promise<OutboxEntry[]>;
  ackOutbox(input: { id: string; annotation_id: string }): Promise<{ ok: true }>;
  failOutbox(input: { id: string; next_retry_at: number }): Promise<{ ok: true }>;
}

export interface OutboxMediaAdapter {
  readAudioBlob(audio_opfs_path: string): Promise<{ buffer: ArrayBuffer }>;
}

export interface DrainOutboxOptions {
  groupId: string;
  storage: OutboxStorageAdapter;
  media: OutboxMediaAdapter;
  pushAnnotation: (groupId: string, wire: SyncedAnnotationWire) => Promise<{ ok: boolean; id: string }>;
  uploadBlob: (
    key: string,
    data: ArrayBuffer | Uint8Array,
    contentType?: string,
    groupId?: string
  ) => Promise<{ ok: boolean; key: string; url: string }>;
  broadcast?: (wire: SyncedAnnotationWire) => void;
  encryptWire?: (wire: SyncedAnnotationWire) => Promise<SyncedAnnotationWire>;
  encryptBlob?: (data: ArrayBuffer) => Promise<ArrayBuffer>;
  now?: () => number;
}

const MAX_BACKOFF_MS = 60_000;
/** The server will not take this note as it is. A later version of either side may. */
const REFUSED_RETRY_MS = 24 * 3_600_000;

function isRefusedForGood(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'INVALID_NOTE';
}

export function computeBackoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 1000 * Math.pow(2, Math.max(0, attempts)));
}

export async function drainGroupOutbox({
  groupId,
  storage,
  media,
  pushAnnotation,
  uploadBlob,
  broadcast,
  encryptWire,
  encryptBlob,
  now = () => Date.now(),
}: DrainOutboxOptions): Promise<{ sent: number; failed: number }> {
  const due = await storage.listDueOutbox({ group_id: groupId, now: now() });
  let sent = 0;
  let failed = 0;

  for (const entry of due) {
    try {
      let wire = JSON.parse(entry.payload_json) as SyncedAnnotationWire;
      if (
        entry.op_type === 'upsert' &&
        wire.type === 'voice' &&
        wire.audio_opfs_path &&
        !wire.audio_remote_url
      ) {
        const { buffer } = await media.readAudioBlob(wire.audio_opfs_path);
        const bytes = encryptBlob ? await encryptBlob(buffer) : buffer;
        const blobKey = `voice_${wire.id}.opus`;
        const uploaded = await uploadBlob(blobKey, bytes, 'audio/ogg', groupId);
        wire = { ...wire, audio_remote_url: uploaded.url };
      }

      const outbound = encryptWire ? await encryptWire(wire) : wire;
      await pushAnnotation(groupId, outbound);
      broadcast?.(outbound);
      await storage.ackOutbox({ id: entry.id, annotation_id: entry.annotation_id });
      sent++;
    } catch (error) {
      const refused = isRefusedForGood(error);
      const nextRetry = now() + (refused ? REFUSED_RETRY_MS : computeBackoffMs(entry.attempts));
      await storage.failOutbox({ id: entry.id, next_retry_at: nextRetry }).catch(() => {});
      // Asking again soon would only wake the server for the same answer.
      if (!refused) failed++;
    }
  }

  return { sent, failed };
}
