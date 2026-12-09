import { useEffect, useRef } from 'react';
import { pushGroupTelemetry, type GroupMode } from '../workers/syncClient';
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

interface UseReadingTelemetryOptions {
  ctsHash?: string;
  groupId: string;
  groupMode?: GroupMode;
  activeBlockIndex: number;
}

const IDLE_CUTOFF_MS = 30_000;
const FLUSH_INTERVAL_MS = 15_000;

export function useReadingTelemetry({
  ctsHash,
  groupId,
  groupMode,
  activeBlockIndex,
}: UseReadingTelemetryOptions) {
  const pendingRef = useRef<Map<number, { dwell_ms: number; reread_count: number }>>(new Map());
  const lastBlockRef = useRef<number>(activeBlockIndex);
  const lastTickRef = useRef<number>(Date.now());
  const lastInteractionRef = useRef<number>(Date.now());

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

    const flush = () => {
      const entries = Array.from(pendingRef.current.entries())
        .map(([block_index, stats]) => ({
          block_index,
          dwell_ms: Math.round(stats.dwell_ms),
          reread_count: stats.reread_count,
        }))
        .filter((e) => e.dwell_ms > 0 || e.reread_count > 0);
      if (entries.length === 0) return;
      pendingRef.current.clear();
      if (typeof storageClient.upsertTelemetry === 'function') {
        void storageClient.upsertTelemetry({ cts_hash: ctsHash, entries }).catch(() => {});
      }
      void pushGroupTelemetry(groupId, entries).catch(() => {});
    };

    const timer = window.setInterval(flush, FLUSH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      flush();
    };
  }, [enabled, ctsHash, groupId]);
}
