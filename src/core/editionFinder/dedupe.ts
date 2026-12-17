/**
 * Deterministic, conservative candidate deduplication.
 *
 * Two candidates are duplicates when they share any comparable identifier
 * key (including ISBN-10/13/ASIN cross-forms) OR share a provider key
 * (`source`/`provider` + `id`). Grouping is the transitive closure of those
 * relations.
 *
 * Merging is order-independent and idempotent: members are first put in a
 * canonical order (stable serialization), the richest member becomes the
 * base, and every field is then filled from the canonical order. Re-running
 * dedupe on its own output returns an equal list.
 *
 * License merging is conservative and can NEVER upgrade a candidate:
 * - the merged license is kept only when every member carries a license
 *   with the same normalized kind; `downloadAllowed` is the AND of members;
 * - EVIDENCE IS NEVER BORROWED ACROSS MEMBERS. The merged license keeps an
 *   `evidenceUrl` only when EVERY member carries the same normalized valid
 *   (https) evidence URL. For `author-direct`, where evidence is
 *   constitutive of the permission, any member lacking that exact valid
 *   evidence (missing, different, or unsafe) poisons the merged license:
 *   `downloadAllowed` becomes false and no evidence is kept, so one
 *   member's evidence can never authorize another member's download or
 *   provider URL. For other kinds, non-unanimous evidence is simply
 *   dropped (it is informational there, never borrowed);
 * - the merged candidate is `downloadable` only when EVERY member
 *   independently passes the full license gate for its OWN urls
 *   (`canOfferOneClickDownload(member)`) AND the merged license is
 *   allowlisted and allows downloading. One unlicensed,
 *   differently-licensed, or gate-failing member therefore poisons the
 *   group out of one-click download (external link only).
 *
 * Unsafe provider/download/cover/evidence URLs are dropped during merge
 * (only values passing `sanitizeProviderUrl` survive). Inputs are never
 * mutated.
 */
import { normalizeText } from '../textNormalize';
import {
  compareCodePoints,
  identifierComparableKeys,
  normalizeEditionIdentifiers,
  stableStringifyEditionValue,
} from './identifiers';
import { canOfferOneClickDownload, sanitizeProviderUrl } from './license';
import { isDownloadableLicenseKind } from './types';
import type { EditionCandidate, EditionLicense } from './types';

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function providerName(candidate: EditionCandidate): string {
  return trimmed(candidate.source) || trimmed(candidate.provider);
}

function providerKey(candidate: EditionCandidate): string | null {
  const source = providerName(candidate);
  const id = trimmed(candidate.id);
  if (!source || !id) return null;
  return 'provider:' + source.toLowerCase() + ':' + id;
}

function contentKey(candidate: EditionCandidate): string {
  const title = normalizeText(typeof candidate.title === 'string' ? candidate.title : '');
  return (
    'content:' +
    providerName(candidate).toLowerCase() +
    ':' +
    title
  );
}

function groupKeys(candidate: EditionCandidate): string[] {
  const keys = identifierComparableKeys(candidate.identifiers).map(
    (k) => 'id:' + k
  );
  const pk = providerKey(candidate);
  if (pk) keys.push(pk);
  if (keys.length === 0) keys.push(contentKey(candidate));
  return keys;
}

function richness(candidate: EditionCandidate): number {
  let score = 0;
  if (trimmed(candidate.title)) score += 1;
  if (trimmed(candidate.id)) score += 1;
  score += normalizeEditionIdentifiers(candidate.identifiers, 1000).length * 2;
  const authors = [
    ...(Array.isArray(candidate.authors) ? candidate.authors : []),
    candidate.author ?? '',
  ].filter((a) => trimmed(a));
  score += authors.length;
  if (trimmed(candidate.description)) score += 3;
  if (sanitizeProviderUrl(candidate.coverUrl)) score += 2;
  if (sanitizeProviderUrl(candidate.providerUrl)) score += 2;
  if (sanitizeProviderUrl(candidate.downloadUrl)) score += 2;
  if (candidate.license && typeof candidate.license === 'object') {
    score += 2;
    if (sanitizeProviderUrl(candidate.license.evidenceUrl)) score += 1;
  }
  if (trimmed(candidate.language)) score += 1;
  if (trimmed(candidate.format)) score += 1;
  return score;
}

function firstNonEmpty(
  ordered: readonly EditionCandidate[],
  pick: (c: EditionCandidate) => string | undefined
): string {
  for (const c of ordered) {
    const v = pick(c);
    if (v) return v;
  }
  return '';
}

function mergedAuthors(
  ordered: readonly EditionCandidate[]
): { authors: string[]; author?: string } {
  let best: string[] = [];
  for (const c of ordered) {
    const list: string[] = [];
    const seen = new Set<string>();
    const push = (value: unknown): void => {
      const t = trimmed(value);
      if (!t || seen.has(t)) return;
      seen.add(t);
      list.push(t);
    };
    if (Array.isArray(c.authors)) for (const a of c.authors) push(a);
    push(c.author);
    if (list.length > best.length) best = list;
  }
  return best.length > 0
    ? { authors: best, author: best[0] }
    : { authors: [] };
}

function mergedLicense(
  ordered: readonly EditionCandidate[]
): EditionLicense | null {
  const licenses = ordered.map((c) =>
    c.license && typeof c.license === 'object' ? c.license : null
  );
  if (licenses.some((l) => l === null)) return null;
  const kinds = licenses.map((l) =>
    typeof l?.kind === 'string' ? l.kind.trim().toLowerCase() : ''
  );
  if (kinds.some((k) => !k) || !kinds.every((k) => k === kinds[0])) {
    return null;
  }
  const kind = kinds[0] as string;
  // Evidence is kept only when unanimous: every member must carry the
  // same normalized valid evidence URL. Borrowing one member's evidence
  // to authorize another member's download/provider URL (which may come
  // from the richest member) is exactly the upgrade this prevents.
  const evidences = licenses.map((l) => sanitizeProviderUrl(l?.evidenceUrl));
  const unanimousEvidence =
    evidences.length > 0 &&
    evidences.every((e) => e !== null && e === evidences[0]);
  const evidenceUrl = unanimousEvidence
    ? (evidences[0] as string)
    : undefined;
  if (kind === 'author-direct' && !unanimousEvidence) {
    // For author-direct the evidence IS the permission. Missing,
    // differing, or unsafe evidence on any member fails the merged
    // license outright rather than dropping to a bare allowlisted kind.
    return { kind, downloadAllowed: false };
  }
  return {
    kind,
    downloadAllowed: licenses.every((l) => l?.downloadAllowed === true),
    ...(evidenceUrl ? { evidenceUrl } : {}),
  };
}

function longestDescription(ordered: readonly EditionCandidate[]): string {
  let best = '';
  for (const c of ordered) {
    const d = typeof c.description === 'string' ? c.description : '';
    if (d.length > best.length) best = d;
  }
  return best;
}

function mergeGroup(members: readonly EditionCandidate[]): EditionCandidate {
  const ordered = [...members].sort((a, b) =>
    compareCodePoints(
      stableStringifyEditionValue(a),
      stableStringifyEditionValue(b)
    )
  );
  const byRichness = [...ordered].sort((a, b) => {
    const diff = richness(b) - richness(a);
    if (diff !== 0) return diff;
    return compareCodePoints(
      stableStringifyEditionValue(a),
      stableStringifyEditionValue(b)
    );
  });
  const base = byRichness[0] as EditionCandidate;

  const license = mergedLicense(ordered);
  // Every contributing member must satisfy the full gate for its OWN
  // download/provider/evidence URLs; merging then cannot upgrade anyone.
  const everyMemberPassesGate = ordered.every((c) =>
    canOfferOneClickDownload(c)
  );
  const downloadable = Boolean(
    everyMemberPassesGate &&
      license &&
      license.downloadAllowed === true &&
      isDownloadableLicenseKind(license.kind) &&
      (license.kind.trim().toLowerCase() !== 'author-direct' ||
        license.evidenceUrl)
  );

  const { authors, author } = mergedAuthors(ordered);
  const identifiers = normalizeEditionIdentifiers(
    ordered.flatMap((c) => [...(c.identifiers ?? [])]),
    1000
  );

  let matchConfidence: number | undefined;
  for (const c of ordered) {
    if (typeof c.matchConfidence === 'number' && Number.isFinite(c.matchConfidence)) {
      matchConfidence =
        matchConfidence === undefined
          ? c.matchConfidence
          : Math.max(matchConfidence, c.matchConfidence);
    }
  }

  const providerUrl =
    sanitizeProviderUrl(base.providerUrl) ??
    sanitizeProviderUrl(firstNonEmpty(ordered, (c) => c.providerUrl));
  const downloadUrl =
    sanitizeProviderUrl(base.downloadUrl) ??
    sanitizeProviderUrl(firstNonEmpty(ordered, (c) => c.downloadUrl));
  const coverUrl =
    sanitizeProviderUrl(base.coverUrl) ??
    sanitizeProviderUrl(firstNonEmpty(ordered, (c) => c.coverUrl));

  const source =
    providerName(base) || firstNonEmpty(ordered, providerName);
  const description = longestDescription(ordered);

  const merged: EditionCandidate = {
    id: trimmed(base.id) || firstNonEmpty(ordered, (c) => c.id),
    title: trimmed(base.title) || firstNonEmpty(ordered, (c) => c.title),
    authors,
    identifiers,
    source,
    provider: source || undefined,
    format: trimmed(base.format) || firstNonEmpty(ordered, (c) => c.format),
    downloadable,
    license,
  };
  if (author) merged.author = author;
  const language =
    trimmed(base.language) || firstNonEmpty(ordered, (c) => c.language);
  if (language) merged.language = language;
  if (providerUrl) merged.providerUrl = providerUrl;
  if (downloadUrl) merged.downloadUrl = downloadUrl;
  if (coverUrl) merged.coverUrl = coverUrl;
  if (description) merged.description = description;
  if (matchConfidence !== undefined) merged.matchConfidence = matchConfidence;
  return merged;
}

/**
 * Dedupe candidates by identifier/provider identity, conservatively.
 * Order-independent, idempotent, and non-mutating.
 */
export function dedupeCandidates(
  candidates: readonly EditionCandidate[]
): EditionCandidate[] {
  if (!Array.isArray(candidates)) return [];
  const usable = candidates.filter(
    (c) => c && typeof c === 'object'
  ) as EditionCandidate[];
  if (usable.length === 0) return [];

  // Union-find over shared group keys.
  const parent = usable.map((_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root] as number;
    let cur = x;
    while (parent[cur] !== root) {
      const next = parent[cur] as number;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  const firstIndexByKey = new Map<string, number>();
  usable.forEach((candidate, i) => {
    for (const key of groupKeys(candidate)) {
      const prev = firstIndexByKey.get(key);
      if (prev === undefined) firstIndexByKey.set(key, i);
      else union(prev, i);
    }
  });

  const groups = new Map<number, EditionCandidate[]>();
  usable.forEach((candidate, i) => {
    const root = find(i);
    const list = groups.get(root);
    if (list) list.push(candidate);
    else groups.set(root, [candidate]);
  });

  const merged = [...groups.values()].map(mergeGroup);
  merged.sort(
    (a, b) =>
      compareCodePoints(a.id, b.id) ||
      compareCodePoints(
        stableStringifyEditionValue(a),
        stableStringifyEditionValue(b)
      )
  );
  return merged;
}