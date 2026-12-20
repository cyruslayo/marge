// @vitest-environment happy-dom
/** Bring Your Reading wizard + companion shelf/notebook UI. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type {
  StoredDocumentWithProgress,
  StoredImportedHighlight,
  StoredReadingRecord,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import { AllNotes } from './AllNotes';
import { CompanionBookCard, CompanionNotebookSheet, linkRecordAndPlaceQuotes } from './CompanionBooks';
import { ImportReadingSheet } from './ImportReadingSheet';
import { LibraryShelf } from './LibraryShelf';
import { Notebook } from './Notebook';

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
    { block_index: 0, text: 'Chapter One begins here.', normalized_text: 'chapter one begins here.', chapter_index: 0 },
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

const OTHER_DOC: StoredDocumentWithProgress = {
  ...DOC,
  cts_hash: 'doc-other',
  title: 'Something Else Entirely',
  author: 'Another Writer',
  opfs_cts_path: '/docs/doc-other.cts.json',
};

const OTHER_CANON: CanonicalDocument = {
  cts_hash: 'doc-other',
  title: 'Something Else Entirely',
  author: 'Another Writer',
  shingle_signature: [],
  total_blocks: 1,
  blocks: [{ block_index: 0, text: 'Completely unrelated prose here.', normalized_text: 'completely unrelated prose here.', chapter_index: 0 }],
} as CanonicalDocument;

const CSV = [
  'Highlight ID,Book Title,Author,Highlight,Note,Location,Chapter,Color,Highlight Type,Date',
  '1,Dune,Frank Herbert,"I must not fear. Fear is the mind-killer.",A margin thought,88-90,Chapter One,yellow,highlight,2024-03-04T09:00:00.000Z',
  '2,Dune,Frank Herbert,Fear is the little-death that brings total obliteration,,91-93,Chapter One,blue,highlight,2024-03-04T09:01:00.000Z',
].join('\n');

function companionRecord(overrides: Partial<StoredReadingRecord> = {}): StoredReadingRecord {
  return {
    id: 'reading:fp:abc',
    title: 'Dune',
    author: 'Frank Herbert',
    identifiers: null,
    linked_doc_hash: null,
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
    placed_highlight_count: 0,
    linked_document_title: null,
    linked_document_available: false,
    ...overrides,
  };
}

function importedHighlight(
  overrides: Partial<StoredImportedHighlight> & { id: string }
): StoredImportedHighlight {
  return {
    record_id: 'reading:fp:abc',
    import_source_id: 'import-source:readwise-csv',
    batch_id: 'batch-1',
    external_key: null,
    dedupe_key: 'k1',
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
    alignment: { status: 'quote_only', method: 'none', confidence: 0, segments: [], reasons: ['no_linked_document'] },
    materialized_annotation_ids: [],
    pinned_placement: false,
    user_edited_fields: [],
    source_removed_at: null,
    created_at: 1000,
    updated_at: 1000,
    hlc: 'h1',
    ...overrides,
  };
}

/** The materialized annotation row for the placed highlight in notebook mocks. */
function placedRowFull(): VisibleAnnotation & { doc_title: string; doc_author: string | null } {
  return {
    id: 'ann-placed',
    doc_hash: 'doc-dune',
    group_id: 'local-circle',
    author_id: 'reader-me',
    type: 'highlight',
    highlight_color: 'amber',
    anchor: {
      source_cts_hash: 'doc-dune',
      block_index: 1,
      start_offset: 0,
      end_offset: 20,
      relative_progress: 0.5,
      exact: 'I must not fear. Fear is the mind-killer.',
      prefix: '',
      suffix: '',
    },
    body_text: 'Placed note text',
    created_at: 1000,
    sync_status: 'local',
    local_doc_hash: 'doc-dune',
    local_block_index: 1,
    local_start_offset: 0,
    local_end_offset: 20,
    resolution_status: 'exact',
    doc_title: 'Dune',
    doc_author: 'Frank Herbert',
  };
}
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

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  backend.storage.listReadingRecords = vi.fn(async () => []);
  backend.storage.listImportedHighlights = vi.fn(async () => []);
  backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
    const batch = (input as { batch_id: string }).batch_id;
    return {
      batch_id: batch,
      duplicate: false,
      import_source_id: 'import-source:readwise-csv',
      reading_records_upserted: 1,
      imported_highlights_upserted: 2,
      annotations_materialized: 0,
      highlights_placed: 1,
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
  backend.storage.linkReadingRecordToDocument = vi.fn(async () => companionRecord());
  backend.media.readCanonicalDocument = vi.fn(async (path: string) =>
    path.includes('other') ? OTHER_CANON : CANON
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
  for (const key of Object.keys(backend.media)) delete backend.media[key];
});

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

describe('ImportReadingSheet', () => {
  it('parses a Readwise file, preselects the verified book, commits, and undoes', async () => {
    const onImported = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        <ImportReadingSheet
          open
          onClose={() => undefined}
          documents={[DOC]}
          onImported={onImported}
        />
      );
    });
    await flush();
    expect(document.body.textContent).toContain('Kindle Notebook export');
    expect(document.body.textContent).toContain('Readwise CSV export');

    const sourceRadio = [
      ...document.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    ].find((r) => r.value === 'readwise-csv')!;
    await click(sourceRadio);
    // The file input is driven directly below (the hidden picker button
    // would open an OS dialog).
    await chooseFile();

    expect(document.body.textContent).toContain('Found 1 book');
    expect(document.body.textContent).toContain('quotes verified');
    const commit = buttonWithText('Import reading history');
    expect(commit.disabled).toBe(false);

    await click(commit);
    const commitFn = backend.storage.commitReadingImport as unknown as ReturnType<typeof vi.fn>;
    expect(commitFn).toHaveBeenCalledTimes(1);
    const input = commitFn.mock.calls[0][0] as {
      batch_id: string;
      annotation_projections?: unknown[];
      reading_records?: Array<{ linked_doc_hash?: string | null }>;
    };
    expect(input.batch_id).toBeTruthy();
    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    expect(input.annotation_projections?.length).toBeGreaterThan(0);
    expect(document.body.textContent).toContain('Reading history imported');

    await click(buttonWithText('Undo import'));
    const undoFn = backend.storage.undoReadingImport as unknown as ReturnType<typeof vi.fn>;
    expect(undoFn).toHaveBeenCalledWith(input.batch_id);
    expect(document.body.textContent).toContain('Import undone');
    expect(onImported).toHaveBeenCalled();
  });

  it('requires an explicit choice when no candidate is strong, then imports as companion', async () => {
    await act(async () => {
      root.render(
        <ImportReadingSheet open onClose={() => undefined} documents={[OTHER_DOC]} />
      );
    });
    await flush();
    await chooseFile();
    expect(document.body.textContent).toContain('Found 1 book');
    const commit = buttonWithText('Import reading history');
    expect(commit.disabled).toBe(true);

    const companionRadio = document.querySelector<HTMLInputElement>('input[value="companion"]')!;
    expect(companionRadio).toBeTruthy();
    await click(companionRadio);
    expect(document.body.textContent).toContain('Companion notebook');
    expect(buttonWithText('Import reading history').disabled).toBe(false);

    await click(buttonWithText('Import reading history'));
    const commitFn = backend.storage.commitReadingImport as unknown as ReturnType<typeof vi.fn>;
    const input = commitFn.mock.calls[0][0] as {
      annotation_projections?: unknown[];
      reading_records?: Array<{ linked_doc_hash?: string | null }>;
    };
    expect(input.annotation_projections).toHaveLength(0);
    expect(input.reading_records?.[0].linked_doc_hash).toBeFalsy();
  });
});

describe('Companion shelf + notebook', () => {
  it('renders a companion card and opens it', async () => {
    const onOpen = vi.fn();
    await act(async () => {
      root.render(<CompanionBookCard record={companionRecord()} onOpen={onOpen} />);
    });
    await flush();
    expect(document.body.textContent).toContain('Dune');
    expect(document.body.textContent).toContain('Notes only');
    expect(document.body.textContent).toContain('62%');
    const titleButton = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Dune')
    )!;
    await click(titleButton);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('links a shelf book and places its quotes without re-importing', async () => {
    let placed = false;
    type CapturedCommit = {
      batch_id: string;
      annotation_projections?: Array<Record<string, unknown>>;
      reading_records?: Array<Record<string, unknown>>;
      imported_highlights?: Array<Record<string, unknown>>;
    };
    const captured: { input: CapturedCommit | null } = { input: null };
    const unplaced = () => [
      importedHighlight({ id: 'h-removed', source_removed_at: 5000 }),
      importedHighlight({
        id: 'h-needs',
        quote: 'Fear is the little-death that brings total obliteration',
        note: null,
        location_start: 91,
        alignment: { status: 'needs_review', method: 'exact', confidence: 0.5, segments: [] },
      }),
    ];
    const placedList = () => [
      importedHighlight({
        id: 'h-removed',
        source_removed_at: 5000,
        alignment: {
          status: 'placed',
          method: 'exact',
          confidence: 1,
          segments: [{ block_index: 1, start_offset: 0, end_offset: 20, method: 'exact', confidence: 1 }],
        },
        materialized_annotation_ids: ['imported:h-removed:0'],
      }),
      importedHighlight({
        id: 'h-needs',
        quote: 'Fear is the little-death that brings total obliteration',
        note: null,
        location_start: 91,
        alignment: {
          status: 'placed',
          method: 'exact',
          confidence: 1,
          segments: [{ block_index: 2, start_offset: 0, end_offset: 20, method: 'exact', confidence: 1 }],
        },
        materialized_annotation_ids: ['imported:h-needs:0'],
      }),
    ];
    backend.storage.listImportedHighlights = vi.fn(async () =>
      placed ? placedList() : unplaced()
    );
    backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
      captured.input = input as CapturedCommit;
      placed = true;
      const typed = input as { batch_id: string; imported_highlights?: unknown[]; annotation_projections?: unknown[] };
      return {
        batch_id: typed.batch_id,
        duplicate: false,
        import_source_id: null,
        reading_records_upserted: 1,
        imported_highlights_upserted: typed.imported_highlights?.length ?? 0,
        annotations_materialized: typed.annotation_projections?.length ?? 0,
        highlights_placed: 2,
      };
    });
    const onLinked = vi.fn();
    await act(async () => {
      root.render(
        <CompanionNotebookSheet
          open
          record={companionRecord()}
          records={[companionRecord()]}
          documents={[DOC]}
          onClose={() => undefined}
          onLinked={onLinked}
        />
      );
    });
    await flush();
    expect(document.body.textContent).toContain('Chapter One');
    expect(document.body.textContent).toContain('A margin thought');
    expect(document.body.textContent).toContain('Your note');
    expect(document.body.textContent).toContain('Quote only');
    expect(document.body.textContent).toContain('Needs review');
    expect(document.body.textContent).toContain('Removed from source · kept here');
    expect(document.body.textContent).toContain('kept separate from your place in Marge');

    await click(buttonWithText('Link'));
    const linkFn = backend.storage.linkReadingRecordToDocument as unknown as ReturnType<typeof vi.fn>;
    expect(linkFn).toHaveBeenCalledWith('reading:fp:abc', 'doc-dune');
    expect(captured.input).toBeTruthy();
    expect(captured.input?.annotation_projections).toHaveLength(2);
    expect(captured.input?.annotation_projections?.[0].group_id).toBe('local-circle');
    expect(captured.input?.annotation_projections?.[0].doc_hash).toBe('doc-dune');
    expect(captured.input?.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    const removedUpsert = captured.input?.imported_highlights?.find((h) => h.id === 'h-removed');
    expect(removedUpsert?.source_removed).toBe(true);
    expect(onLinked).toHaveBeenCalled();
    expect(document.body.textContent).toContain('Linked to Dune — 2 highlights placed on the page.');
    expect(document.body.textContent).not.toContain('Re-import the same file');
    expect(document.body.textContent).toContain('Placed in Marge');
  });

  it('hides link and add-EPUB controls for an unsorted capture and never links it', async () => {
    const unsorted = () =>
      companionRecord({
        id: 'reading:unsorted',
        title: 'Unsorted captures',
        author: null,
        import_source_id: 'import-source:capture-text',
        linked_doc_hash: null,
        linked_document_available: false,
        highlight_count: 1,
      });
    backend.storage.listImportedHighlights = vi.fn(async () => [
      importedHighlight({
        id: 'cap-1',
        record_id: 'reading:unsorted',
        quote: 'A captured quote',
        note: 'A captured note',
      }),
    ]);
    const onAddEpub = vi.fn();
    await act(async () => {
      root.render(
        <CompanionNotebookSheet
          open
          record={unsorted()}
          records={[unsorted()]}
          documents={[DOC]}
          onClose={() => undefined}
          onAddEpub={onAddEpub}
        />
      );
    });
    await flush();
    expect(document.body.textContent).toContain('A captured quote');
    expect(document.body.textContent).not.toContain('Bring this book into Marge');
    expect(document.querySelector('[aria-label="Link this book in Marge"]')).toBeNull();
    expect(
      [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Link')
    ).toBe(false);
    expect(
      [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Add an EPUB')
    ).toBe(false);
    expect(backend.storage.linkReadingRecordToDocument).not.toHaveBeenCalled();
  });

  it('refuses to link an unsorted capture even programmatically', async () => {
    const unsorted = companionRecord({
      id: 'reading:unsorted',
      title: 'Unsorted captures',
      author: null,
    });
    await expect(
      linkRecordAndPlaceQuotes({ record: unsorted, doc: DOC, authorId: 'reader-me' })
    ).rejects.toThrow(/Unsorted/i);
    expect(backend.storage.linkReadingRecordToDocument).not.toHaveBeenCalled();
  });

  it('does not render an unsorted capture as a companion card', async () => {
    const onOpen = vi.fn();
    await act(async () => {
      root.render(
        <CompanionBookCard
          record={companionRecord({ id: 'reading:unsorted', title: 'Unsorted captures' })}
          onOpen={onOpen}
        />
      );
    });
    await flush();
    expect(container.textContent).toBe('');
    expect(document.body.textContent).not.toContain('Unsorted captures');
  });

  it('keeps the link and offers a retry when placing quotes fails', async () => {
    let placed = false;
    let attempts = 0;
    backend.storage.listImportedHighlights = vi.fn(async () =>
      placed
        ? [
            importedHighlight({
              id: 'h-retry',
              alignment: {
                status: 'placed',
                method: 'exact',
                confidence: 1,
                segments: [{ block_index: 1, start_offset: 0, end_offset: 20, method: 'exact', confidence: 1 }],
              },
              materialized_annotation_ids: ['imported:h-retry:0'],
            }),
          ]
        : [importedHighlight({ id: 'h-retry' })]
    );
    backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
      attempts++;
      if (attempts === 1) throw new Error('disk full');
      placed = true;
      const typed = input as { batch_id: string };
      return {
        batch_id: typed.batch_id,
        duplicate: false,
        import_source_id: null,
        reading_records_upserted: 1,
        imported_highlights_upserted: 1,
        annotations_materialized: 1,
        highlights_placed: 1,
      };
    });
    const onLinked = vi.fn();
    await act(async () => {
      root.render(
        <CompanionNotebookSheet
          open
          record={companionRecord()}
          records={[companionRecord()]}
          documents={[DOC]}
          onClose={() => undefined}
          onLinked={onLinked}
        />
      );
    });
    await flush();
    await click(buttonWithText('Link'));
    const linkFn = backend.storage.linkReadingRecordToDocument as unknown as ReturnType<typeof vi.fn>;
    expect(linkFn).toHaveBeenCalledWith('reading:fp:abc', 'doc-dune');
    expect(document.body.textContent).toContain('placing quotes failed');
    expect(document.body.textContent).toContain('Your link is saved');
    expect(onLinked).not.toHaveBeenCalled();

    await click(buttonWithText('Retry placing quotes'));
    expect(attempts).toBe(2);
    expect(document.body.textContent).toContain('1 highlight placed on the page.');
    expect(onLinked).toHaveBeenCalledTimes(1);
  });
});

describe('Companion on the shelf + all notes', () => {
  it('shows a companion on an otherwise empty shelf and opens its notebook', async () => {
    backend.storage.listReadingRecords = vi.fn(async () => [companionRecord()]);
    backend.storage.listImportedHighlights = vi.fn(async () => [
      importedHighlight({ id: 'h-shelf' }),
    ]);
    backend.storage.countVisibleAnnotationsByDoc = vi.fn(async () => ({}));
    backend.storage.listDocumentsMissingMeta = vi.fn(async () => []);
    backend.storage.listDocuments = vi.fn(async () => []);
    backend.storage.listDeletedDocuments = vi.fn(async () => []);
    await act(async () => {
      root.render(
        <LibraryShelf
          documents={[]}
          storageMode="opfs"
          retrying={false}
          onRetryStorage={() => undefined}
          loading={false}
          onOpenBook={() => undefined}
          onShareBook={() => undefined}
          onDocumentsChanged={async () => []}
        />
      );
    });
    await flush();
    // Companions sit in the normal shelf grid, marked Notes only, with no separate section.
    expect(document.body.textContent).not.toContain('Imported companions');
    expect(document.querySelector('[aria-label="Companion books"]')).toBeNull();
    expect(document.body.textContent).toContain('Notes only');
    expect(document.body.textContent).toContain('Dune');
    const openButton = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Dune')
    )!;
    await click(openButton);
    expect(document.body.textContent).toContain('A margin thought');
    expect(document.body.textContent).toContain('Your note');
  });

  it('includes companion imported notes in All notes with book and source labels', async () => {
    backend.storage.listAllNotes = vi.fn(async () => []);
    backend.storage.countHiddenAnnotations = vi.fn(async () => 0);
    backend.storage.listReadingRecords = vi.fn(async () => [companionRecord()]);
    backend.storage.listImportedHighlights = vi.fn(async () => [
      importedHighlight({ id: 'h-all' }),
    ]);
    await act(async () => {
      root.render(
        <AllNotes
          documents={[]}
          userId="reader-me"
          onBack={() => undefined}
          onOpenInBook={() => undefined}
        />
      );
    });
    await flush();
    expect(document.body.textContent).toContain('Imported notes (1)');
    expect(document.body.textContent).toContain('A margin thought');
    expect(document.body.textContent).toContain('Readwise');
  });
});
describe('Linked book imported entries in Notebook / All Notes', () => {
  const linkedRecord = () =>
    companionRecord({
      id: 'rec-linked',
      linked_doc_hash: 'doc-dune',
      linked_document_available: true,
      linked_document_title: 'Dune',
    });

  const linkedHighlights = () => [
    importedHighlight({
      id: 'h-placed',
      record_id: 'rec-linked',
      quote: 'I must not fear. Fear is the mind-killer.',
      note: 'Placed note text',
      alignment: {
        status: 'placed',
        method: 'exact',
        confidence: 1,
        segments: [{ block_index: 1, start_offset: 0, end_offset: 20, method: 'exact', confidence: 1 }],
      },
      materialized_annotation_ids: ['ann-placed'],
    }),
    importedHighlight({
      id: 'h-noteonly',
      record_id: 'rec-linked',
      kind: 'note',
      quote: null,
      note: 'Only a thought lives here',
      alignment: { status: 'quote_only', method: 'none', confidence: 0, segments: [] },
      materialized_annotation_ids: [],
    }),
    importedHighlight({
      id: 'h-quoteonly',
      record_id: 'rec-linked',
      quote: 'An unplaced quote about journeys',
      note: null,
      alignment: { status: 'needs_review', method: 'exact', confidence: 0.5, segments: [] },
      materialized_annotation_ids: [],
    }),
  ];

  const occurrences = (needle: string) =>
    document.body.textContent?.split(needle).length !== undefined
      ? (document.body.textContent?.split(needle).length ?? 1) - 1
      : 0;

  it('Notebook shows placed + note-only + quote-only exactly once', async () => {
    backend.storage.getBookNotebook = vi.fn(async () => [placedRowFull()]);
    backend.storage.countHiddenAnnotations = vi.fn(async () => 0);
    backend.storage.getReadingRecordByDocumentHash = vi.fn(async () => linkedRecord());
    backend.storage.listImportedHighlights = vi.fn(async () => linkedHighlights());
    await act(async () => {
      root.render(
        <Notebook doc={DOC} userId="reader-me" onBack={() => undefined} onOpenInBook={() => undefined} />
      );
    });
    await flush();
    expect(document.querySelectorAll('article')).toHaveLength(3);
    expect(occurrences('I must not fear. Fear is the mind-killer.')).toBe(1);
    expect(occurrences('Placed note text')).toBe(1);
    expect(occurrences('Only a thought lives here')).toBe(1);
    expect(occurrences('An unplaced quote about journeys')).toBe(1);
    expect(document.body.textContent).toContain('Imported note');
    expect(document.body.textContent).toContain('Needs review');
    expect(document.body.textContent).toContain('Readwise import');
  });

  it('All Notes includes linked unplaced imports without duplicating placed ones', async () => {
    backend.storage.listAllNotes = vi.fn(async () => [placedRowFull()]);
    backend.storage.countHiddenAnnotations = vi.fn(async () => 0);
    backend.storage.listReadingRecords = vi.fn(async () => [linkedRecord(), companionRecord()]);
    backend.storage.listImportedHighlights = vi.fn(async (recordId: string) =>
      recordId === 'rec-linked'
        ? linkedHighlights()
        : [
            importedHighlight({
              id: 'h-companion',
              quote: 'A companion quote about deserts',
              note: 'A margin thought',
            }),
          ]
    );
    await act(async () => {
      root.render(
        <AllNotes
          documents={[DOC]}
          userId="reader-me"
          onBack={() => undefined}
          onOpenInBook={() => undefined}
        />
      );
    });
    await flush();
    expect(document.body.textContent).toContain('Imported notes (3)');
    expect(occurrences('I must not fear. Fear is the mind-killer.')).toBe(1);
    expect(occurrences('Only a thought lives here')).toBe(1);
    expect(occurrences('An unplaced quote about journeys')).toBe(1);
    expect(occurrences('A margin thought')).toBe(1);
    expect(document.body.textContent).toContain('Linked to Dune');
    expect(document.body.textContent).toContain('Readwise');
  });
});