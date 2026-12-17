/**
 * Regression tests for the adversarial-review findings:
 * semantic range/format/referential validation, duplicate primary-key
 * policy (reject in archives, recency in merge inputs), hostile
 * "__proto__"-family keys, and full merge-plan validation.
 */

import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  applyMergePlan,
  canonicalStringify,
  decodeLibraryArchive,
  emptyLibrarySnapshot,
  encodeLibraryArchive,
  mergeLibrarySnapshots,
  normalizeLibrarySnapshot,
  planLibraryMerge,
  sha256Hex,
  snapshotsEquivalent,
  validateSnapshot,
  type LibrarySnapshot,
} from './index';
import { exampleLibrarySnapshot, rebuildZip } from './fixtures';

const FIXED_AT = 1700000000000;

const baseDoc = {
  cts_hash: 'doc-1',
  title: 'Doc One',
  total_blocks: 10,
  shingle_signature: [1],
  created_at: 1,
};

function baseAnnotation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ann-1',
    doc_hash: 'doc-1',
    group_id: 'g',
    author_id: 'u',
    type: 'comment',
    anchor: {
      source_cts_hash: 'doc-1',
      block_index: 1,
      start_offset: 0,
      end_offset: 3,
      relative_progress: 0.5,
      exact: 'abc',
      prefix: '',
      suffix: '',
    },
    body_text: 'note',
    created_at: 1,
    ...overrides,
  };
}

function expectInvalid(snapshot: unknown, pathFragment: string): void {
  const result = validateSnapshot(snapshot);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.code).toBe('invalid_snapshot');
  expect(result.error.path ?? '').toContain(pathFragment);
}

describe('semantic validation regressions', () => {
  it('accepts boundary values (progress 0/100, ratio 0/1, leap day, equal offsets)', () => {
    const ok = validateSnapshot({
      documents: [baseDoc],
      annotations: [
        baseAnnotation({
          anchor: {
            source_cts_hash: 'doc-1', block_index: 0, start_offset: 3, end_offset: 3,
            relative_progress: 1, exact: '', prefix: '', suffix: '',
          },
        }),
      ],
      readingRecords: [{ cts_hash: 'doc-1', progress_pct: 100, chapter_ratio: 0 }],
      readingDailyLog: [{ day_key: '2024-02-29', seconds_read: 0, blocks_read: 0, updated_at: 1 }],
      readingTelemetry: [{ cts_hash: 'doc-1', block_index: 0, dwell_ms: 0, reread_count: 0, updated_at: 1 }],
    });
    expect(ok.ok).toBe(true);
  });

  it('rejects out-of-range anchor relative_progress', () => {
    expectInvalid(
      {
        documents: [baseDoc],
        annotations: [baseAnnotation({
          anchor: { ...(baseAnnotation()['anchor'] as Record<string, unknown>), relative_progress: 5 },
        })],
      },
      'relative_progress',
    );
    expectInvalid(
      {
        documents: [baseDoc],
        annotations: [baseAnnotation({
          anchor: { ...(baseAnnotation()['anchor'] as Record<string, unknown>), relative_progress: -0.1 },
        })],
      },
      'relative_progress',
    );
  });

  it('rejects start_offset greater than end_offset', () => {
    expectInvalid(
      {
        documents: [baseDoc],
        annotations: [baseAnnotation({
          anchor: { ...(baseAnnotation()['anchor'] as Record<string, unknown>), start_offset: 9, end_offset: 3 },
        })],
      },
      'end_offset',
    );
  });

  it('rejects malformed and impossible day_key values', () => {
    for (const day_key of ['not-a-date', '2023-02-29', '2024-13-01', '2024-1-01', '2024-04-31']) {
      expectInvalid(
        { readingDailyLog: [{ day_key, seconds_read: 1, blocks_read: 1, updated_at: 1 }] },
        'day_key',
      );
    }
  });

  it('rejects negative seconds_read and dwell_ms', () => {
    expectInvalid(
      { readingDailyLog: [{ day_key: '2024-01-01', seconds_read: -1, blocks_read: 1, updated_at: 1 }] },
      'seconds_read',
    );
    expectInvalid(
      {
        documents: [baseDoc],
        readingTelemetry: [{ cts_hash: 'doc-1', block_index: 0, dwell_ms: -5, reread_count: 0, updated_at: 1 }],
      },
      'dwell_ms',
    );
  });

  it('rejects out-of-range progress_pct and chapter_ratio', () => {
    expectInvalid({ documents: [baseDoc], readingRecords: [{ cts_hash: 'doc-1', progress_pct: -3 }] }, 'progress_pct');
    expectInvalid({ documents: [baseDoc], readingRecords: [{ cts_hash: 'doc-1', progress_pct: 101 }] }, 'progress_pct');
    expectInvalid({ documents: [baseDoc], readingRecords: [{ cts_hash: 'doc-1', chapter_ratio: 1.5 }] }, 'chapter_ratio');
  });

  it('rejects dangling document and shelf references', () => {
    expectInvalid({ documents: [baseDoc], annotations: [baseAnnotation({ doc_hash: 'ghost-doc' })] }, 'doc_hash');
    expectInvalid(
      { documents: [baseDoc], bookmarks: [{ id: 'b1', cts_hash: 'ghost', block_index: 0, chapter_index: 0, snippet: 's', created_at: 1 }] },
      'cts_hash',
    );
    expectInvalid({ documents: [baseDoc], readingRecords: [{ cts_hash: 'ghost' }] }, 'cts_hash');
    expectInvalid(
      { documents: [baseDoc], readingTelemetry: [{ cts_hash: 'ghost', block_index: 0, dwell_ms: 1, reread_count: 0, updated_at: 1 }] },
      'cts_hash',
    );
    expectInvalid(
      {
        documents: [baseDoc],
        passageLinks: [{
          id: 'l1', from_doc_hash: 'doc-1', from_block_index: 0, from_exact: 'a',
          to_doc_hash: 'ghost', to_block_index: 0, to_exact: 'b', created_at: 1,
        }],
      },
      'to_doc_hash',
    );
    expectInvalid(
      {
        documents: [baseDoc],
        shelves: [{ id: 's1', name: 'S', created_at: 1 }],
        bookShelfMap: { ghost: ['s1'] },
      },
      'bookShelfMap',
    );
    expectInvalid(
      {
        documents: [baseDoc],
        bookShelfMap: { 'doc-1': ['ghost-shelf'] },
      },
      'bookShelfMap',
    );
    expectInvalid(
      { documents: [baseDoc], documentBytes: { ghost: new Uint8Array([1]) } },
      'documentBytes',
    );
    expectInvalid(
      { documents: [baseDoc], audio: { 'ghost-ann': new Uint8Array([1]) } },
      'audio',
    );
  });

  it('allows documented external references (anchor source edition, import source book)', () => {
    const ok = validateSnapshot({
      documents: [baseDoc],
      annotations: [baseAnnotation({
        anchor: { ...(baseAnnotation()['anchor'] as Record<string, unknown>), source_cts_hash: 'external-edition' },
      })],
      importSources: [{ id: 'src1', sourceKind: 'readwise-csv', cts_hash: 'external-book' }],
    });
    expect(ok.ok).toBe(true);
  });

  it('rejects the same semantic violations inside a decoded archive', () => {
    const zip = rebuildZip(
      encodeLibraryArchive(exampleLibrarySnapshot(), { exportedAt: FIXED_AT }),
      (files) => {
        const data = JSON.parse(strFromU8(files['data.json'])) as Record<string, any>;
        data['annotations'][0]['anchor']['relative_progress'] = 5;
        const dataBytes = new TextEncoder().encode(JSON.stringify(data));
        files['data.json'] = dataBytes;
        const manifest = JSON.parse(strFromU8(files['manifest.json'])) as Record<string, any>;
        manifest['files']['data.json'] = { sha256: sha256Hex(dataBytes), size: dataBytes.byteLength };
        manifest['content_hash'] = sha256Hex(
          Object.keys(manifest['files']).sort()
            .map((p) => `${p}\u0000${manifest['files'][p]['sha256']}\n`).join(''),
        );
        files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
        return files;
      },
    );
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) expect(decoded.error.code).toBe('invalid_snapshot');
  });
});

describe('duplicate primary-key policy regressions', () => {
  it('decode rejects archives containing duplicate primary keys', () => {
    const zip = rebuildZip(
      encodeLibraryArchive(exampleLibrarySnapshot(), { exportedAt: FIXED_AT }),
      (files) => {
        const data = JSON.parse(strFromU8(files['data.json'])) as Record<string, any>;
        data['documents'].push({ ...data['documents'][0], title: 'aaa duplicate' });
        const dataBytes = new TextEncoder().encode(JSON.stringify(data));
        files['data.json'] = dataBytes;
        const manifest = JSON.parse(strFromU8(files['manifest.json'])) as Record<string, any>;
        manifest['files']['data.json'] = { sha256: sha256Hex(dataBytes), size: dataBytes.byteLength };
        manifest['counts']['documents'] = data['documents'].length;
        manifest['content_hash'] = sha256Hex(
          Object.keys(manifest['files']).sort()
            .map((p) => `${p}\u0000${manifest['files'][p]['sha256']}\n`).join(''),
        );
        files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
        return files;
      },
    );
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) {
      expect(decoded.error.code).toBe('duplicate_record');
      expect(decoded.error.path).toBe('documents');
    }
  });

  it('merge inputs resolve duplicates by latest stamp, not lexicographic order', () => {
    const older = baseAnnotation({ body_text: 'old text', updated_at: 100, created_at: 100 });
    const newer = baseAnnotation({ body_text: 'new text', updated_at: 200, created_at: 100 });
    for (const order of [[older, newer], [newer, older]]) {
      const normalized = normalizeLibrarySnapshot({ documents: [baseDoc], annotations: order });
      expect(normalized.annotations).toHaveLength(1);
      expect(normalized.annotations[0].body_text).toBe('new text');
    }
  });

  it('recency resolution prefers the latest reading progress state', () => {
    const normalized = normalizeLibrarySnapshot({
      documents: [baseDoc],
      readingRecords: [
        { cts_hash: 'doc-1', progress_updated_at: 1, progress_pct: 99 },
        { cts_hash: 'doc-1', progress_updated_at: 2, progress_pct: 10 },
      ],
    });
    expect(normalized.readingRecords).toEqual([
      { cts_hash: 'doc-1', progress_updated_at: 2, progress_pct: 10 },
    ]);
  });

  it('breaks stamp ties deterministically by canonical record', () => {
    const normalized = normalizeLibrarySnapshot({
      documents: [
        { ...baseDoc, title: 'bbb' },
        { ...baseDoc, title: 'aaa' },
      ],
    });
    expect(normalized.documents).toHaveLength(1);
    expect(normalized.documents[0].title).toBe('aaa');
  });

  it('validateSnapshot honours the reject policy when asked', () => {
    const dup = { documents: [baseDoc, { ...baseDoc, title: 'copy' }] };
    expect(validateSnapshot(dup).ok).toBe(true);
    const rejected = validateSnapshot(dup, { duplicatePolicy: 'reject' });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe('duplicate_record');
  });
});

function nullProtoRecord(entries: [string, unknown][]): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of entries) out[k] = v;
  return out;
}

describe('hostile key regressions', () => {
  it('preserves "__proto__"/"constructor" keys through normalize→encode→decode→merge', () => {
    const key = '__proto__';
    const raw = {
      version: 1,
      documents: [
        { cts_hash: key, title: 'Hostile', total_blocks: 1, shingle_signature: [], created_at: 1 },
        { cts_hash: 'constructor', title: 'Ctor', total_blocks: 1, shingle_signature: [], created_at: 1 },
      ],
      annotations: [
        { ...baseAnnotation({ id: key, doc_hash: key }), reactions: nullProtoRecord([[key, ['u1']]]) },
      ],
      shelves: [{ id: key, name: 'Hostile shelf', created_at: 1 }],
      bookShelfMap: nullProtoRecord([[key, [key]]]),
      documentBytes: nullProtoRecord([
        [key, new Uint8Array([1, 2])],
        ['constructor', new Uint8Array([3])],
      ]),
      audio: nullProtoRecord([[key, new Uint8Array([4])]]),
    } as unknown as LibrarySnapshot;

    const normalized = normalizeLibrarySnapshot(raw);
    expect(Object.prototype.hasOwnProperty.call(normalized.documentBytes, key)).toBe(true);
    expect(Array.from(normalized.documentBytes[key])).toEqual([1, 2]);
    expect(normalized.bookShelfMap[key]).toEqual([key]);
    expect(normalized.annotations[0].reactions?.[key]).toEqual(['u1']);

    const zip = encodeLibraryArchive(normalized, { exportedAt: FIXED_AT });
    const names = Object.keys(unzipSync(zip));
    expect(names).toContain('documents/__proto__.bin');
    const decoded = decodeLibraryArchive(zip);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(snapshotsEquivalent(decoded.snapshot, normalized)).toBe(true);
    expect(canonicalStringify(decoded.snapshot)).toContain('"__proto__"');
    expect(Object.getPrototypeOf(decoded.snapshot.documentBytes)).toBeNull();

    // No prototype pollution leaked into unrelated objects.
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);

    const merged = mergeLibrarySnapshots(emptyLibrarySnapshot(), decoded.snapshot);
    expect(snapshotsEquivalent(merged.snapshot, normalized)).toBe(true);
    expect(Array.from(merged.snapshot.audio[key])).toEqual([4]);
  });
});

describe('merge-plan validation regressions', () => {
  it('applyMergePlan rejects tampered counts and addedKeys, not just conflicts', () => {
    const existing = normalizeLibrarySnapshot({
      documents: [{ cts_hash: 'd1', title: 'Local', total_blocks: 1, shingle_signature: [], created_at: 1 }],
    });
    const incoming = normalizeLibrarySnapshot({
      documents: [{ cts_hash: 'd1', title: 'Incoming', total_blocks: 1, shingle_signature: [], created_at: 1 }],
    });
    const plan = planLibraryMerge(existing, incoming);

    const badCounts = {
      ...plan,
      counts: { ...plan.counts, documents: { ...plan.counts.documents, added: 999 } },
    };
    expect(() => applyMergePlan(existing, incoming, badCounts)).toThrow(
      expect.objectContaining({ code: 'invalid_merge_plan' }),
    );

    const badAddedKeys = {
      ...plan,
      addedKeys: { ...plan.addedKeys, documents: ['zzz'] },
    };
    expect(() => applyMergePlan(existing, incoming, badAddedKeys)).toThrow(
      expect.objectContaining({ code: 'invalid_merge_plan' }),
    );

    // The untouched plan still applies.
    expect(snapshotsEquivalent(applyMergePlan(existing, incoming, plan), mergeLibrarySnapshots(existing, incoming).snapshot)).toBe(true);
  });
});