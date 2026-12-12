export interface TelemetryBatchEntry {
  block_index: number;
  chapter_index: number;
  word_count: number;
  dwell_ms: number;
  reread_count: number;
}

export interface FrozenTelemetryBatch {
  batch_id: string;
  entries: TelemetryBatchEntry[];
}

interface PendingStats {
  dwell_ms: number;
  reread_count: number;
}

/**
 * Accumulates per-block reading time and freezes exact snapshots into
 * idempotent batches. A frozen batch is retried verbatim (same batch id and
 * entries) until the server acks; dwell accrued during the flight belongs to
 * the next batch and is never double-subtracted or lost.
 */
export class TelemetryBatcher {
  private pending = new Map<number, PendingStats>();
  private frozen: FrozenTelemetryBatch | null = null;
  private readonly newBatchId: () => string;

  constructor(newBatchId: () => string = () => globalThis.crypto.randomUUID()) {
    this.newBatchId = newBatchId;
  }

  add(blockIndex: number, dwellMs: number, rereadCount: number): void {
    if (dwellMs <= 0 && rereadCount <= 0) return;
    const cur = this.pending.get(blockIndex) ?? { dwell_ms: 0, reread_count: 0 };
    cur.dwell_ms += dwellMs;
    cur.reread_count += rereadCount;
    this.pending.set(blockIndex, cur);
  }

  freeze(
    metaFor: (blockIndex: number) => { chapter_index: number; word_count: number }
  ): FrozenTelemetryBatch | null {
    if (this.frozen) return this.frozen;
    const entries: TelemetryBatchEntry[] = [];
    for (const [block_index, stats] of this.pending.entries()) {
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
    if (entries.length === 0) {
      // Nothing worth sending; drop zeroed residue so it cannot linger forever.
      for (const [blockIndex, stats] of this.pending.entries()) {
        if (stats.dwell_ms < 1 && stats.reread_count <= 0) this.pending.delete(blockIndex);
      }
      return null;
    }
    this.frozen = { batch_id: this.newBatchId(), entries };
    return this.frozen;
  }

  ack(batchId: string): void {
    if (!this.frozen || this.frozen.batch_id !== batchId) return;
    for (const entry of this.frozen.entries) {
      const current = this.pending.get(entry.block_index);
      if (!current) continue;
      const remaining = {
        dwell_ms: current.dwell_ms - entry.dwell_ms,
        reread_count: current.reread_count - entry.reread_count,
      };
      if (remaining.dwell_ms > 0.5 || remaining.reread_count > 0) {
        this.pending.set(entry.block_index, remaining);
      } else {
        this.pending.delete(entry.block_index);
      }
    }
    this.frozen = null;
  }

  /** Keep the frozen batch for verbatim retry on the next flush. */
  fail(): void {
    // Intentionally retains this.frozen; explicit for call-site clarity.
  }

  get pendingBlocks(): number {
    return this.pending.size;
  }

  get frozenBatch(): FrozenTelemetryBatch | null {
    return this.frozen;
  }
}
