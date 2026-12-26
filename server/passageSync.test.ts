import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptJson, encryptJson, generateGroupKey } from '../src/core/e2ee';
import type { Annotation, SyncedAnnotationAnchor } from '../src/core/types';
import { decryptAnnotationWire, encryptAnnotationWire, toWireAnnotation } from '../src/ui/useGroupSync';
import type { SyncedAnnotationWire } from '../src/workers/syncClient';
import { createMargeServer } from './index';

const anchor = (block: number, exact: string): SyncedAnnotationAnchor => ({
  source_cts_hash: 'doc',
  block_index: block,
  start_offset: 0,
  end_offset: exact.length,
  relative_progress: 0,
  exact,
  prefix: '',
  suffix: '',
});

const PASSAGE: Annotation = {
  id: 'p1',
  doc_hash: 'doc',
  group_id: 'g',
  author_id: 'u',
  type: 'comment',
  anchor: anchor(1, 'First paragraph.'),
  continuation: [anchor(2, 'SECRET-SECOND'), anchor(5, 'SECRET-LAST')],
  continuation_signature: 'rest-sig',
  created_at: 1,
  hlc: '1',
};

describe('passages on the server', () => {
  let tmpDir: string;
  let server: ReturnType<typeof createMargeServer>;
  let base: string;
  const delivered: Array<{ endpoint: string; body: string }> = [];

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-passage-test-'));
    server = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
      vapidPublicKey: 'BTestPassage',
      pushDispatcher: (subscription, payload) => {
        delivered.push({ endpoint: subscription.endpoint, body: payload.body });
        return { ok: true, statusCode: 201 };
      },
    });
    base = `http://127.0.0.1:${await server.start(0)}`;
  });

  afterAll(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const stored = (id: string) => JSON.parse(server.repo.getAnnotation(id)!.payload_json);
  const upsert = (payload: Record<string, unknown>, hlc: string) =>
    server.repo.upsertAnnotation('g', 'doc', 'u', String(payload.id), { ...payload, hlc }, 1, hlc);

  it('keeps the continuation when an older client re-pushes the note', () => {
    const { continuation, continuation_signature, ...old } = toWireAnnotation(PASSAGE);
    upsert({ ...toWireAnnotation(PASSAGE) }, '1');
    upsert({ ...old, reactions: { '👍': ['x'] } }, '2');
    expect(stored('p1')).toMatchObject({
      hlc: '2',
      reactions: { '👍': ['x'] },
      continuation,
      continuation_signature,
    });
    // Never copied into an encrypted payload or a tombstone.
    upsert({ ...old, e2ee: { v: 1, iv: 'i', ct: 'c' } }, '3');
    expect(stored('p1')).not.toHaveProperty('continuation');
    upsert({ ...toWireAnnotation(PASSAGE) }, '4');
    upsert({ ...old, deleted_at: 9 }, '5');
    expect(stored('p1')).not.toHaveProperty('continuation');
  });

  it('keeps quoted text of every block inside the encrypted envelope', async () => {
    const { key } = await generateGroupKey();
    const outer = await encryptAnnotationWire(key, toWireAnnotation(PASSAGE));
    expect(outer).not.toHaveProperty('continuation');
    expect(outer).not.toHaveProperty('continuation_signature');
    expect(JSON.stringify(outer)).not.toMatch(/SECRET|First paragraph|rest-sig/);
    const inner = await decryptAnnotationWire(key, outer);
    expect(inner).toEqual(toWireAnnotation(PASSAGE));
    // A single-paragraph note is sent exactly as before.
    const { continuation: _c, continuation_signature: _s, ...single } = toWireAnnotation(PASSAGE);
    expect(await encryptAnnotationWire(key, single)).not.toHaveProperty('e2ee_continuation');
  });

  it('delivers a whole encrypted passage to a newcomer after an older app reacts', async () => {
    const { key } = await generateGroupKey();
    const accounts = ['writer', 'older', 'newcomer'].map((name) => {
      const user = server.repo.upsertUserByEmail({ email: `${name}@sealed.test` });
      const token = `t-${crypto.randomUUID()}`;
      server.repo.createSession(user.id, crypto.createHash('sha256').update(token).digest('hex'));
      return { id: user.id, token };
    });
    const [writer, older, newcomer] = accounts;
    server.repo.createGroup({
      id: 'sealed-g',
      mode: 'byo_epub',
      title: 'Circle',
      cts_hash: 'doc',
      shingle_signature: [1],
      host_user_id: writer.id,
    });
    for (const account of accounts) {
      server.repo.upsertMember('sealed-g', account.id, { display_name: 'R', color: null });
    }
    const url = `${base}/api/groups/sealed-g/annotations`;
    const post = async (wire: unknown, token: string) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(wire),
      });
      expect(res.status).toBe(200);
    };
    const pull = async (token: string) => {
      const res = await fetch(`${url}?since_seq=0`, { headers: { Authorization: `Bearer ${token}` } });
      return ((await res.json()) as { annotations: SyncedAnnotationWire[] }).annotations;
    };
    const note = { ...PASSAGE, id: 'sealed', group_id: 'sealed-g', author_id: writer.id };
    await post(await encryptAnnotationWire(key, toWireAnnotation(note)), writer.token);

    // The released app: opens `e2ee` only, and rebuilds the outer note from a fixed field list.
    const oldAppPush = async (change: Partial<SyncedAnnotationWire>) => {
      const [raw] = await pull(older.token);
      const wire = { ...(await decryptJson<SyncedAnnotationWire>(key, raw.e2ee!)), ...change };
      expect(wire).not.toHaveProperty('continuation');
      await post(
        {
          id: wire.id,
          doc_hash: wire.doc_hash,
          group_id: wire.group_id,
          author_id: wire.author_id,
          type: wire.type,
          anchor: { ...wire.anchor, exact: '', prefix: '', suffix: '' },
          created_at: wire.created_at,
          hlc: wire.hlc,
          ...(wire.deleted_at ? { deleted_at: wire.deleted_at } : {}),
          e2ee: await encryptJson(key, wire),
        },
        older.token
      );
    };
    await oldAppPush({ hlc: '2', reactions: { '👍': [older.id] } });
    await oldAppPush({ hlc: '3', reactions: { '👍': [older.id], '🔥': [older.id] } });

    const [raw] = await pull(newcomer.token);
    expect(JSON.stringify(raw)).not.toMatch(/SECRET|First paragraph|rest-sig/);
    expect(await decryptAnnotationWire(key, raw)).toMatchObject({
      hlc: '3',
      reactions: { '👍': [older.id], '🔥': [older.id] },
      anchor: PASSAGE.anchor,
      continuation: PASSAGE.continuation,
      continuation_signature: 'rest-sig',
    });

    await oldAppPush({ hlc: '4', deleted_at: 9 });
    expect((await pull(newcomer.token))[0]).not.toHaveProperty('e2ee_continuation');
  });

  it('still opens a note whose continuation is damaged or belongs elsewhere', async () => {
    const { key } = await generateGroupKey();
    const seal = (ann: Annotation) => encryptAnnotationWire(key, toWireAnnotation(ann));
    const outer = await seal(PASSAGE);
    const otherNote = await seal({ ...PASSAGE, id: 'p2' });
    const otherPlace = await seal({ ...PASSAGE, anchor: anchor(0, 'Elsewhere.') });
    const malformed = await encryptJson(key, { id: 'p1', anchor: PASSAGE.anchor, continuation: [1] });
    for (const e2ee_continuation of [
      { ...outer.e2ee_continuation!, ct: 'AAAA' },
      otherNote.e2ee_continuation,
      otherPlace.e2ee_continuation,
      malformed,
    ]) {
      const wire = await decryptAnnotationWire(key, { ...outer, e2ee_continuation });
      expect(wire.anchor).toEqual(PASSAGE.anchor);
      expect(wire).not.toHaveProperty('continuation');
    }
  });

  it('words a notification as safe only once the last block is reached', async () => {
    const account = (email: string) => {
      const user = server.repo.upsertUserByEmail({ email });
      const token = `t-${crypto.randomUUID()}`;
      server.repo.createSession(user.id, crypto.createHash('sha256').update(token).digest('hex'));
      return { id: user.id, token };
    };
    const author = account('author@passage.test');
    const early = account('early@passage.test');
    const done = account('done@passage.test');
    server.repo.createGroup({
      id: 'push-g',
      mode: 'byo_epub',
      title: 'Circle',
      cts_hash: 'doc',
      shingle_signature: [1],
      host_user_id: author.id,
    });
    const post = (route: string, body: unknown, token: string, method = 'POST') =>
      fetch(`${base}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    for (const [reader, block] of [
      [early, 2],
      [done, 5],
    ] as const) {
      await post('/api/groups/push-g/members/me', { user_id: reader.id, display_name: 'R' }, reader.token, 'PUT');
      await post(
        '/api/groups/push-g/progress',
        { user_id: reader.id, high_water_block: block, total_blocks: 10 },
        reader.token
      );
      await post(
        '/api/push/subscribe',
        { endpoint: `https://push/${block}`, keys: { p256dh: 'p', auth: 'a' } },
        reader.token
      );
    }
    const res = await post(
      '/api/groups/push-g/annotations',
      {
        ...toWireAnnotation(PASSAGE),
        id: 'push-note',
        author_id: author.id,
        created_at: Date.now(),
      },
      author.token
    );
    expect(res.status).toBe(200);
    await expect.poll(() => delivered.length).toBe(2);
    const bodyFor = (block: number) =>
      delivered.find((d) => d.endpoint === `https://push/${block}`)?.body;
    expect(bodyFor(2)).toBe('Tap to catch up without spoilers.');
    expect(bodyFor(5)).toBe('Tap to open the thread.');
  });
});
