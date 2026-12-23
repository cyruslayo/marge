/**
 * Passages that span several blocks. `anchor` holds the first block and `continuation` one
 * anchor per further block, so a single-block annotation looks exactly as it always has.
 */

import { resolveEditionAnchor } from './editionMatcher';
import type {
  Annotation,
  CanonicalDocument,
  ResolvedAnchor,
  ResolvedPiece,
  SyncedAnnotationAnchor,
} from './types';

/** Most quoted characters in one passage. Keeps a synced note well under the server body limit. */
export const MAX_PASSAGE_CHARS = 40_000;
/** Most blocks in one passage: each carries its own context, so many short lines add up too. */
export const MAX_PASSAGE_BLOCKS = 200;
/** How far past its expected position a continuation piece is looked for in another edition. */
const PIECE_SLACK = 8;

/**
 * Extract a deterministic CTS anchor from a CanonicalDocument block and character offsets.
 * Normalizes reversed or out-of-bounds offsets and returns null for empty ranges.
 */
export function extractCtsAnchor(
  doc: CanonicalDocument,
  blockIndex: number,
  startOffset: number,
  endOffset: number,
  contextChars = 32
): SyncedAnnotationAnchor | null {
  const block =
    doc.blocks.find((b) => b.block_index === blockIndex) ?? doc.blocks[blockIndex];
  if (!block) return null;

  const text = block.text;
  const len = text.length;
  if (len === 0) return null;

  const rawStart = Number.isFinite(startOffset) ? Math.floor(startOffset) : 0;
  const rawEnd = Number.isFinite(endOffset) ? Math.floor(endOffset) : 0;

  const start = Math.max(0, Math.min(len, Math.min(rawStart, rawEnd)));
  const end = Math.max(0, Math.min(len, Math.max(rawStart, rawEnd)));
  if (start >= end) return null;

  const safeContext = Math.max(0, Math.floor(contextChars));
  const prefixStart = Math.max(0, start - safeContext);
  const suffixEnd = Math.min(len, end + safeContext);

  return {
    source_cts_hash: doc.cts_hash,
    block_index: block.block_index,
    start_offset: start,
    end_offset: end,
    relative_progress: doc.total_blocks > 0 ? block.block_index / doc.total_blocks : 0,
    exact: text.slice(start, end),
    prefix: text.slice(prefixStart, start),
    suffix: text.slice(end, suffixEnd),
  };
}

export interface PassagePoint {
  blockIndex: number;
  offset: number;
}

/**
 * Anchors for the text between two points, given in either order. Blocks with nothing to quote
 * are skipped, and a passage over the limits is cut short so that what is returned is truthful.
 */
export function buildPassageAnchors(
  doc: CanonicalDocument,
  start: PassagePoint,
  end: PassagePoint
): { anchor: SyncedAnnotationAnchor; continuation?: SyncedAnnotationAnchor[] } | null {
  let first = { at: doc.blocks.findIndex((b) => b.block_index === start.blockIndex), offset: start.offset };
  let last = { at: doc.blocks.findIndex((b) => b.block_index === end.blockIndex), offset: end.offset };
  if (first.at < 0 || last.at < 0) return null;
  if (first.at > last.at || (first.at === last.at && first.offset > last.offset)) {
    [first, last] = [last, first];
  }

  const pieces: SyncedAnnotationAnchor[] = [];
  let remaining = MAX_PASSAGE_CHARS;
  for (let i = first.at; i <= last.at; i++) {
    if (remaining <= 0 || pieces.length >= MAX_PASSAGE_BLOCKS) break;
    const block = doc.blocks[i];
    if (block.kind === 'image' || block.kind === 'scene_break') continue;
    const len = block.text.length;
    const from = i === first.at ? Math.max(0, Math.min(len, first.offset)) : 0;
    let to = i === last.at ? Math.max(0, Math.min(len, last.offset)) : len;
    if (from >= to || !block.text.slice(from, to).trim()) continue;
    const truncated = to - from > remaining;
    if (truncated) {
      to = from + remaining;
      // Never split a surrogate pair.
      const code = block.text.charCodeAt(to - 1);
      if (code >= 0xd800 && code <= 0xdbff) to -= 1;
    }
    const anchor = extractCtsAnchor(doc, block.block_index, from, to);
    if (anchor) {
      pieces.push(anchor);
      remaining -= to - from;
    }
    if (truncated) break;
  }

  const [anchor, ...continuation] = pieces;
  if (!anchor) return null;
  return continuation.length > 0 ? { anchor, continuation } : { anchor };
}

/** The full quoted text of an annotation. */
export function passageText(
  ann: Pick<Annotation, 'anchor' | 'continuation'>,
  separator = '\n'
): string {
  return [ann.anchor, ...(ann.continuation ?? [])].map((a) => a.exact).join(separator);
}

function isRange(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  const whole = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  return (
    whole(r.block_index) &&
    whole(r.start_offset) &&
    whole(r.end_offset) &&
    (r.start_offset as number) <= (r.end_offset as number)
  );
}

/** Whether a place in a book from outside is complete. The quoted text may be blank, as in a sealed note. */
export function isCompleteAnchor(value: unknown): value is SyncedAnnotationAnchor {
  return (
    isRange(value) &&
    Number.isFinite(value.relative_progress) &&
    ['source_cts_hash', 'exact', 'prefix', 'suffix'].every((k) => typeof value[k] === 'string')
  );
}

/** Each piece must be a later block than the one before: the last one is where a note ends. */
function inReadingOrder(pieces: Array<Record<string, unknown>>): boolean {
  return pieces.every(
    (p, i) => i === 0 || (p.block_index as number) > (pieces[i - 1].block_index as number)
  );
}

/**
 * Check a continuation from outside (wire, archive, database). All or nothing: a valid one is
 * returned untouched, anything else (including an empty list) is undefined.
 */
export function sanitizeContinuation(value: unknown): SyncedAnnotationAnchor[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1000) return undefined;
  const valid = value.every((piece: unknown) => isRange(piece) && isCompleteAnchor(piece));
  return valid && inReadingOrder(value) ? (value as SyncedAnnotationAnchor[]) : undefined;
}

export function sanitizeResolvedContinuation(value: unknown): ResolvedPiece[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.every(isRange) && inReadingOrder(value)
    ? (value as unknown as ResolvedPiece[])
    : undefined;
}

/** Whether two anchors name the same place. Quoted text is not compared: it may be blanked. */
export function isSameAnchorPosition(
  a: Partial<SyncedAnnotationAnchor> | undefined,
  b: Partial<SyncedAnnotationAnchor> | undefined
): boolean {
  if (!a || !b) return false;
  return (['source_cts_hash', 'block_index', 'start_offset', 'end_offset'] as const).every(
    (key) => a[key] === b[key]
  );
}

/** The two synced passage fields, left out entirely when there is no continuation. */
export function passageFields(source: {
  continuation?: unknown;
  continuation_signature?: unknown;
}): Pick<Annotation, 'continuation' | 'continuation_signature'> {
  const continuation = sanitizeContinuation(source.continuation);
  if (!continuation) return {};
  return {
    continuation,
    ...(typeof source.continuation_signature === 'string'
      ? { continuation_signature: source.continuation_signature }
      : {}),
  };
}

const toPiece = (a: ResolvedPiece): ResolvedPiece => ({
  block_index: a.block_index,
  start_offset: a.start_offset,
  end_offset: a.end_offset,
});

/** An empty piece: it paints nothing and only says where a passage ends. */
export function endMarker(blockIndex: number, offset: number): ResolvedPiece {
  return { block_index: blockIndex, start_offset: offset, end_offset: offset };
}

/** The stored positions taken as they are, for a note read in the edition it was made in. */
export function verbatimResolution(
  anchor: SyncedAnnotationAnchor,
  continuation?: unknown
): ResolvedAnchor {
  const pieces = sanitizeContinuation(continuation);
  return {
    ...toPiece(anchor),
    status: 'exact',
    ...(pieces ? { continuation: pieces.map(toPiece) } : {}),
  };
}

/**
 * Resolve a whole passage in a local book. Each further piece must come after the one before and
 * near where it is expected, since short lines repeat. A piece that cannot be found is left out
 * here only (the stored continuation is untouched) and the result is 'fuzzy'. A lost ending
 * leaves an empty piece where it was expected: nothing to paint, but still where the note ends.
 */
export function resolvePassage(
  anchor: SyncedAnnotationAnchor,
  continuation: unknown,
  localDoc: CanonicalDocument
): ResolvedAnchor {
  const base = resolveEditionAnchor(anchor, localDoc);
  const pieces = sanitizeContinuation(continuation);
  if (!pieces || base.status === 'orphaned') return base;
  if (anchor.source_cts_hash === localDoc.cts_hash) {
    return { ...base, continuation: pieces.map(toPiece) };
  }

  let status: ResolvedAnchor['status'] = base.status;
  let prevLocal = base.block_index;
  let prevSource = anchor.block_index;
  const found: ResolvedPiece[] = [];
  for (const piece of pieces) {
    const expected = prevLocal + Math.max(1, piece.block_index - prevSource);
    const from = prevLocal + 1;
    const blocks = localDoc.blocks.slice(from, expected + PIECE_SLACK + 1);
    if (blocks.length === 0) {
      status = 'fuzzy';
      continue;
    }
    const target = Math.min(expected - from, blocks.length - 1);
    // The resolver sees only the allowed blocks, centred on the expected one.
    const hit = resolveEditionAnchor(
      { ...piece, relative_progress: (target + 0.5) / blocks.length },
      { ...localDoc, cts_hash: '', blocks, total_blocks: blocks.length }
    );
    if (hit.status === 'orphaned') {
      status = 'fuzzy';
      continue;
    }
    if (hit.status === 'fuzzy') status = 'fuzzy';
    prevLocal = from + hit.block_index;
    prevSource = piece.block_index;
    found.push({ ...toPiece(hit), block_index: prevLocal });
  }
  // The quote still holds a lost ending, so the note must not count as reached before it.
  const lost = pieces[pieces.length - 1].block_index - prevSource;
  const end = localDoc.blocks[Math.min(prevLocal + lost, localDoc.blocks.length - 1)];
  if (lost > 0 && end.block_index > prevLocal) {
    found.push(endMarker(end.block_index, end.text.length));
  }
  return { ...base, status, ...(found.length > 0 ? { continuation: found } : {}) };
}

/**
 * The `local_*` fields of a save. `local_continuation` is always present, so it overrides a
 * stale one carried over by spreading a note resolved in another book.
 */
export function localPassageFields(resolved: ResolvedAnchor) {
  return {
    local_block_index: resolved.block_index,
    local_start_offset: resolved.start_offset,
    local_end_offset: resolved.end_offset,
    local_continuation: resolved.continuation,
    resolution_status: resolved.status,
  };
}

/** Where a resolved note ends, which is what "the reader has reached it" is measured against. */
export function localPassageEnd(note: {
  local_block_index: number;
  local_end_offset: number;
  local_continuation?: ResolvedPiece[];
}): { block_index: number; end_offset: number } {
  const last = note.local_continuation?.[note.local_continuation.length - 1];
  return last
    ? { block_index: last.block_index, end_offset: last.end_offset }
    : { block_index: note.local_block_index, end_offset: note.local_end_offset };
}
