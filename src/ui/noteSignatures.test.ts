// @vitest-environment happy-dom
/** Notes go out signed for the id their circle files them under, and older ones are put right. */
import { beforeEach, expect, it, vi } from 'vitest';
import { checkAnnotationSignature } from '../core/annotationSignature';
import { encryptJson, generateGroupKey, importGroupKey } from '../core/e2ee';
import type { VisibleAnnotation } from '../workers/rpcTypes';

const store = vi.hoisted(() => ({
  notes: [] as Array<{ id: string }>,
  sent: [] as Array<{ annotation_id: string; payload_json: string }>,
  identity: null as unknown,
}));
vi.mock('../workers/workerClient', () => ({
  mediaClient: {},
  storageClient: {
    getDeviceIdentity: async () => store.identity,
    saveDeviceIdentity: async (identity: unknown) => void (store.identity = identity),
    getBookNotebook: async () => store.notes,
    saveAnnotation: async (note: { id: string }) => {
      store.notes = store.notes.map((n) => (n.id === note.id ? note : n));
    },
    enqueueOutbox: async (entry: never) => void store.sent.push(entry),
  },
}));

import { asCircleAuthor, decryptAnnotationWire, repairSignatures, signForCircle } from './useGroupSync';

const note = (id: string, author_id: string) =>
  ({
    id,
    doc_hash: 'book',
    group_id: 'circle',
    author_id,
    type: 'comment',
    body_text: id,
    created_at: 5,
    hlc: '',
    anchor: { source_cts_hash: 'book', block_index: 1, exact: 'x' },
    local_doc_hash: 'book',
    local_block_index: 4,
  }) as unknown as VisibleAnnotation;
const signIn = () =>
  window.localStorage.setItem(
    'marge:auth-session',
    JSON.stringify({ user: { id: 'account' }, entitlements: { tier: 'free' } })
  );

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem('marge:own-user-ids', JSON.stringify(['reader-me']));
  store.notes = [];
  store.sent = [];
  store.identity = null;
});

it('signs the reader’s own note as their account, and leaves a friend’s alone', async () => {
  signIn();
  const mine = await signForCircle(asCircleAuthor(note('mine', 'reader-me'), 'circle'));
  expect(mine.author_id).toBe('account');
  expect(await checkAnnotationSignature(mine)).toBe('valid');
  const friends = { ...note('theirs', 'tobi'), signature: 'theirs' };
  expect(asCircleAuthor(friends, 'circle')).toBe(friends);
});

it('signs a guest’s note for the seat their device was given', () => {
  expect(asCircleAuthor(note('a', 'reader-me'), 'circle').author_id).toBe('reader-me');
  window.localStorage.setItem('marge:circle-seat:circle', 'account');
  expect(asCircleAuthor(note('a', 'reader-me'), 'circle').author_id).toBe('account');
});

it('signs older notes again, once, and only those the reader really wrote', async () => {
  signIn();
  // As they came back from the server: signed for the device, filed under the account.
  const old = { ...(await signForCircle(note('old', 'reader-me'))), author_id: 'account' };
  const changed = { ...old, id: 'changed', body_text: 'Not what was written' };
  const fine = await signForCircle(note('fine', 'account'));
  const friends = { ...(await signForCircle(note('friends', 'reader-x'))), author_id: 'tobi' };
  store.notes = [old, changed, fine, friends];
  expect(await checkAnnotationSignature(old)).toBe('invalid');

  expect(await repairSignatures('circle', 'book', 'reader-me')).toBe(1);
  expect(store.sent.map((e) => e.annotation_id)).toEqual(['old']);
  const sent = JSON.parse(store.sent[0].payload_json);
  expect(sent).toMatchObject({ author_id: 'account', body_text: 'old', created_at: 5 });
  expect(sent.hlc > '').toBe(true);
  expect(sent).not.toHaveProperty('local_block_index');
  expect(await checkAnnotationSignature(sent)).toBe('valid');
  expect(store.notes[0]).toMatchObject({ signature: sent.signature, local_block_index: 4 });

  expect(await repairSignatures('circle', 'book', 'reader-me')).toBe(0);
  expect(store.sent).toHaveLength(1);
});

it('names the writer of an older encrypted note as the circle knows them', async () => {
  const { keyB64 } = await generateGroupKey();
  const key = await importGroupKey(keyB64);
  const inner = note('sealed', 'reader-me');
  const raw = { ...inner, author_id: 'account', e2ee: await encryptJson(key, inner) };
  expect((await decryptAnnotationWire(key, raw as never)).author_id).toBe('account');
});
