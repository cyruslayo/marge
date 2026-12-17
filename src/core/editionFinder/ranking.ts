/**
 * Deterministic candidate ranking/matching for readable editions.
 *
 * Scoring (integer points, clamped to 0..100):
 * - shared identifier (ISBN/ASIN/OCLC/... in any equivalent presentation):
 *   50 points — dominates everything else;
 * - title similarity: up to 35 points (exact > main-title/subtitle-equal >
 *   token Dice);
 * - compatible author: 15 points; clearly different author: -20 and a hard
 *   score cap of 44, so an author-conflicted candidate can never outrank a
 *   strong candidate and can never be tier `strong`;
 * - matching primary language: +2.
 *
 * Tiers:
 * - `strong`: identifier match with no author conflict, OR exact/main-equal
 *   title plus a compatible author. (Title-only matches are capped at
 *   `possible`; identifiers alone, with author/title missing, may be strong.)
 * - `possible`: meaningful title evidence without the completeness needed
 *   for `strong`, an identifier match contradicted by a different author, or
 *   an exact title with a clearly different author (shown for human review,
 *   never auto-suggested).
 * - `manual`: everything else.
 *
 * Author comparison is token-based and order-insensitive, so
 * "Tolkien, J. R. R." matches "John Ronald Reuel Tolkien": significant
 * tokens (length >= 2) must nest one inside the other and every initial must
 * be compatible. Sharing only a first name ("John Smith" vs "John Jones")
 * is a conflict, not a match.
 *
 * Folding uses the shared `normalizeText` plus diacritic stripping and a
 * few Latin letter folds (ß->ss, æ->ae, ø->o, ...), so "José" matches
 * "Jose". Titles that fold to fewer than two significant characters never
 * produce `strong` on title evidence, and titles with no significant tokens
 * (length >= 2) score zero title similarity unless exactly equal — tiny or
 * empty tokens cannot match everything.
 *
 * Ordering is total and input-order independent: score descending, tier
 * descending, then candidate id, source, and finally a stable serialization
 * of the whole candidate in code-point order.
 */
import { normalizeText } from '../textNormalize';
import {
  compareCodePoints,
  identifierComparableKeys,
  stableStringifyEditionValue,
} from './identifiers';
import { EDITION_SUGGESTION_MARGIN_SCORE } from './types';
import type {
  ConfidenceTier,
  EditionCandidate,
  ReadingRecordRef,
} from './types';

export type AuthorMatchStatus = 'match' | 'missing' | 'different';

export interface RankedEditionCandidate {
  candidate: EditionCandidate;
  score: number;
  tier: ConfidenceTier;
  reasons: readonly string[];
  identifierMatch: boolean;
  titleSimilarity: number;
  authorStatus: AuthorMatchStatus;
}

const LETTER_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ['ß', 'ss'],
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ø', 'o'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['þ', 'th'],
  ['ł', 'l'],
];

/**
 * Fold text for matching: shared `normalizeText`, then diacritic stripping
 * and common Latin letter folds, then punctuation-to-space tokenization.
 */
export function foldForMatching(value: unknown): string {
  if (typeof value !== 'string') return '';
  let folded = normalizeText(value)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '');
  for (const [from, to] of LETTER_FOLDS) {
    folded = folded.split(from).join(to);
  }
  return folded
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function tokensOf(folded: string): string[] {
  return folded ? folded.split(' ') : [];
}

/** Tokens with at least two characters — the only ones that carry match weight. */
function significantTokenSet(folded: string): Set<string> {
  return new Set(tokensOf(folded).filter((t) => t.length >= 2));
}

function mainTitleFolded(title: unknown): string {
  if (typeof title !== 'string') return '';
  const head = title.split(':')[0];
  return foldForMatching(head !== undefined && head.trim() ? head : title);
}

function recordAuthors(record: ReadingRecordRef): string[] {
  const raw: unknown[] = [];
  if (typeof record?.author === 'string') raw.push(record.author);
  else if (Array.isArray(record?.author)) raw.push(...record.author);
  return raw.filter(
    (a): a is string => typeof a === 'string' && a.trim().length > 0
  );
}

function candidateAuthors(candidate: EditionCandidate): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown): void => {
    if (typeof value !== 'string' || !value.trim()) return;
    const key = foldForMatching(value);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(value);
  };
  if (Array.isArray(candidate?.authors)) {
    for (const a of candidate.authors) push(a);
  }
  push(candidate?.author);
  return out;
}

function isSubset(a: Set<string>, b: Set<string>): boolean {
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function authorPairMatches(aRaw: string, bRaw: string): boolean {
  const aTokens = tokensOf(foldForMatching(aRaw));
  const bTokens = tokensOf(foldForMatching(bRaw));
  if (aTokens.length === 0 || bTokens.length === 0) return false;

  const aSig = new Set(aTokens.filter((t) => t.length >= 2));
  const bSig = new Set(bTokens.filter((t) => t.length >= 2));

  if (aSig.size === 0 || bSig.size === 0) {
    // Initials-only names: require identical token multisets (as sets).
    const aSet = new Set(aTokens);
    const bSet = new Set(bTokens);
    return aSet.size === bSet.size && isSubset(aSet, bSet);
  }

  const shared = [...aSig].filter((t) => bSig.has(t));
  if (shared.length === 0) return false;
  if (!isSubset(aSig, bSig) && !isSubset(bSig, aSig)) return false;

  // Every initial on either side must be compatible with the other side:
  // it is either an initial there too, or the first letter of one of its
  // tokens ("J." <-> "John").
  const aInitials = aTokens.filter((t) => t.length === 1);
  const bInitials = bTokens.filter((t) => t.length === 1);
  const bFirstLetters = new Set(bTokens.map((t) => t[0]));
  const aFirstLetters = new Set(aTokens.map((t) => t[0]));
  const bInitialSet = new Set(bInitials);
  const aInitialSet = new Set(aInitials);
  for (const init of aInitials) {
    if (!bFirstLetters.has(init) && !bInitialSet.has(init)) return false;
  }
  for (const init of bInitials) {
    if (!aFirstLetters.has(init) && !aInitialSet.has(init)) return false;
  }
  return true;
}

function authorStatus(
  recordAuthorList: readonly string[],
  candidateAuthorList: readonly string[]
): AuthorMatchStatus {
  const recUsable = recordAuthorList.filter(
    (a) => foldForMatching(a).length > 0
  );
  const candUsable = candidateAuthorList.filter(
    (a) => foldForMatching(a).length > 0
  );
  if (recUsable.length === 0 || candUsable.length === 0) return 'missing';
  for (const r of recUsable) {
    for (const c of candUsable) {
      if (authorPairMatches(r, c)) return 'match';
    }
  }
  return 'different';
}

interface TitleComparison {
  similarity: number;
  exact: boolean;
  mainEqual: boolean;
  recordSignificant: Set<string>;
  candidateSignificant: Set<string>;
  sharedSignificant: number;
  recordFoldedLength: number;
  candidateFoldedLength: number;
}

function compactLength(folded: string): number {
  return folded.replace(/ /g, '').length;
}

function compareTitles(
  recordTitle: unknown,
  candidateTitle: unknown
): TitleComparison {
  const recFolded = foldForMatching(recordTitle);
  const candFolded = foldForMatching(candidateTitle);
  const recordSignificant = significantTokenSet(recFolded);
  const candidateSignificant = significantTokenSet(candFolded);
  const sharedSignificant = [...recordSignificant].filter((t) =>
    candidateSignificant.has(t)
  ).length;

  const exact = recFolded.length > 0 && recFolded === candFolded;
  const recMain = mainTitleFolded(recordTitle);
  const candMain = mainTitleFolded(candidateTitle);
  const mainEqual =
    recMain.length > 0 &&
    recMain === candMain &&
    compactLength(recMain) >= 2;

  let dice = 0;
  if (recordSignificant.size > 0 && candidateSignificant.size > 0) {
    dice =
      (2 * sharedSignificant) /
      (recordSignificant.size + candidateSignificant.size);
  }

  let similarity = Math.max(exact ? 1 : 0, mainEqual ? 0.95 : 0, dice);

  // Tiny/empty titles carry no title evidence, even when exactly equal.
  if (recordSignificant.size === 0 && !mainEqual) similarity = 0;
  if (exact && compactLength(recFolded) < 2) similarity = Math.min(similarity, 0.3);

  return {
    similarity,
    exact,
    mainEqual,
    recordSignificant,
    candidateSignificant,
    sharedSignificant,
    recordFoldedLength: compactLength(recFolded),
    candidateFoldedLength: compactLength(candFolded),
  };
}

function primaryLanguage(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toLowerCase().replace(/_/g, '-');
  const primary = cleaned.split('-')[0] ?? '';
  return /^[a-z]{2,8}$/.test(primary) ? primary : '';
}

const TIER_RANK: Record<ConfidenceTier, number> = {
  strong: 2,
  possible: 1,
  manual: 0,
};

function rankTier(args: {
  identifierMatch: boolean;
  title: TitleComparison;
  author: AuthorMatchStatus;
}): ConfidenceTier {
  const { identifierMatch, title, author } = args;
  const titleStrongEvidence =
    (title.exact || title.mainEqual) &&
    title.recordFoldedLength >= 2 &&
    title.candidateFoldedLength >= 2 &&
    title.recordSignificant.size >= 1;

  if (author !== 'different') {
    if (identifierMatch) return 'strong';
    if (titleStrongEvidence && author === 'match') return 'strong';
  }

  if (identifierMatch) return 'possible'; // author conflict caps the tier
  if (title.similarity >= 0.5 && author === 'different') {
    return titleStrongEvidence ? 'possible' : 'manual';
  }
  if (title.similarity >= 0.5) {
    const enoughOverlap =
      title.sharedSignificant >= 2 ||
      title.recordSignificant.size === 1 ||
      author === 'match';
    return enoughOverlap ? 'possible' : 'manual';
  }
  if (author === 'match' && title.similarity >= 0.35 && title.sharedSignificant >= 1) {
    return 'possible';
  }
  return 'manual';
}

function rankOne(
  record: ReadingRecordRef,
  recordIdKeys: ReadonlySet<string>,
  recordAuthorList: readonly string[],
  candidate: EditionCandidate
): RankedEditionCandidate {
  const title = compareTitles(record?.title, candidate?.title);
  const author = authorStatus(recordAuthorList, candidateAuthors(candidate));
  const candKeys = identifierComparableKeys(candidate?.identifiers);
  const identifierMatch = candKeys.some((k) => recordIdKeys.has(k));

  const recLang = primaryLanguage(record?.language);
  const candLang = primaryLanguage(candidate?.language);
  const languageMatch =
    recLang.length > 0 && candLang.length > 0 && recLang === candLang;
  const languageMismatch =
    recLang.length > 0 && candLang.length > 0 && recLang !== candLang;

  let score = 0;
  if (identifierMatch) score += 50;
  score += Math.round(title.similarity * 35);
  if (author === 'match') score += 15;
  else if (author === 'different') score -= 20;
  if (languageMatch) score += 2;
  if (author === 'different') score = Math.min(score, 44);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const tier = rankTier({ identifierMatch, title, author });

  const reasons: string[] = [];
  if (identifierMatch) reasons.push('identifier-match');
  if (title.exact) reasons.push('title-exact');
  else if (title.mainEqual) reasons.push('title-main-match');
  else if (title.similarity >= 0.5) reasons.push('title-partial');
  else if (title.similarity > 0) reasons.push('title-weak');
  else reasons.push('title-mismatch');
  if (author === 'match') reasons.push('author-match');
  else if (author === 'different') reasons.push('author-conflict');
  else reasons.push('author-missing');
  if (languageMatch) reasons.push('language-match');
  else if (languageMismatch) reasons.push('language-mismatch');

  return {
    candidate,
    score,
    tier,
    reasons,
    identifierMatch,
    titleSimilarity: Math.round(title.similarity * 1e6) / 1e6,
    authorStatus: author,
  };
}

/**
 * Rank candidates against a reading record, best first. Deterministic and
 * permutation-invariant (see the module doc). Malformed entries are skipped.
 */
export function rankEditionCandidates(
  recordRef: ReadingRecordRef,
  candidates: readonly EditionCandidate[]
): RankedEditionCandidate[] {
  if (!Array.isArray(candidates)) return [];
  const recordIdKeys = new Set(identifierComparableKeys(recordRef?.identifiers));
  const recordAuthorList = recordAuthors(recordRef);

  const ranked: RankedEditionCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    ranked.push(rankOne(recordRef, recordIdKeys, recordAuthorList, candidate));
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const tierDiff = TIER_RANK[b.tier] - TIER_RANK[a.tier];
    if (tierDiff !== 0) return tierDiff;
    const idA = typeof a.candidate.id === 'string' ? a.candidate.id : '';
    const idB = typeof b.candidate.id === 'string' ? b.candidate.id : '';
    const byId = compareCodePoints(idA, idB);
    if (byId !== 0) return byId;
    const srcA =
      (typeof a.candidate.source === 'string' ? a.candidate.source : '') ||
      (typeof a.candidate.provider === 'string' ? a.candidate.provider : '');
    const srcB =
      (typeof b.candidate.source === 'string' ? b.candidate.source : '') ||
      (typeof b.candidate.provider === 'string' ? b.candidate.provider : '');
    const bySource = compareCodePoints(srcA, srcB);
    if (bySource !== 0) return bySource;
    return compareCodePoints(
      stableStringifyEditionValue(a.candidate),
      stableStringifyEditionValue(b.candidate)
    );
  });

  return ranked;
}

/**
 * The single auto-suggested candidate, or `null` (manual choice required).
 *
 * Suggestion requires ALL of:
 * - the ranked list is non-empty and its first entry is `strong`;
 * - it is the ONLY `strong` entry in the list;
 * - it outscores the runner-up by at least
 *   {@link EDITION_SUGGESTION_MARGIN_SCORE} points (vacuously true when it
 *   is the only candidate).
 *
 * This function never attaches anything; it only names a suggestion. The
 * caller must still run the attachment decision (preview + confirmation).
 */
export function selectSuggestedCandidate(
  ranked: readonly RankedEditionCandidate[]
): RankedEditionCandidate | null {
  if (!Array.isArray(ranked) || ranked.length === 0) return null;
  const first = ranked[0];
  if (!first || first.tier !== 'strong') return null;
  if (ranked.some((r) => r.tier === 'strong' && r !== first)) return null;
  const runnerUp = ranked[1];
  if (
    runnerUp &&
    first.score - runnerUp.score < EDITION_SUGGESTION_MARGIN_SCORE
  ) {
    return null;
  }
  return first;
}