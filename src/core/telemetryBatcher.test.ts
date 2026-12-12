import { describe, expect, it } from 'vitest';
import { TelemetryBatcher } from './telemetryBatcher';

const meta = () => ({ chapter_index: 2, word_count: 100 });

describe('TelemetryBatcher', () => {
  it('freezes an exact snapshot and retries it verbatim after failure', () => {
    let n = 0;
    const b = new TelemetryBatcher(() => `batch-${++n}`);
    b.add(5, 1000, 1);
    const first = b.freeze(meta);
    expect(first?.batch_id).toBe('batch-1');
    expect(first?.entries).toEqual([
      { block_index: 5, chapter_index: 2, word_count: 100, dwell_ms: 1000, reread_count: 1 },
    ]);

    // Dwell accrued during the failed flight must not mutate the frozen batch.
    b.add(5, 500, 0);
    b.fail();
    const retry = b.freeze(meta);
    expect(retry?.batch_id).toBe('batch-1');
    expect(retry?.entries[0].dwell_ms).toBe(1000);
  });

  it('subtracts only the frozen amounts on ack, keeping later accrual', () => {
    const b = new TelemetryBatcher(() => 'batch-1');
    b.add(5, 1000, 1);
    const frozen = b.freeze(meta)!;
    b.add(5, 500, 2);
    b.ack(frozen.batch_id);
    const next = b.freeze(meta)!;
    expect(next.entries).toEqual([
      { block_index: 5, chapter_index: 2, word_count: 100, dwell_ms: 500, reread_count: 2 },
    ]);
  });

  it('ignores acks for unknown batches', () => {
    const b = new TelemetryBatcher(() => 'batch-1');
    b.add(1, 100, 0);
    b.freeze(meta);
    b.ack('someone-elses-batch');
    expect(b.frozenBatch?.batch_id).toBe('batch-1');
  });

  it('returns null and purges zero residue when nothing is worth sending', () => {
    const b = new TelemetryBatcher(() => 'batch-1');
    b.add(1, 0.4, 0);
    expect(b.freeze(meta)).toBeNull();
    expect(b.pendingBlocks).toBe(0);
  });
});
