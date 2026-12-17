/**
 * Global alignment of imported quotes to a local CanonicalDocument.
 *
 * Unlike `resolveEditionAnchor` (which searches a +/-40 block window
 * around an expected position because it *has* an anchor), imported
 * quotes carry no trustworthy position, so this module searches every
 * block. Blocks are joined into one normalized stream (paragraph breaks
 * become a single space), which makes multi-block highlights fall out
 * naturally: a match range is split into one segment per spanned block.
 * Where continuity breaks between successive blocks (a `block_index`
 * gap, or a chapter change), an unmatchable barrier is inserted into
 * the stream instead of a space, and no exact or fuzzy match may span
 * it — a quote can never be fabricated by joining non-adjacent blocks.
 * The prepared document context (see prepareDocumentForAlignment) is
 * built once per document and reused across all its highlights.
 *
 * Conservative placement policy:
 * - Exact (normalized) match at exactly one location -> `placed`, method
 *   `exact`, confidence 1.
 * - Exact match at several locations -> `needs_review`, unless caller
 *   context (ordinal / chapter / prefix-suffix / a relative position
 *   derived from a known-total location) uniquely identifies one
 *   occurrence, in which case that occurrence is placed with reduced
 *   confidence and the rest are reported as alternatives.
 * - No exact match -> fuzzy search. Placement requires similarity
 *   >= 0.85 and a clear margin (>= 0.07) over the next non-overlapping
 *   candidate. Weaker or ambiguous fuzzy evidence -> `needs_review`
 *   (similarity >= 0.75) or `quote_only`.
 * - A bare numeric source location never selects a block by itself: a
 *   Kindle/Readwise location number has no known mapping to block
 *   indexes without the source edition's total location count. When the
 *   caller supplies `totalLocations`, location-derived relative
 *   position may break an exact tie. Location numbers can therefore
 *   never *cause* a wrong placement on their own.
 *
 * Segment ranges are raw character offsets into `CanonicalBlock.text`
 * (the same convention as `SyncedAnnotationAnchor`), so
 * `normalizeText(block.text.slice(start_offset, end_offset))` reproduces
 * `segment.normalizedText` for exact segments, and joining exact
 * segments' normalized texts with a space reproduces the normalized
 * quote.
 */

import { normalizeText } from '../textNormalize';
import type { CanonicalDocument } from '../types';
import type { ParsedBook, ParsedHighlight } from './types';

export type AlignmentStatus = 'placed' | 'needs_review' | 'quote_only';
export type AlignmentMethod = 'exact' | 'fuzzy' | 'none';

export interface AlignedSegment {
  block_index: number;
  start_offset: number;
  end_offset: number;
  /** Raw slice of the block text at [start_offset, end_offset). */
  text: string;
  /** Normalized form of `text` (per the shared normalizeText pipeline). */
  normalizedText: string;
  method: 'exact' | 'fuzzy';
  confidence: number;
  /** Range within the normalized quote this segment covers. */
  quote_start: number;
  quote_end: number;
}

export interface AlignmentAlternative {
  segments: AlignedSegment[];
  method: 'exact' | 'fuzzy';
  confidence: number;
}

export interface QuoteAlignment {
  status: AlignmentStatus;
  method: AlignmentMethod;
  confidence: number;
  segments: AlignedSegment[];
  alternatives: AlignmentAlternative[];
  /** Machine-readable explanation codes, always non-empty. */
  reasons: string[];
  /** Number of exact occurrences found (0 when the outcome is fuzzy/none). */
  occurrenceCount: number;
}

export interface AlignContext {
  chapter?: string;
  chapterIndex?: number;
  /** 1-based index among exact occurrences, in document order. */
  ordinal?: number;
  /** 0-based index among exact occurrences (alias taking precedence over ordinal). */
  occurrenceIndex?: number;
  prefix?: string;
  suffix?: string;
  /** Caller-estimated relative position in [0, 1]; tie-break only. */
  relativeProgress?: number;
  location?: string;
  locationStart?: number;
  locationEnd?: number;
  /** Total locations in the source edition; enables location tie-breaks. */
  totalLocations?: number;
}

export interface AlignedHighlightEntry {
  index: number;
  highlight: ParsedHighlight;
  alignment: QuoteAlignment;
}

export interface BookAlignmentResult {
  total: number;
  placed: number;
  needsReview: number;
  quoteOnly: number;
  entries: AlignedHighlightEntry[];
}

export interface AlignBookOptions {
  contextFor?: (highlight: ParsedHighlight, index: number) => AlignContext | undefined;
  /** Reuse a prepared context instead of building one for `doc`. */
  prepared?: PreparedDocumentContext;
}

export interface AlignQuoteOptions {
  /** Reuse a prepared context instead of building one for `doc`. */
  prepared?: PreparedDocumentContext;
}

// ---------------------------------------------------------------------------
// Normalized-block mapping
// ---------------------------------------------------------------------------

interface NormMap {
  norm: string;
  starts: number[];
  ends: number[];
}

interface RawCluster {
  text: string;
  start: number;
  end: number;
}

const MARK_RE = /\p{M}/u;

function isHangulLeading(cp: number): boolean {
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0xa960 && cp <= 0xa97c);
}
function isHangulVowel(cp: number): boolean {
  return (cp >= 0x1161 && cp <= 0x1175) || (cp >= 0xd7b0 && cp <= 0xd7c6);
}
function isHangulTrailing(cp: number): boolean {
  return (cp >= 0x11a8 && cp <= 0x11c2) || (cp >= 0xd7fb && cp <= 0xd7ff);
}
function isHangulSyllable(cp: number): boolean {
  return cp >= 0xac00 && cp <= 0xd7a3;
}

/**
 * Grapheme-ish clustering in plain JS: a starter plus following
 * combining marks, Hangul L/V/T (and syllable+trailing) sequences,
 * emoji modifiers, and ZWJ sequences. This covers every case where
 * NFKC composition/reordering can span codepoints; remaining
 * grapheme-only groupings (regional pairs, Indic conjuncts) do not
 * affect normalization and map per-codepoint exactly. A JS clusterer
 * is used instead of Intl.Segmenter because per-block ICU calls are
 * orders of magnitude slower on ordinary book text.
 */
function fallbackClusters(raw: string): RawCluster[] {
  const cps: Array<{ ch: string; start: number; end: number }> = [];
  for (let i = 0; i < raw.length; ) {
    const cp = raw.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    cps.push({ ch, start: i, end: i + ch.length });
    i += ch.length;
  }
  const clusters: RawCluster[] = [];
  let idx = 0;
  while (idx < cps.length) {
    let j = idx + 1;
    const firstCp = cps[idx].ch.codePointAt(0) as number;
    if (isHangulLeading(firstCp)) {
      if (j < cps.length && isHangulVowel(cps[j].ch.codePointAt(0) as number)) j++;
      if (j < cps.length && isHangulTrailing(cps[j].ch.codePointAt(0) as number)) j++;
    } else if (isHangulSyllable(firstCp) && (firstCp - 0xac00) % 28 === 0) {
      if (j < cps.length && isHangulTrailing(cps[j].ch.codePointAt(0) as number)) j++;
    }
    let consumed = true;
    while (consumed && j < cps.length) {
      consumed = false;
      const ch = cps[j].ch;
      const cp = ch.codePointAt(0) as number;
      if (MARK_RE.test(ch) || (cp >= 0x1f3fb && cp <= 0x1f3ff)) {
        j++;
        consumed = true;
      } else if (cp === 0x200d) {
        j++;
        if (j < cps.length) j++;
        consumed = true;
      }
    }
    clusters.push({
      text: raw.slice(cps[idx].start, cps[j - 1].end),
      start: cps[idx].start,
      end: cps[j - 1].end,
    });
    idx = j;
  }
  return clusters;
}

function rawClusters(raw: string): RawCluster[] {
  return fallbackClusters(raw);
}

/**
 * Append one grapheme cluster's NFKC form to the S1 (pre-fold) streams.
 * Within the cluster, a small DP partitions raw codepoints into groups
 * whose individual NFKC forms concatenate to the whole cluster's NFKC
 * form (e.g. base+mark composing to one char, Hangul L+V+T composing
 * to one syllable, or unchanged sequences splitting per codepoint).
 * Each normalized code unit inherits its group's raw range. If no
 * partition exists (canonical reordering), every unit inherits the
 * whole cluster range — segment verification in alignment then
 * conservatively rejects exact matches that would cut across it.
 */
function alignClusterNfkc(
  cluster: RawCluster,
  s1Starts: number[],
  s1Ends: number[],
  parts: string[]
): void {
  const seg = cluster.text.normalize('NFKC');
  parts.push(seg);
  const pushWhole = (): void => {
    for (let k = 0; k < seg.length; k++) {
      s1Starts.push(cluster.start);
      s1Ends.push(cluster.end);
    }
  };

  const rawCps: Array<{ ch: string; start: number; end: number }> = [];
  for (let i = 0; i < cluster.text.length; ) {
    const cp = cluster.text.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    rawCps.push({ ch, start: cluster.start + i, end: cluster.start + i + ch.length });
    i += ch.length;
  }
  if (rawCps.length <= 1) {
    pushWhole();
    return;
  }
  const segCps = [...seg];
  if (rawCps.length > 20 || segCps.length > 40) {
    pushWhole();
    return;
  }

  const normCache = new Map<string, string>();
  const groupNorm = (from: number, to: number): string => {
    const key = from + ':' + to;
    let v = normCache.get(key);
    if (v === undefined) {
      v = rawCps
        .slice(from, to)
        .map((c) => c.ch)
        .join('')
        .normalize('NFKC');
      normCache.set(key, v);
    }
    return v;
  };
  const memo = new Map<string, boolean>();
  const can = (i: number, j: number): boolean => {
    if (i === rawCps.length) return j === segCps.length;
    if (j > segCps.length) return false;
    const key = i + ':' + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let ok = false;
    for (let end = i + 1; end <= rawCps.length && !ok; end++) {
      const gn = groupNorm(i, end);
      const gc = [...gn].length;
      if (j + gc > segCps.length) continue;
      if (segCps.slice(j, j + gc).join('') === gn && can(end, j + gc)) ok = true;
    }
    memo.set(key, ok);
    return ok;
  };

  if (!can(0, 0)) {
    pushWhole();
    return;
  }
  let i = 0;
  let j = 0;
  while (i < rawCps.length) {
    let advanced = false;
    for (let end = i + 1; end <= rawCps.length && !advanced; end++) {
      const gn = groupNorm(i, end);
      const gc = [...gn].length;
      if (j + gc > segCps.length) continue;
      if (segCps.slice(j, j + gc).join('') === gn && can(end, j + gc)) {
        for (let k = 0; k < gn.length; k++) {
          s1Starts.push(rawCps[i].start);
          s1Ends.push(rawCps[end - 1].end);
        }
        i = end;
        j += gc;
        advanced = true;
      }
    }
    if (!advanced) {
      pushWhole();
      return;
    }
  }
}

/**
 * Build `normalizeText(raw)` together with, for each normalized code
 * unit, the raw range it came from. The stages mirror normalizeText on
 * the WHOLE string (not per character), so `norm === normalizeText(raw)`
 * including contextual effects: canonical composition (combining marks,
 * decomposed Hangul jamo), compatibility expansion, and contextual
 * lower-casing (Greek final sigma). Stage 1 (NFKC) is computed
 * grapheme-cluster by grapheme-cluster with an intra-cluster alignment
 * (see alignClusterNfkc); stages 2–4 (quote folding, whitespace
 * collapse/trim, lower-casing) operate on the whole intermediate string,
 * with lower-case segment lengths taken from the actual whole-string
 * result so contextual characters land in the right segments.
 */
function buildNormMap(raw: string): NormMap {
  // ASCII fast path: no composition, expansion, or contextual casing is
  // possible, so the straightforward per-character map is exact (and
  // much faster than the general clustered pipeline on ordinary text).
  if (/^[\x00-\x7F]*$/.test(raw)) {
    const chars: string[] = [];
    const starts: number[] = [];
    const ends: number[] = [];
    let pendingSpace: { start: number; end: number } | null = null;
    const flushSpace = (): void => {
      if (pendingSpace) {
        chars.push(' ');
        starts.push(pendingSpace.start);
        ends.push(pendingSpace.end);
        pendingSpace = null;
      }
    };
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (/\s/.test(ch)) {
        if (chars.length > 0) {
          if (pendingSpace) pendingSpace.end = i + 1;
          else pendingSpace = { start: i, end: i + 1 };
        }
        continue;
      }
      flushSpace();
      const normCh = normalizeText(ch);
      for (let k = 0; k < normCh.length; k++) {
        chars.push(normCh[k]);
        starts.push(i);
        ends.push(i + 1);
      }
    }
    return { norm: chars.join(''), starts, ends };
  }
  const s1Parts: string[] = [];
  const s1Starts: number[] = [];
  const s1Ends: number[] = [];
  for (const cluster of rawClusters(raw)) {
    alignClusterNfkc(cluster, s1Starts, s1Ends, s1Parts);
  }
  const s1 = s1Parts.join('');
  const folded = s1
    .replace(/[‘’‚‛′ʼ]/g, "'")
    .replace(/[“”„‟″]/g, '"');

  interface CpEntry {
    ch: string;
    start: number;
    end: number;
  }
  const entries: CpEntry[] = [];
  let unit = 0;
  for (const ch of folded) {
    entries.push({
      ch,
      start: s1Starts[unit] ?? unit,
      end: s1Ends[unit] ?? unit + ch.length,
    });
    unit += ch.length;
  }

  const collapsed: CpEntry[] = [];
  let pending: { start: number; end: number } | null = null;
  for (const entry of entries) {
    if (/\s/.test(entry.ch)) {
      if (collapsed.length > 0) {
        if (pending) pending.end = entry.end;
        else pending = { start: entry.start, end: entry.end };
      }
      continue;
    }
    if (pending) {
      collapsed.push({ ch: ' ', start: pending.start, end: pending.end });
      pending = null;
    }
    collapsed.push(entry);
  }

  const s2 = collapsed.map((e) => e.ch).join('');
  const fullLower = s2.toLowerCase();
  let segmentLengths: number[];
  const perEntryTotal = collapsed.reduce((sum, e) => sum + e.ch.toLowerCase().length, 0);
  if (perEntryTotal === fullLower.length) {
    segmentLengths = collapsed.map((e) => e.ch.toLowerCase().length);
  } else {
    segmentLengths = [];
    let prev = 0;
    let offset = 0;
    for (const e of collapsed) {
      offset += e.ch.length;
      const prefLen = s2.slice(0, offset).toLowerCase().length;
      segmentLengths.push(prefLen - prev);
      prev = prefLen;
    }
  }

  const starts: number[] = [];
  const ends: number[] = [];
  collapsed.forEach((e, idx) => {
    const len = segmentLengths[idx] ?? 0;
    for (let k = 0; k < len; k++) {
      starts.push(e.start);
      ends.push(e.end);
    }
  });
  return { norm: fullLower, starts, ends };
}
export interface BlockInfo {
  arrayIndex: number;
  blockIndex: number;
  chapterIndex: number;
  chapterTitle?: string;
  raw: string;
  norm: string;
  starts: number[];
  ends: number[];
}

function chapterTitleOf(
  doc: CanonicalDocument,
  block: CanonicalDocument['blocks'][number]
): string | undefined {
  if (typeof block.chapter_title === 'string' && block.chapter_title.trim()) {
    return block.chapter_title;
  }
  const meta = doc.chapters?.find((c) => c.chapter_index === block.chapter_index);
  return meta?.title;
}

function buildBlocks(doc: CanonicalDocument): BlockInfo[] {
  return (doc.blocks ?? []).map((block, arrayIndex) => {
    const raw = typeof block.text === 'string' ? block.text : '';
    let map = buildNormMap(raw);
    let norm = map.norm;
    // Degenerate fixtures may carry normalized_text without matching raw
    // text; fall back to it with an identity map so search still works.
    if (norm === '' && block.normalized_text) {
      norm = block.normalized_text;
      map = {
        norm,
        starts: Array.from({ length: norm.length }, (_, i) => i),
        ends: Array.from({ length: norm.length }, (_, i) => i + 1),
      };
    }
    const blockIndex = typeof block.block_index === 'number' ? block.block_index : arrayIndex;
    return {
      arrayIndex,
      blockIndex,
      chapterIndex: typeof block.chapter_index === 'number' ? block.chapter_index : 0,
      chapterTitle: chapterTitleOf(doc, block),
      raw,
      norm,
      starts: map.starts,
      ends: map.ends,
    };
  });
}

export interface JoinedBlock {
  info: BlockInfo;
  joinedStart: number;
  joinedEnd: number;
}

type BarrierRange = readonly [number, number];

/**
 * Join block normalized texts into one stream. Consecutive blocks in
 * the same chapter with contiguous `block_index` are joined with a
 * single space (a paragraph break). Where continuity breaks — the
 * next block's `block_index` is not the previous block's + 1, or the
 * chapter changes — an unmatchable barrier character is inserted
 * instead and its range recorded, so no exact or fuzzy match can ever
 * span across missing blocks or a chapter jump.
 */
function buildJoined(blocks: BlockInfo[]): {
  joined: string;
  joinedBlocks: JoinedBlock[];
  barriers: BarrierRange[];
} {
  const parts: string[] = [];
  const joinedBlocks: JoinedBlock[] = [];
  const barriers: BarrierRange[] = [];
  let cursor = 0;
  let prev: BlockInfo | undefined;
  for (const info of blocks) {
    if (info.norm === '') continue;
    if (prev) {
      const discontinuous =
        info.blockIndex !== prev.blockIndex + 1 || info.chapterIndex !== prev.chapterIndex;
      if (discontinuous) {
        parts.push('\u0000');
        barriers.push([cursor, cursor + 1]);
      } else {
        parts.push(' ');
      }
      cursor += 1;
    }
    const joinedStart = cursor;
    parts.push(info.norm);
    cursor += info.norm.length;
    joinedBlocks.push({ info, joinedStart, joinedEnd: cursor });
    prev = info;
  }
  return { joined: parts.join(''), joinedBlocks, barriers };
}

function crossesBarrier(start: number, end: number, barriers: readonly BarrierRange[]): boolean {
  return barriers.some(([bStart, bEnd]) => bStart < end && start < bEnd);
}

/**
 * A prepared alignment context for one document: normalized blocks,
 * the joined stream (with continuity barriers), and block mappings,
 * computed once and reused across every highlight aligned to that
 * document. Build with {@link prepareDocumentForAlignment}.
 */
export interface PreparedDocumentContext {
  readonly alignmentPrepared: true;
  readonly document: CanonicalDocument;
  readonly blocks: BlockInfo[];
  readonly joined: string;
  readonly joinedBlocks: JoinedBlock[];
  readonly barriers: ReadonlyArray<BarrierRange>;
}

/**
 * Prepare a document for alignment once, then reuse the result for
 * every quote aligned to it (see `alignBookHighlights` and
 * `rankBookCandidates`, which do this internally).
 */
export function prepareDocumentForAlignment(doc: CanonicalDocument): PreparedDocumentContext {
  const blocks = buildBlocks(doc);
  const { joined, joinedBlocks, barriers } = buildJoined(blocks);
  return { alignmentPrepared: true, document: doc, blocks, joined, joinedBlocks, barriers };
}

export const prepareAlignmentContext = prepareDocumentForAlignment;

function resolvePrepared(
  input: CanonicalDocument | PreparedDocumentContext,
  preparedOption?: PreparedDocumentContext
): PreparedDocumentContext {
  if (preparedOption) return preparedOption;
  if ((input as PreparedDocumentContext).alignmentPrepared === true) {
    return input as PreparedDocumentContext;
  }
  return prepareDocumentForAlignment(input as CanonicalDocument);
}

function segmentsForRange(
  joinedBlocks: JoinedBlock[],
  start: number,
  end: number,
  method: 'exact' | 'fuzzy',
  confidence: number
): AlignedSegment[] {
  const segments: AlignedSegment[] = [];
  for (const jb of joinedBlocks) {
    if (jb.joinedEnd <= start) continue;
    if (jb.joinedStart >= end) break;
    const pieceStart = Math.max(start, jb.joinedStart);
    const pieceEnd = Math.min(end, jb.joinedEnd);
    if (pieceEnd <= pieceStart) continue;
    const localStart = pieceStart - jb.joinedStart;
    const localEnd = pieceEnd - jb.joinedStart;
    const rawStart = jb.info.starts[localStart];
    const rawEndRaw = jb.info.ends[localEnd - 1];
    if (rawStart === undefined || rawEndRaw === undefined) continue;
    const rawEnd = Math.min(rawEndRaw, jb.info.raw.length);
    if (rawEnd <= rawStart && jb.info.raw.length > 0) continue;
    segments.push({
      block_index: jb.info.blockIndex,
      start_offset: rawStart,
      end_offset: rawEnd,
      text: jb.info.raw.slice(rawStart, rawEnd),
      normalizedText: jb.info.norm.slice(localStart, localEnd),
      method,
      confidence,
      quote_start: pieceStart - start,
      quote_end: pieceEnd - start,
    });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// Similarity helpers (global-search analogues of editionMatcher's)
// ---------------------------------------------------------------------------

function bigramDice(a: string, b: string): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = counts.get(bg) ?? 0;
    if (c > 0) {
      intersection++;
      counts.set(bg, c - 1);
    }
  }
  return (2 * intersection) / (a.length - 1 + b.length - 1);
}

function levenshteinSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  if (a === b) return 1;
  let prev = new Uint32Array(b.length + 1);
  let curr = new Uint32Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return 1 - prev[b.length] / maxLen;
}

function buildBigramCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) {
    const bg = text.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  return counts;
}

function bigramDiceWithCounts(a: string, aCounts: Map<string, number>, b: string): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  let intersection = 0;
  const seen = new Map<string, number>();
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const available = aCounts.get(bg) ?? 0;
    if (available <= 0) continue;
    const used = seen.get(bg) ?? 0;
    if (used < available) {
      intersection++;
      seen.set(bg, used + 1);
    }
  }
  return (2 * intersection) / (a.length - 1 + b.length - 1);
}

/**
 * Myers' bit-vector edit-distance algorithm generalized to arbitrary
 * pattern lengths using 32-bit words. A single distance over a
 * paragraph-length quote is O(pattern * text / 32) word operations,
 * far cheaper than the O(pattern * text) DP matrix; the per-pattern
 * character bitmasks are built once and reused for every candidate
 * slice. Returns the Levenshtein distance between the pattern and text.
 */
function createBitParallelEditDistance(pattern: string): (text: string) => number {
  const m = pattern.length;
  const words = Math.max(1, Math.ceil(m / 32));
  const peq = new Map<number, Uint32Array>();
  for (let i = 0; i < m; i++) {
    const code = pattern.charCodeAt(i);
    let bits = peq.get(code);
    if (!bits) {
      bits = new Uint32Array(words);
      peq.set(code, bits);
    }
    bits[i >>> 5] |= 1 << (i & 31);
  }
  const zero = new Uint32Array(words);
  const Pv = new Uint32Array(words);
  const Mv = new Uint32Array(words);
  const Xv = new Uint32Array(words);
  const Ph = new Uint32Array(words);
  const Mh = new Uint32Array(words);
  const last = words - 1;
  const topBit = 1 << ((m - 1) & 31);
  return (text: string): number => {
    if (m === 0) return text.length;
    Pv.fill(0xffffffff);
    Mv.fill(0);
    let score = m;
    for (let j = 0; j < text.length; j++) {
      const Eq = peq.get(text.charCodeAt(j)) ?? zero;
      let carry = 0;
      for (let w = 0; w < words; w++) {
        const eq = Eq[w];
        const pv = Pv[w];
        const mv = Mv[w];
        const xv = (eq | mv) >>> 0;
        Xv[w] = xv;
        const sum = ((eq & pv) >>> 0) + pv + carry;
        carry = sum >= 0x100000000 ? 1 : 0;
        const sum32 = sum >>> 0;
        const xh = ((sum32 ^ pv) | eq) >>> 0;
        Ph[w] = (mv | ~(xh | pv)) >>> 0;
        Mh[w] = (pv & xh) >>> 0;
      }
      if (Ph[last] & topBit) score++;
      if (Mh[last] & topBit) score--;
      let phCarry = 1;
      let mhCarry = 0;
      for (let w = 0; w < words; w++) {
        const phw = Ph[w];
        const mhw = Mh[w];
        const nextPh = phw >>> 31;
        const nextMh = mhw >>> 31;
        Ph[w] = ((phw << 1) | phCarry) >>> 0;
        Mh[w] = ((mhw << 1) | mhCarry) >>> 0;
        phCarry = nextPh;
        mhCarry = nextMh;
      }
      for (let w = 0; w < words; w++) {
        const ph = Ph[w];
        const xv = Xv[w];
        Pv[w] = (Mh[w] | ~(xv | ph)) >>> 0;
        Mv[w] = (ph & xv) >>> 0;
      }
    }
    return score;
  };
}

function contextScore(
  joined: string,
  start: number,
  end: number,
  normPrefix: string,
  normSuffix: string
): number {
  const hasPrefix = normPrefix.length > 0;
  const hasSuffix = normSuffix.length > 0;
  if (!hasPrefix && !hasSuffix) return 1;
  const candPrefix = joined.slice(Math.max(0, start - normPrefix.length), start);
  const candSuffix = joined.slice(end, end + normSuffix.length);
  if (hasPrefix && hasSuffix) {
    return 0.5 * bigramDice(normPrefix, candPrefix) + 0.5 * bigramDice(normSuffix, candSuffix);
  }
  return hasPrefix ? bigramDice(normPrefix, candPrefix) : bigramDice(normSuffix, candSuffix);
}

function chapterMatches(contextChapter: string, blockTitle: string | undefined): boolean {
  if (!blockTitle) return false;
  const wanted = normalizeText(contextChapter);
  const actual = normalizeText(blockTitle);
  if (!wanted || !actual) return false;
  if (wanted === actual) return true;
  const hasBoundary = (longer: string, shorter: string): boolean => {
    if (!longer.startsWith(shorter)) return false;
    const next = longer[shorter.length];
    return next === undefined || !/[a-z0-9]/.test(next);
  };
  // "Chapter 3" matches "Chapter 3: The Return" (and vice versa) but
  // never "Chapter 30".
  const wantedIsChapterPrefix = /^chapter \d+$/.test(wanted);
  if (wantedIsChapterPrefix && hasBoundary(actual, wanted)) return true;
  return hasBoundary(actual, wanted) || hasBoundary(wanted, actual);
}

interface ExactOccurrence {
  start: number;
  end: number;
  firstBlock: BlockInfo | undefined;
}

type OrdinalCheck =
  | { kind: 'none' }
  | { kind: 'valid'; index: number }
  | { kind: 'out_of_range'; reason: string };

/**
 * Validate an explicit context ordinal (0-based occurrenceIndex takes
 * precedence over 1-based ordinal). Used even when there is a single
 * exact occurrence, so an out-of-range ordinal is reported instead of
 * being ignored by the unique-match shortcut.
 */
function checkExplicitOrdinal(context: AlignContext | undefined, count: number): OrdinalCheck {
  if (!context) return { kind: 'none' };
  if (typeof context.occurrenceIndex === 'number' && Number.isInteger(context.occurrenceIndex)) {
    if (context.occurrenceIndex >= 0 && context.occurrenceIndex < count) {
      return { kind: 'valid', index: context.occurrenceIndex };
    }
    return { kind: 'out_of_range', reason: 'exact_occurrence_index_out_of_range' };
  }
  if (typeof context.ordinal === 'number' && Number.isInteger(context.ordinal)) {
    const idx = context.ordinal - 1;
    if (idx >= 0 && idx < count) return { kind: 'valid', index: idx };
    return { kind: 'out_of_range', reason: 'exact_ordinal_out_of_range' };
  }
  return { kind: 'none' };
}

function findExactOccurrences(
  prepared: PreparedDocumentContext,
  normQuote: string
): ExactOccurrence[] {
  if (!normQuote) return [];
  const { joined, joinedBlocks, barriers } = prepared;
  const starts = findOccurrences(joined, normQuote).filter(
    (s) => !crossesBarrier(s, s + normQuote.length, barriers)
  );
  return starts
    .map((start) => ({
      start,
      end: start + normQuote.length,
      firstBlock: firstBlockForRange(joinedBlocks, start),
    }))
    .filter((occ) => {
      const segs = segmentsForRange(joinedBlocks, occ.start, occ.end, 'exact', 1);
      return (
        segs.length > 0 &&
        segs.every((seg) => normalizeText(seg.text) === seg.normalizedText)
      );
    });
}

/** Return the index of the uniquely identified occurrence, or -1. */
function disambiguateExact(
  occurrences: ExactOccurrence[],
  joined: string,
  joinedBlocks: JoinedBlock[],
  context: AlignContext | undefined
): { index: number; reason: string; confidence: number } | null {
  if (!context || occurrences.length <= 1) return null;

  const blockOf = (occ: ExactOccurrence): BlockInfo | undefined => {
    // firstBlock recorded at search time is authoritative
    void joinedBlocks;
    return occ.firstBlock;
  };

  // 1. Explicit occurrence ordinal / index. Out-of-range ordinals are
  //    handled earlier (before the unique-match shortcut as well).
  const ordinalCheck = checkExplicitOrdinal(context, occurrences.length);
  if (ordinalCheck.kind === 'valid') {
    return { index: ordinalCheck.index, reason: 'exact_disambiguated_by_ordinal', confidence: 0.85 };
  }

  // 2. Chapter (title or index).
  if (typeof context.chapterIndex === 'number') {
    const matches = occurrences
      .map((o, i) => ({ o, i }))
      .filter(({ o }) => blockOf(o)?.chapterIndex === context.chapterIndex);
    if (matches.length === 1) {
      return { index: matches[0].i, reason: 'exact_disambiguated_by_chapter', confidence: 0.85 };
    }
  }
  if (context.chapter) {
    const matches = occurrences
      .map((o, i) => ({ o, i }))
      .filter(({ o }) => chapterMatches(context.chapter as string, blockOf(o)?.chapterTitle));
    if (matches.length === 1) {
      return { index: matches[0].i, reason: 'exact_disambiguated_by_chapter', confidence: 0.85 };
    }
  }

  // 3. Prefix / suffix context.
  const normPrefix = context.prefix ? normalizeText(context.prefix) : '';
  const normSuffix = context.suffix ? normalizeText(context.suffix) : '';
  if (normPrefix || normSuffix) {
    const scored = occurrences.map((o, i) => ({
      i,
      score: contextScore(joined, o.start, o.end, normPrefix, normSuffix),
    }));
    scored.sort((a, b) => b.score - a.score || a.i - b.i);
    const best = scored[0];
    const second = scored[1];
    if (best && best.score >= 0.6 && (!second || best.score - second.score >= 0.15)) {
      return {
        index: best.i,
        reason: 'exact_disambiguated_by_context',
        confidence: 0.85 + 0.1 * best.score,
      };
    }
  }

  // 4. Relative position (explicit, or derived from a location with a
  //    known total). Only a clear nearest neighbour wins.
  let progress: number | undefined;
  if (
    typeof context.relativeProgress === 'number' &&
    Number.isFinite(context.relativeProgress) &&
    context.relativeProgress >= 0 &&
    context.relativeProgress <= 1
  ) {
    progress = context.relativeProgress;
  } else if (
    typeof context.locationStart === 'number' &&
    typeof context.totalLocations === 'number' &&
    context.totalLocations > 0
  ) {
    const locMid =
      typeof context.locationEnd === 'number'
        ? (context.locationStart + context.locationEnd) / 2
        : context.locationStart;
    progress = locMid / context.totalLocations;
    if (!(progress >= 0 && progress <= 1)) progress = undefined;
  }
  if (progress !== undefined && joined.length > 0) {
    const target = progress * joined.length;
    const ranked = occurrences
      .map((o, i) => ({ i, dist: Math.abs((o.start + o.end) / 2 - target) }))
      .sort((a, b) => a.dist - b.dist || a.i - b.i);
    const best = ranked[0];
    const second = ranked[1];
    if (
      best &&
      best.dist < 0.2 * joined.length &&
      (!second || best.dist * 2 < second.dist)
    ) {
      return { index: best.i, reason: 'exact_disambiguated_by_relative_position', confidence: 0.8 };
    }
  }

  return null;
}

function findOccurrences(joined: string, needle: string): number[] {
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const idx = joined.indexOf(needle, from);
    if (idx === -1) break;
    out.push(idx);
    from = idx + 1;
  }
  return out;
}

function firstBlockForRange(joinedBlocks: JoinedBlock[], start: number): BlockInfo | undefined {
  for (const jb of joinedBlocks) {
    if (start >= jb.joinedStart && start < jb.joinedEnd) return jb.info;
    if (jb.joinedStart > start) break;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const FUZZY_PLACE_THRESHOLD = 0.85;
const FUZZY_PLACE_MARGIN = 0.07;
const FUZZY_REVIEW_THRESHOLD = 0.75;
const MAX_ALTERNATIVES = 20;

// Long-quote fuzzy refinement is anchor-based rather than an exhaustive
// scan of every start in a +/-step window. Without this, a paragraph-
// length quote evaluates thousands of full Levenshtein matrices (O(L^3)
// work for one quote). Sampled exact n-gram anchors vote for alignment
// starts; only a bounded set of starts around the strongest vote
// clusters is scored, using the bit-parallel edit distance above.
const LONG_FUZZY_MIN_LENGTH = 200;
const LONG_FUZZY_ANCHOR_GRAM = 6;
const LONG_FUZZY_MAX_ANCHORS = 64;
const LONG_FUZZY_MAX_ANCHOR_OCCURRENCES = 64;
const LONG_FUZZY_MAX_CLUSTERS = 12;
const LONG_FUZZY_CLUSTER_RADIUS = 6;
const LONG_FUZZY_MAX_STARTS = 192;
const LONG_FUZZY_FULL_DELTA_STARTS = 16;
const LONG_FUZZY_FALLBACK_STARTS = 16;

interface CoarseCandidate {
  pos: number;
  dice: number;
}

/**
 * Pick a bounded set of candidate alignment start offsets for a long
 * quote. Existing coarse positions define the fine-search windows; each
 * sampled quote n-gram is located inside those windows and votes for
 * the implied start offset. The highest-support clusters are expanded
 * by a small radius to absorb cumulative single-word length deltas.
 * Falls back to a tiny grid around the best coarse positions when no
 * usable anchors exist, so unrelated long quotes still return quickly.
 */
function longFuzzyCandidateStarts(
  joined: string,
  normQuote: string,
  coarse: CoarseCandidate[],
  step: number
): number[] {
  const L = normQuote.length;
  const maxStart = Math.min(
    joined.length - 1,
    Math.max(0, joined.length - Math.max(1, L - 2))
  );
  const windows: Array<[number, number]> = [];
  for (const cand of coarse.slice(0, 12)) {
    const lo = Math.max(0, cand.pos - step);
    const hi = Math.min(maxStart, cand.pos + step);
    if (hi >= lo) windows.push([lo, hi]);
  }
  windows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w[0] <= last[1] + 1) last[1] = Math.max(last[1], w[1]);
    else merged.push([w[0], w[1]]);
  }

  const k = Math.min(LONG_FUZZY_ANCHOR_GRAM, L);
  const span = L - k;
  const anchorCount = Math.min(LONG_FUZZY_MAX_ANCHORS, span + 1);
  const votes = new Map<number, number>();
  if (merged.length > 0 && span >= 0) {
    for (let a = 0; a < anchorCount; a++) {
      const pos = anchorCount === 1 ? 0 : Math.floor((a * span) / (anchorCount - 1));
      const gram = normQuote.slice(pos, pos + k);
      if (gram.length !== k) continue;
      const occurrences: number[] = [];
      let tooMany = false;
      for (const [lo, hi] of merged) {
        const from = lo + pos;
        const to = Math.min(joined.length - k, hi + pos);
        if (to < from) continue;
        let idx = joined.indexOf(gram, from);
        while (idx !== -1 && idx <= to) {
          occurrences.push(idx - pos);
          if (occurrences.length > LONG_FUZZY_MAX_ANCHOR_OCCURRENCES) {
            tooMany = true;
            break;
          }
          idx = joined.indexOf(gram, idx + 1);
        }
        if (tooMany) break;
      }
      if (tooMany) continue;
      for (const start of occurrences) {
        if (start < 0 || start > maxStart) continue;
        votes.set(start, (votes.get(start) ?? 0) + 1);
      }
    }
  }

  const selected = new Set<number>();
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  if (ranked.length > 0 && maxStart >= 0) {
    const topVotes = ranked[0][1];
    const minVotes = topVotes >= 4 ? Math.max(2, Math.floor(topVotes * 0.1)) : topVotes;
    const maxClusters = topVotes >= 4 ? LONG_FUZZY_MAX_CLUSTERS : 3;
    let clusters = 0;
    for (const [start, voteCount] of ranked) {
      if (voteCount < minVotes || clusters >= maxClusters) break;
      clusters++;
      for (let d = -LONG_FUZZY_CLUSTER_RADIUS; d <= LONG_FUZZY_CLUSTER_RADIUS; d++) {
        const s = start + d;
        if (s >= 0 && s <= maxStart) selected.add(s);
        if (selected.size >= LONG_FUZZY_MAX_STARTS) break;
      }
      if (selected.size >= LONG_FUZZY_MAX_STARTS) break;
    }
  }

  if (selected.size === 0) {
    const halfStep = Math.max(1, Math.floor(step / 2));
    const fallback: number[] = [];
    for (const cand of coarse.slice(0, 6)) {
      for (const offset of [0, -halfStep, halfStep]) {
        const s = Math.max(0, Math.min(maxStart, cand.pos + offset));
        if (!fallback.includes(s)) fallback.push(s);
        if (fallback.length >= LONG_FUZZY_FALLBACK_STARTS) break;
      }
      if (fallback.length >= LONG_FUZZY_FALLBACK_STARTS) break;
    }
    if (fallback.length === 0 && maxStart >= 0) fallback.push(0);
    return fallback.sort((a, b) => a - b);
  }
  return [...selected].sort((a, b) => a - b);
}

/**
 * Align one quote to a document (or to a prepared context from
 * {@link prepareDocumentForAlignment}). See module doc for the
 * placement policy. Passing a prepared context avoids rebuilding the
 * normalized document on every call.
 */
export function alignQuoteToDocument(
  quote: string,
  doc: CanonicalDocument | PreparedDocumentContext,
  context?: AlignContext,
  options?: AlignQuoteOptions
): QuoteAlignment {
  const normQuote = normalizeText(quote ?? '');
  if (!normQuote) {
    return {
      status: 'quote_only',
      method: 'none',
      confidence: 0,
      segments: [],
      alternatives: [],
      reasons: ['empty_quote'],
      occurrenceCount: 0,
    };
  }

  const prepared = resolvePrepared(doc, options?.prepared);
  const { joined, joinedBlocks, barriers } = prepared;
  if (joined.length === 0) {
    return {
      status: 'quote_only',
      method: 'none',
      confidence: 0,
      segments: [],
      alternatives: [],
      reasons: ['empty_document'],
      occurrenceCount: 0,
    };
  }

  // --- Exact search over the whole document --------------------------------
  // Occurrences crossing a continuity barrier, or whose raw segments do
  // not verify under whole-string normalization (e.g. a match boundary
  // inside an expanded/composed cluster), are not exact occurrences.
  const occurrences = findExactOccurrences(prepared, normQuote);
  if (occurrences.length > 0) {
    const toAlternative = (occ: ExactOccurrence, confidence: number): AlignmentAlternative => ({
      segments: segmentsForRange(joinedBlocks, occ.start, occ.end, 'exact', confidence),
      method: 'exact',
      confidence,
    });

    // An explicit ordinal that does not exist in the document is a
    // conflict, not a hint to fall through to other heuristics — even
    // when there is only a single exact occurrence.
    const ordinalCheck = checkExplicitOrdinal(context, occurrences.length);
    if (ordinalCheck.kind === 'out_of_range') {
      return {
        status: 'needs_review',
        method: 'exact',
        confidence: Math.min(0.5, 1 / occurrences.length),
        segments: [],
        alternatives: occurrences.slice(0, MAX_ALTERNATIVES).map((o) => toAlternative(o, 1)),
        reasons: [ordinalCheck.reason],
        occurrenceCount: occurrences.length,
      };
    }

    if (occurrences.length === 1) {
      const occ = occurrences[0];
      return {
        status: 'placed',
        method: 'exact',
        confidence: 1,
        segments: segmentsForRange(joinedBlocks, occ.start, occ.end, 'exact', 1),
        alternatives: [],
        reasons: ['exact_unique'],
        occurrenceCount: 1,
      };
    }

    const winner = disambiguateExact(occurrences, joined, joinedBlocks, context);
    if (winner) {
      const occ = occurrences[winner.index];
      const confidence = Math.min(1, winner.confidence);
      return {
        status: 'placed',
        method: 'exact',
        confidence,
        segments: segmentsForRange(joinedBlocks, occ.start, occ.end, 'exact', confidence),
        alternatives: occurrences
          .filter((_, i) => i !== winner.index)
          .slice(0, MAX_ALTERNATIVES)
          .map((o) => toAlternative(o, confidence)),
        reasons: [winner.reason],
        occurrenceCount: occurrences.length,
      };
    }

    const confidence = Math.min(0.5, 1 / occurrences.length);
    return {
      status: 'needs_review',
      method: 'exact',
      confidence,
      segments: [],
      alternatives: occurrences.slice(0, MAX_ALTERNATIVES).map((o) => toAlternative(o, 1)),
      reasons: ['exact_ambiguous'],
      occurrenceCount: occurrences.length,
    };
  }

  // --- Fuzzy search (only when there is no exact match anywhere) ----------
  const L = normQuote.length;
  if (L < 8 || joined.length < 4) {
    return {
      status: 'quote_only',
      method: 'none',
      confidence: 0,
      segments: [],
      alternatives: [],
      reasons: ['quote_not_found'],
      occurrenceCount: 0,
    };
  }

  const step = Math.max(1, Math.floor(L / 6));
  const quoteBigramCounts = buildBigramCounts(normQuote);
  const diceWithQuote = (slice: string): number =>
    bigramDiceWithCounts(normQuote, quoteBigramCounts, slice);
  const coarse: CoarseCandidate[] = [];
  const maxStart = Math.max(0, joined.length - Math.max(1, L - 1));
  for (let pos = 0; pos <= maxStart; pos += step) {
    const slice = joined.slice(pos, pos + L);
    const dice = diceWithQuote(slice);
    if (dice >= 0.45) coarse.push({ pos, dice });
  }
  if (joined.length >= L) {
    const tail = joined.length - L;
    const dice = diceWithQuote(joined.slice(tail, tail + L));
    if (dice >= 0.45 && !coarse.some((c) => c.pos === tail)) coarse.push({ pos: tail, dice });
  }
  if (coarse.length === 0 && joined.length < L + 4) {
    coarse.push({ pos: 0, dice: 0 });
  }
  coarse.sort((a, b) => b.dice - a.dice || a.pos - b.pos);

  const isLongFuzzy = L >= LONG_FUZZY_MIN_LENGTH;
  const longDistance = isLongFuzzy ? createBitParallelEditDistance(normQuote) : null;

  interface Candidate {
    start: number;
    end: number;
    score: number;
  }
  const bestByRange = new Map<string, Candidate>();
  const consider = (start: number, end: number): number => {
    if (end <= start || start < 0 || end > joined.length) return -1;
    if (crossesBarrier(start, end, barriers)) return -1;
    const slice = joined.slice(start, end);
    if (slice.length === 0) return -1;
    if (!isLongFuzzy && diceWithQuote(slice) < 0.45 && slice.length >= 8) return -1;
    const score =
      longDistance !== null
        ? 1 - longDistance(slice) / Math.max(L, slice.length)
        : levenshteinSimilarity(normQuote, slice);
    if (score < 0.55) return -1;
    const key = `${start}:${end}`;
    const prev = bestByRange.get(key);
    if (!prev || score > prev.score) bestByRange.set(key, { start, end, score });
    return score;
  };

  if (isLongFuzzy) {
    // Bounded anchor-driven refinement for paragraph-length quotes: score
    // the best delta-0 slice for each vote-cluster seed, then evaluate the
    // other length deltas only around the strongest starts.
    const candidateStarts = longFuzzyCandidateStarts(joined, normQuote, coarse, step);
    const firstPass = candidateStarts
      .map((start) => {
        const end = Math.min(joined.length, start + Math.max(1, L));
        return { start, end, score: consider(start, end) };
      })
      .sort((a, b) => b.score - a.score || a.start - b.start);
    for (const { start } of firstPass.slice(0, LONG_FUZZY_FULL_DELTA_STARTS)) {
      for (const delta of [-2, -1, 1, 2]) {
        const end = Math.min(joined.length, start + Math.max(1, L + delta));
        if (end <= start) continue;
        consider(start, end);
      }
    }
  } else {
    for (const cand of coarse.slice(0, 12)) {
      const fineMin = Math.max(0, cand.pos - step);
      const fineMax = Math.min(joined.length - 1, cand.pos + step);
      for (let start = fineMin; start <= fineMax; start++) {
        for (const delta of [-2, -1, 0, 1, 2]) {
          const end = Math.min(joined.length, start + Math.max(1, L + delta));
          if (end <= start) continue;
          consider(start, end);
        }
      }
    }
  }

  const candidates = [...bestByRange.values()].sort((a, b) => b.score - a.score || a.start - b.start);
  if (candidates.length === 0) {
    return {
      status: 'quote_only',
      method: 'none',
      confidence: 0,
      segments: [],
      alternatives: [],
      reasons: ['quote_not_found'],
      occurrenceCount: 0,
    };
  }

  const overlaps = (a: Candidate, b: Candidate): boolean => a.start < b.end && b.start < a.end;
  const best = candidates[0];
  const distinct = candidates.filter((c) => !overlaps(c, best));
  const second = distinct[0];

  const toFuzzyAlternative = (c: Candidate): AlignmentAlternative => ({
    segments: segmentsForRange(joinedBlocks, c.start, c.end, 'fuzzy', c.score),
    method: 'fuzzy',
    confidence: c.score,
  });

  if (best.score >= FUZZY_PLACE_THRESHOLD && (!second || best.score - second.score >= FUZZY_PLACE_MARGIN)) {
    return {
      status: 'placed',
      method: 'fuzzy',
      confidence: best.score,
      segments: segmentsForRange(joinedBlocks, best.start, best.end, 'fuzzy', best.score),
      alternatives: distinct.slice(0, MAX_ALTERNATIVES).map(toFuzzyAlternative),
      reasons: ['fuzzy_above_threshold'],
      occurrenceCount: 0,
    };
  }

  if (best.score >= FUZZY_REVIEW_THRESHOLD) {
    const alternatives = [best, ...distinct]
      .filter((c) => c.score >= 0.6)
      .slice(0, MAX_ALTERNATIVES)
      .map(toFuzzyAlternative);
    return {
      status: 'needs_review',
      method: 'fuzzy',
      confidence: Math.min(0.5, best.score * 0.6),
      segments: [],
      alternatives,
      reasons: ['fuzzy_ambiguous'],
      occurrenceCount: 0,
    };
  }

  return {
    status: 'quote_only',
    method: 'none',
    confidence: 0,
    segments: [],
    alternatives: candidates
      .filter((c) => c.score >= 0.6)
      .slice(0, 3)
      .map(toFuzzyAlternative),
    reasons: ['fuzzy_below_threshold'],
    occurrenceCount: 0,
  };
}

/**
 * Ordinal derived solely from numeric source locations: the 1-based
 * rank of this highlight's `locationStart` among same-quote highlights
 * in the book. Defined only when every same-quote highlight has a
 * finite numeric locationStart and those starts are distinct, AND the
 * source highlights can be tied to document occurrences — i.e. the
 * number of same-quote highlights equals the document's exact occurrence
 * count. Ranking highlights 1 and 3 out of three source occurrences as
 * ordinals 1 and 2 would otherwise misplace the third occurrence at
 * document occurrence 2.
 * Raw export order and any pre-existing `highlight.ordinal` are
 * deliberately ignored here, because neither reliably reflects
 * document order; callers who know better can supply an explicit
 * ordinal via `contextFor`.
 */
function locationDerivedOrdinals(
  book: ParsedBook,
  occurrenceCountFor?: (normalizedQuote: string) => number
): Map<number, number> {
  const groups = new Map<string, Array<{ index: number; start?: number }>>();
  book.highlights.forEach((h, index) => {
    if (!h.quote) return;
    const key = normalizeText(h.quote);
    if (!key) return;
    const group = groups.get(key);
    const entry = { index, start: h.locationStart };
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  });
  const result = new Map<number, number>();
  for (const [key, group] of groups) {
    if (group.length <= 1) continue;
    if (!group.every((e) => typeof e.start === 'number' && Number.isFinite(e.start))) continue;
    const starts = group.map((e) => e.start as number);
    if (new Set(starts).size !== group.length) continue;
    if (occurrenceCountFor && occurrenceCountFor(key) !== group.length) continue;
    const ranked = [...group].sort((a, b) => (a.start as number) - (b.start as number));
    ranked.forEach((e, rank) => result.set(e.index, rank + 1));
  }
  return result;
}

/**
 * Align every highlight of a parsed book to a document, with summary
 * counts. The default context for each highlight derives from its own
 * chapter/location fields, plus an ordinal only when it is reliably
 * derived from numeric locations (see locationDerivedOrdinals); raw
 * export order never auto-places a repeated quote. Callers may supply
 * explicit per-highlight context (including an ordinal they trust) via
 * `options.contextFor`, which replaces the default context.
 */
export function alignBookHighlights(
  parsedBook: ParsedBook,
  doc: CanonicalDocument | PreparedDocumentContext,
  options?: AlignBookOptions
): BookAlignmentResult {
  const prepared = resolvePrepared(doc, options?.prepared);
  const groupSizes = new Map<string, number>();
  for (const h of parsedBook.highlights) {
    if (!h.quote) continue;
    const key = normalizeText(h.quote);
    if (!key) continue;
    groupSizes.set(key, (groupSizes.get(key) ?? 0) + 1);
  }
  const occurrenceCountCache = new Map<string, number>();
  const exactOccurrenceCountFor = (key: string): number => {
    let count = occurrenceCountCache.get(key);
    if (count === undefined) {
      count = findExactOccurrences(prepared, key).length;
      occurrenceCountCache.set(key, count);
    }
    return count;
  };
  const ordinals = locationDerivedOrdinals(parsedBook, exactOccurrenceCountFor);
  const entries: AlignedHighlightEntry[] = parsedBook.highlights.map((highlight, index) => {
    const fromHighlight: AlignContext = {};
    if (highlight.chapter) fromHighlight.chapter = highlight.chapter;
    if (highlight.location) fromHighlight.location = highlight.location;
    if (highlight.locationStart !== undefined) fromHighlight.locationStart = highlight.locationStart;
    if (highlight.locationEnd !== undefined) fromHighlight.locationEnd = highlight.locationEnd;
    const ord = ordinals.get(index);
    if (ord !== undefined) fromHighlight.ordinal = ord;
    const context = options?.contextFor?.(highlight, index) ?? fromHighlight;
    let alignment: QuoteAlignment = highlight.quote
      ? alignQuoteToDocument(highlight.quote, prepared, context)
      : {
          status: 'quote_only' as const,
          method: 'none' as const,
          confidence: 0,
          segments: [],
          alternatives: [],
          reasons: ['empty_quote'],
          occurrenceCount: 0,
        };
    const quoteKey = highlight.quote ? normalizeText(highlight.quote) : '';
    const groupSize = quoteKey ? groupSizes.get(quoteKey) ?? 1 : 1;
    // Several source highlights share this quote, but the local document
    // contains only one exact occurrence: without an explicit ordinal we
    // cannot tell which source highlight maps here (and the unique-match
    // shortcut would otherwise place all of them at confidence 1).
    if (
      quoteKey &&
      groupSize > 1 &&
      alignment.status === 'placed' &&
      alignment.method === 'exact' &&
      typeof context.ordinal !== 'number' &&
      typeof context.occurrenceIndex !== 'number' &&
      exactOccurrenceCountFor(quoteKey) === 1
    ) {
      alignment = {
        status: 'needs_review',
        method: 'exact',
        confidence: Math.min(0.5, 1 / groupSize),
        segments: [],
        alternatives:
          alignment.segments.length > 0
            ? [{ segments: alignment.segments, method: 'exact', confidence: alignment.confidence }]
            : alignment.alternatives,
        reasons: ['exact_ambiguous'],
        occurrenceCount: alignment.occurrenceCount,
      };
    }
    return { index, highlight, alignment };
  });

  return {
    total: entries.length,
    placed: entries.filter((e) => e.alignment.status === 'placed').length,
    needsReview: entries.filter((e) => e.alignment.status === 'needs_review').length,
    quoteOnly: entries.filter((e) => e.alignment.status === 'quote_only').length,
    entries,
  };
}