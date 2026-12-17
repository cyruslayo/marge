// @vitest-environment happy-dom
/**
 * Regression tests for canonical-document read failures during re-import.
 *
 * A transient readCanonicalDocument rejection must never look like a
 * missing document: the linked book choice is preserved/displayed, the
 * failure is surfaced with a retry, and commit is blocked so existing
 * placements cannot be rewritten as document_unavailable / quote-only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type {
  StoredDocumentWithProgress,
  StoredImportedHighlight,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import { ImportReadingSheet } from './ImportReadingSheet';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CANON: CanonicalDocument = {
  cts_hash: 'doc-dune',
  title: 'Dune',
  author: 'Frank Herbert',
  shingle_signature: [],
  total_blocks: 3,
  blocks: [
    {
      block_index: 0,
      text: 'Chapter One begins here.',
      normalized_text: 'chapter one begins here.',
      chapter_index: 0,
    },
    {
      block_index: 1,
      text: 'I must not fear. Fear is the mind-killer. It is a journey.',
      normalized_text: 'i must not fear. fear is the mind-killer. it is a journey.',
      chapter_index: 0,
    },
    {
      block_index: 2,
      text: 'Fear is the little-death that brings total obliteration in the end.',
      normalized_text: 'fear is the little-death that brings total obliteration in the end.',
      chapter_index: 0,
    },
  ],
  chapters: [{ chapter_index: 0, title: 'Chapter One', start_block: 0 }],
} as CanonicalDocument;

const DOC: StoredDocumentWithProgress = {
  cts_hash: 'doc-dune',
  title: 'Dune',
  opfs_cts_path: '/docs/doc-dune.cts.json',
  total_blocks: 3,
  shingle_signature: [],
  created_at: 1000,
  high_water_block: 0,
  high_water_offset: 0,
  progress_updated_at: 1000,
  author: 'Frank Herbert',
  language: 'en',
  cover_asset_id: null,
  progress_pct: null,
  finished_at: null,
  last_opened_at: null,
};

const CSV = [
  'Highlight ID,Book Title,Author,Highlight,Note,Location,Chapter,Color,Highlight Type,Date',
  '1,Dune,Frank Herbert,"I must not fear. Fear is the mind-killer.",A margin thought,88-90,Chapter One,yellow,highlight,2024-03-04T09:00:00.000Z',
  '2,Dune,Frank Herbert,Fear is the little-death that brings total obliteration,,91-93,Chapter One,blue,highlight,2024-03-04T09:01:00.000Z',
].join('\n');

const LINKED_RECORD: StoredReadingRecord = {
  id: 'reading:linked-dune',
  title: 'Dune',
  author: 'Frank Herbert',
  identifiers: null,
  linked_doc_hash: 'doc-dune',
  cover_asset_id: null,
  cover_style: null,
  status: 'reading',
  source_progress: { progress: 0.62, location: 'Location 800' },
  import_source_id: 'import-source:readwise-csv',
  created_at: 1000,
  updated_at: 2000,
  hlc: 'h1',
  deleted_at: null,
  highlight_count: 2,
  placed_highlight_count: 2,
  linked_document_title: 'Dune',
  linked_document_available: true,
};

const EXISTING_HIGHLIGHT: StoredImportedHighlight = {
  id: 'imported:existing:1',
  record_id: LINKED_RECORD.id,
  import_source_id: 'import-source:readwise-csv',
  batch_id: 'batch-existing',
  external_key: '1',
  dedupe_key: 'existing-key-1',
  kind: 'highlight',
  quote: 'I must not fear. Fear is the mind-killer.',
  note: 'A margin thought',
  location: 'Location 88-90',
  location_start: 88,
  location_end: 90,
  page: null,
  chapter: 'Chapter One',
  color: 'yellow',
  source_created_at: '2024-03-04T09:00:00.000Z',
  source_updated_at: null,
  provenance: { sourceKind: 'readwise-csv' },
  alignment: {
    status: 'placed',
    method: 'exact',
    confidence: 1,
    segments: [
      {
        block_index: 1,
        start_offset: 0,
        end_offset: 39,
        text: 'I must not fear. Fear is the mind-killer.',
        normalizedText: 'i must not fear. fear is the mind-killer.',
        method: 'exact',
        confidence: 1,
        quote_start: 0,
        quote_end: 39,
      },
    ],
    reasons: [],
    occurrenceCount: 1,
  },
  materialized_annotation_ids: ['imported:existing:1:0'],
  pinned_placement: false,
  user_edited_fields: [],
  source_removed_at: null,
  created_at: 1000,
  updated_at: 1000,
  hlc: 'h1',
};

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

function buttonWithText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text
  );
  if (!found) throw new Error('no button: ' + text);
  return found;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await flush();
}

async function renderSheet() {
  await act(async () => {
    root.render(
      <ImportReadingSheet open onClose={() => undefined} documents={[DOC]} />
    );
  });
  await flush();
}

async function chooseFile(name = 'readwise.csv', content = CSV) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File([content], name)],
  });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  backend.storage.listReadingRecords = vi.fn(async () => [LINKED_RECORD]);
  backend.storage.listImportedHighlights = vi.fn(async () => [EXISTING_HIGHLIGHT]);
  backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
    const batch = (input as { batch_id: string }).batch_id;
    return {
      batch_id: batch,
      duplicate: false,
      import_source_id: 'import-source:readwise-csv',
      reading_records_upserted: 1,
      imported_highlights_upserted: 2,
      annotations_materialized: 2,
      highlights_placed: 2,
    };
  });
  backend.storage.undoReadingImport = vi.fn(async (batchId: string) => ({
    batch_id: batchId,
    already_undone: false,
    conflicts: [],
    restored_annotations: 0,
    restored_imported_highlights: 0,
    restored_reading_records: 0,
    restored_import_source: false,
  }));
  backend.media.readCanonicalDocument = vi.fn(async () => CANON);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
  for (const key of Object.keys(backend.media)) delete backend.media[key];
});

describe('ImportReadingSheet canonical-document read failures', () => {
  it('surfaces the failure, preserves the linked document choice, blocks commit, and recovers on retry', async () => {
    const readMock = backend.media.readCanonicalDocument as unknown as ReturnType<typeof vi.fn>;
    readMock.mockRejectedValueOnce(new Error('OPFS read failed'));

    await renderSheet();
    await chooseFile();

    expect(document.body.textContent).toContain('Found 1 book');
    // Failure is clearly surfaced with a retry action and its detail.
    expect(document.body.textContent).toContain("Couldn't open");
    expect(document.body.textContent).toContain('Dune');
    expect(document.body.textContent).toContain('Retry loading');
    expect(document.body.textContent).toContain('OPFS read failed');

    // Existing linked record keeps its document choice; companion is NOT chosen.
    const documentRadio = document.querySelector<HTMLInputElement>(
      'input[value="doc:doc-dune"]'
    );
    expect(documentRadio).toBeTruthy();
    expect(documentRadio!.checked).toBe(true);
    const companionRadio = document.querySelector<HTMLInputElement>('input[value="companion"]');
    expect(companionRadio).toBeTruthy();
    expect(companionRadio!.checked).toBe(false);

    // Commit is blocked while the canonical document failed to load.
    const commit = buttonWithText('Import reading history');
    expect(commit.disabled).toBe(true);
    await click(commit);
    const commitFn = backend.storage.commitReadingImport as unknown as ReturnType<typeof vi.fn>;
    expect(commitFn).not.toHaveBeenCalled();

    // Retry recovers without a companion fallback, then commit uses the
    // linked document and materializes placed highlights (no downgrade).
    readMock.mockResolvedValue(CANON);
    await click(buttonWithText('Retry loading'));
    expect(document.body.textContent).not.toContain("Couldn't open");
    expect(document.body.textContent).not.toContain('Retry loading');
    expect(document.querySelector<HTMLInputElement>('input[value="doc:doc-dune"]')!.checked).toBe(
      true
    );
    expect(document.querySelector<HTMLInputElement>('input[value="companion"]')!.checked).toBe(
      false
    );
    expect(buttonWithText('Import reading history').disabled).toBe(false);

    await click(buttonWithText('Import reading history'));
    expect(commitFn).toHaveBeenCalledTimes(1);
    const input = commitFn.mock.calls[0][0] as {
      reading_records?: Array<{ id: string; linked_doc_hash?: string | null }>;
      imported_highlights?: Array<{
        alignment?: { status?: string; reasons?: string[] };
        materialized_annotation_ids?: string[];
      }>;
      annotation_projections?: unknown[];
    };
    expect(input.reading_records?.[0].id).toBe(LINKED_RECORD.id);
    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    expect(input.annotation_projections?.length ?? 0).toBeGreaterThan(0);
    expect(input.imported_highlights?.length ?? 0).toBeGreaterThan(0);
    for (const highlight of input.imported_highlights ?? []) {
      expect(highlight.alignment?.reasons ?? []).not.toContain('document_unavailable');
    }
  });

  it('still blocks commit if the user picks companion while the linked document failed to load', async () => {
    const readMock = backend.media.readCanonicalDocument as unknown as ReturnType<typeof vi.fn>;
    readMock.mockRejectedValue(new Error('Transient read failure'));

    await renderSheet();
    await chooseFile();
    expect(document.body.textContent).toContain('Found 1 book');

    const companionRadio = document.querySelector<HTMLInputElement>('input[value="companion"]')!;
    expect(companionRadio.checked).toBe(false);
    await click(companionRadio);
    expect(companionRadio.checked).toBe(true);

    // Committing a companion for an already-linked record would keep the
    // old linked_doc_hash and rewrite highlights as document_unavailable,
    // so the wizard refuses to commit until the document loads.
    const commit = buttonWithText('Import reading history');
    expect(commit.disabled).toBe(true);
    await click(commit);
    const commitFn = backend.storage.commitReadingImport as unknown as ReturnType<typeof vi.fn>;
    expect(commitFn).not.toHaveBeenCalled();
  });
});
