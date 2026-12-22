// @vitest-environment happy-dom
/** Cancel, Undo and Delete through the real reader, with the real SQL behind it. */
import { DatabaseSync } from 'node:sqlite';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileEpubToCTS } from '../core/epubCompiler';
import { LOCAL_HLC_NODE_ID } from '../core/hlc';
import type { CanonicalDocument } from '../core/types';
import type { SaveAnnotationInput } from '../workers/rpcTypes';
import {
  buildDeleteAnnotationSql,
  buildPurgeAnnotationSql,
  buildRestoreAnnotationSql,
  buildSaveAnnotationSql,
  buildUpsertResolvedAnchorSql,
  buildVisibleAnnotationsSql,
  mapRowToVisibleAnnotation,
  SCHEMA_MIGRATION_SQL,
  type SqlQuery,
} from '../workers/storageSchema';
import { ReaderView } from './ReaderView';
import { buildSampleBookEpub } from './sampleBook';
import { UNDO_TOAST_MS } from './UndoToast';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  recorderCancelled: 0,
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
}));

vi.mock('./useVoiceRecorder', async () => {
  const { useState } = await import('react');
  return {
    useVoiceRecorder: () => {
      const [status, setStatus] = useState('idle');
      return {
        status,
        liveLevel: 0,
        elapsedMs: 0,
        micError: null,
        startRecording: async () => (setStatus('recording'), true),
        stopRecording: async () => {
          setStatus('idle');
          return {
            buffer: new ArrayBuffer(8),
            mimeType: 'audio/webm',
            durationMs: 1200,
            waveformPeaks: new Uint8Array([1, 2]),
          };
        },
        cancelRecording: () => {
          backend.recorderCancelled += 1;
          setStatus('idle');
        },
        simulateVoiceNote: () => null,
      };
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let doc: CanonicalDocument;
let db: DatabaseSync;
let audio: Set<string>;
let unmount: () => Promise<void>;

beforeAll(async () => {
  doc = await compileEpubToCTS(buildSampleBookEpub());
});

const run = ({ sql, params }: SqlQuery) => db.prepare(sql).run(...params);
const rows = () => db.prepare('SELECT * FROM annotations').all() as Array<Record<string, unknown>>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_MIGRATION_SQL);
  audio = new Set();
  window.localStorage.clear();
  window.localStorage.setItem('marge:reader-prefs', JSON.stringify({ readingMode: 'scroll' }));
  Object.assign(backend.storage, {
    getPosition: async () => null,
    savePosition: async () => ({ ok: true }),
    updateProgress: async () => ({ high_water_block: 0, high_water_offset: 0 }),
    touchOpened: async () => ({ ok: true }),
    updateReadingStats: async () => ({ ok: true }),
    listDocumentsMissingMeta: async () => [],
    getChapterHotspots: async () => [],
    saveAnnotation: async (input: SaveAnnotationInput) => {
      run(buildSaveAnnotationSql(input));
      run(buildUpsertResolvedAnchorSql(input));
      return { id: input.id };
    },
    getVisibleAnnotations: async (input: Parameters<typeof buildVisibleAnnotationsSql>[0]) => {
      const q = buildVisibleAnnotationsSql(input);
      return db
        .prepare(q.sql)
        .all(...q.params)
        .map((row) => mapRowToVisibleAnnotation(row as Record<string, unknown>));
    },
    deleteAnnotation: async (id: string) => void run(buildDeleteAnnotationSql(id)),
    restoreAnnotation: async (id: string) => void run(buildRestoreAnnotationSql(id)),
    purgeAnnotation: async (id: string) => void buildPurgeAnnotationSql(id).forEach(run),
  });
  Object.assign(backend.media, {
    readCanonicalDocument: async () => doc,
    readAssetBlob: async () => ({ buffer: new ArrayBuffer(0), mime_type: 'image/svg+xml' }),
    writeAudioBlob: async (id: string) => {
      audio.add(`/audio/${id}.opus`);
      return { audio_opfs_path: `/audio/${id}.opus` };
    },
    deleteAudioBlob: async (path: string) => void audio.delete(path),
  });
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    });
  }
};

async function openReader() {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(ReaderView, {
        docMeta: {
          cts_hash: doc.cts_hash,
          title: doc.title,
          opfs_cts_path: '/docs/sample.cts.json',
          total_blocks: doc.total_blocks,
          shingle_signature: doc.shingle_signature,
          created_at: 0,
          high_water_block: 0,
          high_water_offset: 0,
          progress_updated_at: 0,
          author: null,
          language: null,
          cover_asset_id: null,
          progress_pct: null,
          finished_at: null,
          last_opened_at: null,
        },
        storageMode: 'memory',
        onBack: () => {},
      })
    );
  });
  unmount = () => act(async () => root.unmount());
  await settle();
}

const buttons = () => Array.from(document.querySelectorAll('button'));
const button = (name: string) =>
  buttons().find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name);

async function press(name: string) {
  const target = button(name);
  expect(target, `button "${name}"`).toBeDefined();
  await act(async () => target!.click());
  await settle();
}

const passage = () => {
  const block = doc.blocks.find((b) => b.kind === 'paragraph')!;
  return document.querySelector<HTMLElement>(`p[data-block-index="${block.block_index}"]`)!;
};
const mark = () => document.querySelector<HTMLElement>('mark');
const toast = () => document.querySelector('[role="status"]')!.textContent;

/** Choose a passage with the keyboard, which opens the same menu a swipe does. */
async function choosePassage() {
  await act(async () => {
    passage().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await settle();
}

async function tapMark() {
  await act(async () => mark()!.click());
  await settle();
}

async function writeNote(text: string) {
  await choosePassage();
  await press('Note');
  const field = document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await press('Save');
}

/** From the note composer, the mic opens the recorder. */
async function openMemoRecorder() {
  await press('Record a voice note');
  await press('Start Mic');
}

async function recordMemo() {
  await choosePassage();
  await press('Note');
  await openMemoRecorder();
}

describe('Cancel, Undo and Delete', () => {
  it('offers no Scribble, and closes the menu without saving', async () => {
    await openReader();
    await choosePassage();
    expect(button('Highlight')).toBeDefined();
    expect(button('Scribble')).toBeUndefined();
    await press('Close menu');
    expect(button('Highlight')).toBeUndefined();

    await choosePassage();
    await act(async () => document.body.click());
    expect(button('Highlight')).toBeUndefined();
    expect(rows()).toHaveLength(0);
  });

  it('undoes a new highlight', async () => {
    await openReader();
    await choosePassage();
    await press('Highlight');
    expect(mark()).not.toBeNull();
    expect(toast()).toContain('Highlighted');
    await press('Undo');
    expect(mark()).toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('removes a plain highlight from its popover and restores it', async () => {
    await openReader();
    await choosePassage();
    await press('Highlight');

    await tapMark();
    expect(document.querySelector('[aria-label="Margin thread"]')).toBeNull();
    for (const name of ['Remove highlight', 'Note', 'Close menu']) {
      expect(button(name), name).toBeDefined();
    }
    expect(button('Voice')).toBeUndefined();
    expect(button('Copy quote')).toBeUndefined();

    await press('Remove highlight');
    expect(mark()).toBeNull();
    expect(toast()).toContain('Highlight removed');
    await press('Undo');
    expect(mark()).not.toBeNull();
  });

  it('cancels a draft note, and undoes both adding and deleting one', async () => {
    await openReader();
    await choosePassage();
    await press('Note');
    await press('Cancel');
    expect(document.querySelector('textarea')).toBeNull();
    expect(rows()).toHaveLength(0);

    await writeNote('First thought');
    expect(toast()).toContain('Note added');
    await press('Undo');
    expect(rows()).toHaveLength(0);

    await writeNote('Second thought');
    await tapMark();
    await press('Delete note');
    expect(toast()).toContain('Note deleted');
    expect(document.body.textContent).not.toContain('Second thought');
    await press('Undo');
    // The thread that was open comes back with the note.
    expect(document.body.textContent).toContain('Second thought');
  });

  it('drops a memo discarded while recording or at review', async () => {
    await openReader();
    const cancelled = backend.recorderCancelled;
    await recordMemo();
    await press('Discard');
    expect(backend.recorderCancelled).toBe(cancelled + 1);

    // Discard returns to the note composer, so the mic is pressed again from there.
    await openMemoRecorder();
    await press('Stop');
    expect(button('Play')).toBeDefined();
    expect(button('Save')).toBeDefined();
    expect(rows()).toHaveLength(0);
    await press('Discard');

    expect(rows()).toHaveLength(0);
    expect(audio.size).toBe(0);
  });

  it('undoes saving a memo, and restores a deleted one with its audio', async () => {
    await openReader();
    await recordMemo();
    await press('Stop');
    await press('Save');
    expect(toast()).toContain('Voice memo saved');
    await press('Undo');
    expect(rows()).toHaveLength(0);
    expect(audio.size).toBe(0);

    await recordMemo();
    await press('Stop');
    await press('Save');
    await tapMark();
    await press('Delete voice memo');
    expect(toast()).toContain('Voice memo deleted');
    expect(audio.size).toBe(1);
    await press('Undo');
    expect(rows()).toHaveLength(1);
    expect(audio.has(String(rows()[0].audio_opfs_path))).toBe(true);
    expect(button('Play voice memo')).toBeDefined();
  });

  it('erases a deletion only once its undo window has passed', async () => {
    await openReader();
    await recordMemo();
    await press('Stop');
    await press('Save');
    await tapMark();
    // Only the timeouts: a faked performance.now() at 0 would read as a swipe just ended.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    await press('Delete voice memo');
    expect(toast()).toContain('Voice memo deleted');
    expect(rows()).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(UNDO_TOAST_MS + 100);
    });
    expect(toast()).toBe('');
    expect(rows()).toHaveLength(0);
    expect(audio.size).toBe(0);
  });

  it('stamps highlight, comment, and voice creations with the canonical local HLC', async () => {
    await openReader();

    await choosePassage();
    await press('Highlight');
    expect(rows()).toHaveLength(1);
    expect(String(rows()[0].hlc).endsWith(`-${LOCAL_HLC_NODE_ID}`)).toBe(true);
    await press('Undo');
    expect(rows()).toHaveLength(0);

    await writeNote('HLC thought');
    expect(rows()).toHaveLength(1);
    expect(String(rows()[0].hlc).endsWith(`-${LOCAL_HLC_NODE_ID}`)).toBe(true);
    await press('Undo');
    expect(rows()).toHaveLength(0);

    await recordMemo();
    await press('Stop');
    await press('Save');
    expect(rows()).toHaveLength(1);
    expect(String(rows()[0].hlc).endsWith(`-${LOCAL_HLC_NODE_ID}`)).toBe(true);
  });

  it('persists a fresh, greater HLC locally on undo-restore', async () => {
    await openReader();
    await writeNote('Restore me');
    const createdHlc = String(rows()[0].hlc);
    expect(createdHlc).toBeTruthy();

    await tapMark();
    await press('Delete note');
    expect(String(rows()[0].hlc)).toBe(createdHlc);

    await press('Undo');
    const restoredHlc = String(rows()[0].hlc);
    expect(restoredHlc > createdHlc).toBe(true);
    expect(restoredHlc.endsWith(`-${LOCAL_HLC_NODE_ID}`)).toBe(true);
    expect(document.body.textContent).toContain('Restore me');
  });

  it('still loads a scribble left by an earlier version', async () => {
    await openReader();
    await choosePassage();
    await press('Highlight');
    db.exec(`UPDATE annotations SET type = 'scribble', body_text = '{"strokes":[[[1,2]]]}'`);
    await unmount();
    document.body.innerHTML = '';

    await openReader();
    await tapMark();
    expect(document.body.textContent).toContain('Scribble from an earlier version');
    await press('Delete scribble');
    expect(mark()).toBeNull();
  });
});

describe('a passage across paragraphs', () => {
  it('saves as one highlight, is removed from any of its marks, and returns whole', async () => {
    await openReader();
    const [from, to] = Array.from(
      document.querySelectorAll<HTMLElement>('p[data-block-index]')
    ).slice(0, 2);
    const firstText = (el: HTMLElement) =>
      document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;
    await act(async () => {
      const range = document.createRange();
      range.setStart(firstText(from), 1);
      range.setEnd(firstText(to), 3);
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await press('Highlight');

    const markedBlocks = () =>
      new Set(
        Array.from(document.querySelectorAll('mark'), (m) => m.closest('[data-block-index]'))
      );
    expect(rows()).toHaveLength(1);
    expect(markedBlocks()).toEqual(new Set([from, to]));

    // Tap the mark in the second paragraph.
    const last = Array.from(document.querySelectorAll('mark')).at(-1)!;
    await act(async () => last.click());
    await settle();
    await press('Remove highlight');
    expect(mark()).toBeNull();
    await press('Undo');
    expect(rows()).toHaveLength(1);
    expect(markedBlocks()).toEqual(new Set([from, to]));
  });
});
