/**
 * Property-based tests for the library-backup domain layer.
 * Budgets come from `src/test/pbt.ts` (`PBT_OPTIONS` / `PBT_HEAVY_OPTIONS`,
 * seed pinned by `src/test/setup.ts`).
 */

import fc from 'fast-check';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { PBT_HEAVY_OPTIONS, PBT_OPTIONS } from '../../test/pbt';
import { chunkOptions, snapshotArb } from './generators';
import {
  canonicalStringify,
  decodeLibraryArchive,
  emptyLibrarySnapshot,
  encodeLibraryArchive,
  inspectLibraryArchive,
  LibraryBackupError,
  mergeLibrarySnapshots,
  normalizeLibrarySnapshot,
  snapshotsEquivalent,
  validateSnapshot,
  type LibrarySnapshot,
} from './index';
import { rebuildZip } from './fixtures';

const FIXED_AT = 1700000000000;

/** Property tests with zip+SHA work need more than the default 20s at CI run budgets. */
const pbtIt = (name: string, fn: () => void) => it(name, fn, 180_000);

const snapshotArbSmall = snapshotArb(32, 2);
const snapshotArbHeavy = snapshotArb(4096, 3);

function nullProtoRecord(entries: [string, unknown][]): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of entries) out[k] = v;
  return out;
}


// ---------------------------------------------------------------------------
// Round-trip / determinism
// ---------------------------------------------------------------------------

describe('libraryBackup round-trip (PBT)', () => {
  for (let chunk = 0; chunk < 5; chunk++) {
    pbtIt(`encode→decode equals the normalized input (ignoring exported_at) (chunk ${chunk + 1}/5)`, () => {
    fc.assert(
      fc.property(snapshotArbSmall, (snap) => {
        const zip = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });
        const decoded = decodeLibraryArchive(zip);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;
        expect(snapshotsEquivalent(decoded.snapshot, snap)).toBe(true);
        expect(decoded.snapshot.exported_at).toBe(FIXED_AT);
        expect(decoded.manifest.counts.documents).toBe(
          normalizeLibrarySnapshot(snap).documents.length,
        );
      }),
      chunkOptions(chunk),
    );
    });
  }

  for (let chunk = 0; chunk < 5; chunk++) {
    pbtIt(`encode is deterministic for the same snapshot and timestamp (chunk ${chunk + 1}/5)`, () => {
    fc.assert(
      fc.property(snapshotArbSmall, (snap) => {
        const a = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });
        const b = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });
        expect(a).toEqual(b);
      }),
      chunkOptions(chunk),
    );
    });
  }

  pbtIt('includeAudio: false drops audio blobs but keeps everything else', () => {
    fc.assert(
      fc.property(snapshotArbSmall, (snap) => {
        const zip = encodeLibraryArchive(snap, { exportedAt: FIXED_AT, includeAudio: false });
        const decoded = decodeLibraryArchive(zip);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;
        expect(Object.keys(decoded.snapshot.audio)).toHaveLength(0);
        expect(decoded.manifest.counts.audioBlobs).toBe(0);
        const withAudioBack = {
          ...decoded.snapshot,
          audio: normalizeLibrarySnapshot(snap).audio,
        };
        expect(snapshotsEquivalent(withAudioBack, snap)).toBe(true);
      }),
      PBT_OPTIONS,
    );
  });
});

// ---------------------------------------------------------------------------
// Secret exclusion
// ---------------------------------------------------------------------------

describe('libraryBackup secret exclusion (PBT)', () => {
  pbtIt('never serializes injected credential-like keys at any level', () => {
    const markerArb = fc
      .stringMatching(/^[a-z]{6,10}$/)
      .map((t) => `ZZMARK${t}ZZ`);
    fc.assert(
      fc.property(snapshotArbSmall, markerArb, (snap, marker) => {
        const normalized = normalizeLibrarySnapshot(snap);
        if (canonicalStringify(normalized).includes(marker)) return; // vacuous
        const dirty: Record<string, unknown> = {
          ...normalized,
          documents: normalized.documents.map((d, i) =>
            i === 0 ? ({ ...d, vault_private_key: marker, token: marker } as unknown) : d,
          ),
          annotations: normalized.annotations.map((a, i) =>
            i === 0
              ? ({
                  ...a,
                  audio_remote_url: marker,
                  refresh_token: marker,
                  anchor: { ...a.anchor, endpoint: marker },
                } as unknown)
              : a,
          ),
          importedHighlights: normalized.importedHighlights.map((h, i) =>
            i === 0 ? ({ ...h, apiToken: marker } as unknown) : h,
          ),
          sessionToken: marker,
          pushSubscription: { endpoint: marker, keys: { auth: marker } },
          deviceIdentity: { private_jwk: { k: marker } },
        };
        const zip = encodeLibraryArchive(dirty as unknown as LibrarySnapshot, { exportedAt: FIXED_AT });
        const files = unzipSync(zip) as Record<string, Uint8Array>;
        const allText = Object.values(files).map((b) => strFromU8(b)).join('\n');
        expect(allText).not.toContain(marker);

        const decoded = decodeLibraryArchive(zip);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;
        expect(canonicalStringify(decoded.snapshot)).not.toContain(marker);
        expect(snapshotsEquivalent(decoded.snapshot, snap)).toBe(true);
      }),
      PBT_OPTIONS,
    );
  });
});

// ---------------------------------------------------------------------------
// Hostile keys
// ---------------------------------------------------------------------------

describe('libraryBackup hostile keys (PBT)', () => {
  pbtIt('__proto__/constructor/toString keys survive round-trip and merge', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('__proto__', 'constructor', 'toString', '__defineGetter__', 'hasOwnProperty', 'valueOf'),
        fc.uint8Array({ minLength: 1, maxLength: 16 }),
        fc.uint8Array({ minLength: 0, maxLength: 16 }),
        (key, docBlob, audioBlob) => {
          const snap = {
            version: 1,
            documents: [{ cts_hash: key, title: 'T', total_blocks: 1, shingle_signature: [], created_at: 1 }],
            annotations: [{
              id: key, doc_hash: key, group_id: 'g', author_id: 'u', type: 'comment',
              anchor: { source_cts_hash: key, block_index: 0, start_offset: 0, end_offset: 1, relative_progress: 0.5, exact: 'x', prefix: '', suffix: '' },
              body_text: 'b', created_at: 1,
              reactions: nullProtoRecord([[key, ['u1']]]),
            }],
            shelves: [{ id: key, name: 'S', created_at: 1 }],
            bookShelfMap: nullProtoRecord([[key, [key]]]),
            documentBytes: nullProtoRecord([[key, docBlob]]),
            audio: nullProtoRecord([[key, audioBlob]]),
          } as unknown as LibrarySnapshot;
          const normalized = normalizeLibrarySnapshot(snap);
          expect(Object.prototype.hasOwnProperty.call(normalized.documentBytes, key)).toBe(true);
          const zip = encodeLibraryArchive(normalized, { exportedAt: FIXED_AT });
          const decoded = decodeLibraryArchive(zip);
          expect(decoded.ok).toBe(true);
          if (!decoded.ok) return;
          expect(snapshotsEquivalent(decoded.snapshot, normalized)).toBe(true);
          expect(Array.from(decoded.snapshot.documentBytes[key])).toEqual(Array.from(docBlob));
          expect(decoded.snapshot.bookShelfMap[key]).toEqual([key]);
          expect(decoded.snapshot.annotations[0].reactions?.[key]).toEqual(['u1']);
          const merged = mergeLibrarySnapshots(emptyLibrarySnapshot(), decoded.snapshot);
          expect(snapshotsEquivalent(merged.snapshot, normalized)).toBe(true);
          expect(Array.from(merged.snapshot.audio[key])).toEqual(Array.from(audioBlob));
          expect(Object.getPrototypeOf({})).toBe(Object.prototype);
        },
      ),
      PBT_OPTIONS,
    );
  });

  pbtIt('out-of-range and dangling mutations are rejected', () => {
    fc.assert(
      fc.property(snapshotArbSmall, fc.integer({ min: 2, max: 9 }), (snap, badProgress) => {
        const normalized = normalizeLibrarySnapshot(snap);
        if (normalized.annotations.length === 0) return;
        const outOfRange = {
          ...normalized,
          annotations: normalized.annotations.map((a, i) =>
            i === 0 ? { ...a, anchor: { ...a.anchor, relative_progress: badProgress } } : a),
        };
        expect(validateSnapshot(outOfRange).ok).toBe(false);
        const dangling = {
          ...normalized,
          annotations: normalized.annotations.map((a, i) =>
            i === 0 ? { ...a, doc_hash: 'definitely-missing-doc' } : a),
        };
        expect(validateSnapshot(dangling).ok).toBe(false);
      }),
      PBT_OPTIONS,
    );
  });
});
// ---------------------------------------------------------------------------
// Corruption / validation
// ---------------------------------------------------------------------------

describe('libraryBackup corruption (PBT)', () => {
  pbtIt('truncation, trailing garbage, and zeroed middles all reject atomically', () => {
    fc.assert(
      fc.property(snapshotArbSmall, fc.integer({ min: 0, max: 100000 }), (snap, seed) => {
        const zip = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });
        const mode = seed % 3;
        let mutated: Uint8Array;
        if (mode === 0) {
          const cut = 1 + (seed % Math.max(1, Math.floor(zip.byteLength / 2)));
          mutated = zip.slice(0, zip.byteLength - cut);
        } else if (mode === 1) {
          mutated = new Uint8Array([...zip, 0x42, 0x42, 0x42]);
        } else {
          mutated = new Uint8Array(zip);
          const start = Math.floor(zip.byteLength * 0.3);
          const pos = start + (seed % Math.max(1, Math.floor(zip.byteLength * 0.4)));
          for (let i = 0; i < 8 && pos + i < mutated.byteLength; i++) mutated[pos + i] = 0;
        }
        const decoded = decodeLibraryArchive(mutated);
        if (mode === 2) {
          // Zeroing random bytes may land in ignored zip-header metadata
          // (e.g. DOS timestamps): decode may then succeed, but the
          // content checksums guarantee the snapshot is unchanged —
          // corruption must never silently yield *different* data.
          if (decoded.ok) {
            expect(snapshotsEquivalent(decoded.snapshot, snap)).toBe(true);
          } else {
            expect(decoded.error).toBeInstanceOf(LibraryBackupError);
          }
        } else {
          expect(decoded.ok).toBe(false);
          if (!decoded.ok) expect(decoded.error).toBeInstanceOf(LibraryBackupError);
        }
        expect(inspectLibraryArchive(mutated.slice(0, 0)).ok).toBe(false);
      }),
      PBT_OPTIONS,
    );
  });

  pbtIt('tampered manifest version rejects as unsupported_version in decode and inspect', () => {
    fc.assert(
      fc.property(snapshotArbSmall, (snap) => {
        const zip = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });
        const tampered = rebuildZip(zip, (files) => {
          const manifest = JSON.parse(strFromU8(files['manifest.json'])) as Record<string, unknown>;
          manifest['version'] = 999;
          files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
          return files;
        });
        const decoded = decodeLibraryArchive(tampered);
        expect(decoded.ok).toBe(false);
        if (!decoded.ok) expect(decoded.error.code).toBe('unsupported_version');
        const inspected = inspectLibraryArchive(tampered);
        expect(inspected.ok).toBe(false);
        if (!inspected.ok) expect(inspected.error.code).toBe('unsupported_version');
      }),
      PBT_OPTIONS,
    );
  });

  pbtIt('tampered checksum and tampered counts reject on decode', () => {
    fc.assert(
      fc.property(snapshotArbSmall, (snap) => {
        const zip = encodeLibraryArchive(snap, { exportedAt: FIXED_AT });

        const badSha = rebuildZip(zip, (files) => {
          const manifest = JSON.parse(strFromU8(files['manifest.json'])) as {
            files: Record<string, { sha256: string }>;
          };
          const path = Object.keys(manifest.files)[0];
          const sha = manifest.files[path].sha256;
          manifest.files[path].sha256 = (sha[0] === 'a' ? 'b' : 'a') + sha.slice(1);
          files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
          return files;
        });
        const shaResult = decodeLibraryArchive(badSha);
        expect(shaResult.ok).toBe(false);
        if (!shaResult.ok) expect(shaResult.error.code).toBe('checksum_mismatch');

        const badCount = rebuildZip(zip, (files) => {
          const manifest = JSON.parse(strFromU8(files['manifest.json'])) as {
            counts: Record<string, number>;
          };
          manifest.counts['annotations'] = manifest.counts['annotations'] + 1;
          files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
          return files;
        });
        const countResult = decodeLibraryArchive(badCount);
        expect(countResult.ok).toBe(false);
        if (!countResult.ok) expect(countResult.error.code).toBe('count_mismatch');
      }),
      PBT_OPTIONS,
    );
  });
});

// ---------------------------------------------------------------------------
// Heavy sanity: larger blobs under the heavy budget
// ---------------------------------------------------------------------------

describe('libraryBackup heavy round-trip + merge (PBT_HEAVY)', () => {
  pbtIt('round-trips and merges snapshots with kilobyte-scale blobs', () => {
    fc.assert(
      fc.property(snapshotArbHeavy, snapshotArbHeavy, (e, i) => {
        const zip = encodeLibraryArchive(i, { exportedAt: FIXED_AT });
        const decoded = decodeLibraryArchive(zip);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) return;
        expect(snapshotsEquivalent(decoded.snapshot, i)).toBe(true);
        // Re-encoding the decoded snapshot reproduces the exact bytes.
        expect(encodeLibraryArchive(decoded.snapshot, { exportedAt: FIXED_AT })).toEqual(zip);

        const first = mergeLibrarySnapshots(e, decoded.snapshot);
        const second = mergeLibrarySnapshots(first.snapshot, decoded.snapshot);
        expect(snapshotsEquivalent(second.snapshot, first.snapshot)).toBe(true);
        expect(snapshotsEquivalent(mergeLibrarySnapshots(emptyLibrarySnapshot(), i).snapshot, i)).toBe(
          true,
        );
      }),
      PBT_HEAVY_OPTIONS,
    );
  });
});
