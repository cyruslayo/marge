import { passageText } from '../core/passage';
import type { HighlightColor } from '../core/types';
import { DEFAULT_HIGHLIGHT_COLOR } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { Roster } from '../workers/syncClient';
import { getAuthorMeta } from './readerHelpers';
import { normalizeSearch } from './libraryQuery';

/** Highlights include scribbles, which the reader no longer draws but older books still hold. */
export type NoteTypeFilter = 'all' | 'highlights' | 'comments' | 'voice';

/** 'everyone', 'me' (any id this device has used), or one author id from the list. */
export type NotePersonFilter = 'everyone' | 'me' | string;

export interface NoteFilters {
  type: NoteTypeFilter;
  person: NotePersonFilter;
  /** Chapter index, or 'all'. Per-book notebooks only. */
  chapter: number | 'all';
  /** Local book hash, or 'all'. All-notes only. */
  book: string | 'all';
  /** Highlight ink, or 'all'. */
  color: HighlightColor | 'all';
  query: string;
}

export const DEFAULT_NOTE_FILTERS: NoteFilters = {
  type: 'all',
  person: 'everyone',
  chapter: 'all',
  book: 'all',
  color: 'all',
  query: '',
};

/** What the filters and groupings need to know about the viewer and the book. */
export interface NoteContext {
  viewerIds: string[];
  /** Maps a block to its chapter. Absent in the all-notes view. */
  chapterOf?: (blockIndex: number) => number | undefined;
}

export function matchesType(note: VisibleAnnotation, type: NoteTypeFilter): boolean {
  switch (type) {
    case 'all':
      return true;
    case 'highlights':
      return note.type === 'highlight' || note.type === 'scribble';
    case 'comments':
      return note.type === 'comment';
    case 'voice':
      return note.type === 'voice';
  }
}

export function matchesPerson(
  note: VisibleAnnotation,
  person: NotePersonFilter,
  viewerIds: string[]
): boolean {
  if (person === 'everyone') return true;
  if (person === 'me') return viewerIds.includes(note.author_id);
  return note.author_id === person;
}

export function matchesColor(
  note: VisibleAnnotation,
  color: HighlightColor | 'all'
): boolean {
  if (color === 'all') return true;
  return (note.highlight_color ?? DEFAULT_HIGHLIGHT_COLOR) === color;
}

/**
 * Text search over the quoted passage and the comment. Voice memos store JSON metadata in
 * body_text, so that is never searched.
 */
export function matchesQuery(note: VisibleAnnotation, query: string): boolean {
  const tokens = normalizeSearch(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return true;
  const body = note.type === 'voice' ? '' : (note.body_text ?? '');
  const haystack = normalizeSearch(`${passageText(note)} ${body}`);
  return tokens.every((token) => haystack.includes(token));
}

export function filterNotes<T extends VisibleAnnotation>(
  notes: T[],
  filters: NoteFilters,
  ctx: NoteContext
): T[] {
  return notes.filter((note) => {
    if (!matchesType(note, filters.type)) return false;
    if (!matchesPerson(note, filters.person, ctx.viewerIds)) return false;
    if (!matchesColor(note, filters.color)) return false;
    if (filters.chapter !== 'all' && ctx.chapterOf?.(note.local_block_index) !== filters.chapter) {
      return false;
    }
    if (filters.book !== 'all' && note.local_doc_hash !== filters.book) return false;
    return matchesQuery(note, filters.query);
  });
}

/** Authors other than the viewer, in the order they first appear, with the name to show. */
export function peopleIn(
  notes: VisibleAnnotation[],
  viewerIds: string[],
  roster: Roster
): Array<{ id: string; label: string }> {
  const seen = new Set<string>();
  const people: Array<{ id: string; label: string }> = [];
  for (const note of notes) {
    if (viewerIds.includes(note.author_id) || seen.has(note.author_id)) continue;
    seen.add(note.author_id);
    people.push({ id: note.author_id, label: getAuthorMeta(note.author_id, roster).name });
  }
  return people;
}

/** Reading order inside a group: by block, then by where the passage starts. */
function readingOrder(a: VisibleAnnotation, b: VisibleAnnotation): number {
  return (
    a.local_block_index - b.local_block_index ||
    a.local_start_offset - b.local_start_offset ||
    a.created_at - b.created_at
  );
}

export interface NoteGroup<T extends VisibleAnnotation> {
  key: string;
  title: string;
  subtitle?: string;
  notes: T[];
}

/** Per-book grouping by chapter, in book order. */
export function groupByChapter<T extends VisibleAnnotation>(
  notes: T[],
  chapterOf: (blockIndex: number) => number | undefined,
  chapterTitle: (chapterIndex: number) => string
): NoteGroup<T>[] {
  const byChapter = new Map<number, T[]>();
  for (const note of notes) {
    const chapter = chapterOf(note.local_block_index) ?? -1;
    const list = byChapter.get(chapter) ?? [];
    list.push(note);
    byChapter.set(chapter, list);
  }
  return [...byChapter.entries()]
    .sort(([a], [b]) => a - b)
    .map(([chapter, list]) => ({
      key: `chapter-${chapter}`,
      title: chapter >= 0 ? chapterTitle(chapter) : 'Other',
      notes: [...list].sort(readingOrder),
    }));
}

/** All-notes grouping by book, books ordered by title. */
export function groupByBook<T extends VisibleAnnotation & { doc_title: string; doc_author: string | null }>(
  notes: T[]
): NoteGroup<T>[] {
  const byBook = new Map<string, T[]>();
  for (const note of notes) {
    const list = byBook.get(note.local_doc_hash) ?? [];
    list.push(note);
    byBook.set(note.local_doc_hash, list);
  }
  return [...byBook.entries()]
    .map(([hash, list]) => ({
      key: hash,
      title: list[0].doc_title,
      subtitle: list[0].doc_author ?? undefined,
      // Newest first inside a book, as the all-notes feed is.
      notes: [...list].sort((a, b) => b.created_at - a.created_at),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

function kindLabel(note: VisibleAnnotation): string {
  switch (note.type) {
    case 'highlight':
      return 'Highlight';
    case 'comment':
      return 'Note';
    case 'voice':
      return 'Voice memo';
    case 'scribble':
      return 'Scribble';
  }
}

export interface MarkdownExportInput {
  title: string;
  /** Heading level 2 groups: chapter titles or book titles. */
  groups: NoteGroup<VisibleAnnotation>[];
  roster: Roster;
  now: number;
  scopeLabel: string;
}

/** Markdown of the notes currently on screen, grouped as they are shown. */
export function notesToMarkdown(input: MarkdownExportInput): string {
  const lines: string[] = [`# Notes: ${input.title}`, `${input.scopeLabel}`, `Exported: ${new Date(input.now).toISOString()}`, ''];
  if (input.groups.length === 0) {
    lines.push('_No notes match these filters._', '');
    return lines.join('\n');
  }
  for (const group of input.groups) {
    lines.push(`## ${group.title}`, '');
    for (const note of group.notes) {
      const author = getAuthorMeta(note.author_id, input.roster).name;
      const when = new Date(note.created_at).toISOString();
      lines.push(`### ${kindLabel(note)} by ${author} (${when})`, '');
      // One quoted line per paragraph, with an empty quoted line between them.
      const paragraphs = [note.anchor, ...(note.continuation ?? [])].map(
        (piece) => `> ${piece.exact.replace(/\n+/g, ' ')}`
      );
      lines.push(paragraphs.join('\n>\n'), '');
      if ((note.type === 'comment' || note.type === 'highlight') && note.body_text)
        lines.push(note.body_text, '');
      if (note.type === 'voice') lines.push('_Voice memo (audio is kept in the app)._', '');
    }
  }
  return lines.join('\n');
}
