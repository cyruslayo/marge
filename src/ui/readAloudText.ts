/**
 * Text helpers for read-aloud: splitting a block into sentences, as offsets into the raw
 * `block.text`, so speech, highlighting and page-following all share one coordinate system.
 */

export interface TextSpan {
  /** Inclusive start offset into the block text. */
  start: number;
  /** Exclusive end offset into the block text. */
  end: number;
}

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string; index: number }>;
}

type SegmenterCtor = new (
  locale?: string,
  options?: { granularity: 'sentence' }
) => SegmenterLike;

function sentenceSegmenter(): SegmenterLike | null {
  const ctor = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor(undefined, { granularity: 'sentence' });
  } catch {
    return null;
  }
}

/** Ends after sentence punctuation (and any closing quotes or brackets) plus whitespace. */
const FALLBACK_SENTENCE = /[^.!?…]*(?:[.!?…]+["'”’)\]]*\s*|$)/g;

function rawSentences(text: string): TextSpan[] {
  const segmenter = sentenceSegmenter();
  const spans: TextSpan[] = [];
  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      spans.push({ start: part.index, end: part.index + part.segment.length });
    }
    return spans;
  }
  FALLBACK_SENTENCE.lastIndex = 0;
  for (let match = FALLBACK_SENTENCE.exec(text); match; match = FALLBACK_SENTENCE.exec(text)) {
    if (match[0].length === 0) {
      FALLBACK_SENTENCE.lastIndex += 1;
      if (match.index >= text.length) break;
      continue;
    }
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/** Shrink a span so it starts and ends on non-whitespace; null when nothing is left. */
function trimSpan(text: string, span: TextSpan): TextSpan | null {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start])) start += 1;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  return end > start ? { start, end } : null;
}

/** The sentences of `text`, trimmed, as offsets into the original string. */
export function splitSentences(text: string): TextSpan[] {
  const out: TextSpan[] = [];
  for (const span of rawSentences(text)) {
    const trimmed = trimSpan(text, span);
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * Index of the sentence to speak when starting at `offset`: the one containing it, or the
 * next one when the offset sits in the gap between sentences. -1 past the last sentence.
 */
export function sentenceIndexAt(sentences: TextSpan[], offset: number): number {
  return sentences.findIndex((span) => span.end > offset);
}

/**
 * Move `offset` back to the start of the word it falls in, so a page that begins with the tail
 * of a hyphenated word reads the whole word rather than a fragment.
 */
export function wordStartAt(text: string, offset: number): number {
  let at = Math.max(0, Math.min(text.length, offset));
  while (at > 0 && !/\s/.test(text[at - 1])) at -= 1;
  return at;
}

/**
 * Return the full word span surrounding `offset`, advancing past whitespace when `offset`
 * sits between words (or stepping back to the last word at end-of-string).
 */
export function wordSpanAt(text: string, offset: number): TextSpan | null {
  if (!text.length) return null;
  let at = Math.max(0, Math.min(text.length - 1, offset));
  if (/\s/.test(text[at])) {
    let forward = at;
    while (forward < text.length && /\s/.test(text[forward])) forward += 1;
    if (forward < text.length) {
      at = forward;
    } else {
      let backward = at;
      while (backward >= 0 && /\s/.test(text[backward])) backward -= 1;
      if (backward < 0) return null;
      at = backward;
    }
  }
  let start = at;
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
  let end = at + 1;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  return end > start ? { start, end } : null;
}
