import { useEffect, useRef } from 'react';
import { pushGroupTelemetry, type GroupMode, type TelemetryV2Entry } from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';

export const TELEMETRY_OPT_OUT_KEY = 'marge:telemetry-opt-out';

export function isTelemetryOptedOut(): boolean {
  try {
    return window.localStorage.getItem(TELEMETRY_OPT_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

export function setTelemetryOptOut(optOut: boolean): void {
  try {
    window.localStorage.setItem(TELEMETRY_OPT_OUT_KEY, optOut ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

const INSTALL_ID_KEY = 'marge:install-id';

export function getTelemetryInstallId(): string {
  try {
    let id = window.localStorage.getItem(INSTALL_ID_KEY);
    if (!id) {
      id = globalThis.crypto.randomUUID();
      window.localStorage.setItem(INSTALL_ID_KEY, id);
    }
    return id;
  } catch {
    return 'install-unknown';
  }
}

export interface TelemetryBlockMeta {
  chapter_index: number;
  word_count: number;
}

interface UseReadingTelemetryOptions {
  ctsHash?: string;
  groupId: string;
  groupMode?: GroupMode;
  activeBlockIndex: number;
  blockMeta?: (blockIndex: number) => TelemetryBlockMeta | undefined;
}

const IDLE_CUTOFF_MS = 30_000;
const FLUSH_INTERVAL_MS = 15_000;

export function useReadingTelemetry({
  ctsHash,
  groupId,
  groupMode,
  activeBlockIndex,
  blockMeta,
}: UseReadingTelemetryOptions) {
  const pendingRef = useRef<Map<number, { dwell_ms: number; reread_count: number }>>(new Map());
  const lastBlockRef = useRef<number>(activeBlockIndex);
  const lastTickRef = useRef<number>(Date.now());
  const lastInteractionRef = useRef<number>(Date.now());
  const sessionIdRef = useRef<string>(globalThis.crypto.randomUUID());
  const batchIdRef = useRef<string | null>(null);
  const flushingRef = useRef<boolean>(false);
  const blockMetaRef = useRef(blockMeta);
  blockMetaRef.current = blockMeta;

  const enabled = Boolean(ctsHash && groupMode === 'author_beta' && !isTelemetryOptedOut());

  useEffect(() => {
    if (!enabled) return;
    const touch = () => {
      lastInteractionRef.current = Date.now();
    };
    window.addEventListener('pointerdown', touch, { passive: true });
    window.addEventListener('keydown', touch, { passive: true });
    window.addEventListener('scroll', touch, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      window.removeEventListener('scroll', touch);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const now = Date.now();
    const prevBlock = lastBlockRef.current;
    const elapsed = Math.min(IDLE_CUTOFF_MS, Math.max(0, now - lastTickRef.current));

    if (!document.hidden && now - lastInteractionRef.current <= IDLE_CUTOFF_MS && elapsed > 0) {
      const cur = pendingRef.current.get(prevBlock) ?? { dwell_ms: 0, reread_count: 0 };
      cur.dwell_ms += elapsed;
      pendingRef.current.set(prevBlock, cur);
    }

    if (activeBlockIndex <= prevBlock - 2) {
      const target = pendingRef.current.get(activeBlockIndex) ?? { dwell_ms: 0, reread_count: 0 };
      target.reread_count += 1;
      pendingRef.current.set(activeBlockIndex, target);
    }

    lastBlockRef.current = activeBlockIndex;
    lastTickRef.current = now;
  }, [enabled, activeBlockIndex]);

  useEffect(() => {
    if (!enabled || !ctsHash) return;

    const flush = async () => {
      if (flushingRef.current || pendingRef.current.size === 0) return;
      const snapshot = new Map(pendingRef.current);
      const metaFor = (blockIndex: number) =>
        blockMetaRef.current?.(blockIndex) ?? { chapter_index: 0, word_count: 0 };
      const entries: TelemetryV2Entry[] = [];
      for (const [block_index, stats] of snapshot.entries()) {
        const dwell = Math.round(stats.dwell_ms);
        if (dwell <= 0 && stats.reread_count <= 0) continue;
        const meta = metaFor(block_index);
        entries.push({
          block_index,
          chapter_index: meta.chapter_index,
          word_count: meta.word_count,
          dwell_ms: dwell,
          reread_count: stats.reread_count,
        });
      }
      if (entries.length === 0) return;
      if (!batchIdRef.current) batchIdRef.current = globalThis.crypto.randomUUID();
      const batchId = batchIdRef.current;
      flushingRef.current = true;
      try {
        await pushGroupTelemetry(groupId, entries, {
          cts_hash: ctsHash,
          batch_id: batchId,
          session_id: sessionIdRef.current,
          install_id: getTelemetryInstallId(),
          entries,
        });
        // Server acked (or deduped this batch): subtract exactly what was sent.
        for (const entry of entries) {
          const sent = snapshot.get(entry.block_index);
          if (!sent) continue;
          const current = pendingRef.current.get(entry.block_index);
          if (!current) continue;
          const remaining = {
            dwell_ms: current.dwell_ms - sent.dwell_ms,
            reread_count: current.reread_count - sent.reread_count,
          };
          if (remaining.dwell_ms > 0.5 || remaining.reread_count > 0) {
            pendingRef.current.set(entry.block_index, remaining);
          } else {
            pendingRef.current.delete(entry.block_index);
          }
        }
        batchIdRef.current = null;
        if (typeof storageClient.upsertTelemetry === 'function') {
          void storageClient.upsertTelemetry({ cts_hash: ctsHash, entries }).catch(() => {});
        }
      } catch {
        // Keep pending + the same batch id for the next attempt (idempotent retry).
      } finally {
        flushingRef.current = false;
      }
    };

    const timer = window.setInterval(() => void flush(), FLUSH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      void flush();
    };
  }, [enabled, ctsHash, groupId]);
}
