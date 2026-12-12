import { useEffect, useRef } from 'react';
import { TelemetryBatcher } from '../core/telemetryBatcher';
import { pushGroupTelemetry, type GroupMode } from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';

export const TELEMETRY_OPT_OUT_KEY = 'marge:telemetry-opt-out';
export const TELEMETRY_CONSENT_KEY = 'marge:telemetry-consent';

export function isTelemetryOptedOut(): boolean {
  try {
    return window.localStorage.getItem(TELEMETRY_OPT_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Reading-time sharing is opt-in (panel decision): collection runs only after
 * explicit consent at beta join or via the Editorial toggle. A legacy opt-out
 * flag always wins. Turning consent off also records the opt-out.
 */
export function isTelemetryConsented(): boolean {
  try {
    return (
      window.localStorage.getItem(TELEMETRY_CONSENT_KEY) === '1' &&
      window.localStorage.getItem(TELEMETRY_OPT_OUT_KEY) !== '1'
    );
  } catch {
    return false;
  }
}

export function setTelemetryConsent(consented: boolean): void {
  try {
    window.localStorage.setItem(TELEMETRY_CONSENT_KEY, consented ? '1' : '0');
    window.localStorage.setItem(TELEMETRY_OPT_OUT_KEY, consented ? '0' : '1');
  } catch {
    // Ignore storage errors
  }
}

export function setTelemetryOptOut(optOut: boolean): void {
  setTelemetryConsent(!optOut);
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
  const batcherRef = useRef<TelemetryBatcher | null>(null);
  if (!batcherRef.current) batcherRef.current = new TelemetryBatcher();
  const lastBlockRef = useRef<number>(activeBlockIndex);
  const lastTickRef = useRef<number>(Date.now());
  const lastInteractionRef = useRef<number>(Date.now());
  const sessionIdRef = useRef<string>(globalThis.crypto.randomUUID());
  const flushingRef = useRef<boolean>(false);
  const blockMetaRef = useRef(blockMeta);
  blockMetaRef.current = blockMeta;

  const enabled = Boolean(ctsHash && groupMode === 'author_beta' && isTelemetryConsented());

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
    const batcher = batcherRef.current!;
    const now = Date.now();
    const prevBlock = lastBlockRef.current;
    const elapsed = Math.min(IDLE_CUTOFF_MS, Math.max(0, now - lastTickRef.current));

    if (!document.hidden && now - lastInteractionRef.current <= IDLE_CUTOFF_MS && elapsed > 0) {
      batcher.add(prevBlock, elapsed, 0);
    }

    if (activeBlockIndex <= prevBlock - 2) {
      batcher.add(activeBlockIndex, 0, 1);
    }

    lastBlockRef.current = activeBlockIndex;
    lastTickRef.current = now;
  }, [enabled, activeBlockIndex]);

  useEffect(() => {
    if (!enabled || !ctsHash) return;
    const batcher = batcherRef.current!;

    const flush = async () => {
      if (flushingRef.current) return;
      const frozen = batcher.freeze(
        (blockIndex) =>
          blockMetaRef.current?.(blockIndex) ?? { chapter_index: 0, word_count: 0 }
      );
      if (!frozen) return;
      flushingRef.current = true;
      try {
        await pushGroupTelemetry(groupId, frozen.entries, {
          cts_hash: ctsHash,
          batch_id: frozen.batch_id,
          session_id: sessionIdRef.current,
          install_id: getTelemetryInstallId(),
          entries: frozen.entries,
        });
        batcher.ack(frozen.batch_id);
        if (typeof storageClient.upsertTelemetry === 'function') {
          void storageClient.upsertTelemetry({ cts_hash: ctsHash, entries: frozen.entries }).catch(() => {});
        }
      } catch {
        batcher.fail();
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
