/** Setting a book down frees the host, closes the door to strangers, and shuts nobody out. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createMargeServer } from './index';

let dir: string;
let server: ReturnType<typeof createMargeServer>;
let base: string;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marge-set-down-'));
  server = createMargeServer({
    dbPath: path.join(dir, 'marge.db'),
    blobsDir: path.join(dir, 'blobs'),
    requireAuth: true,
  });
  base = `http://127.0.0.1:${await server.start(0)}`;
});
afterEach(async () => {
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Headers = Record<string, string>;
function reader(name: string) {
  const user = server.repo.upsertUserByEmail({ email: `${name}@down.test` });
  const token = `t-${crypto.randomUUID()}`;
  server.repo.createSession(user.id, crypto.createHash('sha256').update(token).digest('hex'));
  return { id: user.id, name, headers: { Authorization: `Bearer ${token}` } as Headers };
}
type Reader = { id: string; name: string; headers: Headers };
async function call(method: string, route: string, headers: Headers, body?: unknown) {
  const res = await fetch(`${base}/api${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, news: res.headers.get('x-marge-circle-news'), body: (await res.json()) as any };
}
const start = (who: Reader, id: string, extra = {}) =>
  call('POST', '/groups', who.headers, {
    id,
    mode: 'byo_epub',
    title: `Book ${id}`,
    cts_hash: `doc-${id}`,
    shingle_signature: [1],
    host_user_id: who.id,
    ...extra,
  });
const join = (who: Reader, id: string) =>
  call('PUT', `/groups/${id}/members/me`, who.headers, { user_id: who.id, display_name: who.name });
const setDown = (who: Reader, id: string, down = true) =>
  call('POST', `/groups/${id}/set-down`, who.headers, { down });
const write = (who: Reader, id: string, note: string) =>
  call('POST', `/groups/${id}/annotations`, who.headers, {
    id: note,
    doc_hash: `doc-${id}`,
    author_id: who.id,
    type: 'comment',
    body_text: 'Still here',
    created_at: Date.now(),
    anchor: {
      source_cts_hash: `doc-${id}`,
      block_index: 0,
      start_offset: 0,
      end_offset: 1,
      relative_progress: 0,
      exact: 'x',
      prefix: '',
      suffix: '',
    },
  });
const inbox = async (who: Reader) =>
  (await call('GET', '/notifications', who.headers)).body.notifications as any[];
async function guest(id: string): Promise<Reader> {
  const who = { id: 'reader-guest', name: 'Guest', headers: {} as Headers };
  who.headers = { 'x-marge-capability': (await join(who, id)).body.capability_token };
  return who;
}

it('lets everyone already in go on, and nobody new in by either door', async () => {
  const [ada, tobi, eve] = ['ada', 'tobi', 'eve'].map(reader);
  await start(ada, 'one');
  await join(tobi, 'one');
  expect((await setDown(tobi, 'one')).status).toBe(403);
  expect((await setDown(ada, 'one')).body.set_down_at).toBeGreaterThan(0);

  for (const [who, note] of [[ada, 'a'], [tobi, 't']] as const) {
    expect((await write(who, 'one', note)).status).toBe(200);
    expect((await call('GET', '/groups/one/annotations', who.headers)).status).toBe(200);
  }
  expect((await join(tobi, 'one')).status).toBe(200);
  expect((await join(eve, 'one')).body.code).toBe('CIRCLE_SET_DOWN');
  await call('POST', '/groups/one/progress', eve.headers, { user_id: eve.id, high_water_block: 1 });
  expect(server.repo.listMembers('one').map((m) => m.user_id)).not.toContain(eve.id);
  expect((await call('GET', '/groups/one', tobi.headers)).body.has_seat).toBe(true);
  expect((await call('GET', '/groups/one', eve.headers)).body.has_seat).toBe(false);
});

it('keeps a guest’s seat working too', async () => {
  const ada = reader('ada');
  await start(ada, 'one');
  const visitor = await guest('one');
  await setDown(ada, 'one');
  expect((await write(visitor, 'one', 'g')).status).toBe(200);
  expect((await call('GET', '/groups/one/annotations', visitor.headers)).status).toBe(200);
});

it('frees a free host’s one slot, and only that host’s own circles', async () => {
  const [ada, tobi] = ['ada', 'tobi'].map(reader);
  await start(ada, 'one');
  await start(tobi, 'theirs');
  const refused = await start(ada, 'two');
  expect(refused.body).toMatchObject({
    code: 'FREE_CIRCLE_LIMIT',
    open_circles: [{ id: 'one', title: 'Book one' }],
  });
  expect((await start(ada, 'two', { set_down: ['theirs'] })).status).toBe(403);
  expect(server.repo.getGroup('one')!.set_down_at).toBeNull();
  expect((await start(ada, 'two', { set_down: ['one', 'theirs'] })).status).toBe(201);
  expect(server.repo.getGroup('one')!.set_down_at).not.toBeNull();
  expect(server.repo.getGroup('theirs')!.set_down_at).toBeNull();

  // Picking it back up needs a free slot again.
  expect((await setDown(ada, 'one', false)).body.open_circles).toEqual([{ id: 'two', title: 'Book two' }]);
  await setDown(ada, 'two');
  expect((await setDown(ada, 'one', false)).body.set_down_at).toBeNull();
});

it('asks friends from the old circle into the next, once, without taking a seat', async () => {
  const [ada, tobi, eve] = ['ada', 'tobi', 'eve'].map(reader);
  await start(ada, 'one');
  await join(ada, 'one');
  await join(tobi, 'one');
  const visitor = await guest('one');
  await start(ada, 'two', { set_down: ['one'] });
  const ask = (who = ada) =>
    call('POST', '/groups/one/next', who.headers, {
      group_id: 'two',
      user_ids: [tobi.id, eve.id, visitor.id, ada.id],
    });
  const asked = await ask();
  // A stranger, a guest without an inbox and the host are all left out.
  expect(asked.body.told).toEqual([tobi.id]);
  expect(asked.news).toBe('1');
  await ask();
  const mail = (await inbox(tobi)).filter((n) => n.kind === 'next_book');
  expect(mail).toHaveLength(1);
  expect(mail[0].title).toBe('ada saved you a seat in Book two');
  const url = new URL(mail[0].url, base);
  expect(url.searchParams.get('join')).toBe('two');
  expect(url.hash).toBe('#from=ada&book=Book+two');
  expect(server.repo.listMembers('two').map((m) => m.user_id)).not.toContain(tobi.id);

  // Nobody can be asked into a circle by someone who does not host it, or was never in the old one.
  expect((await ask(tobi)).status).toBe(403);
  await start(eve, 'eves');
  expect(
    (await call('POST', '/groups/one/next', eve.headers, { group_id: 'eves', user_ids: [tobi.id] })).status
  ).toBe(403);
});

it('lets a friend host the next book, and never asks across a block', async () => {
  const [ada, tobi] = ['ada', 'tobi'].map(reader);
  await start(ada, 'one');
  await join(tobi, 'one');
  await start(tobi, 'two');
  const ask = () =>
    call('POST', '/groups/one/next', tobi.headers, { group_id: 'two', user_ids: [ada.id] });
  server.repo.blockUser(ada.id, tobi.id);
  const blocked = await ask();
  expect(blocked.body.told).toEqual([]);
  expect(blocked.news).toBeNull();
  expect(await inbox(ada)).toEqual([]);
  server.repo.unblockUser(ada.id, tobi.id);
  expect((await ask()).body.told).toEqual([ada.id]);
});
