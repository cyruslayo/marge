/**
 * Book-candidate ranking: which local documents does an imported book
 * most likely refer to?
 *
 * Evidence, in decreasing strength:
 * 1. Identifiers: a parsed identifier equal to a document's `cts_hash`
 *    (the only identifier a CanonicalDocument exposes) is decisive.
 *    Other identifiers (ISBN/ASIN/Readwise book id) cannot be verified
 *    against a CanonicalDocument and never raise confidence by
 *    themselves; they are reported as unverified.
 * 2. Quote verification: a deterministic sample of the book's longest
 *    quotes is aligned against each candidate. An exact occurrence
 *    anywhere in the document counts as a hit even when it is ambiguous
 *    (needs_review), because containing the passage at all is strong
 *    evidence for the book.
 * 3. Normalized title and author similarity.
 *
 * Hard rule: a candidate whose author is present on both sides and
 * clearly mismatches can never reach the `high` tier, regardless of
 * title or quote score. Ordering is fully deterministic (confidence,
 * then sub-scores, then document hash), so permuting the input
 * documents or highlights does not change the output.
 */

import { normalizeText } from '../textNormalize';
import type { CanonicalDocument } from '../types';
import { alignQuoteToDocument, prepareDocumentForAlignment } from './align';
import type { ParsedBook } from './types';

export type CandidateTier = 'high' | 'medium' | 'low' | 'none';

export interface BookCandidateScores {
  titleScore: number;
  authorScore: number;
  identifierScore: number;
  quoteScore: number;
}

export interface BookCandidate {
  docHash: string;
  title: string;
  author?: string;
  confidence: number;
  tier: CandidateTier;
  reasons: string[];
  scores: BookCandidateScores;
  quoteHitCount: number;
  quoteSampleCount: number;
  identifierMatch: boolean;
  authorMismatch: boolean;
}

export type BookCandidateResult = BookCandidate;

const QUOTE_SAMPLE_SIZE = 5;

function comparisonTokens(text: string): string[] {
  return normalizeText(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .filter((t, i, arr) => !(i === 0 && (t === 'the' || t === 'a' || t === 'an') && arr.length > 1));
}

function tokenDice(aTokens: string[], bTokens: string[]): number {
  if (aTokens.length === 0 && bTokens.length === 0) return 1;
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const t of aTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  let intersection = 0;
  for (const t of bTokens) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      intersection++;
      counts.set(t, c - 1);
    }
  }
  return (2 * intersection) / (aTokens.length + bTokens.length);
}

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

function titleSimilarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (na === nb && na !== '') return 1;
  const tokenScore = tokenDice(comparisonTokens(a), comparisonTokens(b));
  const charScore = bigramDice(na.replace(/ /g, ''), nb.replace(/ /g, ''));
  return Math.max(tokenScore, charScore * 0.9);
}

function authorSimilarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (na === nb && na !== '') return 1;
  const aTok = comparisonTokens(a);
  const bTok = comparisonTokens(b);
  const dice = tokenDice(aTok, bTok);
  // Surname (last token) agreement is meaningful evidence on its own.
  const surnameMatch =
    aTok.length > 0 && bTok.length > 0 && aTok[aTok.length - 1] === bTok[bTok.length - 1];
  return surnameMatch ? Math.max(dice, 0.6) : dice;
}

/**
 * Deterministic quote sample: the longest quotes first (most
 * discriminating), ties broken by normalized text. Independent of the
 * order highlights appear in the parsed book.
 */
function sampleQuotes(book: ParsedBook): string[] {
  const quotes = book.highlights
    .map((h) => h.quote)
    .filter((q): q is string => Boolean(q && q.trim()));
  quotes.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  return quotes.slice(0, QUOTE_SAMPLE_SIZE);
}

function tierFor(confidence: number): CandidateTier {
  if (confidence >= 0.8) return 'high';
  if (confidence >= 0.5) return 'medium';
  if (confidence > 0) return 'low';
  return 'none';
}

/** Rank local documents as candidates for an imported book. */
export function rankBookCandidates(
  parsedBook: ParsedBook,
  docs: readonly CanonicalDocument[]
): BookCandidate[] {
  const sample = sampleQuotes(parsedBook);
  const identifiers = Object.values(parsedBook.identifiers ?? {})
    .map((v) => v.trim())
    .filter(Boolean);

  const candidates: BookCandidate[] = docs.map((doc) => {
    const reasons: string[] = [];

    const titleScore = titleSimilarity(parsedBook.title, doc.title);
    if (normalizeText(parsedBook.title) === normalizeText(doc.title) && parsedBook.title) {
      reasons.push('title_exact');
    } else if (titleScore >= 0.7) {
      reasons.push('title_similar');
    } else if (titleScore > 0) {
      reasons.push('title_partial');
    }

    const bothAuthors = Boolean(parsedBook.author && doc.author);
    const authorScore = bothAuthors
      ? authorSimilarity(parsedBook.author as string, doc.author as string)
      : 0;
    // Conservative hard rule: anything short of a near-exact author match
    // counts as a mismatch for tiering, including a shared surname with a
    // different given name. This can only demote a candidate, never
    // promote a wrong-author book to high confidence.
    const authorMismatch = bothAuthors && authorScore < 0.85;
    if (bothAuthors) {
      if (authorScore >= 0.9) reasons.push('author_exact');
      else if (authorMismatch) reasons.push('author_mismatch');
      else reasons.push('author_similar');
    }

    const identifierMatch = identifiers.some(
      (v) => v === doc.cts_hash || normalizeText(v) === normalizeText(doc.cts_hash)
    );
    const identifierScore = identifierMatch ? 1 : 0;
    if (identifierMatch) reasons.push('identifier_match');
    else if (identifiers.length > 0) reasons.push('identifier_unverified');

    const prepared = prepareDocumentForAlignment(doc);
    let quoteHitCount = 0;
    for (const quote of sample) {
      const alignment = alignQuoteToDocument(quote, prepared);
      const hit =
        alignment.status === 'placed' ||
        (alignment.status === 'needs_review' && alignment.alternatives.length > 0);
      if (hit) quoteHitCount++;
    }
    const quoteScore = sample.length > 0 ? quoteHitCount / sample.length : 0;
    if (sample.length > 0) {
      reasons.push(quoteHitCount > 0 ? `quote_hits_${quoteHitCount}_of_${sample.length}` : 'no_quote_evidence');
    }
    const hasAuthorMatch = bothAuthors && authorScore >= 0.85;
    const completeQuoteEvidence = sample.length > 0 && quoteScore === 1;
    // A republished/translated edition can carry a completely different
    // title while matching the author exactly and every sampled quote.
    // That combination is edition-defining evidence even without a hash.
    const retitledEditionMatch = hasAuthorMatch && completeQuoteEvidence;

    // Weighted combination over available components.
    const components: Array<{ weight: number; value: number }> = [
      { weight: 0.3, value: titleScore },
    ];
    if (bothAuthors) components.push({ weight: 0.25, value: authorScore });
    if (sample.length > 0) components.push({ weight: 0.45, value: quoteScore });
    let confidence =
      components.reduce((sum, c) => sum + c.weight * c.value, 0) /
      components.reduce((sum, c) => sum + c.weight, 0);

    // A cts_hash identifier match is decisive by design, even when the
    // title differs completely: hash equality cannot occur for a
    // different edition by accident, so this is documented/allowed.
    if (identifierMatch) confidence = Math.max(confidence, 0.95);
    if (authorMismatch) {
      // Hard rule: clear author mismatch can never be high confidence.
      confidence = Math.min(confidence, 0.49);
    }
    if (titleScore < 0.5 && !identifierMatch) {
      if (retitledEditionMatch) {
        confidence = Math.max(confidence, 0.85);
      } else {
        confidence = Math.min(confidence, 0.49);
      }
    }
    if (sample.length > 0 && quoteHitCount === 0 && !identifierMatch && titleScore < 0.9) {
      confidence = Math.min(confidence, 0.6);
    }
    // Single-evidence rule: an exact title on its own (e.g. a
    // progress-only import with no author on either side, no
    // identifier match, and no quote hits) can never be high
    // confidence. A second independent evidence type — a near-exact
    // author match, an identifier match, or at least one quote hit —
    // is required for the high tier.
    const hasSecondEvidence = hasAuthorMatch || identifierMatch || quoteHitCount > 0;
    if (!hasSecondEvidence) {
      confidence = Math.min(confidence, 0.6);
      if (titleScore > 0) reasons.push('title_only_evidence');
    }
    confidence = Math.max(0, Math.min(1, confidence));

    const tier = authorMismatch && confidence >= 0.8 ? 'medium' : tierFor(confidence);

    const candidate: BookCandidate = {
      docHash: doc.cts_hash,
      title: doc.title,
      confidence,
      tier,
      reasons,
      scores: { titleScore, authorScore, identifierScore, quoteScore },
      quoteHitCount,
      quoteSampleCount: sample.length,
      identifierMatch,
      authorMismatch,
    };
    if (doc.author) candidate.author = doc.author;
    return candidate;
  });

  candidates.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.scores.titleScore !== a.scores.titleScore) return b.scores.titleScore - a.scores.titleScore;
    if (b.scores.authorScore !== a.scores.authorScore) return b.scores.authorScore - a.scores.authorScore;
    if (b.quoteHitCount !== a.quoteHitCount) return b.quoteHitCount - a.quoteHitCount;
    return a.docHash < b.docHash ? -1 : a.docHash > b.docHash ? 1 : 0;
  });

  return candidates;
}