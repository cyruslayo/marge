/**
 * `.marge-library.zip` encode / decode / inspect (format v1).
 *
 * Layout (zip entries, written in sorted path order):
 * - `manifest.json` — format id, version, exported_at, section counts,
 *   per-file SHA-256 + size, and a `content_hash` over the file list.
 * - `data.json` — the canonical snapshot records (see `normalize.ts`),
 *   with empty sections omitted. Secrets cannot appear: the snapshot was
 *   built by the allowlist normalizer before serialization.
 * - `documents/<key>.bin` — original document bytes per `cts_hash`.
 * - `audio/<key>.bin` — voice-note bytes per annotation id (omitted when
 *   `includeAudio: false`).
 *
 * Blob keys are percent-encoded into a single path segment (only
 * `[A-Za-z0-9_-]` survive verbatim), so arbitrary hash/id strings cannot
 * traverse out of their directory. Encoding is deterministic for the
 * same normalized snapshot and timestamp (sorted entries/keys; zip
 * entry mtimes derive from `exportedAt`).
 *
 * Decoding is atomic and never returns a partial snapshot: the zip
 * central directory is scanned first (duplicate/traversal entry names,
 * declared sizes and entry counts are checked against limits *before*
 * decompression), then checksums, the content hash, section counts and
 * table shapes are all verified. Any failure yields a typed
 * {@link LibraryBackupError} in the result — `decodeLibraryArchive` and
 * `inspectLibraryArchive` do not throw on malformed input. Nothing in an
 * archive is executed or rendered; it is parsed as JSON data only.
 */

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { sha256Hex } from './hash';
import { canonicalStringify, normalizeLibrarySnapshot } from './normalize';
import {
  DEFAULT_ARCHIVE_LIMITS,
  LIBRARY_ARCHIVE_FORMAT,
  LIBRARY_ARCHIVE_VERSION,
  LibraryBackupError,
  type DecodeLibraryArchiveResult,
  type EncodeLibraryArchiveOptions,
  type InspectLibraryArchiveResult,
  type LibraryArchiveCounts,
  type LibraryArchiveInfo,
  type LibraryArchiveLimits,
  type LibraryArchiveManifest,
  type LibrarySnapshot,
} from './types';

const MANIFEST_PATH = 'manifest.json';
const DATA_PATH = 'data.json';
const COUNT_KEYS: (keyof LibraryArchiveCounts)[] = [
  'documents',
  'annotations',
  'bookmarks',
  'shelves',
  'bookShelfLinks',
  'passageLinks',
  'readingRecords',
  'readingTelemetry',
  'readingDailyLog',
  'importedHighlights',
  'importSources',
  'documentBlobs',
  'audioBlobs',
];
const DATA_KEYS = new Set([
  'version',
  'exported_at',
  'documents',
  'annotations',
  'bookmarks',
  'shelves',
  'bookShelfMap',
  'passageLinks',
  'readingRecords',
  'readingTelemetry',
  'readingDailyLog',
  'importedHighlights',
  'importSources',
]);

function fail(code: LibraryBackupError['code'], message: string, path?: string): never {
  throw new LibraryBackupError(code, message, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Blob-key path encoding
// ---------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Percent-encode a blob key into one safe zip path segment. */
export function encodeBlobKey(key: string): string {
  let out = '';
  for (const byte of utf8Encoder.encode(key)) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_-]/.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** Inverse of {@link encodeBlobKey}; returns null for non-canonical segments. */
export function decodeBlobKey(segment: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '%') {
      const hex = segment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      const code = ch.charCodeAt(0);
      if (code > 0x7e) return null;
      bytes.push(code);
    }
  }
  let decoded: string;
  try {
    decoded = utf8Decoder.decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
  if (decoded.length === 0) return null;
  // The decoded key is only ever used as a map key, never as a path, so
  // '/', '\\' or '..' inside it are harmless. What matters is that the
  // *segment* was in canonical encoded form (checked just below): a
  // literal '..' segment can never pass, because the encoder always
  // percent-encodes dots and slashes.
  // Canonical form only: re-encoding must reproduce the segment exactly,
  // which rejects ambiguous spellings such as `%41` for `A`.
  return encodeBlobKey(decoded) === segment ? decoded : null;
}

// ---------------------------------------------------------------------------
// Central-directory scan (pre-decompression structure checks)
// ---------------------------------------------------------------------------

interface CentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
}

function scanCentralDirectory(bytes: Uint8Array): CentralEntry[] {
  if (bytes.byteLength < 22) fail('invalid_archive', 'archive is too small to be a zip file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const readU16 = (offset: number): number => view.getUint16(offset, true);
  const readU32 = (offset: number): number => view.getUint32(offset, true);

  // Find the End Of Central Directory record whose declared comment
  // length exactly reaches EOF.
  let eocd = -1;
  const earliest = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let pos = bytes.byteLength - 22; pos >= earliest; pos--) {
    if (readU32(pos) === 0x06054b50 && pos + 22 + readU16(pos + 20) === bytes.byteLength) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) fail('invalid_archive', 'zip end-of-central-directory record not found');

  const totalEntries = readU16(eocd + 10);
  const cdSize = readU32(eocd + 12);
  const cdOffset = readU32(eocd + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail('invalid_archive', 'zip64 archives are not supported');
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    fail('invalid_archive', 'zip central directory extends beyond the archive');
  }

  const entries: CentralEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > bytes.byteLength || readU32(pos) !== 0x02014b50) {
      fail('invalid_archive', 'malformed zip central directory');
    }
    const method = readU16(pos + 10);
    const compressedSize = readU32(pos + 20);
    const uncompressedSize = readU32(pos + 24);
    const nameLength = readU16(pos + 28);
    const extraLength = readU16(pos + 30);
    const commentLength = readU16(pos + 32);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      fail('entry_too_large', 'zip64 entry sizes are not supported');
    }
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.byteLength) {
      fail('invalid_archive', 'malformed zip central directory entry');
    }
    let name: string;
    try {
      name = utf8Decoder.decode(bytes.subarray(nameStart, nameEnd));
    } catch {
      fail('invalid_archive', 'zip entry name is not valid UTF-8');
    }
    entries.push({ name: name as string, method, compressedSize, uncompressedSize });
    pos = nameEnd + extraLength + commentLength;
  }
  if (pos !== cdOffset + cdSize) {
    fail('invalid_archive', 'zip central directory size mismatch');
  }
  return entries;
}

type ResolvedLimits = Required<LibraryArchiveLimits>;

function resolveLimits(options?: LibraryArchiveLimits): ResolvedLimits {
  const limits: ResolvedLimits = {
    maxArchiveBytes: options?.maxArchiveBytes ?? DEFAULT_ARCHIVE_LIMITS.maxArchiveBytes,
    maxEntryBytes: options?.maxEntryBytes ?? DEFAULT_ARCHIVE_LIMITS.maxEntryBytes,
    maxEntries: options?.maxEntries ?? DEFAULT_ARCHIVE_LIMITS.maxEntries,
    maxTotalUncompressedBytes:
      options?.maxTotalUncompressedBytes ??
      DEFAULT_ARCHIVE_LIMITS.maxTotalUncompressedBytes,
  };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isFinite(value) || value < 0) {
      fail('invalid_option', `limit ${key} must be a finite number >= 0`, key);
    }
    limits[key as keyof ResolvedLimits] = Math.floor(value);
  }
  return limits;
}

function checkEntryName(name: string): void {
  if (
    name.includes('\\') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('\u0000')
  ) {
    fail('path_traversal', `unsafe zip entry name ${JSON.stringify(name)}`);
  }
  const segments = name.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    fail('path_traversal', `unsafe zip entry name ${JSON.stringify(name)}`);
  }
  if (name === MANIFEST_PATH || name === DATA_PATH) return;
  const blob = /^(documents|audio)\/([^/]+)\.bin$/.exec(name);
  if (blob && decodeBlobKey(blob[2]) !== null) return;
  fail('unexpected_entry', `unexpected zip entry ${JSON.stringify(name)}`);
}

function validateEntries(entries: CentralEntry[], limits: ResolvedLimits): void {
  if (entries.length > limits.maxEntries) {
    fail('too_many_entries', `${entries.length} entries exceeds limit ${limits.maxEntries}`);
  }
  const seen = new Set<string>();
  let totalUncompressed = 0;
  for (const entry of entries) {
    if (seen.has(entry.name)) {
      fail('duplicate_entry', `duplicate zip entry ${JSON.stringify(entry.name)}`);
    }
    seen.add(entry.name);
    if (entry.method !== 0 && entry.method !== 8) {
      fail('invalid_archive', `unsupported zip compression method ${entry.method}`);
    }
    if (entry.uncompressedSize > limits.maxEntryBytes) {
      fail(
        'entry_too_large',
        `entry ${JSON.stringify(entry.name)} is ${entry.uncompressedSize} bytes (limit ${limits.maxEntryBytes})`,
      );
    }
    totalUncompressed += entry.uncompressedSize;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      fail('entry_too_large', 'total uncompressed size exceeds limit');
    }
    checkEntryName(entry.name);
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

function contentHashOf(files: Record<string, { sha256: string }>): string {
  const material = Object.keys(files)
    .sort()
    .map((path) => `${path}\u0000${files[path].sha256}\n`)
    .join('');
  return sha256Hex(material);
}

function parseManifest(bytes: Uint8Array): LibraryArchiveManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(bytes)) as unknown;
  } catch {
    fail('invalid_archive', 'manifest.json is not valid JSON');
  }
  if (!isRecord(parsed)) fail('invalid_archive', 'manifest.json must be a JSON object');
  const manifest = parsed as Record<string, unknown>;

  if (typeof manifest['format'] !== 'string') {
    fail('invalid_archive', 'manifest.format is required', 'manifest.format');
  }
  if (manifest['format'] !== LIBRARY_ARCHIVE_FORMAT) {
    fail(
      'unsupported_format',
      `unsupported archive format ${JSON.stringify(manifest['format'])}`,
      'manifest.format',
    );
  }
  const version = manifest['version'];
  if (typeof version === 'number' && Number.isInteger(version) && version > LIBRARY_ARCHIVE_VERSION) {
    fail('unsupported_version', `unsupported archive version ${version}`, 'manifest.version');
  }
  if (version !== LIBRARY_ARCHIVE_VERSION) {
    fail('invalid_archive', `manifest.version must be ${LIBRARY_ARCHIVE_VERSION}`, 'manifest.version');
  }
  const exportedAt = manifest['exported_at'];
  if (typeof exportedAt !== 'number' || !Number.isFinite(exportedAt) || exportedAt < 0) {
    fail('invalid_archive', 'manifest.exported_at must be a finite number >= 0', 'manifest.exported_at');
  }
  if (!isRecord(manifest['counts'])) {
    fail('invalid_archive', 'manifest.counts must be an object', 'manifest.counts');
  }
  const counts = manifest['counts'] as Record<string, unknown>;
  const parsedCounts = {} as LibraryArchiveCounts;
  for (const key of COUNT_KEYS) {
    const value = counts[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      fail('invalid_archive', `manifest.counts.${key} must be an integer >= 0`, `manifest.counts.${key}`);
    }
    parsedCounts[key] = value;
  }
  if (!isRecord(manifest['files'])) {
    fail('invalid_archive', 'manifest.files must be an object', 'manifest.files');
  }
  const files: Record<string, { sha256: string; size: number }> = {};
  for (const [path, entry] of Object.entries(manifest['files'] as Record<string, unknown>)) {
    if (!isRecord(entry)) fail('invalid_archive', `manifest.files[${path}] must be an object`);
    const sha = (entry as Record<string, unknown>)['sha256'];
    const size = (entry as Record<string, unknown>)['size'];
    if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) {
      fail('invalid_archive', `manifest.files[${path}].sha256 must be lowercase hex SHA-256`);
    }
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      fail('invalid_archive', `manifest.files[${path}].size must be an integer >= 0`);
    }
    files[path] = { sha256: sha, size };
  }
  const contentHash = manifest['content_hash'];
  if (typeof contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(contentHash)) {
    fail('invalid_archive', 'manifest.content_hash must be lowercase hex SHA-256');
  }
  return {
    format: LIBRARY_ARCHIVE_FORMAT,
    version: LIBRARY_ARCHIVE_VERSION,
    exported_at: exportedAt,
    counts: parsedCounts,
    files,
    content_hash: contentHash,
  };
}

function verifyManifestFileList(
  manifest: LibraryArchiveManifest,
  entryNames: string[],
): void {
  const expected = new Set([MANIFEST_PATH, ...Object.keys(manifest.files)]);
  const actual = new Set(entryNames);
  for (const name of expected) {
    if (!actual.has(name)) fail('missing_entry', `manifest lists missing entry ${JSON.stringify(name)}`);
  }
  for (const name of actual) {
    if (!expected.has(name)) fail('unexpected_entry', `entry ${JSON.stringify(name)} is not listed in the manifest`);
  }
  if (contentHashOf(manifest.files) !== manifest.content_hash) {
    fail('checksum_mismatch', 'manifest content_hash does not match the file list');
  }
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

function countsFor(snapshot: LibrarySnapshot, includeAudio: boolean): LibraryArchiveCounts {
  return {
    documents: snapshot.documents.length,
    annotations: snapshot.annotations.length,
    bookmarks: snapshot.bookmarks.length,
    shelves: snapshot.shelves.length,
    bookShelfLinks: Object.values(snapshot.bookShelfMap).reduce((n, ids) => n + ids.length, 0),
    passageLinks: snapshot.passageLinks.length,
    readingRecords: snapshot.readingRecords.length,
    readingTelemetry: snapshot.readingTelemetry.length,
    readingDailyLog: snapshot.readingDailyLog.length,
    importedHighlights: snapshot.importedHighlights.length,
    importSources: snapshot.importSources.length,
    documentBlobs: Object.keys(snapshot.documentBytes).length,
    audioBlobs: includeAudio ? Object.keys(snapshot.audio).length : 0,
  };
}

function dataObjectFor(snapshot: LibrarySnapshot, exportedAt: number): Record<string, unknown> {
  const data: Record<string, unknown> = {
    version: LIBRARY_ARCHIVE_VERSION,
    exported_at: exportedAt,
  };
  const sections: [string, unknown][] = [
    ['documents', snapshot.documents],
    ['annotations', snapshot.annotations],
    ['bookmarks', snapshot.bookmarks],
    ['shelves', snapshot.shelves],
    ['passageLinks', snapshot.passageLinks],
    ['readingRecords', snapshot.readingRecords],
    ['readingTelemetry', snapshot.readingTelemetry],
    ['readingDailyLog', snapshot.readingDailyLog],
    ['importedHighlights', snapshot.importedHighlights],
    ['importSources', snapshot.importSources],
  ];
  for (const [key, value] of sections) {
    if (Array.isArray(value) && value.length > 0) data[key] = value;
  }
  if (Object.keys(snapshot.bookShelfMap).length > 0) data['bookShelfMap'] = snapshot.bookShelfMap;
  return data;
}

/**
 * Encode a snapshot into a deterministic `.marge-library.zip`.
 * Throws {@link LibraryBackupError} (`invalid_snapshot`/`invalid_option`)
 * for malformed snapshots or options; the input is never mutated.
 */
export function encodeLibraryArchive(
  snapshot: LibrarySnapshot,
  options?: EncodeLibraryArchiveOptions,
): Uint8Array {
  const canonical = normalizeLibrarySnapshot(snapshot);
  const includeAudio = options?.includeAudio ?? true;
  const exportedAt = options?.exportedAt ?? canonical.exported_at ?? Date.now();
  if (!Number.isFinite(exportedAt) || exportedAt < 0) {
    fail('invalid_option', 'exportedAt must be a finite number >= 0', 'exportedAt');
  }
  const exportedInt = Math.floor(exportedAt);

  const entries: [string, Uint8Array][] = [];
  const dataBytes = strToU8(canonicalStringify(dataObjectFor(canonical, exportedInt)));
  entries.push([DATA_PATH, dataBytes]);
  for (const key of Object.keys(canonical.documentBytes).sort()) {
    entries.push([`documents/${encodeBlobKey(key)}.bin`, canonical.documentBytes[key]]);
  }
  if (includeAudio) {
    for (const key of Object.keys(canonical.audio).sort()) {
      entries.push([`audio/${encodeBlobKey(key)}.bin`, canonical.audio[key]]);
    }
  }

  const files: Record<string, { sha256: string; size: number }> = Object.create(null) as Record<
    string,
    { sha256: string; size: number }
  >;
  for (const [path, bytes] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    files[path] = { sha256: sha256Hex(bytes), size: bytes.byteLength };
  }
  const manifest: LibraryArchiveManifest = {
    format: LIBRARY_ARCHIVE_FORMAT,
    version: LIBRARY_ARCHIVE_VERSION,
    exported_at: exportedInt,
    counts: countsFor(canonical, includeAudio),
    files,
    content_hash: contentHashOf(files),
  };

  const mtimeMs = Math.min(
    Math.max(exportedInt, Date.UTC(1980, 0, 1)),
    Date.UTC(2107, 11, 31, 23, 59, 59),
  );
  const all: [string, Uint8Array][] = [...entries, [MANIFEST_PATH, strToU8(canonicalStringify(manifest))]];
  all.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const zipped: Record<string, Uint8Array | [Uint8Array, { mtime: Date }]> = {};
  for (const [path, bytes] of all) zipped[path] = [bytes, { mtime: new Date(mtimeMs) }];
  return zipSync(zipped, { level: 6 });
}

// ---------------------------------------------------------------------------
// Decode / inspect (shared front half)
// ---------------------------------------------------------------------------

function unzipEntries(bytes: Uint8Array): Record<string, Uint8Array> {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch (err) {
    fail(
      'invalid_archive',
      `zip decompression failed: ${err instanceof Error ? err.message : 'unknown error'}`,
    );
  }
  return files as Record<string, Uint8Array>;
}

function loadVerifiedManifest(
  bytes: Uint8Array,
  limits: ResolvedLimits,
): { files: Record<string, Uint8Array>; manifest: LibraryArchiveManifest; entries: CentralEntry[] } {
  if (!(bytes instanceof Uint8Array)) fail('invalid_archive', 'archive must be a Uint8Array');
  if (bytes.byteLength > limits.maxArchiveBytes) {
    fail('archive_too_large', `archive is ${bytes.byteLength} bytes (limit ${limits.maxArchiveBytes})`);
  }
  const entries = scanCentralDirectory(bytes);
  validateEntries(entries, limits);
  const entryNames = entries.map((e) => e.name);
  const files = unzipEntries(bytes);
  // Central-directory names are authoritative; the inflated map must agree.
  const inflatedNames = Object.keys(files);
  if (
    inflatedNames.length !== entryNames.length ||
    inflatedNames.some((n) => !entryNames.includes(n))
  ) {
    fail('invalid_archive', 'zip entries do not match the central directory');
  }
  const manifestBytes = files[MANIFEST_PATH];
  if (!manifestBytes) fail('missing_entry', 'manifest.json is missing');
  const manifest = parseManifest(manifestBytes);
  verifyManifestFileList(manifest, entryNames);
  return { files, manifest, entries };
}

function toErrorResult(err: unknown): LibraryBackupError {
  if (err instanceof LibraryBackupError) return err;
  return new LibraryBackupError(
    'invalid_archive',
    err instanceof Error ? err.message : 'invalid archive',
  );
}

/**
 * Fully verify and decode an archive. On any failure the result carries a
 * typed error and no (partial) snapshot. Never throws on malformed input.
 */
export function decodeLibraryArchive(
  bytes: Uint8Array,
  limits?: LibraryArchiveLimits,
): DecodeLibraryArchiveResult {
  try {
    const resolved = resolveLimits(limits);
    const { files, manifest } = loadVerifiedManifest(bytes, resolved);

    const dataBytes = files[DATA_PATH];
    if (!dataBytes) fail('missing_entry', 'data.json is missing');
    if (manifest.files[DATA_PATH] === undefined) {
      fail('missing_entry', 'manifest does not list data.json');
    }

    // Per-file integrity.
    for (const [path, expected] of Object.entries(manifest.files)) {
      const actual = files[path];
      if (!actual) fail('missing_entry', `entry ${JSON.stringify(path)} is missing`);
      if (actual.byteLength !== expected.size || sha256Hex(actual) !== expected.sha256) {
        fail('checksum_mismatch', `checksum mismatch for ${JSON.stringify(path)}`, path);
      }
    }

    let data: unknown;
    try {
      data = JSON.parse(strFromU8(dataBytes)) as unknown;
    } catch {
      fail('invalid_archive', 'data.json is not valid JSON');
    }
    if (!isRecord(data)) fail('invalid_archive', 'data.json must be a JSON object');
    for (const key of Object.keys(data)) {
      if (!DATA_KEYS.has(key)) fail('invalid_archive', `data.json has unknown section ${JSON.stringify(key)}`, key);
    }
    const dataRecord = data as Record<string, unknown>;
    if (dataRecord['version'] !== undefined && dataRecord['version'] !== LIBRARY_ARCHIVE_VERSION) {
      const v = dataRecord['version'];
      if (typeof v === 'number' && Number.isInteger(v) && v > LIBRARY_ARCHIVE_VERSION) {
        fail('unsupported_version', `unsupported data version ${v}`, 'version');
      }
      fail('invalid_archive', 'data.json version mismatch', 'version');
    }
    if (
      dataRecord['exported_at'] !== undefined &&
      dataRecord['exported_at'] !== manifest.exported_at
    ) {
      fail('invalid_archive', 'data.json exported_at does not match the manifest');
    }

    const raw: Record<string, unknown> = { ...dataRecord, exported_at: manifest.exported_at };
    // Null-prototype maps: decoded blob keys are arbitrary strings and a
    // literal "__proto__" key must become an own property, not a
    // prototype mutation (which would silently drop the blob).
    const documentBytes: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
    const audio: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
    for (const path of Object.keys(files)) {
      const docMatch = /^documents\/([^/]+)\.bin$/.exec(path);
      const audioMatch = /^audio\/([^/]+)\.bin$/.exec(path);
      if (docMatch) {
        const key = decodeBlobKey(docMatch[1]) as string;
        documentBytes[key] = new Uint8Array(files[path]);
      } else if (audioMatch) {
        const key = decodeBlobKey(audioMatch[1]) as string;
        audio[key] = new Uint8Array(files[path]);
      }
    }
    raw['documentBytes'] = documentBytes;
    raw['audio'] = audio;

    // Archives must never contain duplicate primary keys: reject rather
    // than silently resolving (which could regress progress/text).
    const snapshot = normalizeLibrarySnapshot(raw, { duplicatePolicy: 'reject' });
    const actualCounts = countsFor(snapshot, true);
    for (const key of COUNT_KEYS) {
      if (actualCounts[key] !== manifest.counts[key]) {
        fail(
          'count_mismatch',
          `count mismatch for ${key}: manifest ${manifest.counts[key]}, data ${actualCounts[key]}`,
          key,
        );
      }
    }
    return { ok: true, snapshot, manifest };
  } catch (err) {
    return { ok: false, error: toErrorResult(err) };
  }
}

/**
 * Shallowly inspect an archive: zip structure, entry names/sizes, manifest
 * shape/version and the manifest file list are verified, but entry
 * checksums and section counts are *not* re-verified against `data.json`
 * (that is `decodeLibraryArchive`'s job). Returns no snapshot data.
 */
export function inspectLibraryArchive(
  bytes: Uint8Array,
  limits?: LibraryArchiveLimits,
): InspectLibraryArchiveResult {
  try {
    const resolved = resolveLimits(limits);
    const { manifest, entries } = loadVerifiedManifest(bytes, resolved);
    const info: LibraryArchiveInfo = {
      format: manifest.format,
      version: manifest.version,
      exported_at: manifest.exported_at,
      counts: manifest.counts,
      content_hash: manifest.content_hash,
      entries: entries.length,
      archiveBytes: bytes.byteLength,
    };
    return { ok: true, info };
  } catch (err) {
    return { ok: false, error: toErrorResult(err) };
  }
}