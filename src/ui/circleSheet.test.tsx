// @vitest-environment happy-dom
/** Circle sheet: the no-circle invite, the members list, and notes that stay behind the reader. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { ProgressSnapshot } from '../workers/syncClient';
import { CircleSheet } from './CircleSheet';
import { formatFinishByLabel } from './circleRhythmClient';
import { circleChapterNotes, isTopLevelNote, mostAnnotatedBlock } from './circleNotes';

const backend = vi.hoisted(() => ({
  progress: vi.fn(),
  readingPlan: vi.fn(),
}));

vi.mock('../workers/syncClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workers/syncClient')>()),
  getGroupProgress: (groupId: string) => backend.progress(groupId),
}));

vi.mock('./circleRhythmClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./circleRhythmClient')>();
  return {
    ...actual,
    circleRhythmClient: {
      ...actual.circleRhythmClient,
      getReadingPlan: (groupId: string) => backend.readingPlan(groupId),
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOC = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  total_blocks: 4,
  blocks: [
    { block_index: 0, text: 'The rain began before the first bell rang over the harbor.', chapter_index: 0 },
    { block_index: 1, text: 'Mara counted the lanterns one by one, then forgot the number.', chapter_index: 0 },
    { block_index: 2, text: 'Nobody in the village spoke of the tower after dusk.', chapter_index: 0 },
    { block_index: 3, text: 'The harbor bell finally stopped.', chapter_index: 1 },
  ],
} as unknown as CanonicalDocument;

const SNAPSHOTS: ProgressSnapshot[] = [
  { reader_label: 'Reader 1', high_water_block: 2, total_blocks: 4, percent: 80, updated_at: 1, display_name: 'Ada' },
  { reader_label: 'Reader 2', high_water_block: 1, total_blocks: 4, percent: 40, updated_at: 2, display_name: null },
];

function note(id: string, blockIndex: number, body: string, extra: Partial<VisibleAnnotation> = {}): VisibleAnnotation {
  return {
    id,
    type: 'comment',
    body_text: body,
    author_id: 'user-ada',
    local_block_index: blockIndex,
    unlock_at_block: undefined,
    ...extra,
  } as unknown as VisibleAnnotation;
}

// Block 1 is visible; block 2 is sealed until the reader reaches block 3; block 3 is ahead.
const VISIBLE = note('n1', 1, 'Visible note');
const SEALED = note('n2', 2, 'Sealed note', { unlock_at_block: 3 });
const AHEAD = note('n3', 3, 'Ahead note');
const REPLY = note('n4', 1, 'Reply text', { parent_id: 'n1' });
const ANNOTATIONS = new Map<number, VisibleAnnotation[]>([
  [1, [VISIBLE, REPLY]],
  [2, [SEALED]],
  [3, [AHEAD]],
]);

// The same rule ReaderView uses: sealed while the reader is behind the note's unlock block.
const HIGH_WATER = 2;
const isSealed = (ann: VisibleAnnotation) =>
  ann.unlock_at_block != null && HIGH_WATER < ann.unlock_at_block;

let root: Root;
let container: HTMLDivElement;
let onInvite: ReturnType<typeof vi.fn>;

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderSheet(overrides: Partial<ComponentProps<typeof CircleSheet>> = {}) {
  const props: ComponentProps<typeof CircleSheet> = {
    open: true,
    onClose: vi.fn(),
    doc: DOC,
    groupId: 'circle-1',
    isSyncedGroup: true,
    connectionStatus: 'connected',
    chapterTitle: 'The Lantern',
    chapterStartBlock: 0,
    chapterEndBlock: 2,
    highWaterBlock: HIGH_WATER,
    annotationsByBlock: ANNOTATIONS,
    isSealed,
    roster: { 'user-ada': { display_name: 'Ada', color: '#b45309' } },
    onInvite,
    onOpenNote: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root.render(<CircleSheet {...props} />);
  });
  await flush();
}

beforeEach(() => {
  onInvite = vi.fn();
  backend.progress.mockReset();
  backend.progress.mockResolvedValue(SNAPSHOTS);
  backend.readingPlan.mockReset();
  backend.readingPlan.mockResolvedValue({
    group_id: 'circle-1',
    plan: null,
    version: 0,
    updated_by: null,
    updated_at: null,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('CircleSheet', () => {
  it('shows the finish-by date under the header when the circle has one', async () => {
    backend.readingPlan.mockResolvedValue({
      group_id: 'circle-1',
      plan: { targetDate: '2099-02-14', startDate: '2099-01-01', milestones: [], units: [], totalWeight: 1, allowedWeekdays: [0, 1, 2, 3, 4, 5, 6], blackoutDates: [] },
      version: 1,
      updated_by: 'user-ada',
      updated_at: 1,
    });
    await renderSheet();
    expect(backend.readingPlan).toHaveBeenCalledWith('circle-1');
    const line = container.querySelector('[data-testid="circle-finish-by"]');
    expect(line?.textContent).toBe(formatFinishByLabel('2099-02-14'));
    expect(line?.textContent).toContain('Finish by');
    expect(line?.textContent).toContain('2099');
  });

  it('shows no finish-by line when the plan has no target date', async () => {
    await renderSheet();
    expect(backend.readingPlan).toHaveBeenCalledWith('circle-1');
    expect(container.querySelector('[data-testid="circle-finish-by"]')).toBeNull();
    expect(container.textContent).not.toContain('Finish by');
  });

  it('without a circle, invites the reader to start one', async () => {
    await renderSheet({ isSyncedGroup: false });
    expect(container.textContent).toContain('Read with friends: start a circle and share the link.');
    const button = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Start a circle'
    );
    expect(button).toBeDefined();
    expect(backend.progress).not.toHaveBeenCalled();
    await act(async () => button!.click());
    expect(onInvite).toHaveBeenCalledTimes(1);
  });

  it('lists each circle member with how far they have got', async () => {
    await renderSheet();
    expect(backend.progress).toHaveBeenCalledWith('circle-1');
    expect(container.textContent).toContain('Ada');
    expect(container.textContent).toContain('80%');
    expect(container.textContent).toContain('Reader 2');
    expect(container.textContent).toContain('40%');
    expect(container.textContent).toContain('Invite to circle');
  });

  it('does not list a sealed note or a note ahead of the reader', async () => {
    await renderSheet();
    expect(container.textContent).toContain('Visible note');
    expect(container.textContent).not.toContain('Sealed note');
    expect(container.textContent).not.toContain('Ahead note');
    expect(container.textContent).not.toContain('Reply text');
  });

  it('names the most-annotated passage only from blocks the reader has reached', async () => {
    await renderSheet();
    expect(container.textContent).toContain('Most-annotated passage: “Mara counted the lanterns');
  });
});

describe('circle note helpers', () => {
  it('keeps top-level notes and drops replies and bare highlights', () => {
    expect(isTopLevelNote(VISIBLE)).toBe(true);
    expect(isTopLevelNote(REPLY)).toBe(false);
    expect(isTopLevelNote(note('h', 0, '', { type: 'highlight', body_text: undefined }))).toBe(false);
  });

  it('filters notes to the chapter and to the reader position', () => {
    const notes = circleChapterNotes(ANNOTATIONS, 0, 2, HIGH_WATER, isSealed);
    expect(notes.map((n) => n.ann.id)).toEqual(['n1']);
  });

  it('counts only visible, reached blocks for the most-annotated passage', () => {
    expect(mostAnnotatedBlock(ANNOTATIONS, 0, 2, HIGH_WATER, isSealed)).toEqual({
      blockIndex: 1,
      count: 2,
    });
    expect(mostAnnotatedBlock(new Map(), 0, 2, HIGH_WATER, isSealed)).toBeNull();
  });
});
