import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  applyIndexOps,
  beginStagedGeneration,
  abortStagedGeneration,
  buildRecallIndex,
  classifyIndexHealth,
  cloneRecallIndex,
  commitStagedGeneration,
  computeRecallContentHash,
  isIndexHealthy,
  planIndexUpdates,
  type RecallIndex,
} from './indexLifecycle';
import type { RecallItem, RecallVector } from './types';

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const MODEL = 'embed-model-a';
const HOSTILE_IDS = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'plain'] as const;

function makeItem(id: string, text: string, overrides: Partial<RecallItem> = {}): RecallItem {
  return { id, kind: 'note', text, createdAt: NOW, ...overrides };
}

function vectorsFor(items: readonly RecallItem[], seed = 1): RecallVector[] {
  return items.map((item, i) => ({
    itemId: item.id,
    modelId: MODEL,
    values: [seed + i, i, 1],
  }));
}

/** Project an index to the content the rebuild law compares (generation excluded). */
function indexContent(index: RecallIndex) {
  return { modelId: index.modelId, entries: index.entries };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('computeRecallContentHash', () => {
  it('is insensitive to case/whitespace/curly-quote-only edits', () => {
    expect(computeRecallContentHash('Hello  World')).toBe(computeRecallContentHash('hello world'));
    expect(computeRecallContentHash('“quoted” text')).toBe(computeRecallContentHash('"quoted" text'));
  });

  it('changes when words or the note change', () => {
    const base = computeRecallContentHash('alpha beta');
    expect(computeRecallContentHash('alpha gamma')).not.toBe(base);
    expect(computeRecallContentHash('alpha beta', 'a note')).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('index planning and application', () => {
  it('plans add/update/delete against the previous index, sorted by id', () => {
    const before = [makeItem('keep', 'unchanged words'), makeItem('edit', 'old words'), makeItem('drop', 'doomed words')];
    const previous = buildRecallIndex(before, { modelId: MODEL, vectors: vectorsFor(before) });
    const after = [makeItem('keep', 'unchanged words'), makeItem('edit', 'new words'), makeItem('fresh', 'brand new')];
    const plan = planIndexUpdates(previous, after, { modelId: MODEL, vectors: vectorsFor(after) });
    expect(plan.ops.map((op) => op.type)).toEqual(['delete', 'update', 'add']);
    expect(plan.ops.map((op) => (op.type === 'delete' ? op.itemId : op.entry.itemId))).toEqual([
      'drop',
      'edit',
      'fresh',
    ]);
    expect(plan.stats).toEqual({ added: 1, updated: 1, deleted: 1, unchanged: 1 });
    const update = plan.ops.find((op) => op.type === 'update')!;
    expect(update.type === 'update' && update.previousHash).toBe(
      computeRecallContentHash('old words'),
    );
    const applied = applyIndexOps(previous, plan);
    expect(applied.generation).toBe(previous.generation + 1);
    expect(indexContent(applied)).toEqual(
      indexContent(buildRecallIndex(after, { modelId: MODEL, vectors: vectorsFor(after) })),
    );
  });

  it('treats a model switch as updates that restamp every entry', () => {
    const items = [makeItem('a', 'alpha words')];
    const previous = buildRecallIndex(items, { modelId: MODEL, vectors: vectorsFor(items) });
    const plan = planIndexUpdates(previous, items, {
      modelId: 'embed-model-b',
      vectors: [{ itemId: 'a', modelId: 'embed-model-b', values: [9, 9] }],
    });
    expect(plan.stats.updated).toBe(1);
    const applied = applyIndexOps(previous, plan);
    expect(applied.modelId).toBe('embed-model-b');
    expect(applied.entries['a'].vector?.values).toEqual([9, 9]);
  });

  it('drops deleted/tombstoned/hidden/blank items from the expected index', () => {
    const items = [
      makeItem('live', 'real words'),
      makeItem('del', 'real words', { deleted: true }),
      makeItem('tomb', 'real words', { tombstoned: true }),
      makeItem('hid', 'real words', { visibility: 'hidden' }),
      makeItem('blank', '   '),
    ];
    const index = buildRecallIndex(items, { modelId: MODEL });
    expect(Object.keys(index.entries)).toEqual(['live']);
    expect(index.entries['live'].hasVector).toBe(false);
    expect(index.entries['live'].vector).toBeNull();
  });

  it('never mutates the previous index when planning or applying', () => {
    const before = [makeItem('a', 'alpha words')];
    const previous = buildRecallIndex(before, { modelId: MODEL, vectors: vectorsFor(before) });
    const snapshot = JSON.stringify(previous);
    deepFreeze(previous);
    const after = [makeItem('a', 'changed words'), makeItem('b', 'extra words')];
    const plan = planIndexUpdates(previous, after, { modelId: MODEL, vectors: vectorsFor(after) });
    const applied = applyIndexOps(previous, plan);
    expect(JSON.stringify(previous)).toBe(snapshot);
    // Mutating the result (or its vectors) must not reach back into previous.
    applied.entries['a'].vector!.values[0] = 999;
    expect(JSON.stringify(previous)).toBe(snapshot);
  });

  it('an empty plan keeps the generation (idempotent application)', () => {
    const items = [makeItem('a', 'alpha words')];
    const index = buildRecallIndex(items, { modelId: MODEL, vectors: vectorsFor(items) });
    const plan = planIndexUpdates(index, items, { modelId: MODEL, vectors: vectorsFor(items) });
    expect(plan.ops).toEqual([]);
    expect(plan.generation).toBe(index.generation);
    expect(indexContent(applyIndexOps(index, plan))).toEqual(indexContent(index));
  });
});

  it('preserves hostile ids (__proto__ etc.) through build/plan/apply/clone/health', () => {
    const items = HOSTILE_IDS.map((id) => makeItem(id, `words for ${id}`));
    // Vectors keyed by original position so filtering one id out of `next`
    // does not shift the remaining items' vectors into update ops.
    const allVectors = items.map((item, i) => ({
      itemId: item.id,
      modelId: MODEL,
      values: [i + 1, 1, 1],
    }));
    const index = buildRecallIndex(items, { modelId: MODEL, vectors: allVectors });
    expect(Object.keys(index.entries).sort()).toEqual([...HOSTILE_IDS].sort());
    expect(index.entries['__proto__'].itemId).toBe('__proto__');
    expect(index.entries['constructor'].itemId).toBe('constructor');
    expect(index.entries['toString'].itemId).toBe('toString');
    expect(Object.getPrototypeOf(index.entries)).toBeNull();

    const cloned = cloneRecallIndex(index);
    expect(Object.keys(cloned.entries).sort()).toEqual([...HOSTILE_IDS].sort());
    expect(cloned.entries['__proto__'].vector?.values).toEqual(
      index.entries['__proto__'].vector?.values,
    );

    const next = items.filter((it) => it.id !== '__proto__');
    const nextVectors = allVectors.filter((v) => v.itemId !== '__proto__');
    const plan = planIndexUpdates(index, next, { modelId: MODEL, vectors: nextVectors });
    expect(plan.ops).toEqual([{ type: 'delete', itemId: '__proto__' }]);
    const applied = applyIndexOps(index, plan);
    const rebuilt = buildRecallIndex(next, { modelId: MODEL, vectors: nextVectors });
    expect(applied.entries).toEqual(rebuilt.entries);
    expect(Object.keys(applied.entries)).not.toContain('__proto__');

    const health = classifyIndexHealth(index, next, { modelId: MODEL });
    expect(health.orphanIds).toContain('__proto__');
    const healthy = classifyIndexHealth(rebuilt, next, {
      modelId: MODEL,
      vectors: nextVectors,
    });
    expect(healthy.status).toBe('healthy');
  });

  it('removes an id when a tombstoned duplicate copy appears (either input order)', () => {
    const before = [makeItem('x', 'alpha words')];
    const previous = buildRecallIndex(before, { modelId: MODEL, vectors: vectorsFor(before) });
    const next: RecallItem[] = [
      makeItem('x', 'aaa live words', { updatedAt: NOW + 365 * DAY_MS }),
      makeItem('x', 'zzz dead words', { tombstoned: true }),
    ];
    for (const order of [next, [...next].reverse()]) {
      const plan = planIndexUpdates(previous, order, { modelId: MODEL, vectors: vectorsFor(order) });
      expect(plan.ops).toEqual([{ type: 'delete', itemId: 'x' }]);
      const applied = applyIndexOps(previous, plan);
      expect(Object.keys(applied.entries)).toEqual([]);
      expect(applied.entries).toEqual(buildRecallIndex(order, { modelId: MODEL }).entries);
    }
  });

describe('staged generations (crash safety)', () => {
  it('staging leaves the active index untouched; abort returns it by identity', () => {
    const before = [makeItem('a', 'alpha words')];
    const active = buildRecallIndex(before, { modelId: MODEL, vectors: vectorsFor(before) });
    const snapshot = JSON.stringify(active);
    deepFreeze(active);
    const after = [makeItem('a', 'rewritten words'), makeItem('b', 'extra')];
    const staged = beginStagedGeneration(active, after, {
      modelId: MODEL,
      vectors: vectorsFor(after),
    });
    expect(JSON.stringify(active)).toBe(snapshot);
    expect(abortStagedGeneration(active, staged)).toBe(active);
    expect(JSON.stringify(active)).toBe(snapshot);
  });

  it('commits only against the generation it was staged from', () => {
    const before = [makeItem('a', 'alpha words')];
    const active = buildRecallIndex(before, { modelId: MODEL, vectors: vectorsFor(before) });
    const after = [makeItem('a', 'rewritten words')];
    const staged = beginStagedGeneration(active, after, {
      modelId: MODEL,
      vectors: vectorsFor(after),
    });
    const committed = commitStagedGeneration(active, staged);
    expect(committed.committed).toBe(true);
    if (!committed.committed) throw new Error('expected commit to succeed');
    expect(committed.index.generation).toBe(active.generation + 1);
    expect(indexContent(committed.index)).toEqual(
      indexContent(buildRecallIndex(after, { modelId: MODEL, vectors: vectorsFor(after) })),
    );
    // The old staged generation is now stale and must be rejected untouched.
    const replay = commitStagedGeneration(committed.index, staged);
    expect(replay.committed).toBe(false);
    if (replay.committed) throw new Error('expected conflict');
    expect(replay.reason).toBe('generation-conflict');
    expect(replay.active).toBe(committed.index);
  });

  it('committed index is a copy: mutating staged data afterwards cannot corrupt it', () => {
    const active = buildRecallIndex([makeItem('a', 'alpha')], { modelId: MODEL });
    const staged = beginStagedGeneration(active, [makeItem('a', 'alpha beta')], {
      modelId: MODEL,
      vectors: [{ itemId: 'a', modelId: MODEL, values: [1, 2] }],
    });
    const committed = commitStagedGeneration(active, staged);
    if (!committed.committed) throw new Error('expected commit to succeed');
    staged.staging.entries['a'].vector!.values[0] = 777;
    expect(committed.index.entries['a'].vector!.values[0]).toBe(1);
  });
});

describe('classifyIndexHealth', () => {
  it('reports a missing index as rebuild with every id missing', () => {
    const items = [makeItem('b', 'beta words'), makeItem('a', 'alpha words')];
    const report = classifyIndexHealth(null, items, { modelId: MODEL });
    expect(report.status).toBe('missing-index');
    expect(report.recommendedAction).toBe('rebuild');
    expect(report.missingIds).toEqual(['a', 'b']);
    expect(isIndexHealthy(report)).toBe(false);
  });

  it('reports a current embedded index healthy, and a vectorless one keyword-only', () => {
    const items = [makeItem('a', 'alpha words')];
    const embedded = buildRecallIndex(items, { modelId: MODEL, vectors: vectorsFor(items) });
    const healthy = classifyIndexHealth(embedded, items, { modelId: MODEL });
    expect(healthy.status).toBe('healthy');
    expect(healthy.hasUsableVectors).toBe(true);
    expect(healthy.recommendedAction).toBe('none');

    const keywordOnly = buildRecallIndex(items, { modelId: MODEL });
    const fallback = classifyIndexHealth(keywordOnly, items, { modelId: MODEL });
    expect(fallback.status).toBe('missing-vectors');
    expect(fallback.recommendedAction).toBe('keyword-only-fallback');

    // A deliberately keyword-only index (empty model id) is healthy as-is.
    const noModel = buildRecallIndex(items, { modelId: '' });
    expect(classifyIndexHealth(noModel, items, { modelId: '' }).status).toBe('healthy');
  });

  it('flags edited content stale and deleted-upstream items as orphans', () => {
    const before = [makeItem('edit', 'old words'), makeItem('drop', 'doomed words')];
    const index = buildRecallIndex(before, { modelId: MODEL, vectors: vectorsFor(before) });
    const after = [makeItem('edit', 'new words'), makeItem('fresh', 'brand new')];
    const report = classifyIndexHealth(index, after, { modelId: MODEL });
    expect(report.status).toBe('stale');
    expect(report.recommendedAction).toBe('incremental-update');
    expect(report.staleIds).toEqual(['edit']);
    expect(report.missingIds).toEqual(['fresh']);
    expect(report.orphanIds).toEqual(['drop']);
  });

  it('flags a model mismatch for rebuild even when hashes still match', () => {
    const items = [makeItem('a', 'alpha words')];
    const index = buildRecallIndex(items, { modelId: MODEL, vectors: vectorsFor(items) });
    const report = classifyIndexHealth(index, items, { modelId: 'embed-model-b' });
    expect(report.status).toBe('model-mismatch');
    expect(report.recommendedAction).toBe('rebuild');
    expect(report.modelMismatchIds).toEqual(['a']);
    expect(report.hasUsableVectors).toBe(false);
  });
});

// --- Property tests over generated snapshots from a fixed id pool. ---

const ID_POOL = ['a', 'b', 'c', 'd', 'e'] as const;
const snapWordArb = fc.constantFrom('alpha', 'beta', 'gamma', 'river', 'notes');
const snapTextArb = fc.array(snapWordArb, { minLength: 1, maxLength: 4 }).map((ws) => ws.join(' '));

const snapshotArb = fc.record({
  present: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  texts: fc.array(snapTextArb, { minLength: 5, maxLength: 5 }),
  hasVector: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  vecValues: fc.array(
    fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 2, maxLength: 2 }),
    { minLength: 5, maxLength: 5 },
  ),
});

interface Snapshot {
  items: RecallItem[];
  vectors: RecallVector[];
}

type SnapshotInput = {
  present: boolean[];
  texts: string[];
  hasVector: boolean[];
  vecValues: number[][];
};

function materialize(snap: SnapshotInput): Snapshot {
  const items: RecallItem[] = [];
  const vectors: RecallVector[] = [];
  ID_POOL.forEach((id, i) => {
    if (snap.present[i]) {
      items.push({ id, kind: 'note', text: snap.texts[i], createdAt: NOW + i });
      if (snap.hasVector[i]) {
        vectors.push({ itemId: id, modelId: MODEL, values: snap.vecValues[i] });
      }
    }
  });
  return { items, vectors };
}

describe('index lifecycle property tests', () => {
  it('incremental updates converge to the full-rebuild index, without mutating the base', () => {
    fc.assert(
      fc.property(snapshotArb, snapshotArb, (aRaw, bRaw) => {
        const a = materialize(aRaw);
        const b = materialize(bRaw);
        const builtA = buildRecallIndex(a.items, { modelId: MODEL, vectors: a.vectors });
        const beforeJson = JSON.stringify(builtA);
        const plan = planIndexUpdates(builtA, b.items, { modelId: MODEL, vectors: b.vectors });
        const applied = applyIndexOps(builtA, plan);
        const rebuilt = buildRecallIndex(b.items, { modelId: MODEL, vectors: b.vectors });
        expect(applied.modelId).toBe(rebuilt.modelId);
        expect(applied.entries).toEqual(rebuilt.entries);
        expect(JSON.stringify(builtA)).toBe(beforeJson);
        const unionSize = new Set([
          ...Object.keys(builtA.entries),
          ...Object.keys(rebuilt.entries),
        ]).size;
        const accounted =
          plan.stats.added + plan.stats.updated + plan.stats.deleted + plan.stats.unchanged;
        expect(accounted).toBe(unionSize);
      }),
      PBT_OPTIONS,
    );
  });

  it('folds arbitrary snapshot sequences to the same content as rebuilding the last snapshot', () => {
    fc.assert(
      fc.property(snapshotArb, snapshotArb, snapshotArb, (aRaw, bRaw, cRaw) => {
        const snaps = [materialize(aRaw), materialize(bRaw), materialize(cRaw)];
        let index = buildRecallIndex(snaps[0].items, { modelId: MODEL, vectors: snaps[0].vectors });
        let lastGeneration = index.generation;
        for (const snap of snaps.slice(1)) {
          const plan = planIndexUpdates(index, snap.items, { modelId: MODEL, vectors: snap.vectors });
          index = applyIndexOps(index, plan);
          expect(index.generation).toBeGreaterThanOrEqual(lastGeneration);
          lastGeneration = index.generation;
        }
        const rebuilt = buildRecallIndex(snaps[2].items, { modelId: MODEL, vectors: snaps[2].vectors });
        expect(index.entries).toEqual(rebuilt.entries);
        expect(index.modelId).toBe(rebuilt.modelId);
      }),
      PBT_OPTIONS,
    );
  });

  it('aborted staging leaves the active index untouched; stale commits are rejected', () => {
    fc.assert(
      fc.property(snapshotArb, snapshotArb, (aRaw, bRaw) => {
        const a = materialize(aRaw);
        const b = materialize(bRaw);
        const active = buildRecallIndex(a.items, { modelId: MODEL, vectors: a.vectors });
        const snapshot = JSON.stringify(active);
        const staged = beginStagedGeneration(active, b.items, { modelId: MODEL, vectors: b.vectors });
        expect(JSON.stringify(active)).toBe(snapshot);
        expect(abortStagedGeneration(active, staged)).toBe(active);
        expect(JSON.stringify(active)).toBe(snapshot);

        const committed = commitStagedGeneration(active, staged);
        expect(committed.committed).toBe(true);
        if (!committed.committed) throw new Error('expected commit to succeed');
        const rebuilt = buildRecallIndex(b.items, { modelId: MODEL, vectors: b.vectors });
        expect(committed.index.entries).toEqual(rebuilt.entries);

        const replay = commitStagedGeneration(committed.index, staged);
        // An empty plan did not advance the generation, so its replay is a
        // harmless idempotent success; a changing plan must conflict.
        expect(replay.committed).toBe(staged.plan.ops.length === 0);
      }),
      PBT_OPTIONS,
    );
  });

  it('flags model mismatch for rebuild over any corpus', () => {
    fc.assert(
      fc.property(snapshotArb, (aRaw) => {
        const a = materialize(aRaw);
        const index = buildRecallIndex(a.items, { modelId: MODEL, vectors: a.vectors });
        const report = classifyIndexHealth(index, a.items, { modelId: 'some-other-model' });
        expect(report.status).toBe('model-mismatch');
        expect(report.recommendedAction).toBe('rebuild');
      }),
      PBT_OPTIONS,
    );
  });

  it('a freshly built index is healthy or keyword-only-fallback, never stale', () => {
    fc.assert(
      fc.property(snapshotArb, (bRaw) => {
        const b = materialize(bRaw);
        const index = buildRecallIndex(b.items, { modelId: MODEL, vectors: b.vectors });
        const report = classifyIndexHealth(index, b.items, { modelId: MODEL, vectors: b.vectors });
        expect(report.missingIds).toEqual([]);
        expect(report.staleIds).toEqual([]);
        expect(report.orphanIds).toEqual([]);
        expect(report.modelMismatchIds).toEqual([]);
        expect(['healthy', 'missing-vectors']).toContain(report.status);
        const allEmbedded =
          b.items.length > 0 && b.items.every((it) => b.vectors.some((v) => v.itemId === it.id));
        if (allEmbedded) expect(report.status).toBe('healthy');
        if (isIndexHealthy(report)) {
          expect(report.recommendedAction).toBe('none');
        }
      }),
      PBT_OPTIONS,
    );
  });

  it('round-trips hostile ids through incremental updates equal to rebuild', () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        (presentA, presentB, editedB) => {
          const side = (present: boolean[], edited?: boolean[]) =>
            HOSTILE_IDS.filter((_, i) => present[i]).map((id, i) =>
              makeItem(id, edited?.[i] ? `changed ${id}` : `words ${id}`),
            );
          const aItems = side(presentA);
          const bItems = side(presentB, editedB);
          const builtA = buildRecallIndex(aItems, { modelId: MODEL, vectors: vectorsFor(aItems) });
          const plan = planIndexUpdates(builtA, bItems, { modelId: MODEL, vectors: vectorsFor(bItems) });
          const applied = applyIndexOps(builtA, plan);
          const rebuilt = buildRecallIndex(bItems, { modelId: MODEL, vectors: vectorsFor(bItems) });
          expect(applied.entries).toEqual(rebuilt.entries);
          expect(Object.keys(applied.entries).sort()).toEqual(
            bItems.map((it) => it.id).sort(),
          );
          expect(Object.getPrototypeOf(applied.entries)).toBeNull();
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('planning is deterministic and clone is deep-equal', () => {
    fc.assert(
      fc.property(snapshotArb, snapshotArb, (aRaw, bRaw) => {
        const a = materialize(aRaw);
        const b = materialize(bRaw);
        const builtA = buildRecallIndex(a.items, { modelId: MODEL, vectors: a.vectors });
        const plan1 = planIndexUpdates(builtA, b.items, { modelId: MODEL, vectors: b.vectors });
        const plan2 = planIndexUpdates(cloneRecallIndex(builtA), b.items, { modelId: MODEL, vectors: b.vectors });
        expect(plan2).toEqual(plan1);
      }),
      PBT_OPTIONS,
    );
  });
});