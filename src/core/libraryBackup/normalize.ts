/**
 * Snapshot normalization and validation — the allowlist boundary.
 *
 * `normalizeLibrarySnapshot` accepts an untrusted `unknown` value (for
 * example an object assembled by the storage layer, possibly carrying
 * extra runtime properties such as tokens, endpoints or device state)
 * and returns a brand-new canonical {@link LibrarySnapshot} built
 * field-by-field from the allowlist in `types.ts`. Unknown keys at every
 * nesting level are ignored; missing/null sections and optional fields
 * become absent; every array is sorted by its stable key and deduplicated
 * by primary key (lexicographically smallest canonical record wins, so
 * the result never depends on input order). Inputs are never mutated and
 * blob bytes are copied.
 *
 * Malformed shapes (wrong types, non-finite numbers, duplicate shelf
 * names, unsupported snapshot `version`) throw {@link LibraryBackupError}
 * with code `invalid_snapshot` (or `unsupported_version`).
 */

import { HIGHLIGHT_COLORS, type HighlightColor } from '../types';
import type { LocalHighlightRecord, SourceKind } from '../readingImport/types';
import {
  LIBRARY_ARCHIVE_VERSION,
  LibraryBackupError,
  type LibrarySnapshot,
  type NormalizeLibrarySnapshotOptions,
  type SnapshotAnchor,
  type SnapshotAnnotation,
  type SnapshotBookmark,
  type SnapshotDailyLogEntry,
  type SnapshotDocument,
  type SnapshotImportSource,
  type SnapshotPassageLink,
  type SnapshotReadingRecord,
  type SnapshotShelf,
  type SnapshotTelemetryEntry,
  type ValidateSnapshotResult,
} from './types';

type Rec = Record<string, unknown>;

function fail(path: string, message: string): never {
  throw new LibraryBackupError('invalid_snapshot', message, path);
}

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): Rec {
  if (!isRecord(value)) fail(path, `${path} must be an object`);
  return value as Rec;
}

function normNumber(value: number): number {
  return value === 0 ? 0 : value;
}

function reqString(rec: Rec, key: string, path: string, nonEmpty = false): string {
  const v = rec[key];
  if (typeof v !== 'string') fail(`${path}.${key}`, `${path}.${key} must be a string`);
  if (nonEmpty && (v as string).length === 0) {
    fail(`${path}.${key}`, `${path}.${key} must not be empty`);
  }
  return v as string;
}

function optString(rec: Rec, key: string, path: string): string | undefined {
  const v = rec[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') fail(`${path}.${key}`, `${path}.${key} must be a string`);
  return v as string;
}

function checkFinite(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    fail(path, `${path} must be a finite number`);
  }
  return normNumber(v as number);
}

function reqNumber(rec: Rec, key: string, path: string): number {
  return checkFinite(rec[key], `${path}.${key}`);
}

function optNumber(rec: Rec, key: string, path: string): number | undefined {
  const v = rec[key];
  if (v === undefined || v === null) return undefined;
  return checkFinite(v, `${path}.${key}`);
}

function reqInt(rec: Rec, key: string, path: string, min?: number): number {
  const v = reqNumber(rec, key, path);
  if (!Number.isInteger(v)) fail(`${path}.${key}`, `${path}.${key} must be an integer`);
  if (min !== undefined && v < min) fail(`${path}.${key}`, `${path}.${key} must be >= ${min}`);
  return v;
}

function optInt(rec: Rec, key: string, path: string, min?: number): number | undefined {
  const v = optNumber(rec, key, path);
  if (v === undefined) return undefined;
  if (!Number.isInteger(v)) fail(`${path}.${key}`, `${path}.${key} must be an integer`);
  if (min !== undefined && v < min) fail(`${path}.${key}`, `${path}.${key} must be >= ${min}`);
  return v;
}

function optBool(rec: Rec, key: string, path: string): boolean | undefined {
  const v = rec[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') fail(`${path}.${key}`, `${path}.${key} must be a boolean`);
  return v;
}

function reqEnum<T extends string>(
  rec: Rec,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const v = rec[key];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    fail(`${path}.${key}`, `${path}.${key} must be one of: ${allowed.join(', ')}`);
  }
  return v as T;
}

function optEnum<T extends string>(
  rec: Rec,
  key: string,
  path: string,
  allowed: readonly T[],
): T | undefined {
  const v = rec[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    fail(`${path}.${key}`, `${path}.${key} must be one of: ${allowed.join(', ')}`);
  }
  return v as T;
}

function setOpt<T>(obj: object, key: string, value: T | undefined): void {
  if (value !== undefined) (obj as Record<string, unknown>)[key] = value;
}

/** Deterministic JSON: sorted object keys, `undefined` omitted, `-0` as `0`. */
export function canonicalStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalStringify: non-finite number');
    return JSON.stringify(normNumber(value));
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item === undefined ? null : item)).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`)
      .join(',')}}`;
  }
  throw new Error(`canonicalStringify: unsupported value of type ${typeof value}`);
}

/** Deep clone of a canonical (JSON-only) value. */
export function cloneCanonical<T>(value: T): T {
  return JSON.parse(canonicalStringify(value)) as T;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Structural equality for canonical JSON values (no string allocation). */
export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => jsonDeepEqual(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
    const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => jsonDeepEqual(a[k], b[k]));
  }
  return false;
}

/** Millisecond stamp for ISO date strings, or 0 when unparseable/absent. */
function isoStamp(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Deduplicate records by `keyOf`. With policy 'recency' the record with
 * the latest `stampOf` wins (ties: lexicographically smallest canonical
 * record), so a newer edit/progress state is never regressed by an older
 * duplicate. With policy 'reject' any duplicate key is a typed
 * `duplicate_record` error (archive decoding). Canonical strings are
 * only computed for keys that actually collide.
 */
function dedupeBy<T extends object>(
  records: T[],
  keyOf: (record: T) => string,
  stampOf: (record: T) => number,
  section: string,
  policy: NonNullable<NormalizeLibrarySnapshotOptions['duplicatePolicy']>,
): T[] {
  const groups = new Map<string, T[]>();
  for (const record of records) {
    const key = keyOf(record);
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  const out: T[] = [];
  for (const [key, group] of groups) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    if (policy === 'reject') {
      throw new LibraryBackupError(
        'duplicate_record',
        `duplicate record key ${JSON.stringify(key)} in ${section}`,
        section,
      );
    }
    let best = group[0];
    let bestStamp = stampOf(best);
    let bestCanonical = canonicalStringify(best);
    for (let i = 1; i < group.length; i++) {
      const stamp = stampOf(group[i]);
      const canonical = canonicalStringify(group[i]);
      if (stamp > bestStamp || (stamp === bestStamp && canonical < bestCanonical)) {
        best = group[i];
        bestStamp = stamp;
        bestCanonical = canonical;
      }
    }
    out.push(best);
  }
  return out;
}

function sectionArray(root: Rec, key: string): unknown[] {
  const v = root[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) fail(key, `${key} must be an array`);
  return v as unknown[];
}

function numberArray(value: unknown, path: string): number[] {
  if (!Array.isArray(value)) fail(path, `${path} must be an array`);
  return (value as unknown[]).map((item, i) => checkFinite(item, `${path}[${i}]`));
}

function dedupeSortedStrings(values: string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function stringArrayField(
  value: unknown,
  path: string,
  nonEmptyItems = false,
): string[] {
  if (!Array.isArray(value)) fail(path, `${path} must be an array`);
  const out: string[] = [];
  (value as unknown[]).forEach((item, i) => {
    if (typeof item !== 'string') fail(`${path}[${i}]`, `${path}[${i}] must be a string`);
    if (nonEmptyItems && (item as string).length === 0) {
      fail(`${path}[${i}]`, `${path}[${i}] must not be empty`);
    }
    out.push(item as string);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Per-section allowlist pickers
// ---------------------------------------------------------------------------

const DOCUMENT_FORMATS = ['epub', 'pdf', 'docx', 'md', 'txt'] as const;
const ANNOTATION_TYPES = ['highlight', 'comment', 'voice', 'scribble'] as const;
const SOURCE_KINDS: readonly string[] = [
  'kindle-notebook-html',
  'kindle-clippings',
  'readwise-csv',
  'unknown',
  'local',
];
const HIGHLIGHT_KINDS = ['highlight', 'note', 'bookmark'] as const;

function pickDocument(raw: unknown, path: string): SnapshotDocument {
  const r = asRecord(raw, path);
  const doc: SnapshotDocument = {
    cts_hash: reqString(r, 'cts_hash', path, true),
    title: reqString(r, 'title', path),
    total_blocks: reqInt(r, 'total_blocks', path, 0),
    shingle_signature: numberArray(r['shingle_signature'], `${path}.shingle_signature`),
    created_at: reqNumber(r, 'created_at', path),
  };
  setOpt(doc, 'opfs_cts_path', optString(r, 'opfs_cts_path', path));
  setOpt(doc, 'source_opfs_path', optString(r, 'source_opfs_path', path));
  setOpt(doc, 'format', optEnum(r, 'format', path, DOCUMENT_FORMATS));
  setOpt(doc, 'author', optString(r, 'author', path));
  setOpt(doc, 'language', optString(r, 'language', path));
  setOpt(doc, 'cover_asset_id', optString(r, 'cover_asset_id', path));
  setOpt(doc, 'sample_id', optString(r, 'sample_id', path));
  return doc;
}

function pickReadingRecord(raw: unknown, path: string): SnapshotReadingRecord {
  const r = asRecord(raw, path);
  const rec: SnapshotReadingRecord = { cts_hash: reqString(r, 'cts_hash', path, true) };
  setOpt(rec, 'high_water_block', optInt(r, 'high_water_block', path, 0));
  setOpt(rec, 'high_water_offset', optInt(r, 'high_water_offset', path, 0));
  setOpt(rec, 'progress_updated_at', optNumber(r, 'progress_updated_at', path));
  setOpt(rec, 'chapter_index', optInt(r, 'chapter_index', path, 0));
  setOpt(rec, 'block_index', optInt(r, 'block_index', path, 0));
  setOpt(rec, 'chapter_ratio', optNumber(r, 'chapter_ratio', path));
  setOpt(rec, 'progress_pct', optNumber(r, 'progress_pct', path));
  setOpt(rec, 'finished_at', optNumber(r, 'finished_at', path));
  setOpt(rec, 'last_opened_at', optNumber(r, 'last_opened_at', path));
  if (rec.chapter_ratio !== undefined && (rec.chapter_ratio < 0 || rec.chapter_ratio > 1)) {
    fail(`${path}.chapter_ratio`, `${path}.chapter_ratio must be in [0, 1]`);
  }
  if (rec.progress_pct !== undefined && (rec.progress_pct < 0 || rec.progress_pct > 100)) {
    fail(`${path}.progress_pct`, `${path}.progress_pct must be in [0, 100]`);
  }
  return rec;
}

function pickAnchor(raw: unknown, path: string): SnapshotAnchor {
  const r = asRecord(raw, path);
  const anchor: SnapshotAnchor = {
    source_cts_hash: reqString(r, 'source_cts_hash', path),
    block_index: reqInt(r, 'block_index', path, 0),
    start_offset: reqInt(r, 'start_offset', path, 0),
    end_offset: reqInt(r, 'end_offset', path, 0),
    relative_progress: reqNumber(r, 'relative_progress', path),
    exact: reqString(r, 'exact', path),
    prefix: reqString(r, 'prefix', path),
    suffix: reqString(r, 'suffix', path),
  };
  if (anchor.relative_progress < 0 || anchor.relative_progress > 1) {
    fail(`${path}.relative_progress`, `${path}.relative_progress must be in [0, 1]`);
  }
  if (anchor.start_offset > anchor.end_offset) {
    fail(`${path}.end_offset`, `${path}.end_offset must be >= start_offset`);
  }
  return anchor;
}

function pickContinuation(raw: Rec, path: string): SnapshotAnchor[] | undefined {
  const v = raw['continuation'];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) fail(`${path}.continuation`, `${path}.continuation must be an array`);
  const pieces = (v as unknown[]).map((item, i) => pickAnchor(item, `${path}.continuation[${i}]`));
  return pieces.length > 0 ? pieces : undefined;
}

function pickReactions(raw: Rec, path: string): Record<string, string[]> | undefined {
  const v = raw['reactions'];
  if (v === undefined || v === null) return undefined;
  const rec = asRecord(v, `${path}.reactions`);
  // Null-prototype: reaction keys are arbitrary strings, and "__proto__"
  // must become an own property, not a prototype mutation.
  const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const key of Object.keys(rec).sort(compareStrings)) {
    const users = dedupeSortedStrings(stringArrayField(rec[key], `${path}.reactions[${key}]`));
    if (users.length > 0) out[key] = users;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pickWaveform(raw: Rec, path: string): number[] | undefined {
  const v = raw['waveform_peaks'];
  if (v === undefined || v === null) return undefined;
  if (v instanceof Uint8Array) return [...v];
  return numberArray(v, `${path}.waveform_peaks`);
}

function pickAnnotation(raw: unknown, path: string): SnapshotAnnotation {
  const r = asRecord(raw, path);
  const ann: SnapshotAnnotation = {
    id: reqString(r, 'id', path, true),
    doc_hash: reqString(r, 'doc_hash', path),
    group_id: reqString(r, 'group_id', path),
    author_id: reqString(r, 'author_id', path),
    type: reqEnum(r, 'type', path, ANNOTATION_TYPES),
    anchor: pickAnchor(r['anchor'], `${path}.anchor`),
    created_at: reqNumber(r, 'created_at', path),
  };
  setOpt(ann, 'continuation', pickContinuation(r, path));
  setOpt(ann, 'highlight_color', optEnum(r, 'highlight_color', path, HIGHLIGHT_COLORS));
  setOpt(ann, 'body_text', optString(r, 'body_text', path));
  setOpt(ann, 'audio_opfs_path', optString(r, 'audio_opfs_path', path));
  setOpt(ann, 'waveform_peaks', pickWaveform(r, path));
  setOpt(ann, 'parent_id', optString(r, 'parent_id', path));
  setOpt(ann, 'updated_at', optNumber(r, 'updated_at', path));
  setOpt(ann, 'reactions', pickReactions(r, path));
  setOpt(ann, 'transcript_text', optString(r, 'transcript_text', path));
  setOpt(ann, 'unlock_at_block', optInt(r, 'unlock_at_block', path, 0));
  setOpt(ann, 'unlock_chapter_title', optString(r, 'unlock_chapter_title', path));
  return ann;
}

function pickBookmark(raw: unknown, path: string): SnapshotBookmark {
  const r = asRecord(raw, path);
  const bm: SnapshotBookmark = {
    id: reqString(r, 'id', path, true),
    cts_hash: reqString(r, 'cts_hash', path),
    block_index: reqInt(r, 'block_index', path, 0),
    chapter_index: reqInt(r, 'chapter_index', path, 0),
    snippet: reqString(r, 'snippet', path),
    created_at: reqNumber(r, 'created_at', path),
  };
  setOpt(bm, 'chapter_title', optString(r, 'chapter_title', path));
  return bm;
}

function pickShelf(raw: unknown, path: string): SnapshotShelf {
  const r = asRecord(raw, path);
  return {
    id: reqString(r, 'id', path, true),
    name: reqString(r, 'name', path),
    created_at: reqNumber(r, 'created_at', path),
  };
}

function pickPassageLink(raw: unknown, path: string): SnapshotPassageLink {
  const r = asRecord(raw, path);
  const link: SnapshotPassageLink = {
    id: reqString(r, 'id', path, true),
    from_doc_hash: reqString(r, 'from_doc_hash', path),
    from_block_index: reqInt(r, 'from_block_index', path, 0),
    from_exact: reqString(r, 'from_exact', path),
    to_doc_hash: reqString(r, 'to_doc_hash', path),
    to_block_index: reqInt(r, 'to_block_index', path, 0),
    to_exact: reqString(r, 'to_exact', path),
    created_at: reqNumber(r, 'created_at', path),
  };
  setOpt(link, 'note', optString(r, 'note', path));
  return link;
}

function pickTelemetry(raw: unknown, path: string): SnapshotTelemetryEntry {
  const r = asRecord(raw, path);
  const entry: SnapshotTelemetryEntry = {
    cts_hash: reqString(r, 'cts_hash', path),
    block_index: reqInt(r, 'block_index', path, 0),
    dwell_ms: reqNumber(r, 'dwell_ms', path),
    reread_count: reqInt(r, 'reread_count', path, 0),
    updated_at: reqNumber(r, 'updated_at', path),
  };
  if (entry.dwell_ms < 0) fail(`${path}.dwell_ms`, `${path}.dwell_ms must be >= 0`);
  return entry;
}

function isValidDayKey(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= monthDays[month - 1];
}
function pickDailyLog(raw: unknown, path: string): SnapshotDailyLogEntry {
  const r = asRecord(raw, path);
  const entry: SnapshotDailyLogEntry = {
    day_key: reqString(r, 'day_key', path, true),
    seconds_read: reqNumber(r, 'seconds_read', path),
    blocks_read: reqInt(r, 'blocks_read', path, 0),
    updated_at: reqNumber(r, 'updated_at', path),
  };
  if (!isValidDayKey(entry.day_key)) {
    fail(`${path}.day_key`, `${path}.day_key must be a valid YYYY-MM-DD date`);
  }
  if (entry.seconds_read < 0) fail(`${path}.seconds_read`, `${path}.seconds_read must be >= 0`);
  return entry;
}

function pickSourceKind(raw: Rec, key: string, path: string, required: boolean): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) {
    if (required) fail(`${path}.${key}`, `${path}.${key} must be a string`);
    return undefined;
  }
  if (typeof v !== 'string' || !SOURCE_KINDS.includes(v)) {
    fail(`${path}.${key}`, `${path}.${key} must be one of: ${SOURCE_KINDS.join(', ')}`);
  }
  return v as string;
}

function pickImportedHighlight(raw: unknown, path: string): LocalHighlightRecord {
  const r = asRecord(raw, path);
  const rec: LocalHighlightRecord = { id: reqString(r, 'id', path, true) };
  const sourceKind = pickSourceKind(r, 'sourceKind', path, false);
  if (sourceKind !== undefined) rec.sourceKind = sourceKind as SourceKind;
  setOpt(rec, 'externalKey', optString(r, 'externalKey', path));
  setOpt(rec, 'fingerprint', optString(r, 'fingerprint', path));
  setOpt(rec, 'quoteFingerprint', optString(r, 'quoteFingerprint', path));
  setOpt(rec, 'kind', optEnum(r, 'kind', path, HIGHLIGHT_KINDS));
  setOpt(rec, 'quote', optString(r, 'quote', path));
  setOpt(rec, 'note', optString(r, 'note', path));
  setOpt(rec, 'location', optString(r, 'location', path));
  setOpt(rec, 'locationStart', optNumber(r, 'locationStart', path));
  setOpt(rec, 'locationEnd', optNumber(r, 'locationEnd', path));
  setOpt(rec, 'chapter', optString(r, 'chapter', path));
  setOpt(rec, 'color', optString(r, 'color', path));
  setOpt(rec, 'createdAt', optString(r, 'createdAt', path));
  setOpt(rec, 'updatedAt', optString(r, 'updatedAt', path));
  const overridden = r['overriddenFields'];
  if (overridden !== undefined && overridden !== null) {
    const fields = dedupeSortedStrings(
      stringArrayField(overridden, `${path}.overriddenFields`),
    );
    if (fields.length > 0) rec.overriddenFields = fields;
  }
  setOpt(rec, 'sourceRemoved', optBool(r, 'sourceRemoved', path));
  return rec;
}

function pickImportSource(raw: unknown, path: string): SnapshotImportSource {
  const r = asRecord(raw, path);
  const src: SnapshotImportSource = {
    id: reqString(r, 'id', path, true),
    sourceKind: pickSourceKind(r, 'sourceKind', path, true) as SnapshotImportSource['sourceKind'],
  };
  setOpt(src, 'externalKey', optString(r, 'externalKey', path));
  setOpt(src, 'cts_hash', optString(r, 'cts_hash', path));
  setOpt(src, 'title', optString(r, 'title', path));
  setOpt(src, 'author', optString(r, 'author', path));
  setOpt(src, 'imported_at', optNumber(r, 'imported_at', path));
  setOpt(src, 'highlight_count', optInt(r, 'highlight_count', path, 0));
  return src;
}

function pickBookShelfMap(root: Rec): Record<string, string[]> {
  const v = root['bookShelfMap'];
  if (v === undefined || v === null) return Object.create(null) as Record<string, string[]>;
  const rec = asRecord(v, 'bookShelfMap');
  const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const ctsHash of Object.keys(rec).sort(compareStrings)) {
    if (ctsHash.length === 0) fail('bookShelfMap', 'bookShelfMap keys must not be empty');
    const shelfIds = dedupeSortedStrings(
      stringArrayField(rec[ctsHash], `bookShelfMap.${ctsHash}`, true),
    );
    if (shelfIds.length > 0) out[ctsHash] = shelfIds;
  }
  return out;
}

function pickBlobs(root: Rec, key: string): Record<string, Uint8Array> {
  const v = root[key];
  if (v === undefined || v === null) return Object.create(null) as Record<string, Uint8Array>;
  const rec = asRecord(v, key);
  // Null-prototype: blob keys are arbitrary hashes/ids, including the
  // literal string "__proto__", which must survive as an own property.
  const out: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  for (const blobKey of Object.keys(rec).sort(compareStrings)) {
    if (blobKey.length === 0) fail(key, `${key} keys must not be empty`);
    const raw = rec[blobKey];
    if (raw instanceof Uint8Array) {
      out[blobKey] = new Uint8Array(raw);
    } else if (raw instanceof ArrayBuffer) {
      out[blobKey] = new Uint8Array(raw);
    } else {
      fail(`${key}.${blobKey}`, `${key}.${blobKey} must be a Uint8Array`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Top-level normalization
// ---------------------------------------------------------------------------

/** An empty canonical snapshot (no documents, no exported_at). */
export function emptyLibrarySnapshot(): LibrarySnapshot {
  return {
    version: LIBRARY_ARCHIVE_VERSION,
    documents: [],
    annotations: [],
    bookmarks: [],
    shelves: [],
    bookShelfMap: Object.create(null) as Record<string, string[]>,
    passageLinks: [],
    readingRecords: [],
    readingTelemetry: [],
    readingDailyLog: [],
    importedHighlights: [],
    importSources: [],
    documentBytes: Object.create(null) as Record<string, Uint8Array>,
    audio: Object.create(null) as Record<string, Uint8Array>,
  };
}

/**
 * Validate and canonicalize an untrusted snapshot value. Throws
 * {@link LibraryBackupError} on malformed input; never mutates the input.
 */
export function normalizeLibrarySnapshot(
  input: unknown,
  options?: NormalizeLibrarySnapshotOptions,
): LibrarySnapshot {
  const policy = options?.duplicatePolicy ?? 'recency';
  if (policy !== 'recency' && policy !== 'reject') {
    throw new LibraryBackupError(
      'invalid_option',
      `unsupported duplicatePolicy ${JSON.stringify(policy)}`,
      'duplicatePolicy',
    );
  }
  const root = asRecord(input, 'snapshot');

  const versionRaw = root['version'];
  if (versionRaw !== undefined && versionRaw !== null) {
    if (typeof versionRaw !== 'number' || !Number.isInteger(versionRaw)) {
      fail('version', 'version must be an integer');
    }
    if (versionRaw !== LIBRARY_ARCHIVE_VERSION) {
      throw new LibraryBackupError(
        'unsupported_version',
        `unsupported snapshot version ${versionRaw}; expected ${LIBRARY_ARCHIVE_VERSION}`,
        'version',
      );
    }
  }

  const documents = dedupeBy(
    sectionArray(root, 'documents').map((item, i) => pickDocument(item, `documents[${i}]`)),
    (d) => d.cts_hash,
    (d) => d.created_at,
    'documents',
    policy,
  ).sort((a, b) => compareStrings(a.cts_hash, b.cts_hash));

  const annotations = dedupeBy(
    sectionArray(root, 'annotations').map((item, i) => pickAnnotation(item, `annotations[${i}]`)),
    (a) => a.id,
    (a) => a.updated_at ?? a.created_at,
    'annotations',
    policy,
  ).sort((a, b) => compareStrings(a.id, b.id));

  // Bookmarks: primary key id, then the storage unique key (cts_hash, block).
  const bookmarksById = dedupeBy(
    sectionArray(root, 'bookmarks').map((item, i) => pickBookmark(item, `bookmarks[${i}]`)),
    (b) => b.id,
    (b) => b.created_at,
    'bookmarks',
    policy,
  );
  const bookmarks = dedupeBy(
    bookmarksById,
    (b) => `${b.cts_hash}\u0000${b.block_index}`,
    (b) => b.created_at,
    'bookmarks',
    policy,
  ).sort((a, b) => compareStrings(a.id, b.id));

  const shelves = dedupeBy(
    sectionArray(root, 'shelves').map((item, i) => pickShelf(item, `shelves[${i}]`)),
    (s) => s.id,
    (s) => s.created_at,
    'shelves',
    policy,
  ).sort((a, b) => compareStrings(a.id, b.id));
  const seenShelfNames = new Set<string>();
  for (const shelf of shelves) {
    if (seenShelfNames.has(shelf.name)) {
      fail('shelves', `duplicate shelf name ${JSON.stringify(shelf.name)}`);
    }
    seenShelfNames.add(shelf.name);
  }

  const passageLinks = dedupeBy(
    sectionArray(root, 'passageLinks').map((item, i) =>
      pickPassageLink(item, `passageLinks[${i}]`),
    ),
    (l) => l.id,
    (l) => l.created_at,
    'passageLinks',
    policy,
  ).sort((a, b) => compareStrings(a.id, b.id));

  const readingRecords = dedupeBy(
    sectionArray(root, 'readingRecords').map((item, i) =>
      pickReadingRecord(item, `readingRecords[${i}]`),
    ),
    (r) => r.cts_hash,
    (r) => r.progress_updated_at ?? r.last_opened_at ?? r.finished_at ?? 0,
    'readingRecords',
    policy,
  ).sort((a, b) => compareStrings(a.cts_hash, b.cts_hash));

  const readingTelemetry = dedupeBy(
    sectionArray(root, 'readingTelemetry').map((item, i) =>
      pickTelemetry(item, `readingTelemetry[${i}]`),
    ),
    (t) => `${t.cts_hash}\u0000${t.block_index}`,
    (t) => t.updated_at,
    'readingTelemetry',
    policy,
  ).sort(
    (a, b) =>
      compareStrings(a.cts_hash, b.cts_hash) || a.block_index - b.block_index,
  );

  const readingDailyLog = dedupeBy(
    sectionArray(root, 'readingDailyLog').map((item, i) =>
      pickDailyLog(item, `readingDailyLog[${i}]`),
    ),
    (d) => d.day_key,
    (d) => d.updated_at,
    'readingDailyLog',
    policy,
  ).sort((a, b) => compareStrings(a.day_key, b.day_key));

  const importedHighlights = dedupeBy(
    sectionArray(root, 'importedHighlights').map((item, i) =>
      pickImportedHighlight(item, `importedHighlights[${i}]`),
    ),
    (h) => h.id,
    (h) => isoStamp(h.updatedAt ?? h.createdAt),
    'importedHighlights',
    policy,
  ).sort((a, b) => compareStrings(a.id, b.id));

  const importSources = dedupeBy(
    sectionArray(root, 'importSources').map((item, i) =>
      pickImportSource(item, `importSources[${i}]`),
    ),
    (s) => s.id,
    (s) => s.imported_at ?? 0,
    'importSources',
    policy,
  ).sort((a, b) => compareStrings(a.id, b.id));

  const snapshot: LibrarySnapshot = {
    version: LIBRARY_ARCHIVE_VERSION,
    documents,
    annotations,
    bookmarks,
    shelves,
    bookShelfMap: pickBookShelfMap(root),
    passageLinks,
    readingRecords,
    readingTelemetry,
    readingDailyLog,
    importedHighlights,
    importSources,
    documentBytes: pickBlobs(root, 'documentBytes'),
    audio: pickBlobs(root, 'audio'),
  };
  setOpt(snapshot, 'exported_at', optInt(root, 'exported_at', 'snapshot', 0));
  // Referential integrity: a whole-library snapshot must be internally
  // consistent. Document-hash and shelf references below must resolve
  // inside the snapshot. Documented external references (allowed to
  // dangle): annotation anchor.source_cts_hash (the edition the anchor
  // was synced from, which may not be owned) and importSources.cts_hash
  // (provenance about a source book that may not be in the library).
  const docHashSet = new Set(documents.map((d) => d.cts_hash));
  const shelfIdSet = new Set(shelves.map((s) => s.id));
  const annotationIdSet = new Set(annotations.map((a) => a.id));
  const requireDoc = (hash: string, path: string): void => {
    if (!docHashSet.has(hash)) fail(path, `${path} references unknown document ${JSON.stringify(hash)}`);
  };
  for (const ann of annotations) requireDoc(ann.doc_hash, `annotations[${ann.id}].doc_hash`);
  for (const bm of bookmarks) requireDoc(bm.cts_hash, `bookmarks[${bm.id}].cts_hash`);
  for (const link of passageLinks) {
    requireDoc(link.from_doc_hash, `passageLinks[${link.id}].from_doc_hash`);
    requireDoc(link.to_doc_hash, `passageLinks[${link.id}].to_doc_hash`);
  }
  for (const rec of readingRecords) requireDoc(rec.cts_hash, `readingRecords[${rec.cts_hash}].cts_hash`);
  for (const t of readingTelemetry) requireDoc(t.cts_hash, `readingTelemetry[${t.cts_hash}:${t.block_index}].cts_hash`);
  for (const [hash, shelfIds] of Object.entries(snapshot.bookShelfMap)) {
    requireDoc(hash, `bookShelfMap[${hash}]`);
    for (const shelfId of shelfIds) {
      if (!shelfIdSet.has(shelfId)) {
        fail(`bookShelfMap[${hash}]`, `bookShelfMap[${hash}] references unknown shelf ${JSON.stringify(shelfId)}`);
      }
    }
  }
  for (const key of Object.keys(snapshot.documentBytes)) requireDoc(key, `documentBytes[${key}]`);
  for (const key of Object.keys(snapshot.audio)) {
    if (!annotationIdSet.has(key)) {
      fail(`audio[${key}]`, `audio[${key}] references unknown annotation ${JSON.stringify(key)}`);
    }
  }
  return snapshot;
}

/** Non-throwing validation: the canonical snapshot, or a typed error. */
export function validateSnapshot(
  input: unknown,
  options?: NormalizeLibrarySnapshotOptions,
): ValidateSnapshotResult {
  try {
    return { ok: true, snapshot: normalizeLibrarySnapshot(input, options) };
  } catch (err) {
    if (err instanceof LibraryBackupError) return { ok: false, error: err };
    return {
      ok: false,
      error: new LibraryBackupError(
        'invalid_snapshot',
        err instanceof Error ? err.message : 'invalid snapshot',
      ),
    };
  }
}

export type { HighlightColor };