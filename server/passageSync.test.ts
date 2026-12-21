import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptJson, generateGroupKey } from '../src/core/e2ee';
import type { Annotation, SyncedAnnotationAnchor } from '../src/core/types';
import { encryptAnnotationWire, toWireAnnotation } from '../src/ui/useGroupSync';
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
    const inner = await decryptJson<SyncedAnnotationWire>(key, outer.e2ee!);
    expect(inner.continuation).toEqual(PASSAGE.continuation);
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
      { ...toWireAnnotation(PASSAGE), id: 'push-note', author_id: author.id },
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
