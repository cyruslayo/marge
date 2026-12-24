// @vitest-environment happy-dom
/** Where a book lands when it opens must not be saved as the reader's place. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';

const h = vi.hoisted(() => ({ savePosition: vi.fn(async () => ({ ok: true })) }));

vi.mock('../workers/workerClient', () => {
  const table: Record<string, unknown> = {
    savePosition: h.savePosition,
    getPosition: async () => null,
    getVisibleAnnotations: async () => [],
    readCanonicalDocument: async () => ({
      cts_hash: 'b',
      total_blocks: 2,
      blocks: [0, 1].map((i) => ({ block_index: i, text: `P${i}`, normalized_text: '', chapter_index: 0 })),
    }),
  };
  const client = new Proxy(table, {
    get: (target, prop: string) => target[prop] ?? (async () => ({ ok: true })),
  });
  return { storageClient: client, mediaClient: client };
});

import { useReaderDocument } from './useReaderDocument';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOC = { cts_hash: 'b', opfs_cts_path: '/b', high_water_block: 0 } as StoredDocumentWithProgress;
let root: Root;
let container: HTMLElement;
let reader: ReturnType<typeof useReaderDocument>;

function Reader() {
  reader = useReaderDocument({ docMeta: DOC, canvasEl: null, readingMode: 'paginated' });
  return null;
}
const at = (blockIndex: number) =>
  act(async () => reader.reportPosition({ chapterIndex: 0, blockIndex, chapterRatio: 0 }));

beforeEach(async () => {
  h.savePosition.mockClear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root.render(<Reader />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it('saves nothing for a book that was only opened and closed', async () => {
  await at(0);
  expect(reader.position).toMatchObject({ blockIndex: 0 });
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
  });
  act(() => root.render(null));
  expect(h.savePosition).not.toHaveBeenCalled();
});

it('does not save the same spot again when the phone is turned after coming back', async () => {
  const show = (state: string) => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  await at(0);
  window.dispatchEvent(new Event('wheel'));
  await at(20);
  show('hidden');
  expect(h.savePosition).toHaveBeenCalledTimes(1);
  show('visible');
  await at(21);
  show('hidden');
  expect(h.savePosition).toHaveBeenCalledTimes(1);
  // Read-aloud moves on without a touch, and that still counts.
  show('visible');
  await at(30);
  show('hidden');
  expect(h.savePosition).toHaveBeenCalledTimes(2);
  show('visible');
  window.dispatchEvent(new Event('wheel'));
  await at(30);
  show('hidden');
  expect(h.savePosition).toHaveBeenCalledTimes(3);
});

it.each(['pointerdown', 'touchstart', 'wheel', 'keydown'])('saves the page reached after %s', async (kind) => {
  await at(0);
  window.dispatchEvent(new Event(kind));
  await at(1);
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
  });
  expect(h.savePosition).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ cts_hash: 'b', block_index: 1 })
  );
});
