import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateGroupKey } from '../core/e2ee';
import { normalizeText } from '../core/textNormalize';
import type { CanonicalDocument } from '../core/types';
import { drainGroupOutbox } from '../workers/outboxDrainer';
import type { OutboxEntry, SaveAnnotationInput } from '../workers/rpcTypes';
import { handleStorageRpc } from '../workers/storageHandler';
import { ApiError, type SyncedAnnotationWire } from '../workers/syncClient';
import { decryptAnnotationWire, encryptAnnotationWire, pullGroupAnnotations } from './useGroupSync';

/** What the server holds, and what it does with "everything after this number". */
let server: SyncedAnnotationWire[] = [];
vi.mock('../workers/syncClient', async (original) => ({
  ...(await original<typeof import('../workers/syncClient')>()),
  listGroupAnnotationsDelta: async (_group: string, since: number) => ({
    annotations: server.filter((wire) => wire.seq! > since),
    latest_seq: server.reduce((max, wire) => Math.max(max, wire.seq!), since),
  }),
}));

const DOC: CanonicalDocument = {
  cts_hash: 'doc-bad',
  title: 'Book',
  shingle_signature: [],
  total_blocks: 2,
  blocks: ['Paragraph one.', 'Paragraph two.'].map((text, i) => ({
    block_index: i,
    text,
    normalized_text: normalizeText(text),
    chapter_index: 0,
  })),
};

let circles = 0;
let circle = '';
let storageDown = new Set<string>();

const storage = {
  saveAnnotation: async (input: SaveAnnotationInput) => {
    if (storageDown.has(input.id)) throw new Error('Storage is unavailable');
    return handleStorageRpc('saveAnnotation', input);
  },
  deleteAnnotation: (id: string) => handleStorageRpc('deleteAnnotation', { id }),
  restoreAnnotation: (id: string) => handleStorageRpc('restoreAnnotation', { id }),
  getSyncCursor: (input: { group_id: string }) => handleStorageRpc('getSyncCursor', input),
  setSyncCursor: (input: { group_id: string; last_seq: number }) =>
    handleStorageRpc('setSyncCursor', input),
};

function note(name: string, overrides: Record<string, unknown> = {}): SyncedAnnotationWire {
  const wire = {
    id: `${circle}-${name}`,
    doc_hash: DOC.cts_hash,
    group_id: circle,
    author_id: 'friend',
    type: 'comment',
    body_text: `Note ${name}`,
    created_at: 1,
    hlc: '2',
    anchor: {
      source_cts_hash: DOC.cts_hash,
      block_index: 0,
      start_offset: 0,
      end_offset: 9,
      relative_progress: 0,
      exact: 'Paragraph',
      prefix: '',
      suffix: ' one.',
    },
    ...overrides,
  };
  return wire as unknown as SyncedAnnotationWire;
}

const put = (...wires: SyncedAnnotationWire[]) => {
  for (const wire of wires) server.push({ ...wire, seq: server.length + 1 });
};
const pull = (key?: CryptoKey) =>
  pullGroupAnnotations(
    circle,
    DOC,
    ['me'],
    storage as never,
    undefined,
    key && ((raw) => decryptAnnotationWire(key, raw))
  );
const shown = async () =>
  (
    await handleStorageRpc('getVisibleAnnotations', {
      local_doc_hash: DOC.cts_hash,
      group_id: circle,
      current_user_id: 'me',
      start_block: 0,
      end_block: 1,
      debrief_mode: true,
    })
  )
    .map((ann) => ann.body_text)
    .sort();
const cursor = () => storage.getSyncCursor({ group_id: circle });
const newKey = async () => (await generateGroupKey()).key;

beforeAll(async () => {
  await handleStorageRpc('upsertDocument', {
    cts_hash: DOC.cts_hash,
    title: DOC.title,
    opfs_cts_path: '/x',
    total_blocks: 2,
    shingle_signature: [],
  });
});
beforeEach(() => {
  circle = `circle-${++circles}`;
  server = [];
  storageDown = new Set();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('one bad note in a circle', () => {
  const { source_cts_hash: _gone, ...noSource } = note('x').anchor;
  it.each([
    ['no book in its anchor', { anchor: noSource }],
    ['no anchor', { anchor: undefined }],
    ['an anchor that is not one', { anchor: 'here' }],
    ['a place before the book starts', { anchor: { ...note('x').anchor, block_index: -1 } }],
    ['no date', { created_at: undefined }],
    ['a body that is not text', { body_text: { a: 1 } }],
    ['no type', { type: undefined }],
  ])('with %s is passed over, and the others arrive', async (_name, broken) => {
    put(note('a'), note('bad', broken), note('b'));
    await pull();
    expect(await shown()).toEqual(['Note a', 'Note b']);
    expect(await cursor()).toBe(3);
  });

  it('of a kind from a newer Marge does not stop the others, and is there after an update', async () => {
    put(note('a'), note('new', { type: 'sketch' }), note('b'));
    await pull();
    expect(await shown()).toEqual(['Note a', 'Note b']);
    expect(await cursor()).toBe(1);
  });
});

describe('storage trouble', () => {
  it('loses nothing: what failed is fetched again', async () => {
    put(note('a'), note('b'), note('c'));
    storageDown.add(`${circle}-b`);
    await expect(pull()).rejects.toThrow('Storage is unavailable');
    expect(await shown()).toEqual(['Note a', 'Note c']);
    expect(await cursor()).toBe(1);

    storageDown.clear();
    await pull();
    expect(await shown()).toEqual(['Note a', 'Note b', 'Note c']);
    expect(await cursor()).toBe(3);
  });
});

describe('an encrypted circle', () => {
  it('never stores a sealed note blank, and shows it once the key is here', async () => {
    const key = await newKey();
    put(note('plain'), await encryptAnnotationWire(key, note('sealed')), note('later'));
    await pull();
    expect(await shown()).toEqual(['Note later', 'Note plain']);
    expect(await cursor()).toBe(1);
    await pull(key);
    expect(await shown()).toEqual(['Note later', 'Note plain', 'Note sealed']);
    expect(await cursor()).toBe(3);
  });

  it('waits for the right key instead of giving notes up', async () => {
    const key = await newKey();
    put(await encryptAnnotationWire(key, note('a')));
    await pull(await newKey());
    expect(await cursor()).toBe(0);
    await pull(key);
    expect(await shown()).toEqual(['Note a']);
  });

  it('passes over a damaged note when the key opens the others', async () => {
    const key = await newKey();
    const damaged = await encryptAnnotationWire(key, note('damaged'));
    damaged.e2ee = { ...damaged.e2ee!, ct: `AAAA${damaged.e2ee!.ct.slice(4)}` };
    put(damaged, await encryptAnnotationWire(key, note('b')));
    await pull(key);
    expect(await shown()).toEqual(['Note b']);
    expect(await cursor()).toBe(2);
  });

  it('honours a deletion even without the key', async () => {
    const key = await newKey();
    put(await encryptAnnotationWire(key, note('a')));
    await pull(key);
    put(await encryptAnnotationWire(key, note('a', { deleted_at: 5, body_text: undefined })));
    await pull();
    expect(await shown()).toEqual([]);
    expect(await cursor()).toBe(2);
  });
});

it('keeps a note the server refuses, and does not ask again until the next day', async () => {
  const entry = { id: 'e', annotation_id: 'a', op_type: 'upsert', attempts: 0, payload_json: '{}' };
  const retries: number[] = [];
  const acked: string[] = [];
  const send = (error: Error) =>
    drainGroupOutbox({
      groupId: 'c',
      storage: {
        listDueOutbox: async () => [entry as OutboxEntry],
        ackOutbox: async ({ id }) => {
          acked.push(id);
          return { ok: true };
        },
        failOutbox: async ({ next_retry_at }) => {
          retries.push(next_retry_at);
          return { ok: true };
        },
      },
      media: { readAudioBlob: async () => ({ buffer: new ArrayBuffer(0) }) },
      pushAnnotation: async () => Promise.reject(error),
      uploadBlob: async () => ({ ok: true, key: '', url: '' }),
      now: () => 0,
    });
  expect(await send(new ApiError('No', 400, 'INVALID_NOTE'))).toEqual({ sent: 0, failed: 0 });
  expect(await send(new ApiError('Down', 502))).toEqual({ sent: 0, failed: 1 });
  expect(retries).toEqual([24 * 3_600_000, 1000]);
  expect(acked).toEqual([]);
});
