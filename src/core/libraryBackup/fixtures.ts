/**
 * Test fixtures for the library-backup suites: a small hand-written
 * example snapshot, and a minimal stored-method zip writer used to
 * craft archives that `zipSync` cannot produce (duplicate entries,
 * traversal names, tampered manifests) for decode-rejection tests.
 */

import { strToU8, unzipSync } from 'fflate';
import type { LibrarySnapshot } from './types';

export function exampleLibrarySnapshot(): LibrarySnapshot {
  return {
    version: 1,
    documents: [
      {
        cts_hash: 'doc-orientalism',
        title: 'Orientalism',
        author: 'Edward W. Said',
        language: 'en',
        format: 'epub',
        total_blocks: 1204,
        shingle_signature: [11, 22, 33],
        created_at: 1700000000000,
        opfs_cts_path: 'books/doc-orientalism/cts.json',
        cover_asset_id: 'cover-1',
      },
      {
        cts_hash: 'doc-left-hand',
        title: 'The Left Hand of Darkness',
        author: 'Ursula K. Le Guin',
        format: 'pdf',
        total_blocks: 640,
        shingle_signature: [44, 55],
        created_at: 1700000001000,
      },
    ],
    annotations: [
      {
        id: 'ann-1',
        doc_hash: 'doc-orientalism',
        group_id: 'local',
        author_id: 'reader-1',
        type: 'comment',
        highlight_color: 'amber',
        anchor: {
          source_cts_hash: 'doc-orientalism',
          block_index: 4,
          start_offset: 0,
          end_offset: 12,
          relative_progress: 0.01,
          exact: 'Call me Ishmael',
          prefix: '',
          suffix: '.',
        },
        body_text: 'Great opening — café 👍',
        created_at: 1700000002000,
        reactions: { '👍': ['reader-1'] },
      },
      {
        id: 'ann-voice-1',
        doc_hash: 'doc-orientalism',
        group_id: 'local',
        author_id: 'reader-1',
        type: 'voice',
        audio_opfs_path: 'audio/ann-voice-1.opus',
        waveform_peaks: [10, 80, 120, 40],
        anchor: {
          source_cts_hash: 'doc-orientalism',
          block_index: 5,
          start_offset: 0,
          end_offset: 5,
          relative_progress: 0.02,
          exact: 'Some years',
          prefix: '',
          suffix: '',
        },
        transcript_text: 'Voice reflection here',
        created_at: 1700000005000,
      },
    ],
    bookmarks: [
      {
        id: 'bm-1',
        cts_hash: 'doc-orientalism',
        block_index: 4,
        chapter_index: 0,
        snippet: 'Call me Ishmael',
        created_at: 1700000003000,
      },
    ],
    shelves: [
      { id: 'shelf-theory', name: 'Theory', created_at: 1700000000000 },
      { id: 'shelf-favs', name: 'Favourites', created_at: 1700000001000 },
    ],
    bookShelfMap: {
      'doc-orientalism': ['shelf-theory'],
      'doc-left-hand': ['shelf-favs', 'shelf-theory'],
    },
    passageLinks: [
      {
        id: 'link-1',
        from_doc_hash: 'doc-orientalism',
        from_block_index: 4,
        from_exact: 'Call me Ishmael',
        to_doc_hash: 'doc-left-hand',
        to_block_index: 9,
        to_exact: 'the journey',
        note: 'echo',
        created_at: 1700000004000,
      },
    ],
    readingRecords: [
      {
        cts_hash: 'doc-orientalism',
        high_water_block: 40,
        high_water_offset: 12,
        chapter_index: 1,
        block_index: 40,
        chapter_ratio: 0.033,
        progress_pct: 3.3,
        last_opened_at: 1700000006000,
      },
    ],
    readingTelemetry: [
      { cts_hash: 'doc-orientalism', block_index: 4, dwell_ms: 1200, reread_count: 1, updated_at: 1700000006000 },
    ],
    readingDailyLog: [
      { day_key: '2026-12-17', seconds_read: 600, blocks_read: 12, updated_at: 1700000006000 },
    ],
    importedHighlights: [
      {
        id: 'imported:readwise-csv:readwise-csv:101',
        sourceKind: 'readwise-csv',
        externalKey: '101',
        kind: 'highlight',
        quote: 'It is the journey that matters',
        note: 'imported note',
        locationStart: 140,
        locationEnd: 143,
        chapter: 'Chapter 1',
        color: 'yellow',
        createdAt: '2024-01-02T10:11:12.000Z',
      },
    ],
    importSources: [
      {
        id: 'src-readwise-1',
        sourceKind: 'readwise-csv',
        externalKey: 'account-1',
        title: 'Export',
        imported_at: 1700000000000,
        highlight_count: 1,
      },
    ],
    documentBytes: {
      'doc-orientalism': new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]),
      'doc-left-hand': new Uint8Array([0x25, 0x50, 0x44, 0x46, 4, 5]),
    },
    audio: {
      'ann-voice-1': new Uint8Array([0x4f, 0x67, 0x67, 0x53, 9, 9]),
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal stored-method zip writer (test fixture only)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build a zip with stored (uncompressed) entries in the given order.
 * Unlike `zipSync`, duplicate names and hostile names are preserved,
 * which is exactly what the decoder's structural checks must reject.
 */
export function buildStoredZip(
  entries: readonly (readonly [string, Uint8Array])[],
): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const push = (chunk: Uint8Array): number => {
    chunks.push(chunk);
    const at = offset;
    offset += chunk.byteLength;
    return at;
  };
  for (const [name, bytes] of entries) {
    const nameBytes = strToU8(name);
    const crc = crc32(bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(8, 0, true); // method: stored
    local.setUint32(14, crc, true);
    local.setUint32(18, bytes.byteLength, true);
    local.setUint32(22, bytes.byteLength, true);
    local.setUint16(26, nameBytes.byteLength, true);
    const localOffset = push(new Uint8Array(local.buffer));
    push(nameBytes);
    push(bytes);

    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 20, true);
    header.setUint16(10, 0, true);
    header.setUint32(16, crc, true);
    header.setUint32(20, bytes.byteLength, true);
    header.setUint32(24, bytes.byteLength, true);
    header.setUint16(28, nameBytes.byteLength, true);
    header.setUint32(42, localOffset, true);
    central.push(new Uint8Array(header.buffer));
    central.push(nameBytes);
  }
  const cdOffset = offset;
  for (const chunk of central) push(chunk);
  const cdSize = offset - cdOffset;
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, cdOffset, true);
  push(new Uint8Array(eocd.buffer));
  const out = new Uint8Array(offset);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Unzip `bytes`, apply `mutate` to the entry map (return a new map to
 * rebuild different entries, or mutate in place and return it), and
 * rebuild as a stored zip preserving entry order.
 */
export function rebuildZip(
  bytes: Uint8Array,
  mutate: (files: Record<string, Uint8Array>) => Record<string, Uint8Array>,
): Uint8Array {
  const files = unzipSync(bytes) as Record<string, Uint8Array>;
  const next = mutate(files);
  return buildStoredZip(Object.entries(next).map(([name, data]) => [name, data] as const));
}