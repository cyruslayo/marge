// @vitest-environment happy-dom
/** Leaving earlier notes for friends: nothing goes unchosen, and nothing is lost on the way. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { VisibleAnnotation } from '../workers/rpcTypes';

const store = vi.hoisted(() => ({
  notes: new Map<string, Record<string, unknown>>(),
  outbox: [] as Array<{ group_id: string; annotation_id: string; payload_json: string }>,
  queueFails: false,
  keyB64: null as string | null,
  identity: null as object | null,
}));
vi.mock('../workers/workerClient', () => ({
  mediaClient: {},
  storageClient: {
    getBookNotebook: async () => [...store.notes.values()],
    saveAnnotation: async (note: { id: string }) => void store.notes.set(note.id, note),
    getGroupKey: async () => store.keyB64,
    getDeviceIdentity: async () => store.identity,
    saveDeviceIdentity: async () => undefined,
    enqueueOutbox: async (entry: never) => {
      if (store.queueFails) throw new Error('full');
      store.outbox.push(entry);
    },
    listDueOutbox: async () =>
      store.outbox.splice(0).map((e, i) => ({ ...e, attempts: 0, enqueue_seq: i })),
    ackOutbox: async () => undefined,
    failOutbox: async () => undefined,
  },
}));

import { checkAnnotationSignature } from '../core/annotationSignature';
import { generateGroupKey } from '../core/e2ee';
import { generateSigningKeyPair } from '../core/signing';
import { getOwnUserIds } from '../workers/syncClient';
import { BringMargin } from './BringMargin';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const add = (id: string, extra: Partial<VisibleAnnotation> = {}) =>
  store.notes.set(id, {
    id,
    doc_hash: 'book',
    group_id: 'local-circle',
    author_id: 'me',
    type: 'comment',
    body_text: `Words of ${id}`,
    created_at: 5,
    hlc: '',
    anchor: { source_cts_hash: 'book', block_index: 1, exact: `Quote ${id}` },
    local_doc_hash: 'book',
    local_block_index: 1,
    ...extra,
  });

let root: Root;
const posted: string[] = [];
const onBrought = vi.fn();
const onRequireAuth = vi.fn();
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
async function show(guest = false) {
  await act(async () =>
    root.render(
      <BringMargin
        ctsHash="book"
        groupId="circle"
        userId="me"
        onBrought={onBrought}
        onRequireAuth={guest ? onRequireAuth : undefined}
      />
    )
  );
  await settle();
}
const text = () => document.body.textContent ?? '';
const button = (re: RegExp) =>
  [...document.querySelectorAll('button')].find((b) => re.test(b.textContent ?? ''))!;
const press = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};
const box = (label: string) =>
  [...document.querySelectorAll('label')]
    .find((l) => l.textContent?.includes(label))!
    .querySelector('input')!;

/** Signing takes a moment, so what the reader is told is waited for. */
const told = (words: string) =>
  vi.waitFor(async () => {
    await settle();
    expect(text()).toContain(words);
  });

/** Notes are sent in the background, after the reader has been told they are left. */
const sentTimes = (n: number) => vi.waitFor(() => expect(posted).toHaveLength(n));

beforeEach(() => {
  window.localStorage.clear();
  store.notes.clear();
  store.outbox = [];
  store.queueFails = false;
  store.keyB64 = null;
  store.identity = null;
  posted.length = 0;
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    posted.push(String(init?.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  vi.clearAllMocks();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

it('offers only the reader’s own private notes, with none chosen', async () => {
  add('one');
  add('two');
  add('friend', { author_id: 'ada' });
  add('elsewhere', { group_id: 'other-circle' });
  add('last-words-1');
  add('memo', { type: 'voice', body_text: '{}' });
  await show();
  expect(text()).toContain('You’ve made 2 notes of your own in this book.');
  await press(button(/Choose notes/));
  expect([...document.querySelectorAll('input')].every((i) => !i.checked)).toBe(true);
  expect(button(/Choose the ones/).disabled).toBe(true);
  expect(text()).toContain('Your voice notes stay with you.');
  expect(text()).not.toContain('Words of friend');
  expect(posted).toEqual([]);
});

it('leaves what was chosen, with its replies, and nothing else', async () => {
  add('one', { signature: 'old', author_id: 'me' });
  add('answer', { parent_id: 'one' });
  add('two');
  await show();
  await press(button(/Choose notes/));
  expect(text()).toContain('Words of answer');
  await press(box('Quote one'));
  await press(button(/Leave 1 note for my friends/));
  await told('You left 1 note.');
  await sentTimes(2);
  const wires = posted.map((body) => JSON.parse(body));
  expect(wires.map((w) => [w.id, w.group_id])).toEqual([
    ['one', 'circle'],
    ['answer', 'circle'],
  ]);
  const sent = wires[0];
  expect(sent).toMatchObject({ group_id: 'circle', author_id: 'me', created_at: 5 });
  // Where the note sits in this reader's copy is no use in a friend's, which may differ.
  expect(Object.keys(sent).filter((k) => /^local_|_status$/.test(k))).toEqual([]);
  expect(store.notes.get('one')?.local_block_index).toBe(1);
  expect(sent.signature).not.toBe('old');
  expect(store.notes.get('one')?.group_id).toBe('circle');
  expect(store.notes.get('two')?.group_id).toBe('local-circle');
  expect(text()).toContain('still got 1 note');
  expect(onBrought).toHaveBeenCalledTimes(1);
});

it('keeps a note private, and says so, when it could not be queued', async () => {
  add('one');
  store.queueFails = true;
  await show();
  await press(button(/Choose notes/));
  await press(box('All of them'));
  await press(button(/Leave 1 note/));
  await told('The ones still listed are only yours.');
  expect(store.notes.get('one')?.group_id).toBe('local-circle');
});

it('asks a guest to sign in, and says nothing when there is nothing to offer', async () => {
  await show(true);
  expect(text()).toBe('');
  add('one');
  await act(async () => root.render(null));
  await show(true);
  await press(button(/Choose notes/));
  expect(onRequireAuth).toHaveBeenCalledTimes(1);
  expect(document.querySelector('input')).toBeNull();
});

it('brings notes written before signing in, under the reader’s name now', async () => {
  window.localStorage.setItem('marge:own-user-ids', JSON.stringify(['device-id', 'me']));
  add('one', { author_id: 'device-id' });
  await show();
  await press(button(/Choose notes/));
  await press(box('Quote one'));
  await press(button(/Leave 1 note/));
  await sentTimes(1);
  expect(JSON.parse(posted[0]).author_id).toBe('me');
});

it('seals the words and the passage in an encrypted circle', async () => {
  store.keyB64 = (await generateGroupKey()).keyB64;
  add('one');
  await show();
  await press(button(/Choose notes/));
  await press(box('Quote one'));
  await press(button(/Leave 1 note/));
  await sentTimes(1);
  expect(JSON.parse(posted[0]).e2ee).toBeTruthy();
  expect(posted[0]).not.toMatch(/Words of one|Quote one/);
});

it('sends a signed-in reader’s notes as their account, with a signature that holds', async () => {
  window.localStorage.setItem(
    'marge:auth-session',
    JSON.stringify({
      user: { id: 'account', email: 'a@b.c' },
      entitlements: { tier: 'free', max_members_per_circle: 3, max_active_circles: 1 },
    })
  );
  const pair = await generateSigningKeyPair();
  store.identity = { public_jwk: pair.publicJwk, private_jwk: pair.privateJwk };
  add('one');
  await show();
  await press(button(/Choose notes/));
  await press(box('Quote one'));
  await press(button(/Leave 1 note/));
  await sentTimes(1);
  const sent = JSON.parse(posted[0]);
  expect(sent.author_id).toBe('account');
  expect(await checkAnnotationSignature(sent)).toBe('valid');
  // Still theirs, so they can change or delete it.
  expect(getOwnUserIds()).toContain('account');
});
