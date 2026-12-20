// @vitest-environment happy-dom
/** Chapter Pulse: host-focus validation, the Club and Editorial tabs, and the local report. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type { ProgressSnapshot, SocketStatus } from '../workers/syncClient';
import { ChapterPulseSheet } from './ChapterPulseSheet';
import { buildPulseReport, excerptOf, reportFilename } from './chapterPulse';
import { applyHostFocus, resolveFocusTarget } from './readerHelpers';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => unknown>,
  progress: vi.fn(),
}));

// Lounge and Circle Rhythm are parked; these tests exercise them, so turn them on.
vi.mock('../config/features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/features')>();
  return {
    ...actual,
    FEATURES: { ...actual.FEATURES, chapterLounge: true, circleRhythmSchedule: true },
  };
});

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
}));

vi.mock('../workers/syncClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workers/syncClient')>()),
  getGroupProgress: (groupId: string) => backend.progress(groupId),
}));

const downloadMarkdown = vi.hoisted(() => vi.fn());
vi.mock('./downloadFile', () => ({
  downloadMarkdown,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LONG_TEXT =
  'The second chapter opens with a letter that never arrived, folded twice, sealed with green wax, and addressed to a house that had burned down years before the writer was born, which everyone agreed was odd.';

const DOC = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  shingle_signature: [],
  total_blocks: 6,
  chapters: [
    { chapter_index: 0, title: 'The Lantern', start_block: 0 },
    { chapter_index: 1, title: 'The Letter', start_block: 3 },
  ],
  blocks: [
    { block_index: 0, text: 'The rain began before the first bell rang over the harbor.', normalized_text: '', chapter_index: 0 },
    { block_index: 1, text: 'Mara counted the lanterns one by one, then forgot the number.', normalized_text: '', chapter_index: 0 },
    { block_index: 2, text: 'Nobody in the village spoke of the tower after dusk.', normalized_text: '', chapter_index: 0 },
    { block_index: 3, text: LONG_TEXT, normalized_text: '', chapter_index: 1 },
    { block_index: 4, text: 'Tomas admitted he had read the letter anyway.', normalized_text: '', chapter_index: 1 },
    { block_index: 5, text: 'The harbor bell finally stopped.', normalized_text: '', chapter_index: 1 },
  ],
} as unknown as CanonicalDocument;

// Ranked order as stored: block 1 first, then block 0. Block 77 is not in the book and must be dropped.
const HOTSPOTS = [
  { local_block_index: 1, distinct_authors: 3, annotation_count: 5 },
  { local_block_index: 77, distinct_authors: 9, annotation_count: 12 },
  { local_block_index: 0, distinct_authors: 1, annotation_count: 1 },
];

const SNAPSHOTS: ProgressSnapshot[] = [
  { reader_label: 'Reader 1', high_water_block: 4, total_blocks: 6, percent: 80, updated_at: 1, display_name: 'Ada' },
  { reader_label: 'Reader 2', high_water_block: 2, total_blocks: 6, percent: 40, updated_at: 2, display_name: null },
];

let root: Root;
let container: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;
let onZoomForContext: ReturnType<typeof vi.fn>;
let onOpenGroupSheet: ReturnType<typeof vi.fn>;

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderSheet(overrides: Partial<ComponentProps<typeof ChapterPulseSheet>> = {}) {
  const props: ComponentProps<typeof ChapterPulseSheet> = {
    open: true,
    onClose,
    doc: DOC,
    groupId: 'circle-1',
    connectionStatus: 'open' as SocketStatus,
    isSyncedGroup: true,
    chapterTitle: 'The Lantern',
    chapterStartBlock: 0,
    chapterEndBlock: 2,
    onZoomForContext,
    onOpenGroupSheet,
    isHost: true,
    ...overrides,
  };
  await act(async () => {
    root.render(<ChapterPulseSheet {...props} />);
  });
  await flush();
}

function tabNamed(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`no tab ${label}`);
  return found;
}

function clickEl(el: HTMLElement) {
  return act(async () => {
    el.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function zoomButtons(): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter(
    (b) => b.textContent?.trim() === 'Zoom for Context'
  );
}

function anonymizeBox(): HTMLInputElement {
  const box = container.querySelector('input[type="checkbox"]');
  if (!(box instanceof HTMLInputElement)) throw new Error('no anonymize checkbox');
  return box;
}

function progressLabels(): string[] {
  return [...container.querySelectorAll('[role="progressbar"]')].map(
    (el) => el.getAttribute('aria-label') ?? ''
  );
}

function allFetchUrls(): string[] {
  return fetchMock.mock.calls.map((args) => String(args[0]));
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  backend.storage.getChapterHotspots = vi.fn(async () => HOTSPOTS);
  backend.progress = vi.fn(async () => SNAPSHOTS);
  downloadMarkdown.mockReset();
  onClose = vi.fn();
  onZoomForContext = vi.fn();
  onOpenGroupSheet = vi.fn();
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
});

describe('host focus validation', () => {
  const invalid: [string, unknown][] = [
    ['-1', -1],
    ['NaN', NaN],
    ['1.5', 1.5],
    ['Infinity', Infinity],
    ['out of range', 99],
    ['a string', '2'],
    ['undefined', undefined],
  ];

  it.each(invalid)('ignores a block index of %s', (_label, blockIndex) => {
    const focus = vi.fn();
    const broadcast = vi.fn();
    const result = applyHostFocus(DOC, blockIndex, 'Quote', focus, broadcast);
    expect(result).toBe(false);
    expect(focus).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('ignores every index when the doc is null', () => {
    const focus = vi.fn();
    const broadcast = vi.fn();
    expect(applyHostFocus(null, 1, 'Quote', focus, broadcast)).toBe(false);
    expect(resolveFocusTarget(null, 1)).toBeNull();
    expect(focus).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('focuses a valid block using the chapter from the doc, and broadcasts once', () => {
    const focus = vi.fn();
    const broadcast = vi.fn();
    // Block 3 belongs to chapter 1 in the doc, not chapter 0 where a caller might assume it sits.
    const result = applyHostFocus(DOC, 3, 'a letter', focus, broadcast);
    expect(result).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith(1, 3);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith({ chapterIndex: 1, blockIndex: 3, exact: 'a letter' });
  });

  it('omits exact from the broadcast when it is not a string', () => {
    const focus = vi.fn();
    const broadcast = vi.fn();
    expect(applyHostFocus(DOC, 0, 42, focus, broadcast)).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls[0][0]).toStrictEqual({ chapterIndex: 0, blockIndex: 0 });
  });

  it('still focuses without a broadcast callback', () => {
    const focus = vi.fn();
    expect(applyHostFocus(DOC, 4, 'x', focus)).toBe(true);
    expect(focus).toHaveBeenCalledWith(1, 4);
  });
});

describe('Chapter Pulse Club tab', () => {
  it('renders hotspots in stored rank order with excerpts and counts, dropping missing blocks', async () => {
    await renderSheet();
    const items = [...container.querySelectorAll('ol[aria-label="Most-annotated passages"] > li')];
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain(`“${DOC.blocks[1].text}”`);
    expect(items[0].textContent).toContain('3 readers · 5 notes');
    expect(items[1].textContent).toContain(`“${DOC.blocks[0].text}”`);
    expect(items[1].textContent).toContain('1 reader · 1 note');
    expect(container.textContent).not.toContain('Nobody in the village');
  });

  it('truncates a long excerpt with an ellipsis', async () => {
    backend.storage.getChapterHotspots = vi.fn(async () => [
      { local_block_index: 3, distinct_authors: 2, annotation_count: 2 },
    ]);
    await renderSheet({ chapterStartBlock: 3, chapterEndBlock: 5 });
    expect(container.textContent).toContain(excerptOf(LONG_TEXT));
    expect(excerptOf(LONG_TEXT).endsWith('…')).toBe(true);
  });

  it('calls onZoomForContext with the block index, then closes the sheet', async () => {
    await renderSheet();
    await clickEl(zoomButtons()[0]);
    expect(onZoomForContext).toHaveBeenCalledTimes(1);
    expect(onZoomForContext).toHaveBeenCalledWith(1, DOC.blocks[1].text);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks storage for the chapter range and group, and never calls synthesis', async () => {
    await renderSheet();
    expect(backend.storage.getChapterHotspots).toHaveBeenCalledWith(
      expect.objectContaining({
        local_doc_hash: 'doc_a',
        group_id: 'circle-1',
        start_block: 0,
        end_block: 2,
      })
    );
    expect(allFetchUrls().some((url) => url.includes('synthesize'))).toBe(false);
  });
});

describe('Zoom quote', () => {
  it('passes the full block text, not the truncated excerpt, as the quote', async () => {
    backend.storage.getChapterHotspots = vi.fn(async () => [
      { local_block_index: 3, distinct_authors: 2, annotation_count: 2 },
    ]);
    await renderSheet({ chapterStartBlock: 3, chapterEndBlock: 5 });
    await clickEl(zoomButtons()[0]);
    expect(onZoomForContext).toHaveBeenCalledWith(3, LONG_TEXT);
    expect(LONG_TEXT.length).toBeGreaterThan(160);
  });
});

describe('empty state', () => {
  it('shows the empty message when storage returns no hotspots', async () => {
    backend.storage.getChapterHotspots = vi.fn(async () => []);
    await renderSheet();
    expect(container.textContent).toContain('No highlighted passages in this chapter yet.');
    expect(zoomButtons()).toHaveLength(0);
  });
});

describe('Editorial tab', () => {
  it('shows real names, falls back to Reader N for a null name, and has the progress heading', async () => {
    await renderSheet();
    await clickEl(tabNamed('Editorial'));
    expect(backend.progress).toHaveBeenCalledWith('circle-1');
    expect(container.textContent).toContain('Whole-Book Progress (2)');
    expect(progressLabels()).toEqual(['Ada: whole-book progress', 'Reader 2: whole-book progress']);
    const bars = [...container.querySelectorAll('[role="progressbar"]')];
    expect(bars.map((b) => b.getAttribute('aria-valuenow'))).toEqual(['80', '40']);
  });

  it('switches every label to Reader 1..n when anonymized', async () => {
    await renderSheet();
    await clickEl(tabNamed('Editorial'));
    await clickEl(anonymizeBox());
    expect(anonymizeBox().checked).toBe(true);
    expect(progressLabels()).toEqual(['Reader 1: whole-book progress', 'Reader 2: whole-book progress']);
    expect(container.textContent).not.toContain('Ada');
  });

  it('clears the previous group rows while a new group progress is still pending', async () => {
    backend.progress = vi.fn((groupId: string) =>
      groupId === 'circle-1'
        ? Promise.resolve(SNAPSHOTS)
        : new Promise<ProgressSnapshot[]>(() => undefined)
    );
    await renderSheet();
    await clickEl(tabNamed('Editorial'));
    expect(container.textContent).toContain('Ada');
    await renderSheet({ groupId: 'circle-2' });
    expect(backend.progress).toHaveBeenLastCalledWith('circle-2');
    expect(container.textContent).not.toContain('Ada');
    expect(progressLabels()).toEqual([]);
  });

  it('downloads a report with the book, chapter, excerpts, counts and real labels', async () => {
    await renderSheet();
    await clickEl(tabNamed('Editorial'));
    await clickEl([...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Download Report (.md)'
    ) as HTMLButtonElement);
    expect(downloadMarkdown).toHaveBeenCalledTimes(1);
    const [filename, text] = downloadMarkdown.mock.calls[0] as [string, string];
    expect(filename.startsWith('chapter-pulse-')).toBe(true);
    expect(filename).toBe(reportFilename('The Lantern'));
    expect(text).toContain('Alpha Quest');
    expect(text).toContain('Chapter: The Lantern');
    expect(text).toContain(DOC.blocks[1].text);
    expect(text).toContain('3 reader(s), 5 note(s)');
    expect(text).toContain('- Ada: 80%');
    expect(text).toContain('- Reader 2: 40%');
    expect(text).not.toContain('Nobody in the village');
  });

  it('uses anonymized labels in the downloaded report when the box is checked', async () => {
    await renderSheet();
    await clickEl(tabNamed('Editorial'));
    await clickEl(anonymizeBox());
    await clickEl([...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Download Report (.md)'
    ) as HTMLButtonElement);
    const text = downloadMarkdown.mock.calls[0][1] as string;
    expect(text).toContain('- Reader 1: 80%');
    expect(text).toContain('- Reader 2: 40%');
    expect(text).not.toContain('Ada');
  });
});

describe('buildPulseReport', () => {
  const generatedAt = new Date('2026-12-08T10:00:00.000Z');
  const passages = [
    { blockIndex: 1, text: 'Mara counted the lanterns', excerpt: 'Mara counted', readers: 3, notes: 5 },
  ];
  const progress = [{ label: 'Ada', percent: 80 }];

  it('is deterministic for a fixed generatedAt', () => {
    const input = { bookTitle: 'Alpha Quest', chapterTitle: 'The Lantern', passages, progress, generatedAt };
    expect(buildPulseReport(input)).toBe(buildPulseReport({ ...input }));
    expect(buildPulseReport(input)).toContain('Generated: 2026-12-08T10:00:00.000Z');
  });

  it('handles empty passages and progress', () => {
    const text = buildPulseReport({
      bookTitle: 'Alpha Quest',
      chapterTitle: 'The Lantern',
      passages: [],
      progress: [],
      generatedAt,
    });
    expect(text).toContain('No highlighted passages in this chapter yet.');
    expect(text).toContain('No reader progress yet.');
    expect(text).toContain('# Chapter Pulse — Alpha Quest');
  });
});

describe('no AI, synthesis, or billing copy', () => {
  const FORBIDDEN_PATTERNS: RegExp[] = [
    /\bAI\b/,
    /Opening Reflections/,
    /Synthes/,
    /Paystack/,
    /Upgrade/,
    /Plan:/,
  ];

  function expectClean(text: string) {
    for (const pattern of FORBIDDEN_PATTERNS) {
      expect(text, `text should not match ${pattern}`).not.toMatch(pattern);
    }
  }

  it('is clean on the Club tab', async () => {
    await renderSheet();
    expectClean(container.textContent ?? '');
  });

  it('is clean on the Editorial tab', async () => {
    await renderSheet();
    await clickEl(tabNamed('Editorial'));
    expectClean(container.textContent ?? '');
  });

  it('is clean in the not-synced state', async () => {
    await renderSheet({ isSyncedGroup: false });
    expect(container.textContent).toContain('Start or join a reading circle');
    expectClean(container.textContent ?? '');
    expect(backend.storage.getChapterHotspots).not.toHaveBeenCalled();
    expect(backend.progress).not.toHaveBeenCalled();
  });

  it('shows members their own beta queue instead of host sections', async () => {
    await renderSheet({ isHost: false, groupMode: 'author_beta', viewerUserId: 'reader-1' });
    await clickEl(tabNamed('Editorial'));
    expect(container.textContent).toContain('Your beta');
    expect(container.textContent).toContain('Feedback waiting for you');
    expect(container.textContent).not.toContain('Whole-Book Progress');
    expect(container.textContent).not.toContain('Beta dossier');
  });
});
