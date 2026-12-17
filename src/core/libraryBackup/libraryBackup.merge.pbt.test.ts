// Merge-law property tests for the library-backup domain layer.
//
// Split into their own file (with libraryBackup.pbt.test.ts) so each
// file total runtime stays well under vitest worker-RPC window at
// CI/nightly run budgets. Budgets come from src/test/pbt.ts.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PBT_OPTIONS } from '../../test/pbt';
import { chunkOptions, permutedSnapshot, snapshotArb } from './generators';
import {
  applyMergePlan,
  canonicalStringify,
  emptyLibrarySnapshot,
  LibraryBackupError,
  mergeLibrarySnapshots,
  normalizeLibrarySnapshot,
  planLibraryMerge,
  snapshotsEquivalent,
  type LibrarySnapshot,
} from './index';

// Property tests with zip+SHA work need more than the default 20s at CI run budgets.
const pbtIt = (name: string, fn: () => void) => it(name, fn, 180_000);

const snapshotArbSmall = snapshotArb(24, 2);

function assertLocalWins<T extends object>(
  existingList: readonly T[],
  incomingList: readonly T[],
  mergedList: readonly T[],
  keyOf: (record: T) => string,
): void {
  const incomingByKey = new Map(incomingList.map((r) => [keyOf(r), r]));
  const mergedByKey = new Map(mergedList.map((r) => [keyOf(r), r]));
  for (const existing of existingList) {
    const key = keyOf(existing);
    const merged = mergedByKey.get(key);
    expect(merged, `merged must preserve existing key ${key}`).toBeDefined();
    const incoming = incomingByKey.get(key);
    if (incoming && canonicalStringify(incoming) !== canonicalStringify(existing)) {
      expect(canonicalStringify(merged)).toBe(canonicalStringify(existing));
    }
  }
}

describe('libraryBackup merge laws (PBT)', () => {
  pbtIt('merging into empty restores everything with no conflicts', () => {
    fc.assert(
      fc.property(snapshotArbSmall, (snap) => {
        const outcome = mergeLibrarySnapshots(emptyLibrarySnapshot(), snap);
        expect(snapshotsEquivalent(outcome.snapshot, snap)).toBe(true);
        expect(outcome.conflicts).toEqual([]);
      }),
      PBT_OPTIONS,
    );
  });

  for (let chunk = 0; chunk < 5; chunk++) {
    pbtIt(`is idempotent: merge(merge(E,I),I) ≡ merge(E,I) including conflicts (chunk ${chunk + 1}/5)`, () => {
    fc.assert(
      fc.property(snapshotArbSmall, snapshotArbSmall, (e, i) => {
        const first = mergeLibrarySnapshots(e, i);
        const second = mergeLibrarySnapshots(first.snapshot, i);
        expect(snapshotsEquivalent(second.snapshot, first.snapshot)).toBe(true);
        expect(second.conflicts).toEqual(first.conflicts);
      }),
      chunkOptions(chunk),
    );
    });
  }

  pbtIt('local wins every same-key conflict and never deletes existing data', () => {
    fc.assert(
      fc.property(snapshotArbSmall, snapshotArbSmall, (e, i) => {
        const ne = normalizeLibrarySnapshot(e);
        const ni = normalizeLibrarySnapshot(i);
        const merged = mergeLibrarySnapshots(ne, ni).snapshot;
        assertLocalWins(ne.documents, ni.documents, merged.documents, (d) => d.cts_hash);
        assertLocalWins(ne.annotations, ni.annotations, merged.annotations, (a) => a.id);
        assertLocalWins(ne.shelves, ni.shelves, merged.shelves, (s) => s.id);
        assertLocalWins(ne.bookmarks, ni.bookmarks, merged.bookmarks, (b) => b.id);
        assertLocalWins(ne.passageLinks, ni.passageLinks, merged.passageLinks, (l) => l.id);
        assertLocalWins(ne.readingRecords, ni.readingRecords, merged.readingRecords, (r) => r.cts_hash);
        assertLocalWins(
          ne.readingTelemetry, ni.readingTelemetry, merged.readingTelemetry,
          (t) => `${t.cts_hash}:${t.block_index}`,
        );
        assertLocalWins(ne.readingDailyLog, ni.readingDailyLog, merged.readingDailyLog, (d) => d.day_key);
        assertLocalWins(ne.importedHighlights, ni.importedHighlights, merged.importedHighlights, (h) => h.id);
        assertLocalWins(ne.importSources, ni.importSources, merged.importSources, (s) => s.id);
        // Every existing blob key survives.
        for (const key of Object.keys(ne.documentBytes)) {
          expect(merged.documentBytes[key]).toBeDefined();
        }
        for (const key of Object.keys(ne.audio)) {
          expect(merged.audio[key]).toBeDefined();
        }
        // Shelf links of existing never disappear.
        for (const [hash, shelfIds] of Object.entries(ne.bookShelfMap)) {
          for (const shelfId of shelfIds) {
            expect(merged.bookShelfMap[hash]).toContain(shelfId);
          }
        }
      }),
      PBT_OPTIONS,
    );
  });

  for (let chunk = 0; chunk < 5; chunk++) {
    pbtIt(`permuting incoming arrays changes neither the result nor the report (chunk ${chunk + 1}/5)`, () => {
    fc.assert(
      fc.property(snapshotArbSmall, snapshotArbSmall, (e, i) => {
        const straight = mergeLibrarySnapshots(e, i);
        const permuted = mergeLibrarySnapshots(e, permutedSnapshot(i));
        expect(snapshotsEquivalent(permuted.snapshot, straight.snapshot)).toBe(true);
        expect(permuted.conflicts).toEqual(straight.conflicts);
        expect(permuted.plan.addedKeys).toEqual(straight.plan.addedKeys);
      }),
      chunkOptions(chunk),
    );
    });
  }

  for (let chunk = 0; chunk < 5; chunk++) {
    pbtIt(`plan + apply equals merge (chunk ${chunk + 1}/5)`, () => {
    fc.assert(
      fc.property(snapshotArbSmall, snapshotArbSmall, (e, i) => {
        const plan = planLibraryMerge(e, i);
        const applied = applyMergePlan(e, i, plan);
        expect(snapshotsEquivalent(applied, mergeLibrarySnapshots(e, i).snapshot)).toBe(true);
      }),
      chunkOptions(chunk),
    );
    });
  }

  pbtIt('duplicate records resolve by latest stamp, order-independent', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100000 }),
        fc.integer({ min: 0, max: 100000 }),
        fc.string({ minLength: 1, maxLength: 10 }),
        fc.string({ minLength: 1, maxLength: 10 }),
        (stampA, stampB, textA, textB) => {
          const ann = (stamp: number, body_text: string) => ({
            id: 'a1', doc_hash: 'd1', group_id: 'g', author_id: 'u', type: 'comment',
            anchor: { source_cts_hash: 'd1', block_index: 0, start_offset: 0, end_offset: 1, relative_progress: 0.5, exact: 'x', prefix: '', suffix: '' },
            body_text, created_at: 1, updated_at: stamp,
          });
          const doc = { cts_hash: 'd1', title: 'D', total_blocks: 1, shingle_signature: [], created_at: 1 };
          for (const order of [[ann(stampA, textA), ann(stampB, textB)], [ann(stampB, textB), ann(stampA, textA)]]) {
            const normalized = normalizeLibrarySnapshot({ documents: [doc], annotations: order });
            expect(normalized.annotations).toHaveLength(1);
            if (stampA > stampB) expect(normalized.annotations[0].body_text).toBe(textA);
            else if (stampB > stampA) expect(normalized.annotations[0].body_text).toBe(textB);
            else expect(normalized.annotations[0].updated_at).toBe(stampA);
          }
        },
      ),
      PBT_OPTIONS,
    );
  });
  pbtIt('malformed merge inputs throw and do not mutate the existing snapshot', () => {
    fc.assert(
      fc.property(snapshotArbSmall, snapshotArbSmall, (e, i) => {
        const ne = normalizeLibrarySnapshot(e);
        const before = canonicalStringify(ne);
        const bad = { ...normalizeLibrarySnapshot(i), documents: [{ cts_hash: 42 }] } as unknown as LibrarySnapshot;
        let threw = false;
        try {
          mergeLibrarySnapshots(ne, bad);
        } catch (err) {
          threw = true;
          expect(err).toBeInstanceOf(LibraryBackupError);
          if (err instanceof LibraryBackupError) expect(err.code).toBe('invalid_snapshot');
        }
        expect(threw).toBe(true);
        expect(canonicalStringify(normalizeLibrarySnapshot(ne))).toBe(before);
      }),
      PBT_OPTIONS,
    );
  });
});

