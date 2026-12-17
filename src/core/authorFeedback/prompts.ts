/**
 * Passage prompts: safe anchor migration across revisions and
 * deterministic response aggregation.
 *
 * Migration safety rule (the point of this module): a prompt is remapped
 * only to a candidate whose normalized `exact` text matches AND — when the
 * anchor recorded a non-empty prefix and/or suffix — whose normalized
 * adjacent context in the same block also matches. Exactly one eligible
 * candidate maps; zero or several candidates leave the prompt
 * `unresolved`. There is deliberately NO fuzzy tier (unlike
 * `resolveEditionAnchor` in ../editionMatcher.ts, whose fuzzy hits are
 * fine for highlighting but not for silently moving a question): text
 * drift, a deleted passage, or a repeated passage without disambiguating
 * context all resolve to `unresolved` rather than a guessed location.
 * Changed case/punctuation/whitespace still map, because comparison is
 * over `normalizeText` output, and the mapped raw offsets are verified by
 * re-normalizing the sliced new text before the result is returned.
 */

import { normalizeText } from '../textNormalize';
import type { CanonicalDocument } from '../types';
import type {
  PassageAnchor,
  PassagePrompt,
  PromptAggregation,
  PromptResponse,
} from './types';

export interface PassagePromptMigrationInput {
  newRevisionId: string;
  newDocument: CanonicalDocument;
}

export type PassagePromptUnresolvedReason =
  | 'no_match'
  | 'ambiguous'
  | 'context_mismatch'
  | 'empty_exact'
  | 'invalid_document';

export type PassagePromptMigrationResult =
  | {
      status: 'mapped';
      prompt: PassagePrompt;
      previousRevisionId: string;
      matchedBlockIndex: number;
    }
  | {
      status: 'unresolved';
      reason: PassagePromptUnresolvedReason;
      prompt: PassagePrompt;
      previousRevisionId: string;
    };

interface AnchorCandidate {
  blockIndex: number;
  rawStart: number;
  rawEnd: number;
}

/**
 * Build the normalized form of `rawText` together with, for each
 * normalized character, the raw range it came from. Mirrors
 * `normalizeText`: NFKC, curly-quote straightening, whitespace collapse
 * and trim, lowercase. Whitespace runs collapse to one normalized space
 * mapped to the whole run; leading/trailing whitespace is dropped.
 */
function buildNormalizedIndex(rawText: string): {
  normalized: string;
  rawStartByNorm: number[];
  rawEndByNorm: number[];
} {
  const chars: string[] = [];
  const rawStartByNorm: number[] = [];
  const rawEndByNorm: number[] = [];
  let pendingSpaceRawStart = -1;
  let pendingSpaceRawEnd = -1;
  let seenNonSpace = false;

  const flushSpace = (): void => {
    if (pendingSpaceRawStart >= 0 && seenNonSpace) {
      chars.push(' ');
      rawStartByNorm.push(pendingSpaceRawStart);
      rawEndByNorm.push(pendingSpaceRawEnd);
    }
    pendingSpaceRawStart = -1;
    pendingSpaceRawEnd = -1;
  };

  let i = 0;
  while (i < rawText.length) {
    // Iterate by code point so surrogate pairs stay intact.
    const codePoint = rawText.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(codePoint);
    const width = ch.length;
    if (/\s/.test(ch)) {
      if (pendingSpaceRawStart < 0) pendingSpaceRawStart = i;
      pendingSpaceRawEnd = i + width;
      i += width;
      continue;
    }
    flushSpace();
    seenNonSpace = true;
    const piece = ch
      .normalize('NFKC')
      .replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
      .toLowerCase();
    for (let k = 0; k < piece.length; k++) {
      chars.push(piece[k]);
      rawStartByNorm.push(i);
      rawEndByNorm.push(i + width);
    }
    i += width;
  }
  // Trailing pending whitespace is trimmed, matching normalizeText.
  return { normalized: chars.join(''), rawStartByNorm, rawEndByNorm };
}

function contextMatches(
  normalizedBlock: string,
  normStart: number,
  normEnd: number,
  normPrefix: string,
  normSuffix: string
): boolean {
  // normPrefix/normSuffix are trimmed by normalizeText, while the block
  // keeps the single collapsed separator space between context and exact
  // text, so allow (but do not require) that one separator space.
  if (normPrefix.length > 0) {
    const before = normalizedBlock.slice(0, normStart);
    if (!before.endsWith(normPrefix) && !before.endsWith(`${normPrefix} `)) {
      return false;
    }
  }
  if (normSuffix.length > 0) {
    const after = normalizedBlock.slice(normEnd);
    if (!after.startsWith(normSuffix) && !after.startsWith(` ${normSuffix}`)) {
      return false;
    }
  }
  return true;
}

function unresolvedResult(
  prompt: PassagePrompt,
  newRevisionId: string,
  reason: PassagePromptUnresolvedReason
): PassagePromptMigrationResult {
  return {
    status: 'unresolved',
    reason,
    prompt: {
      ...prompt,
      revisionId: newRevisionId,
      status: 'unresolved',
      anchor: { ...prompt.anchor },
    },
    previousRevisionId: prompt.revisionId,
  };
}

/**
 * Remap one prompt onto a new revision's document.
 *
 * - Unique normalized exact match (with recorded context reproduced, when
 *   context was recorded) → `mapped`, anchor verified against the new
 *   block text, prompt carried to `newRevisionId` (`closed` stays closed;
 *   anything else becomes `open`).
 * - No match, ambiguous matches, a unique exact match whose recorded
 *   context no longer surrounds it (`context_mismatch`), or an empty
 *   exact → `unresolved` with a reason; the anchor is retained verbatim
 *   for inspection and the prompt is never pointed at guessed text.
 *
 * Migrating a mapped prompt against the same document again is a fixed
 * point (idempotent).
 */
export function migratePassagePrompt(
  prompt: PassagePrompt,
  input: PassagePromptMigrationInput
): PassagePromptMigrationResult {
  const previousRevisionId = prompt.revisionId;
  const newRevisionId = input.newRevisionId;
  const doc = input.newDocument;
  if (!doc || !Array.isArray(doc.blocks)) {
    return unresolvedResult(prompt, newRevisionId, 'invalid_document');
  }

  const normExact = normalizeText(prompt.anchor.exact ?? '');
  if (normExact.length === 0) {
    return unresolvedResult(prompt, newRevisionId, 'empty_exact');
  }
  const normPrefix = normalizeText(prompt.anchor.prefix ?? '');
  const normSuffix = normalizeText(prompt.anchor.suffix ?? '');
  const hasContext = normPrefix.length > 0 || normSuffix.length > 0;

  interface Located {
    blockIndex: number;
    normStart: number;
    normEnd: number;
    rawStart: number;
    rawEnd: number;
    contextOk: boolean;
  }
  const located: Located[] = [];

  for (let arrayIndex = 0; arrayIndex < doc.blocks.length; arrayIndex++) {
    const block = doc.blocks[arrayIndex];
    const rawText = typeof block.text === 'string' ? block.text : '';
    if (rawText.length === 0) continue;
    const { normalized, rawStartByNorm, rawEndByNorm } = buildNormalizedIndex(rawText);
    if (normalized.length < normExact.length) continue;
    const blockIndex =
      typeof block.block_index === 'number' && Number.isFinite(block.block_index)
        ? block.block_index
        : arrayIndex;
    let searchFrom = 0;
    while (searchFrom <= normalized.length - normExact.length) {
      const found = normalized.indexOf(normExact, searchFrom);
      if (found === -1) break;
      const foundEnd = found + normExact.length;
      const rawStart = rawStartByNorm[found];
      const rawEnd = rawEndByNorm[foundEnd - 1];
      if (rawStart !== undefined && rawEnd !== undefined) {
        located.push({
          blockIndex,
          normStart: found,
          normEnd: foundEnd,
          rawStart,
          rawEnd,
          contextOk: contextMatches(normalized, found, foundEnd, normPrefix, normSuffix),
        });
      }
      searchFrom = found + 1;
    }
  }

  if (located.length === 0) {
    return unresolvedResult(prompt, newRevisionId, 'no_match');
  }

  const eligible = hasContext ? located.filter((c) => c.contextOk) : located;
  if (eligible.length === 0) {
    return unresolvedResult(prompt, newRevisionId, 'context_mismatch');
  }
  if (eligible.length > 1) {
    return unresolvedResult(prompt, newRevisionId, 'ambiguous');
  }

  const chosen: AnchorCandidate = eligible[0];
  const block = doc.blocks.find(
    (b) =>
      (typeof b.block_index === 'number' ? b.block_index : doc.blocks.indexOf(b)) ===
      chosen.blockIndex
  );
  const blockText = block && typeof block.text === 'string' ? block.text : '';
  const exactRaw = blockText.slice(chosen.rawStart, chosen.rawEnd);
  // Final verification: the raw slice we are about to publish must
  // normalize back to the anchored text. Anything else is not a mapping.
  if (normalizeText(exactRaw) !== normExact) {
    return unresolvedResult(prompt, newRevisionId, 'context_mismatch');
  }

  const anchor: PassageAnchor = {
    blockIndex: chosen.blockIndex,
    start: chosen.rawStart,
    end: chosen.rawEnd,
    exact: exactRaw,
    // Recorded context is retained verbatim: it was verified (normalized)
    // against the new block, and retaining it keeps re-migration stable.
    prefix: prompt.anchor.prefix ?? '',
    suffix: prompt.anchor.suffix ?? '',
  };

  return {
    status: 'mapped',
    prompt: {
      ...prompt,
      revisionId: newRevisionId,
      status: prompt.status === 'closed' ? 'closed' : 'open',
      anchor,
    },
    previousRevisionId,
    matchedBlockIndex: chosen.blockIndex,
  };
}

/** Batch version of {@link migratePassagePrompt}; preserves input order. */
export function migratePassagePrompts(
  prompts: readonly PassagePrompt[],
  input: PassagePromptMigrationInput
): PassagePromptMigrationResult[] {
  return prompts.map((prompt) => migratePassagePrompt(prompt, input));
}

/* ------------------------------------------------------------------ */
/* Deterministic aggregation                                          */
/* ------------------------------------------------------------------ */

function compareResponses(a: PromptResponse, b: PromptResponse): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Aggregate every response belonging to `prompt`, deterministically:
 * responses are filtered by `promptId`, sorted by (createdAt, id), and
 * returned by reference (text/voice payloads are never cloned). Choice,
 * multi-choice, and rating counts are tallied from each response's value;
 * values of an unexpected shape (only reachable from untyped callers) are
 * preserved in the list but contribute to no structured count.
 *
 * `unansweredCount` is computed only when `eligibleReaderIds` is supplied:
 * the number of distinct eligible readers with no retained response.
 * Without an eligible set it is 0 and `eligibleReaderCount` is absent.
 */
export function aggregatePromptResponses(
  prompt: PassagePrompt,
  responses: readonly PromptResponse[],
  eligibleReaderIds?: readonly string[]
): PromptAggregation {
  const retained = responses
    .filter((r) => r && r.promptId === prompt.id)
    .slice()
    .sort(compareResponses);

  const choiceCounts = new Map<string, number>();
  const multiCounts = new Map<string, number>();
  const ratingCounts = new Map<number, number>();
  let ratingSum = 0;
  let ratingMin: number | null = null;
  let ratingMax: number | null = null;
  let textCount = 0;
  let voiceCount = 0;
  const respondents = new Set<string>();

  for (const response of retained) {
    respondents.add(response.readerId);
    const value: unknown = response.value;
    if (typeof value === 'string') {
      textCount++;
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      ratingCounts.set(value, (ratingCounts.get(value) ?? 0) + 1);
      ratingSum += value;
      ratingMin = ratingMin === null ? value : Math.min(ratingMin, value);
      ratingMax = ratingMax === null ? value : Math.max(ratingMax, value);
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    const kind = (value as { kind?: unknown }).kind;
    if (kind === 'text') {
      textCount++;
    } else if (kind === 'voice') {
      voiceCount++;
    } else if (kind === 'single_choice') {
      const choice = (value as { choice?: unknown }).choice;
      if (typeof choice === 'string') {
        choiceCounts.set(choice, (choiceCounts.get(choice) ?? 0) + 1);
      }
    } else if (kind === 'multi_choice') {
      const choices = (value as { choices?: unknown }).choices;
      if (Array.isArray(choices)) {
        for (const choice of choices) {
          if (typeof choice === 'string') {
            multiCounts.set(choice, (multiCounts.get(choice) ?? 0) + 1);
          }
        }
      }
    } else if (kind === 'rating') {
      const rating = (value as { rating?: unknown }).rating;
      if (typeof rating === 'number' && Number.isFinite(rating)) {
        ratingCounts.set(rating, (ratingCounts.get(rating) ?? 0) + 1);
        ratingSum += rating;
        ratingMin = ratingMin === null ? rating : Math.min(ratingMin, rating);
        ratingMax = ratingMax === null ? rating : Math.max(ratingMax, rating);
      }
    }
  }

  const countsByChoice: Record<string, number> = {};
  for (const key of [...choiceCounts.keys()].sort()) {
    countsByChoice[key] = choiceCounts.get(key) ?? 0;
  }
  const countsByMultiChoice: Record<string, number> = {};
  for (const key of [...multiCounts.keys()].sort()) {
    countsByMultiChoice[key] = multiCounts.get(key) ?? 0;
  }
  const countsByRating: Record<string, number> = {};
  for (const key of [...ratingCounts.keys()].sort((a, b) => a - b)) {
    countsByRating[String(key)] = ratingCounts.get(key) ?? 0;
  }

  let eligibleReaderCount: number | undefined;
  let unansweredCount = 0;
  if (eligibleReaderIds !== undefined) {
    const eligible = new Set(eligibleReaderIds);
    eligibleReaderCount = eligible.size;
    let missing = 0;
    for (const readerId of eligible) {
      if (!respondents.has(readerId)) missing++;
    }
    unansweredCount = missing;
  }

  const ratingCount = retained.reduce((acc, r) => {
    const v: unknown = r.value;
    if (typeof v === 'number' && Number.isFinite(v)) return acc + 1;
    if (
      v &&
      typeof v === 'object' &&
      (v as { kind?: unknown }).kind === 'rating' &&
      typeof (v as { rating?: unknown }).rating === 'number'
    ) {
      return acc + 1;
    }
    return acc;
  }, 0);

  return {
    promptId: prompt.id,
    responses: retained,
    responseCount: retained.length,
    distinctRespondentCount: respondents.size,
    unansweredCount,
    ...(eligibleReaderCount !== undefined ? { eligibleReaderCount } : {}),
    countsByChoice,
    countsByMultiChoice,
    countsByRating,
    ratingSummary: {
      count: ratingCount,
      sum: ratingSum,
      average: ratingCount > 0 ? ratingSum / ratingCount : null,
      min: ratingMin,
      max: ratingMax,
    },
    textResponseCount: textCount,
    voiceResponseCount: voiceCount,
  };
}