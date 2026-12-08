import type { CanonicalDocument } from '../core/types';
import type { ChapterHotspot } from '../workers/rpcTypes';
import type { ProgressSnapshot } from '../workers/syncClient';

/** One ranked passage in Chapter Pulse: real counts from local storage, real text from the book. */
export interface PulsePassage {
  blockIndex: number;
  /** The full block text, used as the quote when zooming for context. */
  text: string;
  excerpt: string;
  readers: number;
  notes: number;
}

export interface ProgressRow {
  label: string;
  percent: number;
}

const EXCERPT_MAX = 160;

export function excerptOf(text: string, max = EXCERPT_MAX): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** Hotspots in their stored rank order; any whose block is missing from the book is dropped. */
export function buildPulsePassages(
  doc: Pick<CanonicalDocument, 'blocks'> | null,
  hotspots: ChapterHotspot[]
): PulsePassage[] {
  if (!doc) return [];
  const byIndex = new Map(doc.blocks.map((b) => [b.block_index, b]));
  const out: PulsePassage[] = [];
  for (const h of hotspots) {
    const block = byIndex.get(h.local_block_index);
    if (!block) continue;
    out.push({
      blockIndex: block.block_index,
      text: block.text,
      excerpt: excerptOf(block.text),
      readers: h.distinct_authors,
      notes: h.annotation_count,
    });
  }
  return out;
}

function clampPercent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value)))
    : 0;
}

/**
 * Whole-book progress per reader, in the server's order. Names come from display_name;
 * anonymized (or nameless) rows read "Reader N" by position.
 */
export function buildProgressRows(snapshots: ProgressSnapshot[], anonymize: boolean): ProgressRow[] {
  return snapshots.map((snap, i) => {
    const name = snap.display_name?.trim();
    return {
      label: !anonymize && name ? name : `Reader ${i + 1}`,
      percent: clampPercent(snap.percent),
    };
  });
}

export interface PulseReportInput {
  bookTitle: string;
  chapterTitle: string;
  passages: PulsePassage[];
  progress: ProgressRow[];
  generatedAt: Date;
}

/** A Markdown report built only from the data shown in Chapter Pulse. */
export function buildPulseReport({
  bookTitle,
  chapterTitle,
  passages,
  progress,
  generatedAt,
}: PulseReportInput): string {
  const lines = [
    `# Chapter Pulse — ${bookTitle}`,
    `Chapter: ${chapterTitle}`,
    `Generated: ${generatedAt.toISOString()}`,
    '',
    '## Most-annotated passages',
  ];
  if (passages.length === 0) {
    lines.push('No highlighted passages in this chapter yet.');
  } else {
    passages.forEach((p, i) => {
      lines.push(
        `${i + 1}. Block ${p.blockIndex + 1} — ${p.readers} reader(s), ${p.notes} note(s)`,
        `   > ${p.excerpt}`
      );
    });
  }
  lines.push('', '## Whole-book progress');
  if (progress.length === 0) {
    lines.push('No reader progress yet.');
  } else {
    for (const row of progress) lines.push(`- ${row.label}: ${row.percent}%`);
  }
  lines.push('');
  return lines.join('\n');
}

export function reportFilename(chapterTitle: string): string {
  const slug = chapterTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `chapter-pulse-${slug || 'chapter'}.md`;
}
