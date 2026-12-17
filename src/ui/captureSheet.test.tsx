// @vitest-environment happy-dom
/**
 * Capture sheet: voice transcription (success + failure/retry), typed
 * capture save + undo, cross-book matching, draft persistence, and the
 * double-submit guard.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type {
  CommitReadingImportInput,
  StoredDocumentWithProgress,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import { CaptureSheet } from './CaptureSheet';
import { filterCompanionRecords, visibleCompanionRecords } from './CompanionBooks';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  localImpl: null as null | ((buffer: ArrayBuffer, onProgress?: (pct: number) => void) => Promise<string>),
  serverImpl: null as null | ((buffer: ArrayBuffer, mime: string) => Promise<string | null>),
  commits: [] as CommitReadingImportInput[],
  undos: [] as string[],
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

vi.mock('../workers/whisperClient', () => ({
  transcribeWithLocalWhisper: (buffer: ArrayBuffer, onProgress?: (pct: number) => void) =>
    backend.localImpl
      ? backend.localImpl(buffer, onProgress)
      : Promise.reject(new Error('no local impl')),
}));

vi.mock('../workers/syncClient', () => ({
  getClientUserId: () => 'reader-me',
  // Mirror the real syncClient shape: { transcript, provider }.
  transcribeAudio: async (buffer: ArrayBuffer, mime: string) => ({
    transcript: backend.serverImpl ? await backend.serverImpl(buffer, mime) : null,
    provider: 'openai' as const,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_700_000_000_000;
function canon(hash: string, texts: string[]): CanonicalDocument {
  return {
    cts_hash: hash,
    title: hash,
    shingle_signature: [],
    total_blocks: texts.length,
    blocks: texts.map((text, i) => ({ block_index: i, text, normalized_text: text, chapter_index: 0 })),
    chapters: [{ chapter_index: 0, title: 'Chapter One', start_block: 0 }],
  } as CanonicalDocument;
}
const DUNE_CANON = canon('doc-dune', [
  'Chapter One begins here in the desert.',
  'I must not fear. Fear is the mind-killer. It is a journey.',
]);
const OTHER_CANON = canon('doc-other', ['An entirely different opening.', 'I must not fear. Fear is the mind-killer. Also here.']);
const QUOTE = 'I must not fear. Fear is the mind-killer.';

function docMeta(hash: string, title: string): StoredDocumentWithProgress {
  return {
    cts_hash: hash,
    title,
    opfs_cts_path: '/docs/' + hash + '.cts.json',
    total_blocks: 2,
    shingle_signature: [],
    created_at: 1000,
    high_water_block: 0,
    high_water_offset: 0,
    progress_updated_at: 1000,
    author: null,
    language: null,
    cover_asset_id: null,
    progress_pct: null,
    finished_at: null,
    last_opened_at: null,
  };
}
const DUNE_DOC = docMeta('doc-dune', 'Dune');
const OTHER_DOC = docMeta('doc-other', 'Other Book');

function record(overrides: Partial<StoredReadingRecord> & { id: string }): StoredReadingRecord {
  return {
    title: 'Dune',
    author: 'Frank Herbert',
    identifiers: null,
    linked_doc_hash: 'doc-dune',
    cover_asset_id: null,
    cover_style: null,
    status: 'reading',
    source_progress: null,
    import_source_id: 'import-source:readwise-csv',
    created_at: NOW - 1000,
    updated_at: NOW - 1000,
    hlc: 'h',
    deleted_at: null,
    highlight_count: 0,
    placed_highlight_count: 0,
    linked_document_title: 'Dune',
    linked_document_available: true,
    ...overrides,
  };
}
const DUNE_RECORD = record({ id: 'reading:dune' });
const OTHER_RECORD = record({ id: 'reading:other', title: 'Other Book', linked_doc_hash: 'doc-other', linked_document_title: 'Other Book' });
const UNSORTED_RECORD = record({
  id: 'reading:unsorted',
  title: 'Unsorted captures',
  linked_doc_hash: null,
  linked_document_available: false,
  import_source_id: 'import-source:capture-text',
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let closed = 0;

async function flush(times = 40) {
  await act(async () => {
    for (let i = 0; i < times; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount(props: Partial<Parameters<typeof CaptureSheet>[0]> = {}) {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <CaptureSheet
        open
        onClose={() => {
          closed++;
        }}
        documents={[DUNE_DOC, OTHER_DOC]}
        records={[DUNE_RECORD, OTHER_RECORD]}
        authorId="reader-me"
        {...props}
      />
    );
  });
  await flush();
}

const buttonWith = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text)) ?? null;

async function click(el: Element | null) {
  if (!el) throw new Error('button not found');
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

async function setTextarea(id: string, value: string) {
  const ta = document.querySelector<HTMLTextAreaElement>('#' + id)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush(10);
}

async function setSelect(value: string) {
  const sel = document.querySelector<HTMLSelectElement>('#capture-target')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, value);
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush(10);
}

class MockMediaRecorder {
  static isTypeSupported() {
    return true;
  }
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_stream: unknown, opts?: { mimeType?: string }) {
    if (opts?.mimeType) this.mimeType = opts.mimeType;
  }
  start() {
    this.state = 'recording';
    this.ondataavailable?.({ data: new Blob(['voice-bytes']) });
  }
  stop() {
    this.state = 'inactive';
    this.onstop?.();
  }
}

function stubVoice() {
  vi.stubGlobal('MediaRecorder', MockMediaRecorder);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  Object.defineProperty(window, 'AudioContext', { value: undefined, configurable: true });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => undefined }] }) },
    configurable: true,
  });
}

beforeEach(() => {
  window.localStorage.clear();
  closed = 0;
  backend.commits = [];
  backend.undos = [];
  backend.localImpl = null;
  backend.serverImpl = null;
  Object.assign(backend.storage, {
    listReadingRecords: async () => [DUNE_RECORD, OTHER_RECORD],
    listImportedHighlights: async () => [],
    commitReadingImport: async (input: CommitReadingImportInput) => {
      backend.commits.push(input);
      return { batch_id: input.batch_id, duplicate: false };
    },
    undoReadingImport: async (batchId: string) => {
      backend.undos.push(batchId);
      return { batch_id: batchId, already_undone: false };
    },
  });
  Object.assign(backend.media, {
    readCanonicalDocument: async (path: string) =>
      path.includes('doc-other') ? OTHER_CANON : DUNE_CANON,
  });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  host?.remove();
  host = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('CaptureSheet typed flow', () => {
  it('saves a typed capture placed in the chosen book, then undoes it', async () => {
    await mount();
    await click(buttonWith('Type it'));
    await setTextarea('capture-quote', QUOTE);
    await setTextarea('capture-note', 'a margin thought');
    await setSelect('reading:dune');
    await click(buttonWith('Save capture'));

    expect(document.body.textContent).toContain('Saved to Dune');
    expect(backend.commits).toHaveLength(1);
    const input = backend.commits[0];
    expect(input.source?.kind).toBe('capture-text');
    expect(input.imported_highlights![0].record_id).toBe('reading:dune');
    expect(input.imported_highlights![0].materialized_annotation_ids).toEqual(['capture:' + input.imported_highlights![0].external_key + ':0']);
    expect(input.annotation_projections![0].body_text).toBe('a margin thought');

    await click(buttonWith('Undo save'));
    expect(backend.undos).toEqual([input.batch_id]);
    expect(document.body.textContent).toContain('Undone');
  });

  it('saves placed into a plain shelf book that has no reading record yet', async () => {
    await mount({ records: [] });
    await setTextarea('capture-quote', QUOTE);
    await setSelect('reading:doc:doc-dune');
    await click(buttonWith('Save capture'));
    expect(document.body.textContent).toContain('Saved to Dune');
    const input = backend.commits[0];
    expect(input.imported_highlights![0].record_id).toBe('reading:doc:doc-dune');
    expect(input.reading_records![0]).toMatchObject({
      id: 'reading:doc:doc-dune',
      title: 'Dune',
      linked_doc_hash: 'doc-dune',
    });
    expect(input.annotation_projections).toHaveLength(1);
  });

  it('guards against double-submit', async () => {
    let release: (v: unknown) => void = () => undefined;
    backend.storage.commitReadingImport = (input: CommitReadingImportInput) => {
      backend.commits.push(input);
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    await mount();
    await setTextarea('capture-quote', QUOTE);
    const save = buttonWith('Save capture');
    await act(async () => {
      (save as HTMLElement).click();
    });
    await flush(10);
    await act(async () => {
      (save as HTMLElement).click();
    });
    await flush(10);
    expect(backend.commits).toHaveLength(1);
    await act(async () => {
      release({ batch_id: 'b', duplicate: false });
    });
    await flush();
    expect(document.body.textContent).toContain('Saved to Unsorted captures');
  });

  it('persists a typed draft across remount and clears it on discard', async () => {
    await mount();
    await setTextarea('capture-quote', 'a line worth keeping');
    expect(window.localStorage.getItem('marge:capture-draft:current')).toBeTruthy();

    const firstRoot = root!;
    await act(async () => firstRoot.unmount());
    root = null;
    host?.remove();
    await mount();
    expect(document.querySelector<HTMLTextAreaElement>('#capture-quote')!.value).toBe('a line worth keeping');

    await click(buttonWith('Discard draft'));
    expect(closed).toBe(1);
    expect(window.localStorage.getItem('marge:capture-draft:current')).toBeNull();
  });
});

describe('CaptureSheet voice flow', () => {
  it('transcribes a recording on-device into the quote field', async () => {
    stubVoice();
    backend.localImpl = async (_buf, onProgress) => {
      onProgress?.(0.5);
      onProgress?.(1);
      return QUOTE;
    };
    await mount({ initialMode: 'voice' });
    await click(buttonWith('Record a quote'));
    expect(document.body.textContent).toContain('Recording…');
    await click(buttonWith('Stop recording'));
    expect(document.querySelector<HTMLTextAreaElement>('#capture-quote')!.value).toBe(QUOTE);
    expect(document.body.textContent).toContain('Transcribed on this device');

    await click(buttonWith('Save capture'));
    expect(backend.commits).toHaveLength(1);
    expect(backend.commits[0].source?.kind).toBe('capture-voice');
    expect(backend.commits[0].imported_highlights![0].record_id).toBe('reading:unsorted');
  });

  it('falls back to the server transcriber with a clear label', async () => {
    stubVoice();
    backend.localImpl = async () => {
      throw new Error('whisper unavailable');
    };
    backend.serverImpl = async () => QUOTE;
    await mount({ initialMode: 'voice' });
    await click(buttonWith('Record a quote'));
    await click(buttonWith('Stop recording'));
    expect(document.body.textContent).toContain('Transcribed by the server');
    expect(document.querySelector<HTMLTextAreaElement>('#capture-quote')!.value).toBe(QUOTE);
  });

  it('keeps typed text and the recording when transcription fails, then retries', async () => {
    stubVoice();
    let attempts = 0;
    backend.localImpl = async () => {
      attempts++;
      throw new Error('whisper unavailable');
    };
    backend.serverImpl = async () => {
      throw new Error('offline');
    };
    await mount({ initialMode: 'voice' });
    await setTextarea('capture-note', 'keep this note');
    await click(buttonWith('Record a quote'));
    await click(buttonWith('Stop recording'));
    expect(document.body.textContent).toContain('Retry transcription');
    expect(document.querySelector<HTMLTextAreaElement>('#capture-note')!.value).toBe('keep this note');

    backend.localImpl = async () => QUOTE;
    await click(buttonWith('Retry transcription'));
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(document.querySelector<HTMLTextAreaElement>('#capture-quote')!.value).toBe(QUOTE);
    expect(document.querySelector<HTMLTextAreaElement>('#capture-note')!.value).toBe('keep this note');
  });
});

describe('CaptureSheet matching + unsorted', () => {
  it('shows ambiguous matches without changing the chosen target until the reader picks', async () => {
    await mount();
    await setTextarea('capture-quote', QUOTE);
    const select = document.querySelector<HTMLSelectElement>('#capture-target')!;
    expect(select.value).toBe('reading:unsorted');
    await click(buttonWith('Find in my books'));
    expect(document.body.textContent).toContain('Found in this book');
    expect(document.body.textContent).toContain('more than one book');
    // Still unsorted: matching never silently switched the target.
    expect(document.querySelector<HTMLSelectElement>('#capture-target')!.value).toBe('reading:unsorted');

    const duneRow = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').includes('Save to this book')
    )!;
    await click(duneRow);
    expect(document.querySelector<HTMLSelectElement>('#capture-target')!.value).toBe('reading:dune');
  });

  it('saves a share capture with source metadata, no fetching', async () => {
    await mount({
      initialMode: 'share',
      initialQuote: 'shared words worth keeping',
      sourceUrl: 'https://example.com/article',
      sourceTitle: 'An Article',
    });
    expect(document.querySelector<HTMLTextAreaElement>('#capture-quote')!.value).toContain('shared words');
    expect(document.querySelector<HTMLTextAreaElement>('#capture-note')!.value).toContain('https://example.com/article');
    await click(buttonWith('Save capture'));
    expect(backend.commits).toHaveLength(1);
    const h = backend.commits[0].imported_highlights![0];
    expect(backend.commits[0].source?.kind).toBe('capture-share');
    expect(h.provenance).toMatchObject({ sourceUrl: 'https://example.com/article', sourceTitle: 'An Article' });
    expect(h.record_id).toBe('reading:unsorted');
  });

  it('excludes Unsorted captures from companion shelf cards and search', () => {
    const companion = record({ id: 'reading:companion', linked_doc_hash: null, linked_document_available: false });
    const visible = visibleCompanionRecords([companion, UNSORTED_RECORD], [DUNE_DOC]);
    expect(visible.map((r) => r.id)).toEqual(['reading:companion']);
    const searched = filterCompanionRecords([UNSORTED_RECORD], {
      search: 'Unsorted',
      filter: 'all',
      sort: 'recent',
      activeShelf: null,
    });
    expect(searched).toEqual([]);
  });
});