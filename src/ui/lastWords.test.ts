// @vitest-environment happy-dom
/** Last words: an ordinary note on the final passage, kept safe while they are written. */
import { beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { ProgressSnapshot } from '../workers/syncClient';
import {
  composeLastWords,
  finalPassage,
  finishedLine,
  friendsElsewhere,
  gatherMarks,
  isLastWords,
  loadDraft,
  readLastWords,
  saveDraft,
} from './lastWords';

const END = 'By evening the case was full again. The first proof lay drying beside the stove.';
const doc = {
  cts_hash: 'book',
  total_blocks: 5,
  blocks: [
    ['paragraph', 'One.', 0],
    ['paragraph', 'Two.', 0],
    ['paragraph', 'Three.', 1],
    ['paragraph', END, 1],
    ['scene_break', '* * *', 1],
  ].map(([kind, text, chapter], i) => ({
    block_index: i,
    chapter_index: chapter,
    kind,
    text,
    normalized_text: text,
  })),
} as unknown as CanonicalDocument;
const isOwn = (n: VisibleAnnotation) => n.author_id === 'me';
const note = (id: string, author: string, over: Partial<VisibleAnnotation> = {}) =>
  ({
    id,
    author_id: author,
    group_id: 'circle',
    type: 'comment',
    body_text: id,
    created_at: 1,
    anchor: { exact: `passage of ${id}` },
    local_block_index: 0,
    local_start_offset: 0,
    ...over,
  }) as unknown as VisibleAnnotation;
const write = (text: string, previous?: VisibleAnnotation) =>
  composeLastWords({ doc, groupId: 'circle', authorId: 'me', text, previous, now: 5000 })!;

describe('leaving last words', () => {
  it('rests them on the end of the final passage with words in it', () => {
    const { note: made, saved } = write('The bell.');
    expect(finalPassage(doc)?.block_index).toBe(3);
    expect(isLastWords(made)).toBe(true);
    expect(made).toMatchObject({ type: 'comment', body_text: 'The bell.', author_id: 'me' });
    expect(made.anchor.exact).toBe('The first proof lay drying beside the stove.');
    // Read-past needs the very end of the passage, so nobody sees them early.
    expect(saved).toMatchObject({ local_block_index: 3, local_end_offset: END.length });
    expect(made.unlock_at_block).toBeUndefined();
  });

  it('changes the same note, and never sends new words under the old signature', () => {
    const before = {
      ...write('The bell.').saved,
      signature: 'signed',
      signer_public_jwk: { kty: 'EC' },
      reactions: { '❤️': ['clara'] },
    } as unknown as VisibleAnnotation;
    const { note: after, saved } = write('The bell under the water.', before);
    expect(after).toMatchObject({
      id: before.id,
      created_at: before.created_at,
      anchor: before.anchor,
      reactions: before.reactions,
      body_text: 'The bell under the water.',
    });
    expect(after.hlc! > before.hlc!).toBe(true);
    for (const made of [after, saved]) {
      expect(made).not.toHaveProperty('signature');
      expect(made).not.toHaveProperty('signer_public_jwk');
    }
  });

  it("finds each reader's latest", () => {
    const words = (id: string, author: string, at: number) =>
      note(`last-words-${id}`, author, { created_at: at });
    const { mine, friends } = readLastWords(
      [words('a', 'me', 1), words('b', 'me', 9), words('c', 'priya', 5), words('d', 'clara', 2), note('n', 'sam')],
      isOwn
    );
    expect(mine?.id).toBe('last-words-b');
    expect(friends.map((n) => n.author_id)).toEqual(['clara', 'priya']);
  });
});

describe('words still being written', () => {
  beforeEach(() => window.localStorage.clear());
  it('are kept for that book and Circle until they are left', () => {
    saveDraft('book', 'circle', 'The be');
    expect(loadDraft('book', 'circle')).toBe('The be');
    expect(loadDraft('book', 'other')).toBeNull();
    saveDraft('book', 'circle', null);
    expect(loadDraft('book', 'circle')).toBeNull();
  });
});

describe('where friends are', () => {
  const chapters = [
    { start_block: 0, title: 'Chapter I: The Observatory' },
    { start_block: 2, title: 'The Salt Vault' },
  ];
  const snap = (id: string, block: number, over: Partial<ProgressSnapshot> = {}) =>
    ({
      user_id: id,
      display_name: id,
      high_water_block: block,
      total_blocks: 5,
      percent: Math.round(((block + 1) / 5) * 100),
      ...over,
    }) as ProgressSnapshot;
  const where = (...snapshots: ProgressSnapshot[]) =>
    friendsElsewhere({ doc, chapters, snapshots, leaveOut: new Set(['me']) });

  it('says which chapter, who has finished, and nothing about the reader', () => {
    expect(where(snap('me', 0), snap('Marcus', 1), snap('Priya', 2), snap('Sam', 3))).toEqual({
      lines: ['Marcus is still in Chapter I.', 'Priya is still in “The Salt Vault”.', 'Sam has finished too.'],
      waiting: 2,
    });
  });

  it('does not guess a chapter from another edition, and counts the rest', () => {
    const other = { total_blocks: 9, percent: 40 };
    expect(where(snap('A', 1, other), snap('B', 1), snap('C', 1), snap('D', 1), snap('E', 1))).toEqual({
      lines: ['A is still reading.', 'B is still in Chapter I.', 'C is still in Chapter I.', '2 more are still reading.'],
      waiting: 5,
    });
  });
});

it('dates the finish by the calendar, and claims nothing it does not know', () => {
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
  const line = (added?: number) => finishedLine(at(2026, 12, 25, 1), added, at(2026, 12, 26));
  expect(line(at(2026, 12, 6, 23))).toMatch(/, 19 days after you added it$/);
  expect(line(at(2026, 12, 24, 23))).toMatch(/, the day after you added it$/);
  expect(line(at(2026, 12, 25, 0))).toMatch(/, the day you added it$/);
  for (const unknown of [undefined, at(2026, 12, 30), at(2020, 1, 1)]) {
    expect(line(unknown)).not.toContain('added');
  }
  expect(finishedLine(at(2025, 3, 3), undefined, at(2026, 1, 1))).toContain('2025');
});

it('looks back over every thread the reader is part of, in reading order', () => {
  const marks = gatherMarks(
    [
      note('late', 'me', { local_block_index: 3 }),
      note('clara', 'clara', { local_block_index: 1 }),
      note('reply', 'me', { local_block_index: 1, parent_id: 'clara', created_at: 4 }),
      note('sam', 'sam', { local_block_index: 0 }),
      note('early', 'me', { local_block_index: 0 }),
      note('last-words-x', 'me', { local_block_index: 3 }),
    ],
    isOwn,
    isLastWords
  );
  expect(marks.map((m) => m.entries.map((e) => e.id))).toEqual([['early'], ['clara', 'reply'], ['late']]);
});
