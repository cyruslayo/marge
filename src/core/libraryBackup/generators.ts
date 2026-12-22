// Shared fast-check generators for the library-backup suites.
//
// snapshotArb(blobMax, maxItems) builds structurally valid random
// snapshots: ids/hashes are index-prefixed (so collisions across two
// generated snapshots are frequent, which is what the merge laws need),
// imported-highlight dedupe keys are unique within a snapshot (unique
// locationStart/externalKey), and text includes arbitrary Unicode,
// control characters and astral symbols.

import fc from 'fast-check';
import { PBT_RUNS, PBT_SEED } from '../../test/pbt';
import { normalizeLibrarySnapshot } from './normalize';
import type { LibrarySnapshot } from './types';

// Long properties run as 5 seeded chunks so no single synchronous
// fc.assert block can starve the vitest worker RPC (60s) at high run
// budgets (CI 2000 / nightly 5000). Total runs still equal PBT_RUNS.
export function chunkOptions(chunk: number, chunks = 5): { numRuns: number; seed: number } {
  return { numRuns: Math.ceil(PBT_RUNS / chunks), seed: PBT_SEED + chunk * 7919 };
}

const TEXT_TOKENS = [
  'a', 'Z', ' ', 'é', 'e\u0301', '👍', '👍🏽', 'عربي', '中文', '\n', '\t', '"',
  "'", '\\', '\u0000', '\u2028', 'ß', 'ﬀ', 'ｱ', '…', '€',
] as const;

const textArb = (max = 10) =>
  fc.array(fc.constantFrom(...TEXT_TOKENS), { maxLength: max }).map((t) => t.join(''));

const optTextArb = fc.oneof(fc.constant(undefined), textArb(6));
const optIntArb = (min: number, max: number) =>
  fc.oneof(fc.constant(undefined), fc.integer({ min, max }));
const optRatioArb = fc.oneof(
  fc.constant(undefined),
  fc.double({ min: 0, max: 1, noNaN: true }),
);
const optPctArb = fc.oneof(
  fc.constant(undefined),
  fc.double({ min: 0, max: 100, noNaN: true }),
);

const HASH_SUFFIX_TOKENS = ['x', '/', '..', '.', '%', 'ü', '👍', '-', '_', '1', ' '] as const;
const hashSuffixArb = fc
  .array(fc.constantFrom(...HASH_SUFFIX_TOKENS), { maxLength: 4 })
  .map((t) => t.join(''));

const SOURCE_KINDS = ['readwise-csv', 'kindle-clippings', 'kindle-notebook-html', 'unknown', 'local'] as const;
const FORMATS = ['epub', 'pdf', 'docx', 'md', 'txt'] as const;
const ANNOTATION_TYPES = ['highlight', 'comment', 'voice', 'scribble'] as const;
const COLORS = ['amber', 'sage', 'sky', 'rose', 'lavender'] as const;

function withOpt<T>(obj: Record<string, unknown>, key: string, value: T | undefined): void {
  if (value !== undefined) obj[key] = value;
}

interface DocExtra {
  title: string;
  total_blocks: number;
  shingle_signature: number[];
  created_at: number;
  author?: string;
  language?: string;
  format?: (typeof FORMATS)[number];
  cover_asset_id?: string;
  opfs_cts_path?: string;
}

const docExtraArb: fc.Arbitrary<DocExtra> = fc.record({
  title: fc.oneof(textArb(8), fc.fullUnicodeString({ minLength: 0, maxLength: 10 })),
  total_blocks: fc.integer({ min: 0, max: 500 }),
  shingle_signature: fc.array(fc.integer({ min: -9, max: 999 }), { maxLength: 5 }),
  created_at: fc.integer({ min: 0, max: 2000000000000 }),
  author: optTextArb,
  language: optTextArb,
  format: fc.oneof(fc.constant(undefined), fc.constantFrom(...FORMATS)),
  cover_asset_id: optTextArb,
  opfs_cts_path: optTextArb,
});

export function snapshotArb(blobMax: number, maxItems = 3): fc.Arbitrary<LibrarySnapshot> {
  const blobArb = fc.oneof(
    fc.constant(undefined),
    fc.uint8Array({ minLength: 0, maxLength: blobMax }),
  );
  return fc
    .record({
      docSuffixes: fc.array(hashSuffixArb, { maxLength: maxItems }),
      docExtras: fc.array(docExtraArb, { maxLength: maxItems }),
      annotationsRaw: fc.array(
        fc.record({
          docIdx: fc.integer({ min: 0, max: 2 }),
          type: fc.constantFrom(...ANNOTATION_TYPES),
          color: fc.oneof(fc.constant(undefined), fc.constantFrom(...COLORS)),
          block: fc.integer({ min: 0, max: 50 }),
          body: optTextArb,
          transcript: optTextArb,
          audioPath: optTextArb,
          created: fc.integer({ min: 0, max: 2000000000000 }),
          exact: textArb(6),
          continued: fc.integer({ min: 0, max: 2 }),
          waveform: fc.oneof(
            fc.constant(undefined),
            fc.array(fc.nat(255), { maxLength: 6 }),
            fc.uint8Array({ maxLength: 6 }),
          ),
          reactions: fc.oneof(
            fc.constant(undefined),
            fc.record({
              emoji: fc.constantFrom('👍', '❤️', '⭐'),
              users: fc.array(fc.constantFrom('u1', 'u2', 'u3'), { maxLength: maxItems }),
            }),
          ),
        }),
        { maxLength: maxItems + 1 },
      ),
      bookmarksRaw: fc.array(
        fc.record({
          docIdx: fc.integer({ min: 0, max: 2 }),
          block: fc.integer({ min: 0, max: 5 }),
          chapter: fc.integer({ min: 0, max: 3 }),
          chapterTitle: optTextArb,
          snippet: textArb(6),
          created: fc.integer({ min: 0, max: 2000000000000 }),
        }),
        { maxLength: maxItems },
      ),
      shelvesRaw: fc.array(
        fc.record({
          nameSuffix: fc.array(fc.constantFrom('a', 'b', '-', 'x'), { maxLength: maxItems }),
          created: fc.integer({ min: 0, max: 2000000000000 }),
        }),
        { maxLength: maxItems },
      ),
      bookLinksRaw: fc.array(
        fc.record({
          docIdx: fc.integer({ min: 0, max: 2 }),
          shelfIdx: fc.integer({ min: 0, max: 2 }),
        }),
        { maxLength: maxItems + 1 },
      ),
      passageRaw: fc.array(
        fc.record({
          fromIdx: fc.integer({ min: 0, max: 2 }),
          toIdx: fc.integer({ min: 0, max: 2 }),
          fromBlock: fc.integer({ min: 0, max: 20 }),
          toBlock: fc.integer({ min: 0, max: 20 }),
          fromExact: textArb(4),
          toExact: textArb(4),
          note: optTextArb,
          created: fc.integer({ min: 0, max: 2000000000000 }),
        }),
        { maxLength: maxItems },
      ),
      readingRaw: fc.array(
        fc.record({
          hwBlock: optIntArb(0, 500),
          hwOffset: optIntArb(0, 500),
          chapterIdx: optIntArb(0, 50),
          blockIdx: optIntArb(0, 500),
          ratio: optRatioArb,
          pct: optPctArb,
          finished: optIntArb(0, 2000000000000),
          lastOpened: optIntArb(0, 2000000000000),
        }),
        { maxLength: maxItems },
      ),
      telemetryRaw: fc.array(
        fc.record({
          docIdx: fc.integer({ min: 0, max: 2 }),
          block: fc.integer({ min: 0, max: 4 }),
          dwell: fc.integer({ min: 0, max: 99999 }),
          reread: fc.integer({ min: 0, max: 5 }),
          updated: fc.integer({ min: 0, max: 2000000000000 }),
        }),
        { maxLength: maxItems + 1 },
      ),
      dailyRaw: fc.array(
        fc.record({
          day: fc.integer({ min: 1, max: 28 }),
          seconds: fc.integer({ min: 0, max: 100000 }),
          blocks: fc.integer({ min: 0, max: 1000 }),
          updated: fc.integer({ min: 0, max: 2000000000000 }),
        }),
        { maxLength: maxItems },
      ),
      highlightsRaw: fc.array(
        fc.record({
          sourceKind: fc.constantFrom(...SOURCE_KINDS),
          hasExternal: fc.boolean(),
          kind: fc.oneof(
            fc.constant(undefined),
            fc.constantFrom('highlight', 'note', 'bookmark'),
          ),
          quote: optTextArb,
          note: optTextArb,
          chapter: optTextArb,
          color: optTextArb,
          createdAt: optTextArb,
          overridden: fc.oneof(
            fc.constant(undefined),
            fc.array(fc.constantFrom('quote', 'note', 'color'), { maxLength: maxItems }),
          ),
          sourceRemoved: fc.oneof(fc.constant(undefined), fc.constant(true), fc.constant(false)),
        }),
        { maxLength: maxItems + 1 },
      ),
      sourcesRaw: fc.array(
        fc.record({
          sourceKind: fc.constantFrom(...SOURCE_KINDS),
          title: optTextArb,
          importedAt: optIntArb(0, 2000000000000),
          count: optIntArb(0, 10000),
        }),
        { maxLength: maxItems },
      ),
      docBlobsRaw: fc.array(blobArb, { maxLength: maxItems }),
      audioBlobsRaw: fc.array(blobArb, { maxLength: maxItems + 1 }),
    })
    .map((parts): LibrarySnapshot => {
      const docHashes = parts.docSuffixes.map((suffix, i) => `doc${i}-${suffix}`);
      const hashAt = (idx: number): string | undefined => docHashes[idx];
      const defaultExtra: DocExtra = {
        title: '',
        total_blocks: 0,
        shingle_signature: [],
        created_at: 0,
      };

      const documents = docHashes.map((cts_hash, i) => {
        const extra = parts.docExtras[i] ?? defaultExtra;
        const doc: Record<string, unknown> = {
          cts_hash,
          title: extra.title,
          total_blocks: extra.total_blocks,
          shingle_signature: extra.shingle_signature,
          created_at: extra.created_at,
        };
        withOpt(doc, 'author', extra.author);
        withOpt(doc, 'language', extra.language);
        withOpt(doc, 'format', extra.format);
        withOpt(doc, 'cover_asset_id', extra.cover_asset_id);
        withOpt(doc, 'opfs_cts_path', extra.opfs_cts_path);
        return doc;
      });

      const annotations = parts.annotationsRaw.flatMap((raw, i) => {
        const hash = hashAt(raw.docIdx);
        if (hash === undefined) return [];
        const ann: Record<string, unknown> = {
          id: `ann${i}`,
          doc_hash: hash,
          group_id: 'g1',
          author_id: 'u1',
          type: raw.type,
          anchor: {
            source_cts_hash: hash,
            block_index: raw.block,
            start_offset: 0,
            end_offset: 3,
            relative_progress: 0.5,
            exact: raw.exact,
            prefix: '',
            suffix: '',
          },
          created_at: raw.created,
        };
        if (raw.continued > 0) {
          ann.continuation = Array.from({ length: raw.continued }, (_, n) => ({
            ...(ann.anchor as Record<string, unknown>),
            block_index: raw.block + n + 1,
          }));
        }
        withOpt(ann, 'highlight_color', raw.color);
        withOpt(ann, 'body_text', raw.body);
        withOpt(ann, 'transcript_text', raw.transcript);
        withOpt(ann, 'audio_opfs_path', raw.audioPath);
        withOpt(ann, 'waveform_peaks', raw.waveform);
        withOpt(ann, 'reactions', raw.reactions ? { [raw.reactions.emoji]: raw.reactions.users } : undefined);
        return [ann];
      });

      const bookmarks = parts.bookmarksRaw.flatMap((raw, i) => {
        const hash = hashAt(raw.docIdx);
        if (hash === undefined) return [];
        const bm: Record<string, unknown> = {
          id: `bm${i}`,
          cts_hash: hash,
          block_index: raw.block,
          chapter_index: raw.chapter,
          snippet: raw.snippet,
          created_at: raw.created,
        };
        withOpt(bm, 'chapter_title', raw.chapterTitle);
        return [bm];
      });

      const shelves = parts.shelvesRaw.map((raw, i) => ({
        id: `shelf${i}`,
        name: `Shelf${i}${raw.nameSuffix.join('')}`,
        created_at: raw.created,
      }));

      const bookShelfMap: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
      for (const link of parts.bookLinksRaw) {
        const hash = docHashes[link.docIdx];
        const shelf = shelves[link.shelfIdx];
        if (hash === undefined || shelf === undefined) continue;
        bookShelfMap[hash] = [...(bookShelfMap[hash] ?? []), shelf.id];
      }

      const passageLinks = parts.passageRaw.flatMap((raw, i) => {
        const fromHash = hashAt(raw.fromIdx);
        const toHash = hashAt(raw.toIdx);
        if (fromHash === undefined || toHash === undefined) return [];
        const link: Record<string, unknown> = {
          id: `link${i}`,
          from_doc_hash: fromHash,
          from_block_index: raw.fromBlock,
          from_exact: raw.fromExact,
          to_doc_hash: toHash,
          to_block_index: raw.toBlock,
          to_exact: raw.toExact,
          created_at: raw.created,
        };
        withOpt(link, 'note', raw.note);
        return [link];
      });

      const readingRecords = parts.readingRaw.flatMap((raw, i) => {
        const hash = docHashes[i];
        if (hash === undefined) return [];
        const rec: Record<string, unknown> = { cts_hash: hash };
        withOpt(rec, 'high_water_block', raw.hwBlock);
        withOpt(rec, 'high_water_offset', raw.hwOffset);
        withOpt(rec, 'chapter_index', raw.chapterIdx);
        withOpt(rec, 'block_index', raw.blockIdx);
        withOpt(rec, 'chapter_ratio', raw.ratio);
        withOpt(rec, 'progress_pct', raw.pct);
        withOpt(rec, 'finished_at', raw.finished);
        withOpt(rec, 'last_opened_at', raw.lastOpened);
        return [rec];
      });

      const readingTelemetry = parts.telemetryRaw.flatMap((raw) => {
        const hash = hashAt(raw.docIdx);
        if (hash === undefined) return [];
        return [{
          cts_hash: hash,
          block_index: raw.block,
          dwell_ms: raw.dwell,
          reread_count: raw.reread,
          updated_at: raw.updated,
        }];
      });

      const readingDailyLog = parts.dailyRaw.map((raw) => ({
        day_key: `2024-01-${String(raw.day).padStart(2, '0')}`,
        seconds_read: raw.seconds,
        blocks_read: raw.blocks,
        updated_at: raw.updated,
      }));

      const importedHighlights = parts.highlightsRaw.map((raw, i) => {
        const hl: Record<string, unknown> = {
          id: `hl${i}`,
          sourceKind: raw.sourceKind,
          // Unique locationStart (and externalKey) keep dedupe keys unique
          // per snapshot, so empty-merge restore is exact.
          locationStart: i,
        };
        if (raw.hasExternal) hl['externalKey'] = `ext-${i}`;
        withOpt(hl, 'kind', raw.kind);
        withOpt(hl, 'quote', raw.quote);
        withOpt(hl, 'note', raw.note);
        withOpt(hl, 'chapter', raw.chapter);
        withOpt(hl, 'color', raw.color);
        withOpt(hl, 'createdAt', raw.createdAt);
        withOpt(hl, 'overriddenFields', raw.overridden);
        withOpt(hl, 'sourceRemoved', raw.sourceRemoved);
        return hl;
      });

      const importSources = parts.sourcesRaw.map((raw, i) => {
        const src: Record<string, unknown> = {
          id: `src${i}`,
          sourceKind: raw.sourceKind,
          externalKey: `extsrc-${i}`,
        };
        withOpt(src, 'title', raw.title);
        withOpt(src, 'imported_at', raw.importedAt);
        withOpt(src, 'highlight_count', raw.count);
        return src;
      });

      const documentBytes: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
      docHashes.forEach((hash, i) => {
        const blob = parts.docBlobsRaw[i];
        if (blob !== undefined) documentBytes[hash] = blob;
      });
      const audio: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
      const keptAnnotationIds = new Set(annotations.map((a) => a.id as string));
      parts.annotationsRaw.forEach((_, i) => {
        const blob = parts.audioBlobsRaw[i];
        if (blob !== undefined && keptAnnotationIds.has(`ann${i}`)) audio[`ann${i}`] = blob;
      });

      return {
        version: 1,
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
      } as unknown as LibrarySnapshot;
    });
}


export function permutedSnapshot(snapshot: LibrarySnapshot): LibrarySnapshot {
  const n = normalizeLibrarySnapshot(snapshot);
  const reversedRecord = <K extends string>(rec: Record<K, Uint8Array>) =>
    Object.fromEntries(Object.entries(rec).reverse()) as Record<K, Uint8Array>;
  return {
    ...n,
    documents: [...n.documents].reverse(),
    annotations: [...n.annotations].reverse(),
    bookmarks: [...n.bookmarks].reverse(),
    shelves: [...n.shelves].reverse(),
    passageLinks: [...n.passageLinks].reverse(),
    readingRecords: [...n.readingRecords].reverse(),
    readingTelemetry: [...n.readingTelemetry].reverse(),
    readingDailyLog: [...n.readingDailyLog].reverse(),
    importedHighlights: [...n.importedHighlights].reverse(),
    importSources: [...n.importSources].reverse(),
    bookShelfMap: Object.fromEntries(
      Object.entries(n.bookShelfMap)
        .reverse()
        .map(([k, v]) => [k, [...v].reverse()]),
    ),
    documentBytes: reversedRecord(n.documentBytes),
    audio: reversedRecord(n.audio),
  };
}

