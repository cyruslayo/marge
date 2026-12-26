// @vitest-environment happy-dom
/** Notebook, all notes, the voice download path, and the notebook routes. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_HLC_NODE_ID } from '../core/hlc';
import { importMargeArchive } from '../core/margeArchive';
import type { NotebookAnnotation, StoredDocumentWithProgress, VisibleAnnotation } from '../workers/rpcTypes';
import { AllNotes } from './AllNotes';
import { Notebook } from './Notebook';
import { DEFAULT_NOTE_FILTERS, filterNotes, groupByBook } from './notesModel';
import { VoicePill } from './VoicePill';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => unknown>,
  media: {} as Record<string, (...args: never[]) => unknown>,
  reader: { props: null as null | Record<string, unknown> },
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

vi.mock('./ReaderView', () => ({
  ReaderView: (props: Record<string, unknown>) => {
    backend.reader.props = props;
    return null;
  },
}));

const saved = vi.hoisted(() => ({ files: [] as Array<{ name: string; data: unknown }> }));
vi.mock('./downloadFile', async (importOriginal) => {
  const keep = (name: string, data: unknown) => void saved.files.push({ name, data });
  return {
    ...(await importOriginal<typeof import('./downloadFile')>()),
    downloadMarkdown: keep,
    downloadCsv: keep,
    downloadHtml: keep,
    downloadBinaryFile: keep,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ME = 'reader-me';

function note(
  id: string,
  overrides: Partial<VisibleAnnotation> & Partial<NotebookAnnotation> = {}
): VisibleAnnotation & NotebookAnnotation {
  return {
    id,
    doc_hash: 'doc_a',
    group_id: 'local-circle',
    author_id: ME,
    type: 'comment',
    anchor: {
      source_cts_hash: 'doc_a',
      block_index: 1,
      start_offset: 0,
      end_offset: 5,
      relative_progress: 0.1,
      exact: 'Quote one',
      prefix: '',
      suffix: '',
    },
    body_text: `Body ${id}`,
    created_at: 1_000,
    sync_status: 'local',
    local_doc_hash: 'doc_a',
    local_block_index: 1,
    local_start_offset: 0,
    local_end_offset: 5,
    resolution_status: 'exact',
    doc_title: 'Alpha Quest',
    doc_author: 'Zed Writer',
    ...overrides,
  };
}

const NOTES = [
  note('mine', { created_at: 1_000 }),
  note('ann-quote', {
    author_id: 'friend-ann',
    type: 'highlight',
    anchor: { ...note('x').anchor, block_index: 2, exact: 'Quote two' },
    local_block_index: 2,
    body_text: undefined,
    created_at: 2_000,
  }),
  note('ann-voice', {
    author_id: 'friend-ann',
    type: 'voice',
    anchor: { ...note('x').anchor, block_index: 6, exact: 'Quote six' },
    local_block_index: 6,
    body_text: JSON.stringify({ durationMs: 4000 }),
    created_at: 3_000,
  }),
];

const CANON = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  total_blocks: 10,
  shingle_signature: [],
  blocks: Array.from({ length: 10 }, (_, i) => ({
    block_index: i,
    text: '',
    normalized_text: '',
    chapter_index: i < 5 ? 0 : 1,
  })),
  chapters: [
    { chapter_index: 0, title: 'One', start_block: 0 },
    { chapter_index: 1, title: 'Two', start_block: 5 },
  ],
};

const DOC = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  opfs_cts_path: '/docs/doc_a.cts.json',
  total_blocks: 10,
  shingle_signature: [],
  created_at: 1_000,
  high_water_block: 3,
  high_water_offset: 0,
  progress_updated_at: 1_000,
  author: 'Zed Writer',
  language: null,
  cover_asset_id: null,
  progress_pct: 30,
  finished_at: null,
  last_opened_at: null,
} as StoredDocumentWithProgress;

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttonNamed(label: string, within: ParentNode = document): HTMLButtonElement {
  const found = [...within.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label
  );
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

function click(el: HTMLElement) {
  return act(async () => {
    el.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function articles(): HTMLElement[] {
  return [...document.querySelectorAll('article')] as HTMLElement[];
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  // The shield itself is tested in storage.test.ts; here the query returns the notes it allows.
  backend.storage.getBookNotebook = vi.fn(async () => NOTES);
  backend.storage.countHiddenAnnotations = vi.fn(async () => 1);
  backend.storage.listAllNotes = vi.fn(async () => NOTES);
  backend.storage.markAudioCached = vi.fn(async () => ({ ok: true }));
  backend.media.readCanonicalDocument = vi.fn(async () => CANON);
  backend.media.writeAudioBlob = vi.fn(async () => ({ audio_opfs_path: '/audio/voice.opus' }));
  backend.media.readAudioBlob = vi.fn(async () => ({ buffer: new ArrayBuffer(12) }));
  backend.reader.props = null;
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
});

describe('notes model', () => {
  it('filters by type, person, and text, ignoring voice metadata in search', () => {
    const ctx = { viewerIds: [ME] };
    expect(filterNotes(NOTES, { ...DEFAULT_NOTE_FILTERS, type: 'voice' }, ctx).map((n) => n.id)).toEqual(['ann-voice']);
    expect(filterNotes(NOTES, { ...DEFAULT_NOTE_FILTERS, person: 'me' }, ctx).map((n) => n.id)).toEqual(['mine']);
    expect(filterNotes(NOTES, { ...DEFAULT_NOTE_FILTERS, query: 'QUOTE two' }, ctx).map((n) => n.id)).toEqual(['ann-quote']);
    // The voice memo's JSON metadata must not match.
    expect(filterNotes(NOTES, { ...DEFAULT_NOTE_FILTERS, query: 'durationms' }, ctx)).toEqual([]);
  });

  it('groups all notes by book, books ordered by title', () => {
    const other = note('beta', { doc_hash: 'doc_b', local_doc_hash: 'doc_b', doc_title: 'Beta Tales', doc_author: null });
    const groups = groupByBook([...NOTES, other]);
    expect(groups.map((g) => g.title)).toEqual(['Alpha Quest', 'Beta Tales']);
    expect(groups[0].notes).toHaveLength(3);
  });
});

describe('Notebook', () => {
  it('filters by member and type, and search narrows the list', async () => {
    await act(async () => {
      root.render(
        <Notebook doc={DOC} userId={ME} onBack={() => undefined} onOpenInBook={() => undefined} />
      );
    });
    await flush();
    expect(articles()).toHaveLength(3);

    await click(buttonNamed('Voice'));
    expect(articles().map((a) => a.getAttribute('aria-label'))).toEqual(['Voice memo by ann']);

    await click(buttonNamed('All'));
    await click(buttonNamed('Me'));
    expect(articles().map((a) => a.getAttribute('aria-label'))).toEqual(['Note by reader-me']);

    await click(buttonNamed('Everyone'));
    const search = document.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(search, 'two');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(articles()).toHaveLength(1);
    expect(articles()[0].textContent).toContain('Quote two');
  });

  it('"Show anyway" re-queries with debrief on, and the shield row reports the hidden count', async () => {
    await act(async () => {
      root.render(
        <Notebook doc={DOC} userId={ME} onBack={() => undefined} onOpenInBook={() => undefined} />
      );
    });
    await flush();
    expect(document.body.textContent).toContain('1 note from your circle are ahead of where you are.');

    await click(buttonNamed('Show anyway'));
    const calls = (backend.storage.getBookNotebook as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.at(-1)?.[0]).toMatchObject({ local_doc_hash: 'doc_a', debrief: true });
    expect(articles()).toHaveLength(3);
  });

  it('leaves friends’ notes out of every exported file, and says so', async () => {
    saved.files = [];
    await act(async () => {
      root.render(
        <Notebook doc={DOC} userId={ME} onBack={() => undefined} onOpenInBook={() => undefined} />
      );
    });
    await flush();
    for (const kind of [/Markdown/, /Spreadsheet/, /Study Guide/, /Archive/]) {
      await click(document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded]')!);
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((b) =>
        kind.test(b.textContent ?? '')
      );
      if (!item) throw new Error(`no export for ${kind}`);
      await click(item);
      expect(document.body.textContent).toContain('Your friends’ notes stay in the circle');
    }
    expect(saved.files).toHaveLength(4);
    for (const { name, data } of saved.files) {
      if (name.endsWith('.marge')) {
        const { annotations } = importMargeArchive(data as Uint8Array);
        expect(annotations.map((a) => a.id)).toEqual(['mine']);
      } else {
        expect(String(data)).toContain('Quote one');
        expect(String(data)).not.toMatch(/Quote (two|six)/);
      }
    }
  });

  it('"Open in book" passes the note block back to the host', async () => {
    const onOpenInBook = vi.fn();
    await act(async () => {
      root.render(<Notebook doc={DOC} userId={ME} onBack={() => undefined} onOpenInBook={onOpenInBook} />);
    });
    await flush();
    const quote = articles().find((a) => a.textContent?.includes('Quote two'))!;
    await click(buttonNamed('Open in book', quote));
    expect(onOpenInBook).toHaveBeenCalledWith(2);
  });
});

describe('AllNotes', () => {
  it('groups notes by book and opens the note in its book', async () => {
    const beta = note('beta', {
      doc_hash: 'doc_b',
      local_doc_hash: 'doc_b',
      doc_title: 'Beta Tales',
      doc_author: null,
      author_id: 'friend-ann',
      local_block_index: 0,
      created_at: 500,
    });
    backend.storage.listAllNotes = vi.fn(async () => [...NOTES, beta]);
    const docB = { ...DOC, cts_hash: 'doc_b', title: 'Beta Tales' };
    const onOpenInBook = vi.fn();
    await act(async () => {
      root.render(
        <AllNotes documents={[DOC, docB]} userId={ME} onBack={() => undefined} onOpenInBook={onOpenInBook} />
      );
    });
    await flush();
    const headings = [...document.querySelectorAll('section')].map((s) => s.getAttribute('aria-label'));
    expect(headings).toEqual(['Alpha Quest', 'Beta Tales']);

    const quote = articles().find((a) => a.textContent?.includes('Quote two'))!;
    await click(buttonNamed('Open in book', quote));
    expect(onOpenInBook).toHaveBeenCalledWith(DOC, 2);
  });

  it('exports only the reader’s own notes, and says so', async () => {
    saved.files = [];
    await act(async () => {
      root.render(<AllNotes documents={[DOC]} userId={ME} onBack={() => undefined} onOpenInBook={() => undefined} />);
    });
    await flush();
    await click(buttonNamed('Export Markdown'));
    expect(document.body.textContent).toContain('Your friends’ notes stay in the circle');
    expect(String(saved.files[0].data)).toContain('Quote one');
    expect(String(saved.files[0].data)).not.toMatch(/Quote (two|six)/);
  });
});

describe('VoicePill on-demand download', () => {
  it('fetches the memo, stores it to OPFS, then plays it', async () => {
    const play = vi.fn(async () => undefined);
    class FakeAudio {
      duration = 4;
      currentTime = 0;
      constructor(public src: string) {}
      play = play;
      pause() {}
      addEventListener() {}
    }
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:voice', revokeObjectURL: () => undefined });
    const fetchMock = vi.fn(async () => new Response(new ArrayBuffer(12), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const voice = note('voice-1', {
      type: 'voice',
      group_id: 'circle-1',
      author_id: 'friend-ann',
      audio_remote_url: '/api/blobs/voice_voice-1.opus',
      audio_opfs_path: undefined,
      body_text: JSON.stringify({ durationMs: 4000 }),
    });
    await act(async () => {
      root.render(<VoicePill annotation={voice} />);
    });
    await click(buttonNamed('Download & play'));

    expect(fetchMock).toHaveBeenCalledWith('/api/blobs/voice_voice-1.opus');
    expect(backend.media.writeAudioBlob).toHaveBeenCalledWith('voice-1', expect.any(ArrayBuffer));
    expect(backend.storage.markAudioCached).toHaveBeenCalledWith({
      annotation_id: 'voice-1',
      audio_opfs_path: '/audio/voice.opus',
    });
    expect(play).toHaveBeenCalled();
  });

  it('stamps a transcript save with a fresh HLC greater than the memo HLC', async () => {
    backend.storage.saveAnnotation = vi.fn(async () => ({ id: 'voice-3' }));
    const oldHlc = '000000000100000-0001-friend-ann';
    const voice = note('voice-3', {
      type: 'voice',
      group_id: 'circle-1',
      author_id: ME,
      hlc: oldHlc,
      transcript_text: 'old transcript',
      audio_opfs_path: '/audio/voice.opus',
      body_text: JSON.stringify({ durationMs: 4000 }),
    });
    await act(async () => {
      root.render(<VoicePill annotation={voice} />);
    });
    await click(buttonNamed('Show transcript'));
    await click(buttonNamed('Edit'));
    const field = document.querySelector<HTMLInputElement>('input[placeholder^="Type transcript"]');
    expect(field, 'transcript editor').not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        field,
        'hello transcript'
      );
      field!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(buttonNamed('Save'));

    const saved = (
      backend.storage.saveAnnotation as ReturnType<typeof vi.fn>
    ).mock.calls[0]?.[0] as { hlc: string; transcript_text: string };
    expect(saved.transcript_text).toBe('hello transcript');
    expect(saved.hlc > oldHlc).toBe(true);
    expect(saved.hlc.endsWith(`-${LOCAL_HLC_NODE_ID}`)).toBe(true);
  });

  it('shows an error when the download fails and no play is attempted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
    const voice = note('voice-2', {
      type: 'voice',
      group_id: 'circle-1',
      author_id: 'friend-ann',
      audio_remote_url: '/api/blobs/voice_voice-2.opus',
    });
    await act(async () => {
      root.render(<VoicePill annotation={voice} />);
    });
    await click(buttonNamed('Download & play'));
    expect(document.body.textContent).toContain('Could not download voice memo');
    expect(backend.media.writeAudioBlob).not.toHaveBeenCalled();
  });
});
