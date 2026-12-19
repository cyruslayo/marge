// @vitest-environment happy-dom
/** Integration: Chapter Pulse exposes a Circle Rhythm entry point that opens the sheet with group/host context. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanonicalDocument } from '../core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChapterPulseSheet } from './ChapterPulseSheet';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => unknown>,
}));

// Circle Rhythm and Lounge are parked; this test exercises them, so turn them on.
vi.mock('../config/features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/features')>();
  return {
    ...actual,
    FEATURES: { ...actual.FEATURES, chapterLounge: true, circleRhythmSchedule: true },
  };
});

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: {},
}));

vi.mock('../workers/syncClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workers/syncClient')>()),
  getGroupProgress: vi.fn(async () => []),
  listGroupMilestones: vi.fn(async () => []),
  listGroupCheckpoints: vi.fn(async () => []),
}));

vi.mock('./downloadFile', () => ({
  downloadMarkdown: vi.fn(),
  downloadTextFile: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOC = {
  cts_hash: 'doc_rhythm',
  title: 'Alpha Quest',
  shingle_signature: [],
  total_blocks: 2,
  chapters: [{ chapter_index: 0, title: 'The Lantern', start_block: 0 }],
  blocks: [
    { block_index: 0, text: 'First block.', normalized_text: '', chapter_index: 0 },
    { block_index: 1, text: 'Second block.', normalized_text: '', chapter_index: 0 },
  ],
} as unknown as CanonicalDocument;

let root: Root;
let container: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error('no button: ' + text);
  return found;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  backend.storage.getChapterHotspots = vi.fn(async () => []);
  fetchMock = vi.fn(async (url: unknown) => {
    const path = String(url);
    if (path.includes('/reading-plan')) {
      return new Response(
        JSON.stringify({ group_id: 'circle-1', plan: null, version: 0, updated_by: null, updated_at: null }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (path.includes('/sessions')) {
      return new Response(JSON.stringify({ sessions: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
});

describe('Circle Rhythm entry point in Chapter Pulse', () => {
  it('renders the Circle Rhythm card near milestones and opens the sheet with fetched plan/sessions', async () => {
    await act(async () => {
      root.render(
        <ChapterPulseSheet
          open
          onClose={() => {}}
          doc={DOC}
          groupId="circle-1"
          connectionStatus={'connected' as never}
          isSyncedGroup
          chapterTitle="The Lantern"
          chapterStartBlock={0}
          chapterEndBlock={1}
          onZoomForContext={() => {}}
          onOpenGroupSheet={() => {}}
          isHost
        />
      );
    });
    await flush();
    expect(container.textContent).toContain('Reading goal & pacing');
    expect(container.textContent).toContain('Circle Rhythm');
    const urlsBefore = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urlsBefore.some((u) => u.includes('/reading-plan'))).toBe(false);

    await act(async () => {
      buttonByText('Open Circle Rhythm').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u === '/api/groups/circle-1/reading-plan')).toBe(true);
    expect(urls.some((u) => u === '/api/groups/circle-1/sessions')).toBe(true);
    // Host context carried through: editor + save are visible in the sheet.
    expect(container.textContent).toContain('Set a reading plan');
    expect(buttonByText('Save reading plan')).toBeTruthy();
    expect(buttonByText('Calendar')).toBeTruthy();
  });

  it('does not render the entry point for non-synced groups', async () => {
    await act(async () => {
      root.render(
        <ChapterPulseSheet
          open
          onClose={() => {}}
          doc={DOC}
          groupId="circle-1"
          connectionStatus={'offline' as never}
          isSyncedGroup={false}
          chapterTitle="The Lantern"
          chapterStartBlock={0}
          chapterEndBlock={1}
          onZoomForContext={() => {}}
          onOpenGroupSheet={() => {}}
        />
      );
    });
    await flush();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Open Circle Rhythm')).toBe(false);
  });
});