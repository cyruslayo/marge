/**
 * Example-based tests for the library-backup domain layer: a small
 * archive fixture, corrupt-archive rejections, a cross-key conflict
 * merge, shelf/bookmark/highlight collisions, secret exclusion, and
 * round-trip-into-empty equality. Property-based coverage lives in
 * `libraryBackup.pbt.test.ts`.
 */

import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  applyMergePlan,
  canonicalStringify,
  decodeLibraryArchive,
  emptyLibrarySnapshot,
  encodeLibraryArchive,
  inspectLibraryArchive,
  LIBRARY_ARCHIVE_FORMAT,
  LibraryBackupError,
  mergeLibrarySnapshots,
  normalizeLibrarySnapshot,
  planLibraryMerge,
  restoreIntoEmpty,
  sha256Hex,
  snapshotsEquivalent,
  validateSnapshot,
  type LibrarySnapshot,
} from './index';
import { buildStoredZip, exampleLibrarySnapshot, rebuildZip } from './fixtures';

const FIXED_AT = 1700000000000;

function encodeExample(): Uint8Array {
  return encodeLibraryArchive(exampleLibrarySnapshot(), { exportedAt: FIXED_AT });
}

function expectErrorCode(result: { ok: boolean; error?: LibraryBackupError }, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error?.code).toBe(code);
}

describe('sha256Hex known-answer vectors', () => {
  it('matches FIPS 180-4 vectors', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });
});

describe('example archive fixture', () => {
  it('produces the documented zip layout and manifest', () => {
    const zip = encodeExample();
    const files = unzipSync(zip) as Record<string, Uint8Array>;
    expect(Object.keys(files).sort()).toEqual([
      'audio/ann-voice-1.bin',
      'data.json',
      'documents/doc-left-hand.bin',
      'documents/doc-orientalism.bin',
      'manifest.json',
    ]);
    const manifest = JSON.parse(strFromU8(files['manifest.json'])) as {
      format: string;
      version: number;
      exported_at: number;
      counts: Record<string, number>;
      files: Record<string, { sha256: string; size: number }>;
      content_hash: string;
    };
    expect(manifest.format).toBe(LIBRARY_ARCHIVE_FORMAT);
    expect(manifest.version).toBe(1);
    expect(manifest.exported_at).toBe(FIXED_AT);
    expect(manifest.counts).toMatchObject({
      documents: 2,
      annotations: 2,
      bookmarks: 1,
      shelves: 2,
      bookShelfLinks: 3,
      passageLinks: 1,
      readingRecords: 1,
      documentBlobs: 2,
      audioBlobs: 1,
    });
    // content_hash recomputed independently from the file list.
    const material = Object.keys(manifest.files)
      .sort()
      .map((p) => `${p}\u0000${manifest.files[p].sha256}\n`)
      .join('');
    expect(manifest.content_hash).toBe(sha256Hex(material));
    for (const [path, entry] of Object.entries(manifest.files)) {
      expect(sha256Hex(files[path])).toBe(entry.sha256);
      expect(files[path].byteLength).toBe(entry.size);
    }
    const data = JSON.parse(strFromU8(files['data.json'])) as Record<string, unknown>;
    expect(data['version']).toBe(1);
    // Empty optional sections are omitted from data.json.
    expect(data['readingDailyLog']).toBeDefined();
    expect(Array.isArray(data['documents'])).toBe(true);
  });

  it('round-trips into an equal snapshot and inspects without data', () => {
    const zip = encodeExample();
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(snapshotsEquivalent(decoded.snapshot, exampleLibrarySnapshot())).toBe(true);
    expect(decoded.snapshot.exported_at).toBe(FIXED_AT);
    expect(Array.from(decoded.snapshot.documentBytes['doc-orientalism'])).toEqual(
      Array.from(exampleLibrarySnapshot().documentBytes['doc-orientalism']),
    );
    expect(decoded.snapshot.audio['ann-voice-1']).toBeInstanceOf(Uint8Array);

    const inspected = inspectLibraryArchive(zip);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    expect(inspected.info.version).toBe(1);
    expect(inspected.info.exported_at).toBe(FIXED_AT);
    expect(inspected.info.counts.documents).toBe(2);
    expect(inspected.info.entries).toBe(5);
    expect('snapshot' in inspected.info).toBe(false);
  });

  it('is deterministic for the same snapshot and timestamp', () => {
    expect(encodeExample()).toEqual(encodeExample());
  });

  it('round-trips an empty library', () => {
    const zip = encodeLibraryArchive(emptyLibrarySnapshot(), { exportedAt: FIXED_AT });
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(snapshotsEquivalent(decoded.snapshot, emptyLibrarySnapshot())).toBe(true);
    expect(Object.keys(unzipSync(zip))).toEqual(
      expect.arrayContaining(['manifest.json', 'data.json']),
    );
  });

  it('omits audio blobs (but keeps metadata) when includeAudio is false', () => {
    const zip = encodeLibraryArchive(exampleLibrarySnapshot(), {
      exportedAt: FIXED_AT,
      includeAudio: false,
    });
    expect(Object.keys(unzipSync(zip))).not.toContain('audio/ann-voice-1.bin');
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(Object.keys(decoded.snapshot.audio)).toHaveLength(0);
    expect(decoded.manifest.counts.audioBlobs).toBe(0);
    expect(
      decoded.snapshot.annotations.find((a) => a.id === 'ann-voice-1')?.audio_opfs_path,
    ).toBe('audio/ann-voice-1.opus');
  });

  it('round-trips hostile blob keys via percent-encoding', () => {
    const snap = normalizeLibrarySnapshot({
      documents: [
        { cts_hash: 'a/b/../ünïcode 👍 %.bin', title: 'T', total_blocks: 0, shingle_signature: [], created_at: 1 },
        { cts_hash: '..', title: 'Dots', total_blocks: 0, shingle_signature: [], created_at: 1 },
      ],
      documentBytes: { 'a/b/../ünïcode 👍 %.bin': new Uint8Array([1, 2]), '..': new Uint8Array([3]) },
    });
    const zip = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });
    const names = Object.keys(unzipSync(zip));
    expect(names.some((n) => n.includes('..'))).toBe(false);
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(Array.from(decoded.snapshot.documentBytes['..'])).toEqual([3]);
    expect(snapshotsEquivalent(decoded.snapshot, snap)).toBe(true);
  });
});

describe('secret exclusion (allowlist)', () => {
  it('strips credentials/tokens/private keys/junk at every level', () => {
    const marker = 'TOPSECRET-MARKER-12345';
    const base = exampleLibrarySnapshot();
    const dirty: Record<string, unknown> = {
      ...base,
      documents: base.documents.map((d, i) =>
        i === 0 ? ({ ...d, readwise_token: marker, pushEndpoint: marker } as unknown) : d,
      ),
      annotations: base.annotations.map((a, i) =>
        i === 0
          ? ({
              ...a,
              audio_remote_url: marker,
              signature: marker,
              hlc: '99-marker',
              anchor: { ...a.anchor, signer_private_jwk: { k: marker } },
            } as unknown)
          : a,
      ),
      importedHighlights: base.importedHighlights.map((h) => ({
        ...h,
        refreshToken: marker,
      })),
      apiToken: marker,
      vault: { private_key: marker },
      deviceIdentity: { private_jwk: { k: marker } },
    };

    const zip = encodeLibraryArchive(dirty as unknown as LibrarySnapshot, { exportedAt: FIXED_AT });
    const files = unzipSync(zip) as Record<string, Uint8Array>;
    const allEntryText = Object.values(files).map((b) => strFromU8(b)).join('\n');
    expect(allEntryText).not.toContain(marker);
    expect(allEntryText).not.toContain('99-marker');

    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(canonicalStringify(decoded.snapshot)).not.toContain(marker);
    // Allowlisted data survives untouched.
    expect(snapshotsEquivalent(decoded.snapshot, exampleLibrarySnapshot())).toBe(true);
  });
});

describe('corrupt archive rejection', () => {
  it('rejects truncated and byte-flipped archives with no partial snapshot', () => {
    const zip = encodeExample();
    const truncated = decodeLibraryArchive(zip.slice(0, zip.byteLength - 8));
    expect(truncated.ok).toBe(false);

    const flipped = new Uint8Array(zip);
    const at = Math.floor(flipped.byteLength / 2);
    flipped[at] = flipped[at] ^ 0xff;
    const corrupted = decodeLibraryArchive(flipped);
    expect(corrupted.ok).toBe(false);
    if (!corrupted.ok) expect(corrupted.error).toBeInstanceOf(LibraryBackupError);
  });

  it('rejects an unsupported manifest version (and older zero)', () => {
    const newer = rebuildZip(encodeExample(), (files) => {
      const manifest = JSON.parse(strFromU8(files['manifest.json'])) as Record<string, unknown>;
      manifest['version'] = 999;
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
      return files;
    });
    expectErrorCode(decodeLibraryArchive(newer), 'unsupported_version');
    expectErrorCode(inspectLibraryArchive(newer), 'unsupported_version');

    const zero = rebuildZip(encodeExample(), (files) => {
      const manifest = JSON.parse(strFromU8(files['manifest.json'])) as Record<string, unknown>;
      manifest['version'] = 0;
      manifest['format'] = 'something-else';
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
      return files;
    });
    expect(decodeLibraryArchive(zero).ok).toBe(false);
  });

  it('rejects a tampered per-file checksum', () => {
    const tampered = rebuildZip(encodeExample(), (files) => {
      const manifest = JSON.parse(strFromU8(files['manifest.json'])) as {
        files: Record<string, { sha256: string }>;
      };
      const path = Object.keys(manifest.files)[0];
      const sha = manifest.files[path].sha256;
      manifest.files[path].sha256 = (sha[0] === 'a' ? 'b' : 'a') + sha.slice(1);
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
      return files;
    });
    // Note: the content_hash no longer matches the edited file list,
    // which is itself reported as a checksum mismatch.
    expectErrorCode(decodeLibraryArchive(tampered), 'checksum_mismatch');
  });

  it('rejects tampered data.json content via checksum', () => {
    const tampered = rebuildZip(encodeExample(), (files) => {
      const text = strFromU8(files['data.json']);
      const at = text.indexOf('Orientalism');
      files['data.json'] = new TextEncoder().encode(
        `${text.slice(0, at)}X${text.slice(at + 1)}`,
      );
      return files;
    });
    expectErrorCode(decodeLibraryArchive(tampered), 'checksum_mismatch');
  });

  it('rejects tampered counts on decode but passes shallow inspect', () => {
    const tampered = rebuildZip(encodeExample(), (files) => {
      const manifest = JSON.parse(strFromU8(files['manifest.json'])) as {
        counts: Record<string, number>;
      };
      manifest.counts['documents'] = 99;
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
      return files;
    });
    expectErrorCode(decodeLibraryArchive(tampered), 'count_mismatch');
    const inspected = inspectLibraryArchive(tampered);
    expect(inspected.ok).toBe(true); // shallow: counts are the manifest's claim
  });

  it('rejects duplicate zip entries and path traversal names', () => {
    const zip = encodeExample();
    const files = unzipSync(zip) as Record<string, Uint8Array>;
    const entries = Object.entries(files);

    const dup = buildStoredZip([...entries, ['data.json', files['data.json']] as const]);
    expectErrorCode(decodeLibraryArchive(dup), 'duplicate_entry');

    const traversal = buildStoredZip([...entries, ['../evil.bin', new Uint8Array([1])] as const]);
    expectErrorCode(decodeLibraryArchive(traversal), 'path_traversal');

    const unexpected = buildStoredZip([...entries, ['notes.txt', new Uint8Array([1])] as const]);
    expectErrorCode(decodeLibraryArchive(unexpected), 'unexpected_entry');
  });

  it('enforces decode limits before decompression', () => {
    const zip = encodeExample();
    expectErrorCode(decodeLibraryArchive(zip, { maxArchiveBytes: 10 }), 'archive_too_large');
    expectErrorCode(decodeLibraryArchive(zip, { maxEntries: 1 }), 'too_many_entries');
    expectErrorCode(decodeLibraryArchive(zip, { maxEntryBytes: 16 }), 'entry_too_large');
  });

  it('rejects malformed snapshots with typed errors', () => {
    expect(validateSnapshot(null).ok).toBe(false);
    expect(validateSnapshot({ documents: [{ cts_hash: 42 }] }).ok).toBe(false);
    const future = validateSnapshot({ version: 2, documents: [] });
    expect(future.ok).toBe(false);
    if (!future.ok) expect(future.error.code).toBe('unsupported_version');
    expect(() =>
      encodeLibraryArchive({ documents: 'nope' } as unknown as LibrarySnapshot),
    ).toThrow(LibraryBackupError);
  });
});

describe('cross-key conflict merge (local wins, conflicts reported)', () => {
  it('keeps local document/annotation/blob values and reports sorted conflicts', () => {
    const existing = normalizeLibrarySnapshot({
      documents: [
        { cts_hash: 'doc-1', title: 'Local title', author: 'Local Author', total_blocks: 10, shingle_signature: [1], created_at: 100 },
      ],
      annotations: [
        {
          id: 'ann-1', doc_hash: 'doc-1', group_id: 'g', author_id: 'me', type: 'comment',
          anchor: { source_cts_hash: 'doc-1', block_index: 1, start_offset: 0, end_offset: 3, relative_progress: 0.1, exact: 'abc', prefix: '', suffix: '' },
          body_text: 'local note', created_at: 100,
        },
      ],
      documentBytes: { 'doc-1': new Uint8Array([1, 1, 1]) },
      audio: { 'ann-1': new Uint8Array([7, 7]) },
    });
    const incoming = normalizeLibrarySnapshot({
      documents: [
        { cts_hash: 'doc-1', title: 'Incoming title', total_blocks: 10, shingle_signature: [1], created_at: 100 },
        { cts_hash: 'doc-2', title: 'Brand new', total_blocks: 5, shingle_signature: [2], created_at: 200 },
      ],
      annotations: [
        {
          id: 'ann-1', doc_hash: 'doc-1', group_id: 'g', author_id: 'me', type: 'comment',
          anchor: { source_cts_hash: 'doc-1', block_index: 1, start_offset: 0, end_offset: 3, relative_progress: 0.1, exact: 'abc', prefix: '', suffix: '' },
          body_text: 'incoming note', created_at: 100,
        },
      ],
      documentBytes: { 'doc-1': new Uint8Array([2, 2, 2, 2]), 'doc-2': new Uint8Array([9]) },
      audio: { 'ann-1': new Uint8Array([8]) },
    });

    const outcome = mergeLibrarySnapshots(existing, incoming);
    expect(outcome.snapshot.documents.map((d) => d.cts_hash)).toEqual(['doc-1', 'doc-2']);
    expect(outcome.snapshot.documents[0].title).toBe('Local title');
    expect(outcome.snapshot.annotations[0].body_text).toBe('local note');
    expect(Array.from(outcome.snapshot.documentBytes['doc-1'])).toEqual([1, 1, 1]);
    expect(Array.from(outcome.snapshot.audio['ann-1'])).toEqual([7, 7]);
    expect(Array.from(outcome.snapshot.documentBytes['doc-2'])).toEqual([9]);

    const bySection = new Map(outcome.conflicts.map((c) => [`${c.section}:${c.key}`, c]));
    expect(bySection.get('documents:doc-1')).toMatchObject({
      kind: 'value_mismatch',
      fields: ['author', 'title'],
    });
    expect(bySection.get('annotations:ann-1')).toMatchObject({
      kind: 'value_mismatch',
      fields: ['body_text'],
    });
    expect(bySection.get('documentBytes:doc-1')).toMatchObject({
      kind: 'blob_mismatch',
      existingSha256: sha256Hex(new Uint8Array([1, 1, 1])),
      incomingSha256: sha256Hex(new Uint8Array([2, 2, 2, 2])),
      existingSize: 3,
      incomingSize: 4,
    });
    expect(bySection.get('audio:ann-1')?.kind).toBe('blob_mismatch');
    expect(outcome.plan.counts.documents).toEqual({ added: 1, unchanged: 0, conflicts: 1 });
    expect(outcome.plan.addedKeys.documents).toEqual(['doc-2']);
    // Report is sorted by (section, key, kind).
    const keys = outcome.conflicts.map((c) => `${c.section}${c.key}${c.kind}`);
    expect(keys).toEqual([...keys].sort());
  });

  it('remaps shelf links on a shelf-name collision', () => {
    const doc = (cts_hash: string) => ({ cts_hash, title: cts_hash, total_blocks: 1, shingle_signature: [], created_at: 1 });
    const existing = normalizeLibrarySnapshot({
      documents: [doc('doc-1'), doc('doc-2')],
      shelves: [{ id: 'shelf-local', name: 'Theory', created_at: 1 }],
      bookShelfMap: { 'doc-1': ['shelf-local'] },
    });
    const incoming = normalizeLibrarySnapshot({
      documents: [doc('doc-1'), doc('doc-2')],
      shelves: [{ id: 'shelf-incoming', name: 'Theory', created_at: 2 }],
      bookShelfMap: { 'doc-1': ['shelf-incoming'], 'doc-2': ['shelf-incoming'] },
    });
    const outcome = mergeLibrarySnapshots(existing, incoming);
    expect(outcome.snapshot.shelves).toEqual([{ id: 'shelf-local', name: 'Theory', created_at: 1 }]);
    expect(outcome.snapshot.bookShelfMap).toEqual({
      'doc-1': ['shelf-local'],
      'doc-2': ['shelf-local'],
    });
    expect(outcome.conflicts).toEqual([
      expect.objectContaining({
        section: 'shelves',
        key: 'shelf-incoming',
        kind: 'shelf_name_collision',
        existingId: 'shelf-local',
        incomingId: 'shelf-incoming',
      }),
    ]);
  });

  it('withholds a same-block bookmark under a different id', () => {
    const doc1 = { cts_hash: 'doc-1', title: 'Doc 1', total_blocks: 1, shingle_signature: [], created_at: 1 };
    const existing = normalizeLibrarySnapshot({
      documents: [doc1],
      bookmarks: [
        { id: 'bm-local', cts_hash: 'doc-1', block_index: 7, chapter_index: 0, snippet: 'local ribbon', created_at: 1 },
      ],
    });
    const incoming = normalizeLibrarySnapshot({
      documents: [doc1],
      bookmarks: [
        { id: 'bm-incoming', cts_hash: 'doc-1', block_index: 7, chapter_index: 0, snippet: 'incoming ribbon', created_at: 2 },
        { id: 'bm-new', cts_hash: 'doc-1', block_index: 8, chapter_index: 0, snippet: 'new ribbon', created_at: 3 },
      ],
    });
    const outcome = mergeLibrarySnapshots(existing, incoming);
    expect(outcome.snapshot.bookmarks.map((b) => b.id)).toEqual(['bm-local', 'bm-new']);
    expect(outcome.conflicts).toEqual([
      expect.objectContaining({
        section: 'bookmarks',
        key: 'bm-incoming',
        kind: 'bookmark_block_collision',
        existingId: 'bm-local',
        incomingId: 'bm-incoming',
      }),
    ]);
  });

  it('withholds an imported highlight colliding on dedupe key under a different id', () => {
    const existing = normalizeLibrarySnapshot({
      importedHighlights: [
        { id: 'local-1', sourceKind: 'readwise-csv', externalKey: '42', kind: 'highlight', quote: 'q', note: 'local note' },
      ],
    });
    const incoming = normalizeLibrarySnapshot({
      importedHighlights: [
        { id: 'imported:readwise-csv:42', sourceKind: 'readwise-csv', externalKey: '42', kind: 'highlight', quote: 'q', note: 'incoming note' },
      ],
    });
    const outcome = mergeLibrarySnapshots(existing, incoming);
    expect(outcome.snapshot.importedHighlights.map((h) => h.id)).toEqual(['local-1']);
    expect(outcome.conflicts).toEqual([
      expect.objectContaining({
        section: 'importedHighlights',
        kind: 'dedupe_key_collision',
        existingId: 'local-1',
      }),
    ]);
  });
});

describe('merge laws (examples)', () => {
  it('round-trip into empty restores the snapshot', () => {
    const zip = encodeExample();
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const restored = restoreIntoEmpty(decoded.snapshot);
    expect(snapshotsEquivalent(restored.snapshot, exampleLibrarySnapshot())).toBe(true);
    expect(restored.conflicts).toEqual([]);
    expect(restored.plan.counts.documents.added).toBe(2);
  });

  it('is idempotent and permutation-independent on a small case', () => {
    const base = exampleLibrarySnapshot();
    const existing = normalizeLibrarySnapshot({
      documents: [
        { cts_hash: 'doc-orientalism', title: 'Local rename', total_blocks: 1, shingle_signature: [], created_at: 1 },
        { cts_hash: 'doc-local-only', title: 'Keep me', total_blocks: 1, shingle_signature: [], created_at: 1 },
      ],
    });
    const first = mergeLibrarySnapshots(existing, base);
    const second = mergeLibrarySnapshots(first.snapshot, base);
    expect(snapshotsEquivalent(second.snapshot, first.snapshot, { ignoreExportedAt: false })).toBe(true);
    expect(second.conflicts).toEqual(first.conflicts);
    expect(first.snapshot.documents.map((d) => d.cts_hash)).toContain('doc-local-only');

    const permuted = {
      ...base,
      documents: [...base.documents].reverse(),
      annotations: [...base.annotations].reverse(),
      shelves: [...base.shelves].reverse(),
      documentBytes: Object.fromEntries(Object.entries(base.documentBytes).reverse()),
    } as LibrarySnapshot;
    const permutedOutcome = mergeLibrarySnapshots(existing, permuted);
    expect(snapshotsEquivalent(permutedOutcome.snapshot, first.snapshot)).toBe(true);
    expect(permutedOutcome.conflicts).toEqual(first.conflicts);
  });

  it('plan + apply equals merge, and stale/tampered plans are rejected', () => {
    const existing = normalizeLibrarySnapshot({
      documents: [{ cts_hash: 'd1', title: 'Local', total_blocks: 1, shingle_signature: [], created_at: 1 }],
    });
    const incoming = normalizeLibrarySnapshot({
      documents: [{ cts_hash: 'd1', title: 'Incoming', total_blocks: 1, shingle_signature: [], created_at: 1 }],
    });
    const plan = planLibraryMerge(existing, incoming);
    const applied = applyMergePlan(existing, incoming, plan);
    expect(snapshotsEquivalent(applied, mergeLibrarySnapshots(existing, incoming).snapshot)).toBe(true);

    const otherIncoming = normalizeLibrarySnapshot({
      documents: [{ cts_hash: 'd2', title: 'Other', total_blocks: 1, shingle_signature: [], created_at: 1 }],
    });
    expect(() => applyMergePlan(existing, otherIncoming, plan)).toThrow(
      expect.objectContaining({ code: 'stale_merge_plan' }),
    );
    const tampered = { ...plan, conflicts: [] };
    expect(() => applyMergePlan(existing, incoming, tampered)).toThrow(
      expect.objectContaining({ code: 'invalid_merge_plan' }),
    );
  });

  it('malformed merge inputs throw typed errors and mutate nothing', () => {
    const existing = exampleLibrarySnapshot();
    const before = canonicalStringify(normalizeLibrarySnapshot(existing));
    const malformed = { documents: [{ cts_hash: 123 }] } as unknown as LibrarySnapshot;
    expect(() => mergeLibrarySnapshots(existing, malformed)).toThrow(LibraryBackupError);
    expect(canonicalStringify(normalizeLibrarySnapshot(existing))).toBe(before);
    expect(
      canonicalStringify(normalizeLibrarySnapshot(mergeLibrarySnapshots(existing, exampleLibrarySnapshot()).snapshot)),
    ).toBe(before);
  });
});