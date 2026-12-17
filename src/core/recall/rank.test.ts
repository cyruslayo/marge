import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { normalizeText } from '../textNormalize';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  RECALL_RANKER_CONFIG,
  computeRecallRecencyBoost,
  cosineSimilarity,
  dedupeRecallItems,
  hasExactQuoteMatch,
  paginateRecallResults,
  rankRecall,
  tokenizeForRecall,
  type RankRecallOptions,
} from './rank';
import type { RecallItem, RecallVector } from './types';

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const VOCAB = ['alpha', 'beta', 'gamma', 'delta', 'reading', 'notes', 'quote', 'paris', 'river', 'quiet'] as const;

function item(overrides: Partial<RecallItem> & { id: string }): RecallItem {
  return {
    kind: 'highlight',
    text: 'alpha beta',
    createdAt: NOW,
    ...overrides,
  };
}

// --- Brute-force reference: an independent, naive implementation of the
// formula documented in rank.ts, driven by the same exported config. ---
function refTokenize(text: string): string[] {
  return normalizeText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function refCosine(a: readonly number[], b: readonly number[]): number | null {
  if (a.length === 0 || a.length !== b.length) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return null;
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return null;
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb))));
}

interface RefHit {
  id: string;
  score: number;
  keywordScore: number;
  vectorScore: number | null;
  recencyBoost: number;
  exactQuote: boolean;
}

function refRank(
  query: string,
  rawItems: readonly RecallItem[],
  options: RankRecallOptions,
): RefHit[] {
  const cfg = RECALL_RANKER_CONFIG;
  // Generated corpora use unique ids, so no dedupe is needed here.
  const corpus = rawItems.filter(
    (it) =>
      !it.deleted &&
      !it.tombstoned &&
      it.visibility !== 'hidden' &&
      (it.text.trim() !== '' || (it.note?.trim() ?? '') !== ''),
  );
  const docs = corpus.map((it) => refTokenize(it.note ? `${it.text} ${it.note}` : it.text));
  const avgdl = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, docs.length);
  const queryTokens = Array.from(new Set(refTokenize(query)));
  const hits: RefHit[] = [];
  for (let idx = 0; idx < corpus.length; idx++) {
    const it = corpus[idx];
    const doc = docs[idx];
    let keywordScore = 0;
    if (avgdl > 0) {
      for (const qt of queryTokens) {
        const tf = doc.filter((t) => t === qt).length;
        if (tf === 0) continue;
        const df = docs.filter((d) => d.includes(qt)).length;
        const idf = Math.log(1 + (corpus.length - df + 0.5) / (df + 0.5));
        keywordScore += (idf * (tf * (cfg.bm25k1 + 1))) / (tf + cfg.bm25k1 * (1 - cfg.bm25b + (cfg.bm25b * doc.length) / avgdl));
      }
    }
    let vectorScore: number | null = null;
    if (options.queryVector && options.modelId) {
      const matches = (options.vectors ?? []).filter(
        (v) => v.itemId === it.id && v.modelId === options.modelId,
      );
      if (matches.length > 0) {
        matches.sort((x, y) => (x.values.join(',') < y.values.join(',') ? -1 : 1));
        vectorScore = refCosine(options.queryVector, matches[0].values);
      }
    }
    // Exact quote: contiguous RAW query token subsequence in item text
    // (repetitions matter: "alpha alpha" needs two in a row).
    const rawQueryTokens = refTokenize(query);
    const textTokens = refTokenize(it.text);
    let exactQuote = false;
    outer: for (let s = 0; s + rawQueryTokens.length <= textTokens.length; s++) {
      for (let i = 0; i < rawQueryTokens.length; i++) {
        if (textTokens[s + i] !== rawQueryTokens[i]) continue outer;
      }
      exactQuote = true;
      break;
    }
    if (!(keywordScore > 0 || (vectorScore !== null && vectorScore > 0) || exactQuote)) continue;
    const kw = options.weights?.keywordWeight ?? cfg.keywordWeight;
    const vw = options.weights?.vectorWeight ?? cfg.vectorWeight;
    // Recency: bounded exponential decay from updatedAt ?? createdAt;
    // exactly 0 without a finite injected now.
    let recencyBoost = 0;
    if (options.now !== undefined && Number.isFinite(options.now)) {
      const stamp = it.updatedAt ?? it.createdAt;
      if (Number.isFinite(stamp)) {
        const ageDays = Math.max(0, (options.now - stamp) / 86400000);
        recencyBoost = cfg.recencyBoostMax * Math.pow(0.5, ageDays / cfg.recencyHalfLifeDays);
      }
    }
    hits.push({
      id: it.id,
      score:
        kw * keywordScore +
        vw * (vectorScore !== null ? Math.max(vectorScore, 0) : 0) +
        recencyBoost,
      keywordScore,
      vectorScore,
      recencyBoost,
      exactQuote,
    });
  }
  hits.sort((a, b) => {
    if (a.exactQuote !== b.exactQuote) return a.exactQuote ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const limit = options.limit === undefined ? cfg.defaultLimit : Math.max(0, Math.floor(options.limit));
  return hits.slice(0, limit);
}

const wordArb = fc.constantFrom(...VOCAB);
const textArb = fc.array(wordArb, { minLength: 1, maxLength: 6 }).map((ws) => ws.join(' '));
const vecValueArb = fc.integer({ min: -4, max: 4 }).map((n) => n / 4);
const vectorValuesArb = fc.array(vecValueArb, { minLength: 3, maxLength: 3 });

const corpusArb = fc
  .array(
    fc.record({
      text: textArb,
      note: fc.option(textArb, { nil: undefined }),
      deleted: fc.constantFrom(false, false, false, false, true),
      createdDaysAgo: fc.integer({ min: 0, max: 400 }),
      updatedDaysAgo: fc.option(fc.integer({ min: 0, max: 400 }), { nil: undefined }),
    }),
    { minLength: 0, maxLength: 8 },
  )
  .map((partials) =>
    partials.map((p, i) => ({
      id: `item-${i}`,
      kind: 'highlight' as const,
      text: p.text,
      note: p.note,
      deleted: p.deleted,
      createdAt: NOW - p.createdDaysAgo * DAY_MS,
      updatedAt:
        p.updatedDaysAgo === undefined ? undefined : NOW - p.updatedDaysAgo * DAY_MS,
    })),
  );

describe('rankRecall units', () => {
  it('returns [] for empty, whitespace, and tokenless queries', () => {
    const items = [item({ id: 'a' })];
    expect(rankRecall('', items)).toEqual([]);
    expect(rankRecall('   \n\t ', items)).toEqual([]);
    expect(rankRecall('!!! ???', items)).toEqual([]);
  });

  it('surfaces keyword-only items without vectors, and vector-only items without keyword hits', () => {
    const items = [
      item({ id: 'kw', text: 'the river runs quiet through paris' }),
      item({ id: 'vec', text: 'completely different words here' }),
      item({ id: 'none', text: 'nothing relevant at all' }),
    ];
    const vectors: RecallVector[] = [
      { itemId: 'vec', modelId: 'm1', values: [1, 0, 0] },
    ];
    const results = rankRecall('river paris', items, {
      queryVector: [1, 0, 0],
      vectors,
      modelId: 'm1',
    });
    const ids = results.map((r) => r.item.id);
    expect(ids).toContain('kw');
    expect(ids).toContain('vec');
    expect(ids).not.toContain('none');
    const vec = results.find((r) => r.item.id === 'vec')!;
    expect(vec.keywordScore).toBe(0);
    expect(vec.vectorScore).toBeCloseTo(1, 10);
    const kw = results.find((r) => r.item.id === 'kw')!;
    expect(kw.vectorScore).toBeNull();
    expect(kw.keywordScore).toBeGreaterThan(0);
  });

  it('falls back to keyword-only when the vector model does not match', () => {
    const items = [
      item({ id: 'a', text: 'alpha river' }),
      item({ id: 'b', text: 'alpha beta gamma delta' }),
    ];
    const vectors: RecallVector[] = [{ itemId: 'a', modelId: 'other-model', values: [1, 0] }];
    const withMismatch = rankRecall('alpha', items, {
      queryVector: [1, 0],
      vectors,
      modelId: 'm1',
    });
    const keywordOnly = rankRecall('alpha', items, {});
    expect(withMismatch.map((r) => r.item.id)).toEqual(keywordOnly.map((r) => r.item.id));
    expect(withMismatch.every((r) => r.vectorScore === null)).toBe(true);
  });

  it('ranks a normalized exact quote above any vector-only result, regardless of weights', () => {
    const items = [
      item({ id: 'vec-only', text: 'unrelated vocabulary entirely', kind: 'capture' }),
      item({ id: 'exact', text: 'She whispered, “the river remembers everything” twice.' }),
    ];
    const vectors: RecallVector[] = [{ itemId: 'vec-only', modelId: 'm1', values: [1, 1, 0] }];
    const results = rankRecall('the river remembers everything', items, {
      queryVector: [1, 1, 0],
      vectors,
      modelId: 'm1',
      weights: { keywordWeight: 0, vectorWeight: 100 },
    });
    expect(results.map((r) => r.item.id)).toEqual(['exact', 'vec-only']);
    expect(results[0].exactQuote).toBe(true);
    expect(results[0].vectorScore).toBeNull();
  });

  it('breaks score ties by item id ascending, independent of input order', () => {
    const items = [item({ id: 'b-item', text: 'alpha beta' }), item({ id: 'a-item', text: 'alpha beta' })];
    expect(rankRecall('alpha', items).map((r) => r.item.id)).toEqual(['a-item', 'b-item']);
    expect(rankRecall('alpha', [...items].reverse()).map((r) => r.item.id)).toEqual(['a-item', 'b-item']);
  });

  it('adds a bounded recency boost from injected now, using updatedAt over createdAt', () => {
    const items = [
      item({ id: 'a-old', text: 'alpha beta', createdAt: NOW - 365 * DAY_MS }),
      item({ id: 'z-new', text: 'alpha beta', createdAt: NOW }),
    ];
    // Without now: unchanged time-invariant behaviour, id tie-break wins.
    const withoutNow = rankRecall('alpha', items);
    expect(withoutNow.map((r) => r.item.id)).toEqual(['a-old', 'z-new']);
    expect(withoutNow.every((r) => r.recencyBoost === 0)).toBe(true);
    const nonFinite = rankRecall('alpha', items, { now: Number.NaN });
    expect(nonFinite.every((r) => r.recencyBoost === 0)).toBe(true);
    expect(nonFinite.map((r) => r.item.id)).toEqual(['a-old', 'z-new']);

    // With now: the otherwise-identical newer item outranks the older one,
    // despite losing the id tie-break.
    const withNow = rankRecall('alpha', items, { now: NOW });
    expect(withNow.map((r) => r.item.id)).toEqual(['z-new', 'a-old']);
    const [fresh, stale] = withNow;
    expect(fresh.recencyBoost).toBeCloseTo(RECALL_RANKER_CONFIG.recencyBoostMax, 10);
    expect(stale.recencyBoost).toBeGreaterThanOrEqual(0);
    expect(stale.recencyBoost).toBeLessThan(fresh.recencyBoost);
    expect(fresh.keywordScore).toBeCloseTo(stale.keywordScore, 10);
    expect(fresh.score - stale.score).toBeCloseTo(fresh.recencyBoost - stale.recencyBoost, 10);
  });

  it('bounds recencyBoost to [0, recencyBoostMax] with the configured half-life', () => {
    const max = RECALL_RANKER_CONFIG.recencyBoostMax;
    const half = RECALL_RANKER_CONFIG.recencyHalfLifeDays;
    const atAge = (days: number) => computeRecallRecencyBoost({ createdAt: NOW - days * DAY_MS }, NOW);
    expect(atAge(0)).toBeCloseTo(max, 12);
    expect(atAge(half)).toBeCloseTo(max / 2, 12);
    expect(atAge(2 * half)).toBeCloseTo(max / 4, 12);
    for (const days of [0, 1, 30, 365, 3650]) {
      const boost = atAge(days);
      expect(boost).toBeGreaterThanOrEqual(0);
      expect(boost).toBeLessThanOrEqual(max);
    }
    expect(atAge(3650)).toBeLessThan(atAge(30));
    // Future-dated stamps clamp to age 0 (max boost, still bounded).
    expect(computeRecallRecencyBoost({ createdAt: NOW + DAY_MS }, NOW)).toBeCloseTo(max, 12);
    // updatedAt wins over createdAt when present.
    expect(
      computeRecallRecencyBoost({ createdAt: NOW - 365 * DAY_MS, updatedAt: NOW }, NOW),
    ).toBeCloseTo(max, 12);
    // Omitted / non-finite now -> exactly 0.
    expect(computeRecallRecencyBoost({ createdAt: NOW }, undefined)).toBe(0);
    expect(computeRecallRecencyBoost({ createdAt: NOW }, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('keeps exact-quote dominance over a brand-new perfect vector hit when now is supplied', () => {
    const items = [
      item({ id: 'vector-new', text: 'unrelated vocabulary entirely', kind: 'capture', createdAt: NOW }),
      item({
        id: 'exact-old',
        text: 'lead the river remembers everything trail',
        kind: 'quote',
        createdAt: NOW - 365 * DAY_MS,
      }),
    ];
    const vectors: RecallVector[] = [{ itemId: 'vector-new', modelId: 'm1', values: [1, 0] }];
    const results = rankRecall('the river remembers everything', items, {
      queryVector: [1, 0],
      vectors,
      modelId: 'm1',
      now: NOW,
    });
    expect(results.map((r) => r.item.id)).toEqual(['exact-old', 'vector-new']);
    expect(results[1].recencyBoost).toBeCloseTo(RECALL_RANKER_CONFIG.recencyBoostMax, 10);
  });

  it('never surfaces an item on recency alone', () => {
    const items = [
      item({ id: 'new-unmatched', text: 'zzz qqq unrelated', createdAt: NOW }),
      item({ id: 'old-matched', text: 'alpha beta', createdAt: NOW - 365 * DAY_MS }),
    ];
    const results = rankRecall('alpha', items, { now: NOW });
    expect(results.map((r) => r.item.id)).toEqual(['old-matched']);
  });

  it('excludes deleted, tombstoned, and hidden items; includes book citation fields', () => {
    const items = [
      item({ id: 'gone', text: 'alpha river', deleted: true }),
      item({ id: 'tomb', text: 'alpha river', tombstoned: true }),
      item({ id: 'hid', text: 'alpha river', visibility: 'hidden' }),
      item({
        id: 'kept',
        text: 'alpha river',
        bookId: 'book-1',
        bookTitle: 'Rivers',
        chapter: 'Chapter 3',
        location: 'p. 42',
      }),
    ];
    const results = rankRecall('alpha', items);
    expect(results.map((r) => r.item.id)).toEqual(['kept']);
    expect(results[0].citation).toEqual({
      bookId: 'book-1',
      bookTitle: 'Rivers',
      chapter: 'Chapter 3',
      location: 'p. 42',
    });
  });

  it('builds a bounded snippet around the match and a head snippet for vector-only hits', () => {
    const longText = `${'filler '.repeat(30)}needle ${'filler '.repeat(30)}`;
    const [hit] = rankRecall('needle', [item({ id: 'a', text: longText })]);
    expect(hit.matchedSnippet).toContain('needle');
    expect(hit.matchedSnippet.startsWith('…')).toBe(true);
    expect(hit.matchedSnippet.endsWith('…')).toBe(true);
    const [vecHit] = rankRecall(
      'absent',
      [item({ id: 'v', text: 'head words here' })],
      { queryVector: [1, 0], vectors: [{ itemId: 'v', modelId: 'm', values: [1, 0] }], modelId: 'm' },
    );
    expect(vecHit.matchedSnippet).toBe('head words here');
  });

  it('resolves duplicate ids to the most recently updated entry', () => {
    const items: RecallItem[] = [
      { id: 'dup', kind: 'note', text: 'stale alpha', createdAt: NOW, updatedAt: NOW + 1 },
      { id: 'dup', kind: 'note', text: 'fresh alpha', createdAt: NOW, updatedAt: NOW + 10 },
    ];
    const results = rankRecall('alpha', items);
    expect(results).toHaveLength(1);
    expect(results[0].item.text).toBe('fresh alpha');
  });

  it('suppresses an id outright when any duplicate copy is tombstoned/deleted/hidden (both orders)', () => {
    const live = item({ id: 'x', text: 'aaa live words' });
    const copies: RecallItem[] = [
      item({ id: 'x', text: 'zzz tombstone words', tombstoned: true }),
      item({ id: 'x', text: 'zzz deleted words', deleted: true }),
      item({ id: 'x', text: 'zzz hidden words', visibility: 'hidden' }),
    ];
    for (const suppressed of copies) {
      for (const order of [
        [live, suppressed],
        [suppressed, live],
      ]) {
        const deduped = dedupeRecallItems(order);
        expect(deduped).toHaveLength(1);
        expect(deduped[0]).toBe(suppressed);
        // Neither the live copy's text nor any echo of it may surface.
        expect(rankRecall('aaa', order)).toEqual([]);
        expect(rankRecall('live', order)).toEqual([]);
      }
    }
    // A far-newer live copy still cannot resurrect a tombstoned id.
    const liveNewer = item({ id: 'x', text: 'aaa live words', updatedAt: NOW + 365 * DAY_MS });
    const tombOld = copies[0];
    expect(dedupeRecallItems([liveNewer, tombOld])[0]).toBe(tombOld);
    expect(dedupeRecallItems([tombOld, liveNewer])[0]).toBe(tombOld);
  });

  it('treats non-finite dedupe stamps as -Infinity deterministically (no first-wins)', () => {
    const nanItem = item({ id: 'x', text: 'nan alpha', createdAt: Number.NaN });
    const finiteItem = item({ id: 'x', text: 'finite alpha', createdAt: NOW });
    expect(dedupeRecallItems([nanItem, finiteItem])[0]).toBe(finiteItem);
    expect(dedupeRecallItems([finiteItem, nanItem])[0]).toBe(finiteItem);
    // NaN updatedAt does not fall back to a fresh createdAt.
    const nanUpdated = item({
      id: 'x',
      text: 'nanupdated alpha',
      createdAt: NOW,
      updatedAt: Number.NaN,
    });
    expect(dedupeRecallItems([nanUpdated, finiteItem])[0]).toBe(finiteItem);
    expect(dedupeRecallItems([finiteItem, nanUpdated])[0]).toBe(finiteItem);
    // Both non-finite: canonical serialization decides, either order.
    const aaa = item({ id: 'x', text: 'aaa alpha', createdAt: Number.POSITIVE_INFINITY });
    const zzz = item({ id: 'x', text: 'zzz alpha', createdAt: Number.NaN });
    expect(dedupeRecallItems([aaa, zzz])[0]).toBe(aaa);
    expect(dedupeRecallItems([zzz, aaa])[0]).toBe(aaa);
  });

  it('preserves hostile ids through ranking', () => {
    const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
    const items = ids.map((id) => item({ id, text: 'alpha hostile words' }));
    const ranked = rankRecall('alpha', items, { now: NOW });
    expect(ranked.map((r) => r.item.id).sort()).toEqual([...ids].sort());
  });

  it('tokenizes on punctuation and matches exact phrases token-contiguously', () => {
    expect(tokenizeForRecall('“Hello,”  she—said…')).toEqual(['hello', 'she', 'said']);
    expect(hasExactQuoteMatch('the river runs', 'river')).toBe(true);
    expect(hasExactQuoteMatch('articles about art', 'art')).toBe(true); // standalone token 'art'
    expect(hasExactQuoteMatch('article', 'art')).toBe(false); // partial word never matches
    expect(hasExactQuoteMatch('a b c', 'b c')).toBe(true);
    expect(hasExactQuoteMatch('a x c', 'a c')).toBe(false);
  });

  it('cosineSimilarity handles degenerate inputs without NaN', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 12);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([], [])).toBeNull();
    expect(cosineSimilarity([0, 0], [1, 1])).toBeNull();
    expect(cosineSimilarity([1], [1, 2])).toBeNull();
    expect(cosineSimilarity([Number.NaN, 1], [1, 1])).toBeNull();
  });
});

describe('rankRecall property tests', () => {
  it('matches a brute-force reference implementation of the documented formula', () => {
    fc.assert(
      fc.property(
        corpusArb,
        fc.array(wordArb, { minLength: 1, maxLength: 3 }),
        vectorValuesArb,
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.array(vectorValuesArb, { minLength: 8, maxLength: 8 }),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.boolean(),
        (items, queryWords, queryVector, useVector, modelMismatch, hasVec, vecValues, vecModelA, supplyNow) => {
          const vectors: RecallVector[] = [];
          items.forEach((_it, i) => {
            if (hasVec[i]) {
              vectors.push({
                itemId: `item-${i}`,
                modelId: vecModelA[i] ? 'model-a' : 'model-b',
                values: vecValues[i],
              });
            }
          });
          const options: RankRecallOptions = {
            queryVector: useVector ? queryVector : undefined,
            vectors,
            modelId: modelMismatch ? 'model-x' : 'model-a',
            now: supplyNow ? NOW + 7 * DAY_MS : undefined,
          };
          const actual = rankRecall(queryWords.join(' '), items, options);
          const expected = refRank(queryWords.join(' '), items, options);
          expect(actual.map((r) => r.item.id)).toEqual(expected.map((h) => h.id));
          const byId = new Map(expected.map((h) => [h.id, h]));
          for (const hit of actual) {
            const ref = byId.get(hit.item.id)!;
            expect(hit.score).toBeCloseTo(ref.score, 10);
            expect(hit.keywordScore).toBeCloseTo(ref.keywordScore, 10);
            if (ref.vectorScore === null) expect(hit.vectorScore).toBeNull();
            else expect(hit.vectorScore).toBeCloseTo(ref.vectorScore, 10);
            expect(hit.recencyBoost).toBeCloseTo(ref.recencyBoost, 10);
            expect(hit.recencyBoost).toBeGreaterThanOrEqual(0);
            expect(hit.recencyBoost).toBeLessThanOrEqual(RECALL_RANKER_CONFIG.recencyBoostMax);
            if (!supplyNow) expect(hit.recencyBoost).toBe(0);
            expect(hit.exactQuote).toBe(ref.exactQuote);
          }
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('is input-order independent and returns unique ids', () => {
    fc.assert(
      fc.property(corpusArb, fc.array(wordArb, { minLength: 1, maxLength: 3 }), (items, queryWords) => {
        const query = queryWords.join(' ');
        const forward = rankRecall(query, items);
        const reversed = rankRecall(query, [...items].reverse());
        const rotated = rankRecall(query, [...items.slice(3), ...items.slice(0, 3)]);
        expect(reversed.map((r) => r.item.id)).toEqual(forward.map((r) => r.item.id));
        expect(rotated.map((r) => r.item.id)).toEqual(forward.map((r) => r.item.id));
        expect(new Set(forward.map((r) => r.item.id)).size).toBe(forward.length);
        // Same law with recency active: order and scores are permutation-stable.
        const nowForward = rankRecall(query, items, { now: NOW + 7 * DAY_MS });
        const nowReversed = rankRecall(query, [...items].reverse(), { now: NOW + 7 * DAY_MS });
        expect(nowReversed.map((r) => r.item.id)).toEqual(nowForward.map((r) => r.item.id));
        nowReversed.forEach((hit, i) => {
          expect(hit.score).toBeCloseTo(nowForward[i].score, 10);
          expect(hit.recencyBoost).toBeCloseTo(nowForward[i].recencyBoost, 10);
        });
      }),
      PBT_OPTIONS,
    );
  });

  it('always puts a verbatim quote above a perfect vector-only hit', () => {
    fc.assert(
      fc.property(
        fc.array(wordArb, { minLength: 2, maxLength: 3 }),
        vectorValuesArb,
        (phraseWords, queryVector) => {
          const phrase = phraseWords.join(' ');
          const items: RecallItem[] = [
            {
              id: 'exact-item',
              kind: 'quote',
              text: `lead in ${phrase} and trailing words`,
              createdAt: NOW,
            },
            {
              id: 'vector-item',
              kind: 'capture',
              text: 'unrelated tokens zzzqqq www',
              createdAt: NOW,
            },
          ];
          const vectors: RecallVector[] = [
            { itemId: 'vector-item', modelId: 'm', values: [...queryVector] },
          ];
          const results = rankRecall(phrase, items, {
            queryVector,
            vectors,
            modelId: 'm',
          });
          const ids = results.map((r) => r.item.id);
          expect(ids[0]).toBe('exact-item');
          // The vector item appears only when its cosine is actually positive.
          const cosine = cosineSimilarity(queryVector, queryVector);
          if (cosine !== null && cosine > 0) expect(ids).toContain('vector-item');
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('returns [] for whitespace-only queries over any corpus', () => {
    fc.assert(
      fc.property(corpusArb, fc.constantFrom('', ' ', '  \n\t  '), (items, query) => {
        expect(rankRecall(query, items)).toEqual([]);
      }),
      PBT_OPTIONS,
    );
  });

  it('dedupe suppresses ids with any suppressed duplicate and is order-independent', () => {
    const dupItemArb = fc
      .record({
        id: fc.constantFrom('dup-a', 'dup-b', 'dup-c'),
        text: fc.constantFrom('aaa alpha', 'zzz alpha', 'alpha beta'),
        state: fc.constantFrom('live', 'live', 'live', 'deleted', 'tombstoned', 'hidden'),
        createdAt: fc.oneof(
          fc.integer({ min: NOW - 400 * DAY_MS, max: NOW + 10 * DAY_MS }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
        ),
        updatedAt: fc.option(
          fc.oneof(
            fc.integer({ min: NOW - 400 * DAY_MS, max: NOW + 10 * DAY_MS }),
            fc.constant(Number.NaN),
          ),
          { nil: undefined },
        ),
      })
      .map((p): RecallItem => {
        const base: RecallItem = {
          id: p.id,
          kind: 'highlight',
          text: p.text,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        };
        if (p.state === 'deleted') return { ...base, deleted: true };
        if (p.state === 'tombstoned') return { ...base, tombstoned: true };
        if (p.state === 'hidden') return { ...base, visibility: 'hidden' };
        return base;
      });
    const severityOf = (it: RecallItem) =>
      it.tombstoned ? 3 : it.deleted ? 2 : it.visibility === 'hidden' ? 1 : 0;
    const stampOf = (it: RecallItem) => {
      const stamp = it.updatedAt ?? it.createdAt;
      return Number.isFinite(stamp) ? stamp : -Infinity;
    };
    fc.assert(
      fc.property(fc.array(dupItemArb, { minLength: 0, maxLength: 12 }), (items) => {
        const deduped = dedupeRecallItems(items);
        const reversed = dedupeRecallItems([...items].reverse());
        expect(reversed).toEqual(deduped);
        const suppressedIds = new Set<string>();
        for (const winner of deduped) {
          const group = items.filter((it) => it.id === winner.id);
          const maxSeverity = Math.max(...group.map(severityOf));
          expect(severityOf(winner)).toBe(maxSeverity);
          if (maxSeverity > 0) {
            suppressedIds.add(winner.id);
            expect(severityOf(winner)).toBeGreaterThan(0);
          } else {
            expect(stampOf(winner)).toBe(Math.max(...group.map(stampOf)));
          }
          expect(group).toContain(winner);
        }
        // Downstream: a suppressed id never ranks, whichever copy was live.
        for (const hit of rankRecall('alpha', items)) {
          expect(suppressedIds.has(hit.item.id)).toBe(false);
        }
      }),
      PBT_OPTIONS,
    );
  });

  it('pages through ranked results visiting each hit exactly once', () => {
    fc.assert(
      fc.property(
        fc.array(wordArb, { minLength: 3, maxLength: 8 }),
        fc.integer({ min: 1, max: 4 }),
        (words, pageSize) => {
          const items = words.map((w, i) => item({ id: `p-${i}`, text: `alpha ${w}` }));
          const all = rankRecall('alpha', items, { limit: 100 });
          const seen: string[] = [];
          let page = paginateRecallResults(all, { offset: 0, limit: pageSize });
          // Bounded walk: nextOffset strictly increases or is null.
          for (let guard = 0; guard < 50 && page.nextOffset !== null; guard++) {
            seen.push(...page.items.map((r) => r.item.id));
            page = paginateRecallResults(all, { offset: page.nextOffset, limit: pageSize });
          }
          seen.push(...page.items.map((r) => r.item.id));
          expect(seen).toEqual(all.map((r) => r.item.id));
          expect(new Set(seen).size).toBe(seen.length);
          expect(page.total).toBe(all.length);
        },
      ),
      PBT_OPTIONS,
    );
  });
});