import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PBT_OPTIONS } from '../../test/pbt';
import { normalizeText } from '../textNormalize';
import {
  canonicalItemsById,
  catchUpItems,
  compareSeenCursors,
  cursorFromItem,
  markItemsSeen,
  nextSeenCursor,
  visibleItemsForReader,
  type CircleItem,
  type ReaderState,
  type SeenCursor,
} from './visibility';

function item(overrides: Partial<CircleItem> & { id: string }): CircleItem {
  return {
    kind: 'annotation',
    createdAt: 1000,
    relativeProgress: null,
    quoteText: null,
    chapterLabel: null,
    ...overrides,
  };
}

describe('EPUB reader visibility', () => {
  it('shows only mappable anchors at or below the confirmed fraction', () => {
    const items = [
      item({ id: 'a', relativeProgress: 0.2, quoteText: 'friend words' }),
      item({ id: 'b', relativeProgress: 0.8 }),
      item({ id: 'c', relativeProgress: null, quoteText: 'my own highlight' }),
      item({ id: 'd', relativeProgress: Number.NaN }),
      item({ id: 'e', relativeProgress: 0.5 }),
      item({ id: 'f', relativeProgress: 1.4 }),
    ];
    const reader: ReaderState = {
      hasLocalEpub: true,
      confirmedFraction: 0.5,
      ownHighlightQuotes: ['my own highlight'],
      revealedItemIds: ['c', 'd'],
      revealedChapterLabels: ['Chapter 1'],
    };
    // Unmappable items stay hidden even with quote matches and explicit
    // reveals: EPUB mode has no overrides (documented shield semantics).
    expect(visibleItemsForReader(items, reader).map((i) => i.id)).toEqual(['a', 'e']);
  });
});

describe('companion reader visibility', () => {
  const reader: ReaderState = {
    hasLocalEpub: false,
    confirmedFraction: 1, // must be ignored: fractions never reveal
    ownHighlightQuotes: ['  Hello   World '],
    revealedChapterLabels: ['Chapter 3'],
    revealedItemIds: ['pinned'],
  };

  it('never reveals from an approximate relative fraction', () => {
    const items = [
      item({ id: 'low', relativeProgress: 0.01, quoteText: 'a friend wrote this' }),
      item({ id: 'zero', relativeProgress: 0, quoteText: 'also a friend' }),
    ];
    expect(visibleItemsForReader(items, reader)).toEqual([]);
  });

  it('shows own-quote matches after normalization', () => {
    const items = [
      item({ id: 'mine', quoteText: 'hello world' }),
      item({ id: 'theirs', quoteText: 'HELLO   WORLD!' }),
    ];
    expect(visibleItemsForReader(items, reader).map((i) => i.id)).toEqual(['mine']);
  });

  it('revealing one chapter reveals only that chapter', () => {
    const items = [
      item({ id: 'ch2', chapterLabel: 'Chapter 2' }),
      item({ id: 'ch3a', chapterLabel: 'Chapter 3' }),
      item({ id: 'ch3b', chapterLabel: 'Chapter 3' }),
      item({ id: 'ch4', chapterLabel: 'Chapter 4' }),
      item({ id: 'ch30', chapterLabel: 'Chapter 30' }),
    ];
    expect(visibleItemsForReader(items, reader).map((i) => i.id)).toEqual(['ch3a', 'ch3b']);
  });

  it('shows explicitly revealed item ids, including unmappable items', () => {
    const items = [
      item({ id: 'pinned', kind: 'session_change', relativeProgress: null }),
      item({ id: 'other', relativeProgress: null }),
    ];
    expect(visibleItemsForReader(items, reader).map((i) => i.id)).toEqual(['pinned']);
  });
});

describe('catch-up cursors', () => {
  const reader: ReaderState = { hasLocalEpub: true, confirmedFraction: 1 };
  const items: CircleItem[] = [
    item({ id: 'b', createdAt: 2000, relativeProgress: 0.2 }),
    item({ id: 'a', createdAt: 2000, relativeProgress: 0.2 }),
    item({ id: 'c', createdAt: 3000, relativeProgress: 0.2 }),
    item({ id: 'a', createdAt: 2000, relativeProgress: 0.2 }), // duplicate id
  ];

  it('orders by (createdAt, id) with no duplicates', () => {
    expect(catchUpItems(items, reader).map((i) => i.id)).toEqual(['a', 'b', 'c']);
    const afterA = catchUpItems(items, reader, { cursor: { createdAt: 2000, id: 'a' } });
    expect(afterA.map((i) => i.id)).toEqual(['b', 'c']);
  });

  it('marks seen idempotently without moving backward', () => {
    const first = markItemsSeen(reader, items.slice(0, 2));
    expect(first.lastSeenCursor).toEqual({ createdAt: 2000, id: 'b' });
    expect(reader.lastSeenCursor).toBeUndefined();
    const second = markItemsSeen(first, items.slice(0, 2));
    expect(second.lastSeenCursor).toEqual(first.lastSeenCursor);
    const older = markItemsSeen(second, [items[1]]);
    expect(older.lastSeenCursor).toEqual(first.lastSeenCursor);
    expect(catchUpItems(items, second).map((i) => i.id)).toEqual(['c']);
    const all = markItemsSeen(second, items);
    expect(all.lastSeenCursor).toEqual({ createdAt: 3000, id: 'c' });
    expect(catchUpItems(items, all)).toEqual([]);
    expect(nextSeenCursor([], all.lastSeenCursor)).toEqual(all.lastSeenCursor);
    expect(nextSeenCursor(items, null)).toEqual({ createdAt: 3000, id: 'c' });
    expect(cursorFromItem(items[2])).toEqual({ createdAt: 3000, id: 'c' });
  });
});

const progressArb = fc.oneof(
  fc.integer({ min: 0, max: 10 }).map((n) => n / 10),
  fc.constant(null),
  fc.constant(undefined),
);
const circleItemSpecArb = fc.record({
  relativeProgress: progressArb,
  quoteText: fc.option(fc.stringMatching(/^[a-z ]{0,14}$/), { nil: null }),
  chapterLabel: fc.option(
    fc.constantFrom('Chapter 1', 'Chapter 2', 'Chapter 3', 'chapter 3'),
    { nil: null },
  ),
  createdAt: fc.integer({ min: 0, max: 4 }),
});

// Ids come from array position, so they are unique by construction and
// expectations can compare id lists directly (dedupe has its own tests).
const itemsArb = fc
  .array(circleItemSpecArb, { minLength: 0, maxLength: 9 })
  .map((specs): CircleItem[] =>
    specs.map((spec, i) => ({ id: `item-${i}`, kind: 'annotation', ...spec })),
  );

describe('visibility properties', () => {
  it('EPUB results are always mappable and at or below confirmedFraction', () => {
    fc.assert(
      fc.property(
        itemsArb,
        fc.integer({ min: 0, max: 10 }).map((n) => n / 10),
        (items, confirmedFraction) => {
          const reader: ReaderState = {
            hasLocalEpub: true,
            confirmedFraction,
            ownHighlightQuotes: ['hello'],
            revealedItemIds: items.map((i) => i.id), // reveals must not override EPUB mode
          };
          const visible = visibleItemsForReader(items, reader);
          for (const seen of visible) {
            expect(typeof seen.relativeProgress).toBe('number');
            expect(seen.relativeProgress as number).toBeLessThanOrEqual(confirmedFraction);
            expect(seen.relativeProgress as number).toBeGreaterThanOrEqual(0);
          }
          const expectedIds = items
            .filter(
              (i) =>
                typeof i.relativeProgress === 'number' &&
                i.relativeProgress <= confirmedFraction,
            )
            .map((i) => i.id)
            .sort();
          expect(visible.map((i) => i.id).sort()).toEqual(expectedIds);
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('companion results are limited to own-quote matches and explicit scopes', () => {
    fc.assert(
      fc.property(itemsArb, (items) => {
        const ownQuotes = ['hello world', 'chapter 3 notes'];
        const reader: ReaderState = {
          hasLocalEpub: false,
          confirmedFraction: 1,
          ownHighlightQuotes: ownQuotes,
          revealedChapterLabels: ['Chapter 3'],
          revealedItemIds: ['item-2'],
        };
        const visible = visibleItemsForReader(items, reader);
        const ownSet = new Set(ownQuotes.map(normalizeText).filter(Boolean));
        for (const seen of visible) {
          const byQuote =
            typeof seen.quoteText === 'string' &&
            normalizeText(seen.quoteText) !== '' &&
            ownSet.has(normalizeText(seen.quoteText));
          const byChapter = seen.chapterLabel?.trim() === 'Chapter 3';
          const byId = seen.id === 'item-2';
          expect(byQuote || byChapter || byId).toBe(true);
        }
        const expectedIds = items
          .filter((i) => {
            const byQuote =
              typeof i.quoteText === 'string' &&
              normalizeText(i.quoteText) !== '' &&
              ownSet.has(normalizeText(i.quoteText));
            return byQuote || i.chapterLabel?.trim() === 'Chapter 3' || i.id === 'item-2';
          })
          .map((i) => i.id)
          .sort();
        // Item ids in generated arrays are unique by construction.
        expect(visible.map((i) => i.id).sort()).toEqual([...new Set(expectedIds)].sort());
      }),
      PBT_OPTIONS,
    );
  });

  it('revealing a chapter includes only that chapter (quote/id modes off)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            chapter: fc.integer({ min: 1, max: 6 }),
            createdAt: fc.integer({ min: 0, max: 20 }),
          }),
          { maxLength: 12 },
        ),
        (specs) => {
          const items: CircleItem[] = specs.map((spec, i) => ({
            id: `it-${i}`,
            kind: 'lounge_message',
            createdAt: spec.createdAt,
            relativeProgress: 0.1,
            quoteText: 'unrelated words',
            chapterLabel: `Chapter ${spec.chapter}`,
          }));
          const reader: ReaderState = {
            hasLocalEpub: false,
            confirmedFraction: 1,
            ownHighlightQuotes: ['something else entirely'],
            revealedChapterLabels: ['Chapter 3'],
          };
          const visible = visibleItemsForReader(items, reader);
          expect(visible.every((i) => i.chapterLabel === 'Chapter 3')).toBe(true);
          expect(visible.map((i) => i.id).sort()).toEqual(
            items.filter((i) => i.chapterLabel === 'Chapter 3').map((i) => i.id).sort(),
          );
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('catch-up across a cursor never loses or double-delivers visible items', () => {
    fc.assert(
      fc.property(itemsArb, fc.integer({ min: -1, max: 8 }), (items, cursorIndex) => {
        // EPUB reader at 100%: every generated item with a valid numeric
        // progress is visible; make all items visible by mapping progress.
        const allVisible: CircleItem[] = items.map((i) => ({
          ...i,
          relativeProgress: 0.5,
        }));
        const reader: ReaderState = { hasLocalEpub: true, confirmedFraction: 1 };
        const sorted = visibleItemsForReader(allVisible, reader);
        const cursor =
          cursorIndex < 0 || sorted.length === 0
            ? null
            : cursorFromItem(sorted[Math.min(cursorIndex, sorted.length - 1)]);
        const withCursor: ReaderState = { ...reader, lastSeenCursor: cursor };
        const caught = catchUpItems(allVisible, withCursor);
        const ids = caught.map((i) => i.id);
        expect(new Set(ids).size).toBe(ids.length);
        // caught == visible items strictly after the cursor, in order.
        const expected = cursor
          ? sorted.filter(
              (i) =>
                i.createdAt > cursor.createdAt ||
                (i.createdAt === cursor.createdAt && i.id > cursor.id),
            )
            : sorted;
        expect(ids).toEqual(expected.map((i) => i.id));

        const marked = markItemsSeen(withCursor, caught);
        if (cursor) {
          expect(marked.lastSeenCursor).not.toBeNull();
          const advanced = marked.lastSeenCursor as { createdAt: number; id: string };
          expect(
            advanced.createdAt > cursor.createdAt ||
              (advanced.createdAt === cursor.createdAt && advanced.id >= cursor.id),
          ).toBe(true);
        }
        expect(catchUpItems(allVisible, marked)).toEqual([]);
        const remarked = markItemsSeen(marked, caught);
        expect(remarked.lastSeenCursor).toEqual(marked.lastSeenCursor);
      }),
      PBT_OPTIONS,
    );
  });
});

describe('duplicate id canonicalization', () => {
  const epubReader: ReaderState = { hasLocalEpub: true, confirmedFraction: 0.5 };

  it('fails closed: a hidden duplicate hides the id in either order', () => {
    const hiddenLater = item({ id: 'x', createdAt: 3000, relativeProgress: null, chapterLabel: 'Chapter 9' });
    const visibleOld = item({ id: 'x', createdAt: 1000, relativeProgress: 0.2 });
    expect(visibleItemsForReader([hiddenLater, visibleOld], epubReader)).toEqual([]);
    expect(visibleItemsForReader([visibleOld, hiddenLater], epubReader)).toEqual([]);
    expect(catchUpItems([hiddenLater, visibleOld], epubReader)).toEqual([]);
  });

  it('regression (seed 83043707): undefined vs null progress copies are permutation-independent', () => {
    const reader: ReaderState = {
      hasLocalEpub: false,
      confirmedFraction: 0,
      ownHighlightQuotes: [],
      revealedChapterLabels: [],
      revealedItemIds: ['dup-c'],
    };
    const undefinedCopy: CircleItem = {
      id: 'dup-c',
      kind: 'lounge_message',
      createdAt: 2,
      relativeProgress: undefined,
      quoteText: 'hello world',
      chapterLabel: null,
    };
    const nullCopy: CircleItem = { ...undefinedCopy, relativeProgress: null };
    const forward = visibleItemsForReader([undefinedCopy, nullCopy], reader);
    const backward = visibleItemsForReader([nullCopy, undefinedCopy], reader);
    expect(backward).toEqual(forward);
    expect(forward).toHaveLength(1);
    // The type-tagged canonical key sorts 'undefined' after 'null', so the
    // undefined-progress copy is the deterministic representative.
    expect(forward).toEqual([undefinedCopy]);

    const missingCopy: CircleItem = {
      id: 'dup-c',
      kind: 'lounge_message',
      createdAt: 2,
      quoteText: 'hello world',
      chapterLabel: null,
    };
    const forwardMissing = visibleItemsForReader([missingCopy, undefinedCopy], reader);
    const backwardMissing = visibleItemsForReader([undefinedCopy, missingCopy], reader);
    expect(backwardMissing).toEqual(forwardMissing);
    expect(forwardMissing).toHaveLength(1);
  });

  it('hides EPUB ids whose copies disagree (0.9 vs 0.1 at confirmed 0.5)', () => {
    const ahead = item({ id: 'x', createdAt: 3000, relativeProgress: 0.9 });
    const behind = item({ id: 'x', createdAt: 1000, relativeProgress: 0.1 });
    expect(visibleItemsForReader([ahead, behind], epubReader)).toEqual([]);
    expect(visibleItemsForReader([behind, ahead], epubReader)).toEqual([]);
  });

  it('picks the latest copy when ALL duplicates are visible, in either order', () => {
    const visibleOld = item({ id: 'x', createdAt: 1000, relativeProgress: 0.2 });
    const visibleNew = item({ id: 'x', createdAt: 2000, relativeProgress: 0.4 });
    const forward = visibleItemsForReader([visibleOld, visibleNew], epubReader);
    const backward = visibleItemsForReader([visibleNew, visibleOld], epubReader);
    expect(forward).toEqual([visibleNew]);
    expect(backward).toEqual(forward);
    const hidden = item({ id: 'x', createdAt: 3000, relativeProgress: null });
    expect(visibleItemsForReader([hidden, visibleOld, visibleNew], epubReader)).toEqual([]);
    expect(visibleItemsForReader([visibleNew, visibleOld, hidden], epubReader)).toEqual([]);
    expect(visibleItemsForReader([hidden], epubReader)).toEqual([]);
  });

  it('fails closed for companion fields: a fabricated own-quote copy cannot reveal a hidden duplicate', () => {
    const companion: ReaderState = {
      hasLocalEpub: false,
      confirmedFraction: 0,
      ownHighlightQuotes: ['secret'],
      revealedChapterLabels: ['Chapter 3'],
    };
    const fabricated = item({ id: 'x', createdAt: 1000, quoteText: 'secret' });
    const genuineHidden = item({ id: 'x', createdAt: 2000, quoteText: 'a genuine spoiler quote' });
    expect(visibleItemsForReader([fabricated, genuineHidden], companion)).toEqual([]);
    expect(visibleItemsForReader([genuineHidden, fabricated], companion)).toEqual([]);
    const plainCopy = item({ id: 'y', createdAt: 5000, chapterLabel: null, quoteText: 'a friend wrote this' });
    const labelledCopy = item({ id: 'y', createdAt: 1000, chapterLabel: 'Chapter 3' });
    expect(visibleItemsForReader([plainCopy, labelledCopy], companion)).toEqual([]);
    expect(visibleItemsForReader([labelledCopy, plainCopy], companion)).toEqual([]);
  });

  it('cursors ignore ids that are not visible under all copies', () => {
    const hiddenLater = item({ id: 'x', createdAt: 3000, relativeProgress: null });
    const visibleOld = item({ id: 'x', createdAt: 1000, relativeProgress: 0.2 });
    const mixed = [hiddenLater, visibleOld];
    const marked = markItemsSeen(epubReader, mixed);
    // The mixed-visibility id is hidden fail-closed, so nothing is marked.
    expect(marked.lastSeenCursor).toBeNull();
    expect(nextSeenCursor(mixed, null, epubReader)).toBeNull();
    expect(canonicalItemsById(mixed, epubReader)).toEqual([]);
    // Without a reader, canonicalization is structural only (latest copy).
    expect(canonicalItemsById(mixed)).toEqual([hiddenLater]);
    // Once only visible copies remain, delivery and cursor work as usual.
    const visibleNew = item({ id: 'x', createdAt: 2000, relativeProgress: 0.4 });
    expect(catchUpItems([visibleNew], marked)).toEqual([visibleNew]);
    const markedVisible = markItemsSeen(marked, [visibleOld, visibleNew]);
    expect(markedVisible.lastSeenCursor).toEqual({ createdAt: 2000, id: 'x' });
    expect(catchUpItems([visibleOld, visibleNew], markedVisible)).toEqual([]);
  });
});

function shuffleWithSeed<T>(input: readonly T[], seed: number): T[] {
  const out = [...input];
  let state = (seed >>> 0) || 1;
  const rand = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

const duplicateItemSpecArb = fc.record({
  id: fc.constantFrom('dup-a', 'dup-b', 'dup-c'),
  kind: fc.constantFrom('annotation', 'lounge_message', 'milestone', 'session_change'),
  createdAt: fc.integer({ min: 0, max: 6 }),
  relativeProgress: progressArb,
  quoteText: fc.option(
    fc.constantFrom('hello world', 'Hello   World', 'a friend quote', ''),
    { nil: null },
  ),
  chapterLabel: fc.option(fc.constantFrom('Chapter 1', 'Chapter 3', 'Chapter 4'), {
    nil: null,
  }),
});
const duplicateItemsArb = fc
  .array(duplicateItemSpecArb, { minLength: 0, maxLength: 10 })
  .map((specs): CircleItem[] => specs as unknown as CircleItem[]);
const duplicateReaderArb = fc
  .record({
    hasLocalEpub: fc.boolean(),
    confirmedTenths: fc.integer({ min: 0, max: 10 }),
    ownQuotes: fc.subarray(['hello world', 'a friend quote']),
    chapters: fc.subarray(['Chapter 1', 'Chapter 3']),
    ids: fc.subarray(['dup-a', 'dup-b', 'dup-c']),
  })
  .map(
    (spec): ReaderState => ({
      hasLocalEpub: spec.hasLocalEpub,
      confirmedFraction: spec.confirmedTenths / 10,
      ownHighlightQuotes: spec.ownQuotes,
      revealedChapterLabels: spec.chapters,
      revealedItemIds: spec.ids,
    }),
  );

describe('duplicate visibility properties', () => {
  it('output is permutation-independent and only all-visible ids appear', () => {
    fc.assert(
      fc.property(
        duplicateItemsArb,
        duplicateReaderArb,
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 20 }),
        (items, reader, permSeed, cursorPick) => {
          const visible = visibleItemsForReader(items, reader);
          const permuted = shuffleWithSeed(items, permSeed);

          // Permutation (and reversal) never changes the result.
          expect(visibleItemsForReader(permuted, reader)).toEqual(visible);
          expect(visibleItemsForReader([...items].reverse(), reader)).toEqual(visible);

          // At most one item per id, sorted by (createdAt, id).
          const visibleIds = visible.map((i) => i.id);
          expect(new Set(visibleIds).size).toBe(visibleIds.length);
          for (let i = 1; i < visible.length; i++) {
            const prev = cursorFromItem(visible[i - 1]);
            const curr = cursorFromItem(visible[i]);
            expect(compareSeenCursors(prev, curr)).toBeLessThanOrEqual(0);
          }

          // Exactly the ids whose copies are ALL visible appear (fail-closed
          // intersection, checked copy-by-copy via singleton visibility),
          // and each shown representative is itself visible.
          const copiesById = new Map<string, CircleItem[]>();
          for (const copy of items) {
            const copies = copiesById.get(copy.id);
            if (copies) copies.push(copy);
            else copiesById.set(copy.id, [copy]);
          }
          const allVisibleIds = new Set<string>();
          for (const [id, copies] of copiesById) {
            if (copies.every((copy) => visibleItemsForReader([copy], reader).length === 1)) {
              allVisibleIds.add(id);
            }
          }
          expect(new Set(visibleIds)).toEqual(allVisibleIds);
          for (const shown of visible) {
            expect(visibleIds.filter((id) => id === shown.id)).toHaveLength(1);
            expect(visibleItemsForReader([shown], reader)).toEqual([shown]);
          }

          // Cursor laws hold over the canonical representatives.
          const cursor =
            items.length === 0
              ? null
              : cursorFromItem(items[cursorPick % items.length]);
          const startReader: ReaderState = { ...reader, lastSeenCursor: cursor };
          const caught = catchUpItems(permuted, startReader);
          expect(caught).toEqual(catchUpItems(items, startReader));
          const beforeCursor = cursor
            ? visible.filter((i) => compareSeenCursors(cursorFromItem(i), cursor) <= 0)
            : [];
          expect([...beforeCursor, ...caught].map((i) => i.id)).toEqual(visibleIds);

          const marked = markItemsSeen(startReader, caught);
          expect(catchUpItems(items, marked)).toEqual([]);
          expect(markItemsSeen(marked, caught).lastSeenCursor).toEqual(marked.lastSeenCursor);
          expect(nextSeenCursor(caught, cursor, reader)).toEqual(marked.lastSeenCursor);
          if (cursor) {
            expect(marked.lastSeenCursor).not.toBeNull();
            expect(
              compareSeenCursors(marked.lastSeenCursor as SeenCursor, cursor),
            ).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      PBT_OPTIONS,
    );
  });
});