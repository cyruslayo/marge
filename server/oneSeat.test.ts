/** A signed-in reader is one person in a circle: one seat, their own notes, nobody else's. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createMargeServer } from './index';

let dir: string;
let server: ReturnType<typeof createMargeServer>;
let base: string;
const dbPath = () => path.join(dir, 'marge.db');
async function start() {
  server = createMargeServer({
    dbPath: dbPath(),
    blobsDir: path.join(dir, 'blobs'),
    requireAuth: true,
  });
  base = `http://127.0.0.1:${await server.start(0)}`;
}
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marge-seat-'));
  await start();
});
afterEach(async () => {
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** An account that signed in on a device already known by a guest id, as the app does. */
function reader(name: string) {
  const user = server.repo.upsertUserByEmail({ email: `${name}@seat.test` });
  const token = `t-${crypto.randomUUID()}`;
  server.repo.createSession(user.id, crypto.createHash('sha256').update(token).digest('hex'));
  const device = `reader-${name}`;
  server.repo.linkGuestUser(device, user.id);
  return { id: user.id, device, name, headers: { Authorization: `Bearer ${token}` } };
}
type Reader = ReturnType<typeof reader>;
function circle(host: Reader) {
  return server.repo.createGroup({
    id: 'g',
    mode: 'byo_epub',
    title: 'Circle',
    cts_hash: 'doc',
    shingle_signature: [1],
    host_user_id: host.id,
  });
}
async function call(route: string, headers: Record<string, string>, body?: unknown, method = 'POST') {
  const res = await fetch(`${base}/api/groups/g${route}`, {
    method: body ? method : 'GET',
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const join = (who: Reader, headers: Record<string, string> = who.headers) =>
  call('/members/me', headers, { user_id: who.device, display_name: who.name }, 'PUT');
const seats = () => server.repo.listMembers('g').map((m) => m.user_id).sort();
const note = (id: string, who: Reader, hlc: string, extra = {}) => ({
  id,
  doc_hash: 'doc',
  author_id: who.device,
  type: 'comment',
  body_text: 'Hello',
  created_at: Date.now(),
  hlc,
  anchor: {
    source_cts_hash: 'doc',
    block_index: 0,
    start_offset: 0,
    end_offset: 1,
    relative_progress: 0,
    exact: 'x',
    prefix: '',
    suffix: '',
  },
  ...extra,
});

it('lets friends who are already signed in take a seat and read, up to the full three', async () => {
  const [ada, tobi, chika, dayo] = ['ada', 'tobi', 'chika', 'dayo'].map(reader);
  circle(ada);
  for (const who of [ada, tobi, chika]) {
    const joined = await join(who);
    expect(joined.status).toBe(200);
    expect(joined.body.user_id).toBe(who.id);
    expect((await call('/annotations', who.headers)).status).toBe(200);
  }
  expect(seats()).toEqual([ada.id, tobi.id, chika.id].sort());
  expect((await join(dayo)).body.code).toBe('CIRCLE_FULL');
});

it('keeps the same seat on this device after signing out', async () => {
  const [ada, tobi] = ['ada', 'tobi'].map(reader);
  circle(ada);
  const pass = { 'x-marge-capability': (await join(tobi)).body.capability_token as string };
  const again = await join(tobi, pass);
  expect(again.body.user_id).toBe(tobi.id);
  const renewed = { 'x-marge-capability': again.body.capability_token as string };
  expect((await call('/annotations', renewed)).status).toBe(200);
  expect(seats()).toEqual([tobi.id]);
});

it('takes back a seat held under the old guest id, and only the reader’s own', async () => {
  const [ada, tobi] = ['ada', 'tobi'].map(reader);
  circle(ada);
  server.repo.upsertMember('g', tobi.device, { display_name: 'Tobi' });
  server.repo.upsertProgress('g', tobi.device, 7, 10);
  await call('/members/me', ada.headers, { user_id: tobi.device, display_name: 'Ada' }, 'PUT');
  expect(seats()).toEqual([ada.id, tobi.device].sort());
  await join(tobi);
  expect(seats()).toEqual([ada.id, tobi.id].sort());
  expect(server.repo.listMembers('g').find((m) => m.user_id === tobi.id)?.high_water_block).toBe(7);
});

it('frees spare seats when the server starts, keeping the first date and furthest page', async () => {
  const [ada, tobi] = ['ada', 'tobi'].map(reader);
  circle(ada);
  server.repo.upsertMember('g', ada.device, { display_name: 'Ada' });
  server.repo.upsertMember('g', ada.id);
  server.repo.upsertProgress('g', ada.device, 9, 10);
  server.repo.upsertProgress('g', ada.id, 4, 10);
  // Seated once, under a guest id: moved when they next open the circle, not here.
  server.repo.upsertMember('g', tobi.device);
  await server.close();
  const raw = new DatabaseSync(dbPath());
  raw.prepare('UPDATE group_members SET joined_at = 5 WHERE user_id = ?').run(ada.device);
  raw.close();
  await start();
  expect(seats()).toEqual([ada.id, tobi.device].sort());
  expect(server.repo.listMembers('g').find((m) => m.user_id === ada.id)).toMatchObject({
    display_name: 'Ada',
    joined_at: 5,
    high_water_block: 9,
  });
});

it('leaves a note with its writer when a friend reacts to it', async () => {
  const [ada, tobi] = ['ada', 'tobi'].map(reader);
  circle(ada);
  await join(ada);
  await join(tobi);
  await call('/annotations', ada.headers, note('n', ada, '1'));
  const hearted = note('n', ada, '2', { author_id: ada.id, reactions: { '❤️': [tobi.id] } });
  expect((await call('/annotations', tobi.headers, hearted)).status).toBe(200);
  // A new note is still filed under its sender, whatever name it carries.
  await call('/annotations', tobi.headers, note('forged', ada, '3', { author_id: ada.id }));
  const { annotations } = (await call('/annotations', ada.headers)).body;
  expect(annotations.find((a: { id: string }) => a.id === 'n')).toMatchObject({
    author_id: ada.id,
    reactions: { '❤️': [tobi.id] },
  });
  expect(annotations.find((a: { id: string }) => a.id === 'forged').author_id).toBe(tobi.id);
});
