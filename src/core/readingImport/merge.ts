/**
 * Merge rules for imported highlights against locally-owned records.
 *
 * Guarantees (all pinned by property tests):
 * - Same-source duplicates collapse to one record; the survivor is chosen
 *   deterministically (most complete, then lexicographic) so the result
 *   does not depend on incoming order.
 * - Cross-source duplicates (same quote already owned by another source,
 *   or a local record) are *proposed*, never silently merged: by default
 *   the incoming item is withheld from `records` and reported in
 *   `proposedCrossSourceDuplicates`. With `onCrossSourceDuplicate: 'add'`
 *   it is added as a separate record instead.
 * - Merging is idempotent: merging the same incoming list twice yields
 *   the same records as merging once. New record ids are deterministic
 *   functions of the dedupe key, and updates are only reported when a
 *   field actually changes.
 * - Locally overridden fields (`overriddenFields`) are never overwritten
 *   by imported values.
 * - Source removal never deletes: with `completeSnapshot`, same-source
 *   records missing from the snapshot are flagged `sourceRemoved` and
 *   retained. {@link applySourceRemoval} provides the same guarantee as
 *   a standalone operation.
 */

import { dedupeKey, highlightFingerprint, quoteFingerprint } from './normalize';
import type {
  CrossSourceDuplicateProposal,
  LocalHighlightRecord,
  MergeOptions,
  MergeResult,
  ParsedHighlight,
  SourceKind,
} from './types';

const FIELDS = [
  'quote',
  'note',
  'kind',
  'location',
  'chapter',
  'color',
  'createdAt',
  'updatedAt',
] as const;

type MergeableField = (typeof FIELDS)[number];

function fieldValue(
  source: ParsedHighlight | LocalHighlightRecord,
  field: MergeableField
): string | undefined {
  const v = (source as unknown as Record<string, unknown>)[field];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function completeness(h: ParsedHighlight): number {
  let score = 0;
  if (h.quote) score += 3;
  if (h.note) score += 2;
  if (h.location) score += 1;
  if (h.chapter) score += 1;
  if (h.color) score += 1;
  if (h.createdAt) score += 1;
  if (h.externalKey) score += 1;
  if (h.quote) score += Math.min(10, Math.floor(h.quote.length / 40));
  return score;
}

function canonicalOf(h: ParsedHighlight): string {
  return JSON.stringify({
    kind: h.kind,
    quote: h.quote ?? '',
    note: h.note ?? '',
    location: h.location ?? '',
    chapter: h.chapter ?? '',
    color: h.color ?? '',
    createdAt: h.createdAt ?? '',
    externalKey: h.externalKey ?? '',
  });
}

/**
 * Collapse same-source duplicates within one incoming list.
 * Returns the survivors sorted by dedupe key (order-independent) and the
 * number of items collapsed away.
 */
export function collapseSameSourceDuplicates(
  incoming: readonly ParsedHighlight[],
  sourceKind: SourceKind
): { survivors: ParsedHighlight[]; collapsedCount: number } {
  const byKey = new Map<string, ParsedHighlight>();
  for (const h of incoming) {
    const key = dedupeKey(sourceKind, h);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, h);
      continue;
    }
    const aScore = completeness(h);
    const bScore = completeness(existing);
    if (aScore > bScore || (aScore === bScore && canonicalOf(h) < canonicalOf(existing))) {
      byKey.set(key, h);
    }
  }
  const survivors = [...byKey.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, h]) => h);
  return { survivors, collapsedCount: incoming.length - survivors.length };
}

function recordFingerprint(record: LocalHighlightRecord): string {
  if (record.fingerprint) return record.fingerprint;
  return highlightFingerprint(record);
}

function recordQuoteFingerprint(record: LocalHighlightRecord): string {
  if (record.quoteFingerprint) return record.quoteFingerprint;
  return quoteFingerprint(record.quote);
}

function deterministicId(sourceKind: SourceKind, key: string): string {
  return `imported:${sourceKind}:${key}`;
}

function toRecord(sourceKind: SourceKind, h: ParsedHighlight, key: string): LocalHighlightRecord {
  const record: LocalHighlightRecord = {
    id: deterministicId(sourceKind, key),
    sourceKind,
    kind: h.kind,
    fingerprint: highlightFingerprint(h),
    quoteFingerprint: quoteFingerprint(h.quote),
  };
  if (h.externalKey) record.externalKey = h.externalKey;
  if (h.quote) record.quote = h.quote;
  if (h.note) record.note = h.note;
  if (h.location) record.location = h.location;
  if (h.locationStart !== undefined) record.locationStart = h.locationStart;
  if (h.locationEnd !== undefined) record.locationEnd = h.locationEnd;
  if (h.chapter) record.chapter = h.chapter;
  if (h.color) record.color = h.color;
  if (h.createdAt) record.createdAt = h.createdAt;
  if (h.updatedAt) record.updatedAt = h.updatedAt;
  return record;
}

function matchesSameSource(
  record: LocalHighlightRecord,
  sourceKind: SourceKind,
  h: ParsedHighlight,
  key: string
): boolean {
  if (record.sourceKind !== sourceKind) return false;
  if (record.id === deterministicId(sourceKind, key)) return true;
  if (h.externalKey && record.externalKey && record.externalKey === h.externalKey) return true;
  return recordFingerprint(record) === highlightFingerprint(h);
}

/**
 * Apply `incoming` onto a copy of `record`. Returns the (possibly new)
 * record and whether anything changed. Overridden fields are preserved;
 * `sourceRemoved` is cleared because the item is present again.
 */
function applyUpdate(
  record: LocalHighlightRecord,
  h: ParsedHighlight
): { record: LocalHighlightRecord; changed: boolean } {
  const overridden = new Set(record.overriddenFields ?? []);
  const next: LocalHighlightRecord = { ...record };
  let changed = false;
  for (const field of FIELDS) {
    if (overridden.has(field)) continue;
    const incomingValue = fieldValue(h, field);
    if (incomingValue === undefined) continue;
    if (next[field] !== incomingValue) {
      (next as unknown as Record<string, unknown>)[field] = incomingValue;
      changed = true;
    }
  }
  if (h.externalKey && !next.externalKey) {
    next.externalKey = h.externalKey;
    changed = true;
  }
  // Numeric location companions follow the `location` override: when a
  // user has overridden the location, imported location numbers must
  // not overwrite the local ones either (nor may they be overwritten
  // when the numeric field itself is listed as overridden).
  const locationOverridden = overridden.has('location');
  if (
    h.locationStart !== undefined &&
    next.locationStart !== h.locationStart &&
    !locationOverridden &&
    !overridden.has('locationStart')
  ) {
    next.locationStart = h.locationStart;
    changed = true;
  }
  if (
    h.locationEnd !== undefined &&
    next.locationEnd !== h.locationEnd &&
    !locationOverridden &&
    !overridden.has('locationEnd')
  ) {
    next.locationEnd = h.locationEnd;
    changed = true;
  }
  // Keep fingerprints in sync unless the underlying fields are overridden.
  const fp = highlightFingerprint(next);
  if (next.fingerprint !== fp) {
    next.fingerprint = fp;
    // Fingerprint bookkeeping alone does not count as a user-visible update
    // unless a real field changed, but keep the stored value honest.
    if (changed) {
      // already changed
    }
  }
  const qfp = quoteFingerprint(next.quote);
  if (next.quoteFingerprint !== qfp) next.quoteFingerprint = qfp;
  if (next.sourceRemoved) {
    next.sourceRemoved = false;
    changed = true;
  }
  return { record: next, changed };
}

/**
 * Merge imported highlights into locally-owned records.
 * See the module doc for the guarantees. Inputs are never mutated.
 */
export function mergeImportedHighlights(
  existing: readonly LocalHighlightRecord[],
  incoming: readonly ParsedHighlight[],
  optionsInput: MergeOptions | SourceKind = 'unknown'
): MergeResult {
  const options: MergeOptions =
    typeof optionsInput === 'string' ? { sourceKind: optionsInput } : optionsInput;
  const sourceKind = options.sourceKind ?? 'unknown';
  const onCross = options.onCrossSourceDuplicate ?? 'propose';

  const { survivors, collapsedCount } = collapseSameSourceDuplicates(incoming, sourceKind);

  // Work on copies so inputs are never mutated and repeated merges are stable.
  const records: LocalHighlightRecord[] = existing.map((r) => ({ ...r }));
  const added: LocalHighlightRecord[] = [];
  const updated: LocalHighlightRecord[] = [];
  const unchangedIds: string[] = [];
  const proposals: CrossSourceDuplicateProposal[] = [];
  const matchedExistingIds = new Set<string>();

  for (const h of survivors) {
    const key = dedupeKey(sourceKind, h);

    // 1. Same-source match: update in place (respecting overrides).
    const sameIdx = records.findIndex((r) => matchesSameSource(r, sourceKind, h, key));
    if (sameIdx >= 0) {
      const { record, changed } = applyUpdate(records[sameIdx], h);
      records[sameIdx] = record;
      matchedExistingIds.add(record.id);
      if (changed) updated.push(record);
      else unchangedIds.push(record.id);
      continue;
    }

    // 2. Cross-source candidate: same quote (or same note for note-only
    //    items) already owned by another source / locally.
    const qfp = quoteFingerprint(h.quote);
    const useQuote = Boolean(h.quote && h.quote.trim());
    const crossIdx = records.findIndex((r) => {
      if (r.sourceKind === sourceKind) return false;
      if (useQuote) return recordQuoteFingerprint(r) === qfp && Boolean(r.quote && r.quote.trim());
      // Note-only / bookmark items: match on the full fingerprint.
      return recordFingerprint(r) === highlightFingerprint(h);
    });
    if (crossIdx >= 0 && onCross === 'propose') {
      const existingRecord = records[crossIdx];
      proposals.push({
        existingId: existingRecord.id,
        ...(existingRecord.sourceKind ? { existingSourceKind: existingRecord.sourceKind } : {}),
        incomingKey: key,
        quoteFingerprint: qfp,
        incoming: h,
        reason: useQuote ? 'same_quote' : 'same_note',
        confidence: useQuote ? 0.9 : 0.8,
      });
      continue;
    }

    // 3. New item.
    const record = toRecord(sourceKind, h, key);
    added.push(record);
    matchedExistingIds.add(record.id);
  }

  // Added records sorted by id gives order-independence of the result array.
  added.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Source-removal marking (retention only, never deletion).
  const missingFromSource: LocalHighlightRecord[] = [];
  if (options.completeSnapshot) {
    const survivorKeys = new Set(survivors.map((h) => dedupeKey(sourceKind, h)));
    for (let idx = 0; idx < records.length; idx++) {
      const r = records[idx];
      if (r.sourceKind !== sourceKind) continue;
      if (matchedExistingIds.has(r.id)) continue;
      const rKey = r.externalKey
        ? `${sourceKind}:${r.externalKey}`
        : `${sourceKind}:fp:${recordFingerprint(r)}`;
      if (survivorKeys.has(rKey)) continue;
      if (!r.sourceRemoved) {
        records[idx] = { ...r, sourceRemoved: true };
      }
      missingFromSource.push(records[idx]);
    }
  }

  proposals.sort((a, b) => {
    if (a.incomingKey !== b.incomingKey) return a.incomingKey < b.incomingKey ? -1 : 1;
    return a.existingId < b.existingId ? -1 : a.existingId > b.existingId ? 1 : 0;
  });
  unchangedIds.sort();

  return {
    records: [...records, ...added],
    added,
    updated,
    unchangedIds,
    proposedCrossSourceDuplicates: proposals,
    missingFromSource,
    duplicatesCollapsed: collapsedCount,
  };
}

/**
 * Flag every record originating from `sourceKind` as removed from its
 * source. Records are retained unchanged apart from the flag; this is
 * the "source removal never deletes the local item" guarantee as a
 * standalone operation. Returns new record objects.
 */
export function applySourceRemoval(
  existing: readonly LocalHighlightRecord[],
  sourceKind: SourceKind
): LocalHighlightRecord[] {
  return existing.map((r) =>
    r.sourceKind === sourceKind ? { ...r, sourceRemoved: true } : { ...r }
  );
}