/**
 * Merge / restore planning for whole-library snapshots.
 *
 * Semantics (all pinned by property tests):
 * - Importing into an empty snapshot restores everything.
 * - Merge is additive only: it never removes existing data. Keys present
 *   only in `existing` are always preserved verbatim.
 * - Same-key conflicts are record-level **local-wins**: the existing
 *   record is kept whole and the incoming record is withheld, with a
 *   structured {@link MergeConflict} (including differing field names)
 *   for UI review. Nothing is field-merged.
 * - Blobs are keyed by content key (`cts_hash` / annotation id). Identical
 *   bytes dedupe; different bytes under the same key keep the local bytes
 *   and report a `blob_mismatch` with both SHA-256 digests and sizes.
 * - Shelves union by id. An incoming shelf whose *name* already belongs
 *   to a different local shelf id is withheld (`shelf_name_collision`)
 *   and incoming `bookShelfMap` links to it are remapped to the local
 *   shelf with that name, preserving the reader's intent.
 * - Bookmarks union by id, but the storage unique key
 *   `(cts_hash, block_index)` also collides: a different-id bookmark for
 *   the same block is withheld (`bookmark_block_collision`).
 * - Imported highlights union by id, and additionally dedupe by the
 *   companion-import dedupe key (`dedupeKey` from `readingImport`): an
 *   incoming record whose dedupe key matches a kept record under a
 *   different id is withheld (`dedupe_key_collision`).
 * - `bookShelfMap` links union per document (after shelf remapping).
 * - Re-importing the same archive is idempotent, and incoming array
 *   order never changes the result or the (sorted) report.
 *
 * `planLibraryMerge` produces the reviewable plan; `applyMergePlan`
 * re-applies a plan only when its `inputFingerprint` matches the exact
 * normalized inputs it was planned from (and the recorded conflicts
 * still match), otherwise it throws `stale_merge_plan` /
 * `invalid_merge_plan`. `mergeLibrarySnapshots` is plan + apply.
 * Inputs are validated and copied first, so malformed inputs throw a
 * typed error without mutating anything.
 */

import { dedupeKey } from '../readingImport/normalize';
import type { LocalHighlightRecord, SourceKind } from '../readingImport/types';
import { sha256Hex } from './hash';
import {
  canonicalStringify,
  cloneCanonical,
  emptyLibrarySnapshot,
  jsonDeepEqual,
  normalizeLibrarySnapshot,
} from './normalize';
import {
  LIBRARY_ARCHIVE_VERSION,
  LIBRARY_MERGE_PLAN_FORMAT,
  LibraryBackupError,
  type LibrarySnapshot,
  type MergeConflict,
  type MergeLibraryOptions,
  type MergeOutcome,
  type MergePlan,
  type MergeSection,
  type MergeSectionCounts,
} from './types';

const SECTIONS: MergeSection[] = [
  'documents',
  'documentBytes',
  'annotations',
  'audio',
  'shelves',
  'bookShelfMap',
  'bookmarks',
  'passageLinks',
  'readingRecords',
  'readingTelemetry',
  'readingDailyLog',
  'importedHighlights',
  'importSources',
];

function emptyCounts(): Record<MergeSection, MergeSectionCounts> {
  const out = {} as Record<MergeSection, MergeSectionCounts>;
  for (const section of SECTIONS) out[section] = { added: 0, unchanged: 0, conflicts: 0 };
  return out;
}

function emptyAddedKeys(): Record<MergeSection, string[]> {
  const out = {} as Record<MergeSection, string[]>;
  for (const section of SECTIONS) out[section] = [];
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function diffFields(a: object, b: object): string[] {
  const ar = a as Record<string, unknown>;
  const br = b as Record<string, unknown>;
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(ar), ...Object.keys(br)])) {
    if (!jsonDeepEqual(ar[key] ?? null, br[key] ?? null)) fields.push(key);
  }
  return fields.sort();
}

function recordsEqual(a: object, b: object): boolean {
  return jsonDeepEqual(a, b);
}

/** Hash material for a normalized snapshot (blobs by digest, no exported_at). */
function fingerprintMaterial(snapshot: LibrarySnapshot): Record<string, unknown> {
  const blobDigests = (blobs: Record<string, Uint8Array>): Record<string, string> => {
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(blobs).sort()) out[key] = sha256Hex(blobs[key]);
    return out;
  };
  return {
    version: snapshot.version,
    documents: snapshot.documents,
    annotations: snapshot.annotations,
    bookmarks: snapshot.bookmarks,
    shelves: snapshot.shelves,
    bookShelfMap: snapshot.bookShelfMap,
    passageLinks: snapshot.passageLinks,
    readingRecords: snapshot.readingRecords,
    readingTelemetry: snapshot.readingTelemetry,
    readingDailyLog: snapshot.readingDailyLog,
    importedHighlights: snapshot.importedHighlights,
    importSources: snapshot.importSources,
    documentBytes: blobDigests(snapshot.documentBytes),
    audio: blobDigests(snapshot.audio),
  };
}

function inputFingerprint(
  existing: LibrarySnapshot,
  incoming: LibrarySnapshot,
): string {
  return sha256Hex(
    canonicalStringify({
      existing: fingerprintMaterial(existing),
      incoming: fingerprintMaterial(incoming),
    }),
  );
}

// ---------------------------------------------------------------------------
// Core merge over normalized snapshots
// ---------------------------------------------------------------------------

interface MergeAccumulator {
  counts: Record<MergeSection, MergeSectionCounts>;
  addedKeys: Record<MergeSection, string[]>;
  conflicts: MergeConflict[];
}

function newAccumulator(): MergeAccumulator {
  return { counts: emptyCounts(), addedKeys: emptyAddedKeys(), conflicts: [] };
}

function noteAdded(acc: MergeAccumulator, section: MergeSection, key: string): void {
  acc.counts[section].added++;
  acc.addedKeys[section].push(key);
}

function noteUnchanged(acc: MergeAccumulator, section: MergeSection, key: string): void {
  void key;
  acc.counts[section].unchanged++;
}

function noteConflict(acc: MergeAccumulator, conflict: MergeConflict): void {
  acc.counts[conflict.section].conflicts++;
  acc.conflicts.push(conflict);
}

/**
 * Generic record union by stable key with local-wins conflicts.
 * `displayKey` renders report/added keys (defaults to the map key).
 */
function unionRecords<T extends object>(
  acc: MergeAccumulator,
  section: MergeSection,
  existingList: readonly T[],
  incomingList: readonly T[],
  keyOf: (record: T) => string,
  displayKey: (record: T) => string = keyOf,
): T[] {
  const existingByKey = new Map<string, T>();
  for (const record of existingList) existingByKey.set(keyOf(record), record);
  const incomingByKey = new Map<string, T>();
  for (const record of incomingList) incomingByKey.set(keyOf(record), record);

  const merged: T[] = [];
  const keys = [...new Set([...existingByKey.keys(), ...incomingByKey.keys()])].sort();
  for (const key of keys) {
    const existing = existingByKey.get(key);
    const incoming = incomingByKey.get(key);
    if (existing === undefined) {
      merged.push(cloneCanonical(incoming as T));
      noteAdded(acc, section, displayKey(incoming as T));
    } else if (incoming === undefined) {
      merged.push(cloneCanonical(existing));
    } else if (recordsEqual(existing, incoming)) {
      merged.push(cloneCanonical(existing));
      noteUnchanged(acc, section, key);
    } else {
      merged.push(cloneCanonical(existing));
      noteConflict(acc, {
        section,
        key: displayKey(existing),
        kind: 'value_mismatch',
        fields: diffFields(existing, incoming),
      });
    }
  }
  return merged;
}

function unionBlobs(
  acc: MergeAccumulator,
  section: 'documentBytes' | 'audio',
  existingBlobs: Record<string, Uint8Array>,
  incomingBlobs: Record<string, Uint8Array>,
): Record<string, Uint8Array> {
  const merged: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  const keys = [
    ...new Set([...Object.keys(existingBlobs), ...Object.keys(incomingBlobs)]),
  ].sort();
  for (const key of keys) {
    const existing = existingBlobs[key];
    const incoming = incomingBlobs[key];
    if (existing === undefined) {
      merged[key] = new Uint8Array(incoming as Uint8Array);
      noteAdded(acc, section, key);
    } else if (incoming === undefined) {
      merged[key] = new Uint8Array(existing);
    } else if (bytesEqual(existing, incoming)) {
      merged[key] = new Uint8Array(existing);
      noteUnchanged(acc, section, key);
    } else {
      merged[key] = new Uint8Array(existing);
      noteConflict(acc, {
        section,
        key,
        kind: 'blob_mismatch',
        existingSha256: sha256Hex(existing),
        incomingSha256: sha256Hex(incoming),
        existingSize: existing.byteLength,
        incomingSize: incoming.byteLength,
      });
    }
  }
  return merged;
}

function mergeCore(
  existing: LibrarySnapshot,
  incoming: LibrarySnapshot,
): { snapshot: LibrarySnapshot; plan: MergePlan } {
  const acc = newAccumulator();

  const documents = unionRecords(acc, 'documents', existing.documents, incoming.documents, (d) => d.cts_hash);
  const annotations = unionRecords(acc, 'annotations', existing.annotations, incoming.annotations, (a) => a.id);
  const passageLinks = unionRecords(acc, 'passageLinks', existing.passageLinks, incoming.passageLinks, (l) => l.id);
  const readingRecords = unionRecords(acc, 'readingRecords', existing.readingRecords, incoming.readingRecords, (r) => r.cts_hash);
  const readingDailyLog = unionRecords(acc, 'readingDailyLog', existing.readingDailyLog, incoming.readingDailyLog, (d) => d.day_key);
  const importSources = unionRecords(acc, 'importSources', existing.importSources, incoming.importSources, (s) => s.id);
  const readingTelemetry = unionRecords(
    acc,
    'readingTelemetry',
    existing.readingTelemetry,
    incoming.readingTelemetry,
    (t) => `${t.cts_hash}\u0000${t.block_index}`,
    (t) => `${t.cts_hash}:${t.block_index}`,
  );

  // Shelves: by id, with cross-id name-collision handling + link remapping.
  const shelfRemap = new Map<string, string>();
  const shelves = (() => {
    const existingById = new Map(existing.shelves.map((s) => [s.id, s]));
    const existingByName = new Map(existing.shelves.map((s) => [s.name, s]));
    const mergedById = new Map<string, (typeof existing.shelves)[number]>();
    for (const shelf of existing.shelves) mergedById.set(shelf.id, cloneCanonical(shelf));
    for (const inc of incoming.shelves) {
      const sameId = existingById.get(inc.id);
      if (sameId) {
        if (recordsEqual(sameId, inc)) {
          noteUnchanged(acc, 'shelves', inc.id);
        } else {
          noteConflict(acc, {
            section: 'shelves',
            key: inc.id,
            kind: 'value_mismatch',
            fields: diffFields(sameId, inc),
          });
        }
        continue;
      }
      const sameName = existingByName.get(inc.name);
      if (sameName) {
        shelfRemap.set(inc.id, sameName.id);
        noteConflict(acc, {
          section: 'shelves',
          key: inc.id,
          kind: 'shelf_name_collision',
          existingId: sameName.id,
          incomingId: inc.id,
        });
        continue;
      }
      mergedById.set(inc.id, cloneCanonical(inc));
      noteAdded(acc, 'shelves', inc.id);
    }
    return [...mergedById.values()];
  })();

  // Bookmarks: by id, plus the (cts_hash, block_index) unique key.
  const bookmarks = (() => {
    const existingById = new Map(existing.bookmarks.map((b) => [b.id, b]));
    const winnerByBlock = new Map<string, (typeof existing.bookmarks)[number]>();
    const mergedById = new Map<string, (typeof existing.bookmarks)[number]>();
    for (const bm of existing.bookmarks) {
      mergedById.set(bm.id, cloneCanonical(bm));
      winnerByBlock.set(`${bm.cts_hash}\u0000${bm.block_index}`, bm);
    }
    const sortedIncoming = [...incoming.bookmarks].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const inc of sortedIncoming) {
      const sameId = existingById.get(inc.id);
      if (sameId) {
        if (recordsEqual(sameId, inc)) noteUnchanged(acc, 'bookmarks', inc.id);
        else {
          noteConflict(acc, {
            section: 'bookmarks',
            key: inc.id,
            kind: 'value_mismatch',
            fields: diffFields(sameId, inc),
          });
        }
        continue;
      }
      const blockKey = `${inc.cts_hash}\u0000${inc.block_index}`;
      const winner = winnerByBlock.get(blockKey);
      if (winner) {
        noteConflict(acc, {
          section: 'bookmarks',
          key: inc.id,
          kind: 'bookmark_block_collision',
          existingId: winner.id,
          incomingId: inc.id,
        });
        continue;
      }
      mergedById.set(inc.id, cloneCanonical(inc));
      winnerByBlock.set(blockKey, inc);
      noteAdded(acc, 'bookmarks', inc.id);
    }
    return [...mergedById.values()];
  })();

  // Imported highlights: by id, plus the companion-import dedupe key.
  const importedHighlights = (() => {
    const dedupeKeyOf = (record: LocalHighlightRecord): string =>
      dedupeKey((record.sourceKind ?? 'unknown') as SourceKind, {
        kind: record.kind ?? 'highlight',
        quote: record.quote,
        note: record.note,
        location: record.location,
        locationStart: record.locationStart,
        locationEnd: record.locationEnd,
        externalKey: record.externalKey,
      });
    const existingById = new Map(existing.importedHighlights.map((h) => [h.id, h]));
    const winnerByDedupe = new Map<string, LocalHighlightRecord>();
    const mergedById = new Map<string, LocalHighlightRecord>();
    for (const h of existing.importedHighlights) {
      mergedById.set(h.id, cloneCanonical(h));
      const key = dedupeKeyOf(h);
      if (!winnerByDedupe.has(key)) winnerByDedupe.set(key, h);
    }
    const sortedIncoming = [...incoming.importedHighlights].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    for (const inc of sortedIncoming) {
      const sameId = existingById.get(inc.id);
      if (sameId) {
        if (recordsEqual(sameId, inc)) noteUnchanged(acc, 'importedHighlights', inc.id);
        else {
          noteConflict(acc, {
            section: 'importedHighlights',
            key: inc.id,
            kind: 'value_mismatch',
            fields: diffFields(sameId, inc),
          });
        }
        continue;
      }
      const key = dedupeKeyOf(inc);
      const winner = winnerByDedupe.get(key);
      if (winner) {
        noteConflict(acc, {
          section: 'importedHighlights',
          key: inc.id,
          kind: 'dedupe_key_collision',
          existingId: winner.id,
          incomingId: inc.id,
        });
        continue;
      }
      mergedById.set(inc.id, cloneCanonical(inc));
      winnerByDedupe.set(key, inc);
      noteAdded(acc, 'importedHighlights', inc.id);
    }
    return [...mergedById.values()];
  })();

  // bookShelfMap: union links per document, applying shelf remapping.
  const bookShelfMap: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  {
    const sets = new Map<string, Set<string>>();
    for (const [ctsHash, shelfIds] of Object.entries(existing.bookShelfMap)) {
      sets.set(ctsHash, new Set(shelfIds));
    }
    let addedLinks = 0;
    const affectedDocs = new Set<string>();
    for (const ctsHash of Object.keys(incoming.bookShelfMap).sort()) {
      const current = sets.get(ctsHash) ?? new Set<string>();
      sets.set(ctsHash, current);
      for (const shelfId of incoming.bookShelfMap[ctsHash]) {
        const mapped = shelfRemap.get(shelfId) ?? shelfId;
        if (!current.has(mapped)) {
          current.add(mapped);
          addedLinks++;
          affectedDocs.add(ctsHash);
        } else {
          acc.counts.bookShelfMap.unchanged++;
        }
      }
    }
    acc.counts.bookShelfMap.added = addedLinks;
    acc.addedKeys.bookShelfMap = [...affectedDocs].sort();
    for (const ctsHash of [...sets.keys()].sort()) {
      const ids = [...(sets.get(ctsHash) as Set<string>)].sort();
      if (ids.length > 0) bookShelfMap[ctsHash] = ids;
    }
  }

  const documentBytes = unionBlobs(acc, 'documentBytes', existing.documentBytes, incoming.documentBytes);
  const audio = unionBlobs(acc, 'audio', existing.audio, incoming.audio);

  acc.conflicts.sort((x, y) => {
    if (x.section !== y.section) return x.section < y.section ? -1 : 1;
    if (x.key !== y.key) return x.key < y.key ? -1 : 1;
    return x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0;
  });
  for (const section of SECTIONS) acc.addedKeys[section].sort();

  const mergedRaw: LibrarySnapshot = {
    version: LIBRARY_ARCHIVE_VERSION,
    documents,
    annotations,
    bookmarks,
    shelves,
    bookShelfMap,
    passageLinks,
    readingRecords,
    readingTelemetry,
    readingDailyLog,
    importedHighlights,
    importSources,
    documentBytes,
    audio,
  };
  const exportedAt = existing.exported_at ?? incoming.exported_at;
  if (exportedAt !== undefined) mergedRaw.exported_at = exportedAt;

  const plan: MergePlan = {
    format: LIBRARY_MERGE_PLAN_FORMAT,
    version: LIBRARY_ARCHIVE_VERSION,
    inputFingerprint: inputFingerprint(existing, incoming),
    counts: acc.counts,
    addedKeys: acc.addedKeys,
    conflicts: acc.conflicts,
  };
  // Re-normalize so the returned snapshot is always in canonical form.
  return { snapshot: normalizeLibrarySnapshot(mergedRaw), plan };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function checkOptions(options?: MergeLibraryOptions): void {
  if (options?.conflictPolicy !== undefined && options.conflictPolicy !== 'local-wins') {
    throw new LibraryBackupError(
      'invalid_option',
      `unsupported conflictPolicy ${JSON.stringify(options.conflictPolicy)}`,
      'conflictPolicy',
    );
  }
}

/**
 * Plan merging `incoming` into `existing` without applying it.
 * Throws {@link LibraryBackupError} on malformed inputs (nothing mutated).
 */
export function planLibraryMerge(
  existing: LibrarySnapshot,
  incoming: LibrarySnapshot,
  options?: MergeLibraryOptions,
): MergePlan {
  checkOptions(options);
  const e = normalizeLibrarySnapshot(existing);
  const i = normalizeLibrarySnapshot(incoming);
  return mergeCore(e, i).plan;
}

/**
 * Apply a previously planned merge. The plan must have been produced by
 * `planLibraryMerge` for exactly these (normalized) inputs: a mismatched
 * `inputFingerprint` throws `stale_merge_plan`, and tampered recorded
 * conflicts throw `invalid_merge_plan`. Deterministic: applying the same
 * plan to the same inputs always yields the same snapshot.
 */
export function applyMergePlan(
  existing: LibrarySnapshot,
  incoming: LibrarySnapshot,
  plan: MergePlan,
): LibrarySnapshot {
  if (
    plan === null ||
    typeof plan !== 'object' ||
    plan.format !== LIBRARY_MERGE_PLAN_FORMAT ||
    plan.version !== LIBRARY_ARCHIVE_VERSION ||
    typeof plan.inputFingerprint !== 'string' ||
    !Array.isArray(plan.conflicts)
  ) {
    throw new LibraryBackupError('invalid_merge_plan', 'malformed merge plan');
  }
  const e = normalizeLibrarySnapshot(existing);
  const i = normalizeLibrarySnapshot(incoming);
  if (inputFingerprint(e, i) !== plan.inputFingerprint) {
    throw new LibraryBackupError(
      'stale_merge_plan',
      'merge plan was not planned from these inputs',
    );
  }
  const { snapshot, plan: recomputed } = mergeCore(e, i);
  // The whole recorded plan — conflicts, counts and added keys — must
  // match a fresh plan for these inputs, not just the fingerprint.
  if (
    canonicalStringify(plan.conflicts) !== canonicalStringify(recomputed.conflicts) ||
    canonicalStringify(plan.counts) !== canonicalStringify(recomputed.counts) ||
    canonicalStringify(plan.addedKeys) !== canonicalStringify(recomputed.addedKeys)
  ) {
    throw new LibraryBackupError(
      'invalid_merge_plan',
      'merge plan does not match a fresh plan for these inputs',
    );
  }
  return snapshot;
}

/** Merge `incoming` into `existing` (local-wins), returning snapshot + report. */
export function mergeLibrarySnapshots(
  existing: LibrarySnapshot,
  incoming: LibrarySnapshot,
  options?: MergeLibraryOptions,
): MergeOutcome {
  checkOptions(options);
  const e = normalizeLibrarySnapshot(existing);
  const i = normalizeLibrarySnapshot(incoming);
  const { snapshot, plan } = mergeCore(e, i);
  return { snapshot, plan, conflicts: plan.conflicts, report: plan };
}

/** Restore `incoming` into an empty library: the merge-into-empty shortcut. */
export function restoreIntoEmpty(incoming: LibrarySnapshot): MergeOutcome {
  return mergeLibrarySnapshots(emptyLibrarySnapshot(), incoming);
}

/**
 * Structural equality of two snapshots after normalization, ignoring
 * `exported_at` metadata (pass `ignoreExportedAt: false` to compare it
 * too). Returns false when either side is malformed. Blob bytes are
 * compared by content.
 */
export function snapshotsEquivalent(
  a: unknown,
  b: unknown,
  options?: { ignoreExportedAt?: boolean },
): boolean {
  let na: LibrarySnapshot;
  let nb: LibrarySnapshot;
  try {
    na = normalizeLibrarySnapshot(a);
    nb = normalizeLibrarySnapshot(b);
  } catch {
    return false;
  }
  const strip = (s: LibrarySnapshot): Record<string, unknown> => {
    const material = fingerprintMaterial(s);
    if (!(options?.ignoreExportedAt ?? true)) material['exported_at'] = s.exported_at ?? null;
    return material;
  };
  return canonicalStringify(strip(na)) === canonicalStringify(strip(nb));
}