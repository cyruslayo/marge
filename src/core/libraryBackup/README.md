# Whole-library backup (`libraryBackup`)

Pure domain layer for Marge's portable whole-library backup and restore:
one unencrypted `.marge-library.zip` containing the entire local library.
Encrypted sync is a separate feature and is intentionally not modeled here.

No DOM, no I/O, no storage access (fflate only) — safe in browser workers
and Node/Vitest. Mapping storage tables / OPFS files into a
`LibrarySnapshot`, and writing a merged snapshot back, is the caller's job.

## Public API

| Function | Purpose |
|---|---|
| `normalizeLibrarySnapshot(input)` | Validate + canonicalize an untrusted snapshot value (throws `LibraryBackupError`). |
| `validateSnapshot(input)` | Non-throwing version returning a `ValidateSnapshotResult`. |
| `emptyLibrarySnapshot()` | Canonical empty snapshot. |
| `encodeLibraryArchive(snapshot, options?)` | Snapshot → deterministic zip bytes. Options: `exportedAt`, `includeAudio` (default true). |
| `decodeLibraryArchive(bytes, limits?)` | Fully verified decode → `{ ok, snapshot, manifest }` or typed error. Never throws on malformed input, never returns a partial snapshot. |
| `inspectLibraryArchive(bytes, limits?)` | Shallow summary (format/version/exported_at/counts/content_hash) without snapshot data. Verifies zip structure, entry names/sizes, manifest shape and the manifest file list — but not per-file checksums or section counts (that is decode's job). |
| `planLibraryMerge(existing, incoming, options?)` | Reviewable `MergePlan` (counts, added keys, sorted conflicts, input fingerprint). |
| `applyMergePlan(existing, incoming, plan)` | Apply a plan; rejects stale/tampered plans (`stale_merge_plan` / `invalid_merge_plan`). |
| `mergeLibrarySnapshots(existing, incoming, options?)` | Plan + apply → `{ snapshot, plan, conflicts, report }`. |
| `restoreIntoEmpty(incoming)` | Merge into an empty library (full restore). |
| `snapshotsEquivalent(a, b, options?)` | Structural equality after normalization, ignoring `exported_at` by default; false if either side is malformed. |
| `sha256Hex`, `canonicalStringify`, `encodeBlobKey`/`decodeBlobKey` | Small shared helpers. |

Errors are `LibraryBackupError` with a stable `code` (see `types.ts`):
`invalid_snapshot`, `invalid_archive`, `unsupported_format`,
`unsupported_version`, `checksum_mismatch`, `count_mismatch`, `duplicate_record`,
`missing_entry`, `unexpected_entry`, `duplicate_entry`, `path_traversal`,
`entry_too_large`, `too_many_entries`, `archive_too_large`,
`invalid_option`, `invalid_merge_plan`, `stale_merge_plan`.

## Snapshot model

`LibrarySnapshot` (see `types.ts` for the exact, documented interfaces):

- `documents` — storage `documents` rows plus the 1:1 `document_meta`
  facts (author/language/cover), including `opfs_cts_path`,
  `source_opfs_path`, `format`, `total_blocks`, `shingle_signature`, `sample_id`.
- `readingRecords` — per-document reading state: `reading_progress` +
  `reading_position` + `document_meta` progress columns, keyed by `cts_hash`.
- `annotations` — notes/highlights/voice/scribbles (`src/core/types.ts`
  `Annotation` + storage columns) minus device/sync-local state:
  `waveform_peaks` is a plain `number[]` here; materialized `reactions`
  are kept.
- `bookmarks`, `shelves`, `bookShelfMap` (`cts_hash -> shelf_id[]`),
  `passageLinks`, `readingTelemetry`, `readingDailyLog` — the matching
  storage tables.
- `importedHighlights` — companion-import records, reusing
  `LocalHighlightRecord` from `src/core/readingImport/types`.
- `importSources` — import provenance records.
- `documentBytes` — original EPUB/PDF/... bytes keyed by `cts_hash`.
- `audio` — voice-note bytes keyed by annotation id (optional section).

### Secrets exclusion (hard rule)

The snapshot type is an explicit allowlist. Normalization rebuilds every
record field-by-field, so unknown properties at any depth — credentials,
auth sessions/tokens, Push subscriptions/endpoints, vault keys, device
identity/private keys, Readwise tokens, P2P secrets, sync cursors/outbox
state, etc. — are silently dropped and can never reach an archive.
Annotation fields that are device/sync-local are excluded by design:
`audio_remote_url`, `signature`, `signer_public_jwk`, `hlc`,
`sync_status`, `local_*` resolution fields, CRDT `reaction_ops`.
Storage tables `sync_outbox`, `sync_cursors`, `group_keys`,
`device_identity`, `vault_config`, `deleted_*` tombstones and the FTS /
resolved-anchor indexes are not exported (indexes are derivable;
tombstones are deliberately not carried into a backup).

Canonical form: sections sorted by stable key, records deduplicated by
primary key, optional `null`/`undefined` fields omitted (never serialized
as `null`), `bookShelfMap`/`reactions` lists sorted and deduplicated.
Inputs are never mutated; blob bytes are copied. Dynamic-key maps
(`bookShelfMap`, blobs, reactions) are null-prototype objects, so hostile
keys such as `__proto__`, `constructor` and `toString` survive as ordinary
own properties through normalize→encode→decode→merge.

Duplicate primary keys inside one snapshot resolve by **recency** for
caller-supplied inputs (encode/merge): the record with the latest
updated/created stamp wins (per-section stamp: `updated_at ?? created_at`
for annotations, `progress_updated_at ?? last_opened_at ?? finished_at`
for reading records, `updated_at` for telemetry/daily log, etc.), ties
broken by the lexicographically smallest canonical record. **Decoded
archives reject duplicates** instead (`duplicate_record` typed error):
an archive this library wrote never contains any, and silently picking a
winner could regress progress or text.

### Semantic validation

Beyond shape/types, normalization enforces field semantics: anchor
`relative_progress` and reading-record `chapter_ratio` in [0, 1],
`progress_pct` in [0, 100], non-negative integer offsets with
`start_offset <= end_offset`, non-negative `seconds_read`/`dwell_ms`, and
`day_key` must be a real `YYYY-MM-DD` civil date (leap years honored).
Referential integrity is conservative: annotation `doc_hash`, bookmark /
reading-record / telemetry / passage-link document hashes, `bookShelfMap`
keys and shelf ids, `documentBytes` keys, and `audio` keys must resolve
inside the snapshot. Two documented external references may dangle:
annotation `anchor.source_cts_hash` (the edition an anchor was synced
from, which may not be owned) and `importSources.cts_hash` (provenance
about a source book). A whole-library exporter whose storage holds
orphaned rows (e.g. annotations for a purged document) must drop or
include them before export — validation fails loudly rather than
silently discarding or dangling.

## Archive format v1

`LIBRARY_ARCHIVE_FORMAT = 'marge-library'`, `LIBRARY_ARCHIVE_VERSION = 1`.
Zip entries (written in sorted path order):

- `manifest.json` — `{ format, version, exported_at, counts, files, content_hash }`.
  `files` maps every other entry path → `{ sha256, size }` (lowercase hex
  SHA-256 of the *uncompressed* bytes). `content_hash` is the SHA-256 of
  the concatenation, over sorted file paths, of `path + "\0" + sha256 + "\n"`.
- `data.json` — canonical snapshot records as compact deterministic JSON
  (sorted keys), with empty sections omitted. Unknown top-level sections
  are rejected on decode.
- `documents/<key>.bin` — original document bytes per `cts_hash`.
- `audio/<key>.bin` — voice bytes per annotation id (omitted entirely when
  `includeAudio: false`; decode then yields an empty `audio`).

Blob keys are percent-encoded into a single path segment (only
`[A-Za-z0-9_-]` pass through), so arbitrary hash/id strings cannot
traverse directories. Encoding is deterministic for the same normalized
snapshot and timestamp (zip entry mtimes derive from `exportedAt`; note
DOS timestamps encode local time, so header bytes can differ across
timezones while decoded content is identical).

Decoding is atomic: the zip central directory is scanned first
(duplicate entries, traversal/absolute/backslash names, unexpected
entries, declared sizes/counts vs. limits — defaults: 512 MiB archive,
256 MiB/entry, 100k entries, 1 GiB total uncompressed — all before any
decompression; zip64 and non-store/deflate methods are rejected), then
manifest format/version (`unsupported_format` / `unsupported_version` for
anything but v1), the manifest file list vs. actual entries,
`content_hash`, every per-file SHA-256, `data.json` shape/section
counts vs. the manifest. Any failure is a typed error with no partial
snapshot. Archive contents are parsed as data only — never executed or
rendered. Checksums guard integrity against corruption; they do not
authenticate a local backup (that is the encrypted-sync layer's job, and
the reason this format must not be treated as a trust boundary).

## Merge / restore semantics

Local-wins, additive, record-level (never field-merged, never deletes):

- Empty existing ⇒ everything from incoming is restored.
- Existing-only keys are always preserved; merge never removes
  unrelated data and never mutates its inputs.
- Same-key differing records keep the existing record whole and report
  a `value_mismatch` conflict with the differing field names.
- Blobs keyed by `cts_hash` / annotation id: identical bytes dedupe;
  different bytes under one key keep the local bytes and report
  `blob_mismatch` with both digests/sizes.
- Shelves union by id; an incoming shelf whose *name* is already taken
  by a different local id is withheld (`shelf_name_collision`) and
  incoming shelf links to it are remapped to the local shelf of that
  name. `bookShelfMap` links otherwise union per document.
- Bookmarks union by id, but the storage unique key
  `(cts_hash, block_index)` also collides across ids
  (`bookmark_block_collision`, local bookmark wins).
- Imported highlights union by id plus the companion-import dedupe key
  (`dedupeKey` from `readingImport`): a different-id record with the
  same dedupe key is withheld (`dedupe_key_collision`).
- Reading records/telemetry/daily-log/import-sources/passage-links use
  the same record-level local-wins rule (counters are **not** summed —
  summing would break idempotence on re-import).
- Idempotent: `merge(merge(E, I), I)` equals `merge(E, I)` (snapshot and
  conflicts). Incoming array order never affects the result or the
  sorted report. Merged `exported_at` is existing's, else incoming's.

`MergePlan.inputFingerprint` (SHA-256 over both normalized inputs with
blobs by digest, excluding `exported_at`) binds a plan to its inputs;
`applyMergePlan` throws `stale_merge_plan` for different inputs and
`invalid_merge_plan` if any recorded part of the plan (conflicts, counts
or added keys) does not match a fresh plan for these inputs.

## Integration notes / assumptions

- The storage layer currently persists canonical CTS documents, not
  necessarily the original EPUB/PDF bytes: the caller must supply
  `documentBytes` from wherever originals are kept (OPFS source files).
  Snapshots without document bytes still round-trip (metadata-only
  backup), and `documents/<hash>.bin` entries are optional.
- `audio` is keyed by annotation id. The caller maps each annotation's
  `audio_opfs_path` to bytes when exporting; on restore those paths in
  snapshot metadata are device-local hints — a restore layer should
  rewrite them to wherever it actually writes the blobs.
- `opfs_cts_path` / `source_opfs_path` are preserved verbatim as data;
  a restore layer must treat them as untrusted labels, not as paths to
  read on the target device.
- Because tombstones are not exported, restoring/merging an older backup
  into a library where an item was deleted will resurrect that item.
  That is backup-restore semantics; libraries needing deletion
  propagation should use sync, not this format.
- Recommended wiring: storage worker builds a `LibrarySnapshot` from its
  tables (+ OPFS blobs) for export; decode → `planLibraryMerge` for UI
  review → `applyMergePlan` → storage worker writes rows and files in a
  single transaction-ish pass keyed by the existing primary keys.