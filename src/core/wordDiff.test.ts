import { describe, expect, it } from 'vitest';
import { computeBetaImpact, diffWords } from './wordDiff';

describe('Author Beta 3.0 wordDiff & Beta Impact', () => {
  it('computes word-level insertions, deletions, and equal runs', () => {
    const tokens = diffWords(
      'Elena hesitated at the old oak door',
      'Elena paused at the heavy oak door quietly'
    );
    expect(tokens).toEqual([
      { kind: 'equal', text: 'Elena' },
      { kind: 'delete', text: 'hesitated' },
      { kind: 'insert', text: 'paused' },
      { kind: 'equal', text: 'at the' },
      { kind: 'delete', text: 'old' },
      { kind: 'insert', text: 'heavy' },
      { kind: 'equal', text: 'oak door' },
      { kind: 'insert', text: 'quietly' },
    ]);
  });

  it('summarizes beta reader impact across edited and addressed passages', () => {
    const impact = computeBetaImpact({
      total: 3,
      unchanged: 1,
      edited: 1,
      resolved_or_removed: 1,
      items: [
        {
          annotation: { author_id: 'ada' } as never,
          resolved: { block_index: 0, start_offset: 0, end_offset: 1, status: 'exact' },
          classification: 'unchanged',
        },
        {
          annotation: { author_id: 'sam' } as never,
          resolved: { block_index: 1, start_offset: 0, end_offset: 1, status: 'fuzzy' },
          classification: 'edited',
        },
        {
          annotation: { author_id: 'sam' } as never,
          resolved: { block_index: 2, start_offset: 0, end_offset: 0, status: 'orphaned' },
          classification: 'resolved_or_removed',
        },
      ],
    });
    expect(impact.revisedCount).toBe(2);
    expect(impact.byAuthor).toEqual([{ author_id: 'sam', count: 2 }]);
  });
});
