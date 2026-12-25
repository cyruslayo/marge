/**
 * What a reader leaves on the page after a book's last one.
 *
 * Last words are an ordinary note on the book's final passage, so they sync, encrypt and back up
 * like any other, and the Spoiler Shield keeps them from anyone who has not reached the end. An
 * older app shows them there as a note. The mark that sets them apart is in the id: it is signed
 * and stored everywhere, where a field of its own would be dropped by older apps.
 */
import { nextLocalHlcAbove, tickLocalHlc } from '../core/hlc';
import { extractCtsAnchor, passageText } from '../core/passage';
import type { Annotation, CanonicalBlock, CanonicalDocument } from '../core/types';
import type { SaveAnnotationInput, VisibleAnnotation } from '../workers/rpcTypes';
import type { ProgressSnapshot } from '../workers/syncClient';

const ID_PREFIX = 'last-words-';
/** Longer than this and the note quotes only the end of the final passage. */
const MAX_QUOTE_CHARS = 240;

export function isLastWords(note: Pick<Annotation, 'id'>): boolean {
  return note.id.startsWith(ID_PREFIX);
}

/** The book's final block with words in it; books often end on a picture or an ornament. */
export function finalPassage(doc: CanonicalDocument): CanonicalBlock | null {
  for (let i = doc.blocks.length - 1; i >= 0; i -= 1) {
    const block = doc.blocks[i];
    if (block.kind !== 'image' && block.kind !== 'scene_break' && block.text.trim()) return block;
  }
  return null;
}

/** Where the final sentence starts, or a word near the end when that sentence is very long. */
function finalSentenceStart(text: string): number {
  let start = 0;
  for (const match of text.trimEnd().matchAll(/[.!?…]["'”’)]*\s+/g)) {
    start = match.index + match[0].length;
  }
  if (text.length - start <= MAX_QUOTE_CHARS) return start;
  const space = text.indexOf(' ', text.length - MAX_QUOTE_CHARS);
  return space < 0 ? start : space + 1;
}

/** New last words, or a new version of `previous`. Null when the book has no text to rest on. */
export function composeLastWords({
  doc,
  groupId,
  authorId,
  text,
  previous,
  now = Date.now(),
}: {
  doc: CanonicalDocument;
  groupId: string;
  authorId: string;
  text: string;
  previous?: VisibleAnnotation | null;
  now?: number;
}): { note: Annotation; saved: SaveAnnotationInput } | null {
  const block = finalPassage(doc);
  if (!block) return null;
  const start = finalSentenceStart(block.text);
  const anchor = previous?.anchor ?? extractCtsAnchor(doc, block.block_index, start, block.text.length);
  if (!anchor) return null;
  // Built afresh, never copied from `previous`: its signature covers the old words.
  const note: Annotation = {
    id: previous?.id ?? `${ID_PREFIX}${globalThis.crypto.randomUUID()}`,
    doc_hash: previous?.doc_hash ?? doc.cts_hash,
    group_id: groupId,
    author_id: previous?.author_id ?? authorId,
    type: 'comment',
    anchor,
    body_text: text,
    created_at: previous?.created_at ?? now,
    updated_at: now,
    hlc: previous ? nextLocalHlcAbove(previous.hlc, now) : tickLocalHlc(now),
    ...(previous?.reactions ? { reactions: previous.reactions } : {}),
  };
  return {
    note,
    saved: {
      ...note,
      sync_status: 'local',
      local_doc_hash: doc.cts_hash,
      local_block_index: previous?.local_block_index ?? block.block_index,
      local_start_offset: previous?.local_start_offset ?? start,
      local_end_offset: previous?.local_end_offset ?? block.text.length,
      resolution_status: previous?.resolution_status ?? 'exact',
    },
  };
}

const writtenAt = (note: Annotation) => note.updated_at ?? note.created_at;

/** Each reader's latest words: the reader's own, and their friends' in the order they came. */
export function readLastWords(
  notes: Iterable<VisibleAnnotation>,
  isOwn: (note: VisibleAnnotation) => boolean
): { mine: VisibleAnnotation | null; friends: VisibleAnnotation[] } {
  let mine: VisibleAnnotation | null = null;
  const friends = new Map<string, VisibleAnnotation>();
  for (const note of notes) {
    if (!isLastWords(note) || !note.body_text) continue;
    if (isOwn(note)) {
      if (!mine || writtenAt(note) > writtenAt(mine)) mine = note;
      continue;
    }
    const seen = friends.get(note.author_id);
    if (!seen || writtenAt(note) > writtenAt(seen)) friends.set(note.author_id, note);
  }
  return { mine, friends: [...friends.values()].sort((a, b) => a.created_at - b.created_at) };
}

function chapterPhrase(title: string): string {
  const numbered = title.match(/^(chapter|part|book)\s+[\divxlcdm]+\b/i);
  return numbered ? numbered[0] : `“${title}”`;
}

/** How many friends are named before the rest are counted. */
const NAMED = 3;

/** One line for each friend with nothing on the last page yet, and whether any are still reading. */
export function friendsElsewhere({
  doc,
  chapters,
  snapshots,
  leaveOut,
}: {
  doc: CanonicalDocument;
  chapters: Array<{ start_block: number; title: string }>;
  snapshots: ProgressSnapshot[];
  /** The reader, anyone they blocked, and friends whose words are already shown. */
  leaveOut: Set<string>;
}): { lines: string[]; waiting: number } {
  const lines: string[] = [];
  let waiting = 0;
  let unnamed = 0;
  const end = finalPassage(doc)?.block_index ?? Infinity;
  for (const snap of snapshots) {
    const name = snap.display_name?.trim();
    if (!snap.user_id || leaveOut.has(snap.user_id) || !name) continue;
    // Block numbers only mean the same place in the same edition.
    const sameEdition = snap.total_blocks === doc.total_blocks;
    const finished = snap.percent >= 100 || (sameEdition && snap.high_water_block >= end);
    if (!finished) waiting += 1;
    if (lines.length >= NAMED) {
      if (!finished) unnamed += 1;
      continue;
    }
    if (finished) {
      lines.push(`${name} has finished too.`);
      continue;
    }
    const chapter = sameEdition
      ? chapters.filter((c) => c.start_block <= snap.high_water_block).at(-1)
      : undefined;
    lines.push(chapter ? `${name} is still in ${chapterPhrase(chapter.title)}.` : `${name} is still reading.`);
  }
  if (unnamed > 0) lines.push(`${unnamed} more ${unnamed === 1 ? 'is' : 'are'} still reading.`);
  return { lines, waiting };
}

function startOfDay(at: number): number {
  const day = new Date(at);
  return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
}

/** "Finished on 25 December, 19 days after you added it" */
export function finishedLine(finishedAt: number, addedAt: number | undefined, now = Date.now()): string {
  const day = new Date(finishedAt);
  const date = day.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    ...(day.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
  const line = `Finished on ${date}`;
  if (!addedAt) return line;
  const days = Math.round((startOfDay(finishedAt) - startOfDay(addedAt)) / 86_400_000);
  if (days < 0 || days > 365) return line;
  if (days === 0) return `${line}, the day you added it`;
  if (days === 1) return `${line}, the day after you added it`;
  return `${line}, ${days} days after you added it`;
}

/** A place the reader marked, with everything said there. */
export interface BookMark {
  id: string;
  blockIndex: number;
  quote: string;
  entries: VisibleAnnotation[];
}

/** Every thread the reader is part of, in reading order. */
export function gatherMarks(
  notes: VisibleAnnotation[],
  isOwn: (note: VisibleAnnotation) => boolean,
  leaveOut: (note: VisibleAnnotation) => boolean
): BookMark[] {
  const kept = notes.filter((note) => !leaveOut(note));
  const ids = new Set(kept.map((note) => note.id));
  const threads = new Map<string, VisibleAnnotation[]>();
  for (const note of kept) if (!note.parent_id || !ids.has(note.parent_id)) threads.set(note.id, [note]);
  for (const note of kept) if (note.parent_id) threads.get(note.parent_id)?.push(note);
  return [...threads.values()]
    .filter((entries) => entries.some(isOwn))
    .map((entries) => ({
      id: entries[0].id,
      blockIndex: entries[0].local_block_index,
      start: entries[0].local_start_offset,
      quote: passageText(entries[0], ' ').trim(),
      entries: [entries[0], ...entries.slice(1).sort((a, b) => a.created_at - b.created_at)],
    }))
    .sort((a, b) => a.blockIndex - b.blockIndex || a.start - b.start);
}

const draftKey = (ctsHash: string, groupId: string) => `marge:last-words:${ctsHash}:${groupId}`;

/** Words typed but not left yet. Null when there are none being written. */
export function loadDraft(ctsHash: string, groupId: string): string | null {
  try {
    return window.localStorage.getItem(draftKey(ctsHash, groupId));
  } catch {
    return null;
  }
}

export function saveDraft(ctsHash: string, groupId: string, text: string | null): void {
  try {
    if (text === null) window.localStorage.removeItem(draftKey(ctsHash, groupId));
    else window.localStorage.setItem(draftKey(ctsHash, groupId), text);
  } catch {
    // Storage can be blocked; the words still last while the book is open.
  }
}
