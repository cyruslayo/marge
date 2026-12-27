import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateSigningKeyPair, signPayload } from '../src/core/signing';
import { createMargeServer, type GoogleIdentity, type PushPayload } from './index';
import { createServerRepository } from './db';

interface TestFrame {
  type: string;
  groupId: string;
  userId: string;
  payload: { online?: string[] };
  timestamp: number;
}

interface TestSocket {
  ws: WebSocket;
  frames: TestFrame[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil<T>(read: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(10);
  }
}

function connectSocket(
  wsBase: string,
  groupId: string,
  userId: string,
  headers?: Record<string, string>,
  protocols?: string[]
): Promise<TestSocket> {
  const ws = new WebSocket(
    `${wsBase}/ws?groupId=${encodeURIComponent(groupId)}&userId=${encodeURIComponent(userId)}`,
    protocols,
    headers ? { headers } : undefined
  );
  const socket: TestSocket = { ws, frames: [] };
  ws.on('message', (data) => {
    socket.frames.push(JSON.parse(data.toString()) as TestFrame);
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(socket));
    ws.once('error', reject);
  });
}

/** Subprotocols a signed-out guest offers: the app protocol plus their Circle capability. */
function guestProtocols(capabilityToken: string): string[] {
  return ['marge.v1', `cap.${capabilityToken}`];
}

function closeSocket(socket: TestSocket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    socket.ws.once('close', () => resolve());
    socket.ws.close();
  });
}

function presenceFrames(socket: TestSocket): TestFrame[] {
  return socket.frames.filter((f) => f.type === 'PRESENCE');
}

function waitForPresence(
  socket: TestSocket,
  userId: string,
  online: string[]
): Promise<TestFrame> {
  return waitUntil(
    () =>
      presenceFrames(socket).find(
        (f) =>
          f.userId === userId &&
          JSON.stringify(f.payload.online) === JSON.stringify(online)
      ),
    `PRESENCE from ${userId} with ${online.join(',')}`
  );
}

async function createTestGroup(base: string, id: string): Promise<void> {
  const res = await fetch(`${base}/api/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id,
      mode: 'byo_epub',
      title: `Group ${id}`,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: 'host-test',
    }),
  });
  expect(res.status).toBe(201);
}

/** A complete place in a book: the server refuses notes without one. */
const NOTE_ANCHOR = {
  source_cts_hash: 'hash',
  block_index: 0,
  start_offset: 0,
  end_offset: 4,
  relative_progress: 0,
  exact: 'text',
  prefix: '',
  suffix: '',
};

describe('Marge Sync, Blob & Paystack Server', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let serverRepo: ReturnType<typeof createMargeServer>['repo'];
  const testSecret = 'sk_test_marge_hmac_secret_12345';

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-server-test-'));
    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
    });
    serverRepo = srv.repo;
    const port = await srv.start(0);
    baseUrl = `http://127.0.0.1:${port}`;
    closeServer = srv.close;
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates byo_epub (zero book storage) and author_beta groups', async () => {
    const byoRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'byo_epub',
        title: 'Things Fall Apart',
        cts_hash: 'hash-tfa-001',
        shingle_signature: [101, 202, 303, 404],
        host_user_id: 'reader-host',
        author_epub_key: 'should-be-stripped.epub',
      }),
    });
    expect(byoRes.status).toBe(201);
    const byoGroup = (await byoRes.json()) as Record<string, unknown>;
    expect(byoGroup.mode).toBe('byo_epub');
    expect(byoGroup.author_epub_key).toBeNull();
    expect(byoGroup.plan_tier).toBe('free');

    const getByo = await fetch(`${baseUrl}/api/groups/${byoGroup.id}`);
    expect(getByo.status).toBe(200);
    const fetchedByo = (await getByo.json()) as Record<string, unknown>;
    expect(fetchedByo.cts_hash).toBe('hash-tfa-001');
    expect(fetchedByo.author_epub_key).toBeNull();

    const betaRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'author_beta',
        title: 'Lagos Noir Draft',
        cts_hash: 'hash-lagos-001',
        shingle_signature: [11, 22, 33],
        host_user_id: 'author-1',
        author_epub_key: 'lagos_draft.epub',
      }),
    });
    expect(betaRes.status).toBe(201);
    const betaGroup = (await betaRes.json()) as Record<string, unknown>;
    expect(betaGroup.mode).toBe('author_beta');
    expect(betaGroup.author_epub_key).toBe('lagos_draft.epub');
  });

  it('handles idempotent annotation push/pull and binary blob PUT/GET', async () => {
    const groupRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'byo_epub',
        title: 'Half of a Yellow Sun',
        cts_hash: 'hash-hoays',
        shingle_signature: [1, 2, 3],
        host_user_id: 'user-a',
      }),
    });
    const group = (await groupRes.json()) as { id: string };

    const annotationPayload = {
      id: 'ann-1',
      doc_hash: 'hash-hoays',
      group_id: group.id,
      author_id: 'user-a',
      type: 'comment',
      anchor: {
        source_cts_hash: 'hash-hoays',
        block_index: 4,
        start_offset: 0,
        end_offset: 18,
        relative_progress: 0.2,
        exact: 'The wind was warm.',
        prefix: '',
        suffix: '',
      },
      body_text: 'Initial note',
      created_at: 1700000000000,
    };

    // Push twice (second update replaces idempotently)
    const push1 = await fetch(`${baseUrl}/api/groups/${group.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(annotationPayload),
    });
    expect(push1.status).toBe(200);

    const push2 = await fetch(`${baseUrl}/api/groups/${group.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...annotationPayload, body_text: 'Edited note' }),
    });
    expect(push2.status).toBe(200);

    const pullRes = await fetch(`${baseUrl}/api/groups/${group.id}/annotations`);
    expect(pullRes.status).toBe(200);
    const pulled = (await pullRes.json()) as { annotations: Array<{ id: string; body_text: string }> };
    expect(pulled.annotations).toHaveLength(1);
    expect(pulled.annotations[0].body_text).toBe('Edited note');

    // Binary blob PUT/GET
    const binary = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]);
    const putBlob = await fetch(`${baseUrl}/api/blobs/voice_ann-1.opus`, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/ogg' },
      body: binary,
    });
    expect(putBlob.status).toBe(200);

    const getBlob = await fetch(`${baseUrl}/api/blobs/voice_ann-1.opus`);
    expect(getBlob.status).toBe(200);
    const downloaded = new Uint8Array(await getBlob.arrayBuffer());
    expect(Array.from(downloaded)).toEqual(Array.from(binary));
  });

  it('no longer exposes a synthesis endpoint (annotations never leave for a model)', async () => {
    const groupRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'byo_epub',
        title: 'Purple Hibiscus',
        cts_hash: 'hash-ph',
        shingle_signature: [5, 6, 7],
        host_user_id: 'host-1',
      }),
    });
    const group = (await groupRes.json()) as { id: string };
    const res = await fetch(`${baseUrl}/api/groups/${group.id}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'book_club', chapterTitle: 'Breaking Gods', hotspots: [] }),
    });
    expect(res.status).toBe(404);
  });

  it('handles Paystack dev-mode initialize and HMAC-SHA512 webhook verification', async () => {
    const devGroupRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'byo_epub',
        title: 'Dev Upgrade Book',
        cts_hash: 'hash-dev-ps',
        shingle_signature: [9, 8, 7],
        host_user_id: 'host-dev',
      }),
    });
    const devGroup = (await devGroupRes.json()) as { id: string };

    // Dev mode initialize upgrades immediately without PAYSTACK_SECRET_KEY
    const initRes = await fetch(`${baseUrl}/api/paystack/initialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tier: 'book_club_pro',
        groupId: devGroup.id,
        email: 'reader@marge.app',
        callbackUrl: 'http://localhost:5173',
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      devUpgraded: boolean;
      plan_tier: string;
      reference: string;
    };
    expect(initJson.devUpgraded).toBe(true);
    expect(initJson.plan_tier).toBe('book_club_pro');
    expect(initJson.reference).toMatch(/^dev_ref_/);

    // Webhook verification with explicit secret key server instance
    const webhookSrv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs-wh'),
      port: 0,
      paystackSecretKey: testSecret,
    });
    const whPort = await webhookSrv.start(0);
    const whBase = `http://127.0.0.1:${whPort}`;

    try {
      const whGroupRes = await fetch(`${whBase}/api/groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'author_beta',
          title: 'Webhook Manuscript',
          cts_hash: 'hash-wh',
          shingle_signature: [1, 3, 5],
          host_user_id: 'author-wh',
          author_epub_key: 'wh.epub',
        }),
      });
      const whGroup = (await whGroupRes.json()) as { id: string };

      const webhookBody = JSON.stringify({
        event: 'charge.success',
        data: {
          reference: 'ps_ref_live_123',
          metadata: {
            groupId: whGroup.id,
            tier: 'author_pass',
          },
        },
      });

      // Invalid signature rejected
      const badSigRes = await fetch(`${whBase}/api/paystack/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-paystack-signature': 'deadbeef',
        },
        body: webhookBody,
      });
      expect(badSigRes.status).toBe(401);

      // Valid HMAC-SHA512 signature accepted and upgrades plan_tier
      const validSig = crypto
        .createHmac('sha512', testSecret)
        .update(webhookBody)
        .digest('hex');

      const goodSigRes = await fetch(`${whBase}/api/paystack/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-paystack-signature': validSig,
        },
        body: webhookBody,
      });
      expect(goodSigRes.status).toBe(200);

      const updatedGroupRes = await fetch(`${whBase}/api/groups/${whGroup.id}`);
      const updatedGroup = (await updatedGroupRes.json()) as { plan_tier: string };
      expect(updatedGroup.plan_tier).toBe('author_pass');
    } finally {
      await webhookSrv.close();
    }
  });

  it('upserts members via PUT /members/me, validates input and keeps name when only color is sent', async () => {
    const gid = 'members-put';
    await createTestGroup(baseUrl, gid);
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const putMe = (body: unknown) =>
      fetch(`${baseUrl}/api/groups/${gid}/members/me`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });

    const first = await putMe({ user_id: 'amina', display_name: 'Amina', color: '#AABBCC' });
    expect(first.status).toBe(200);
    const member = (await first.json()) as {
      user_id: string;
      display_name: string;
      color: string;
      joined_at: number;
      last_seen_at: number;
    };
    expect(member).toMatchObject({ user_id: 'amina', display_name: 'Amina', color: '#AABBCC' });
    expect(member.last_seen_at).toBeGreaterThanOrEqual(member.joined_at);

    const colorOnly = await putMe({ user_id: 'amina', color: '#112233' });
    expect(colorOnly.status).toBe(200);
    expect(await colorOnly.json()).toMatchObject({ display_name: 'Amina', color: '#112233' });

    expect((await putMe({ user_id: 'amina', display_name: 'x'.repeat(41) })).status).toBe(400);
    expect((await putMe({ user_id: 'amina', color: 'red' })).status).toBe(400);
    expect((await putMe({ display_name: 'No Id' })).status).toBe(400);

    const missingGroup = await fetch(`${baseUrl}/api/groups/no-such-group/members/me`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ user_id: 'amina', display_name: 'Amina' }),
    });
    expect(missingGroup.status).toBe(404);
  });

  it('returns named progress entries while keeping reader_label for existing clients', async () => {
    const gid = 'named-progress';
    await createTestGroup(baseUrl, gid);
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const postProgress = (body: unknown) =>
      fetch(`${baseUrl}/api/groups/${gid}/progress`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });

    const olaPost = await postProgress({
      user_id: 'ola',
      high_water_block: 9,
      total_blocks: 20,
      progress_pct: 50,
      display_name: 'Ola',
      color: '#FF0000',
    });
    expect(olaPost.status).toBe(200);

    const legacy = await postProgress({ user_id: 'kemi', high_water_block: 4, total_blocks: 20 });
    expect(legacy.status).toBe(200);

    expect((await postProgress({ user_id: 'bad', high_water_block: 1, display_name: 'y'.repeat(41) })).status).toBe(400);

    // Lower block and lower pct must not regress the snapshot; name kept when omitted.
    await postProgress({ user_id: 'ola', high_water_block: 3, total_blocks: 20, progress_pct: 30 });

    const res = await fetch(`${baseUrl}/api/groups/${gid}/progress`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      snapshots: Array<{
        reader_label: string;
        user_id: string;
        display_name: string | null;
        color: string | null;
        high_water_block: number;
        total_blocks: number;
        percent: number;
        progress_pct: number;
        updated_at: number;
      }>;
    };
    const ola = body.snapshots.find((s) => s.user_id === 'ola');
    expect(ola).toBeDefined();
    expect(ola!.reader_label).toMatch(/^Reader \d+$/);
    expect(ola).toMatchObject({
      display_name: 'Ola',
      color: '#FF0000',
      high_water_block: 9,
      total_blocks: 20,
      progress_pct: 50,
    });
    expect(typeof ola!.updated_at).toBe('number');

    const kemi = body.snapshots.find((s) => s.user_id === 'kemi');
    expect(kemi).toBeDefined();
    expect(kemi!.reader_label).toMatch(/^Reader \d+$/);
    expect(kemi!.display_name).toBeNull();
    // Without progress_pct the block-derived percent is used as a fallback.
    expect(kemi!.progress_pct).toBe(kemi!.percent);
    expect(kemi!.percent).toBe(25);
  });

  it('lists members with online flags, progress, and annotation-only authors', async () => {
    const gid = 'members-list';
    await createTestGroup(baseUrl, gid);
    const jsonHeaders = { 'Content-Type': 'application/json' };

    await fetch(`${baseUrl}/api/groups/${gid}/members/me`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ user_id: 'ada', display_name: 'Ada', color: '#101010' }),
    });
    await fetch(`${baseUrl}/api/groups/${gid}/progress`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ user_id: 'ada', high_water_block: 4, total_blocks: 10, progress_pct: 40 }),
    });
    await fetch(`${baseUrl}/api/groups/${gid}/annotations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'ann-members-1',
        doc_hash: 'hash-members',
        anchor: NOTE_ANCHOR,
        author_id: 'author-only',
        created_at: 1700000000000,
      }),
    });

    const socket = await connectSocket(baseUrl.replace(/^http/, 'ws'), gid, 'ada');
    try {
      const res = await fetch(`${baseUrl}/api/groups/${gid}/members`);
      expect(res.status).toBe(200);
      const members = (await res.json()) as Array<Record<string, unknown>>;
      expect(members).toHaveLength(2);

      const ada = members.find((m) => m.user_id === 'ada');
      expect(ada).toMatchObject({
        display_name: 'Ada',
        color: '#101010',
        progress_pct: 40,
        high_water_block: 4,
        total_blocks: 10,
        online: true,
      });
      expect(typeof ada!.joined_at).toBe('number');
      expect(typeof ada!.last_seen_at).toBe('number');

      const author = members.find((m) => m.user_id === 'author-only');
      expect(author).toMatchObject({ display_name: null, online: false, progress_pct: null });

      const missing = await fetch(`${baseUrl}/api/groups/no-such-group/members`);
      expect(missing.status).toBe(404);
    } finally {
      await closeSocket(socket);
    }
  });

  it('summarizes groups with since-based new annotation counts, members and online users', async () => {
    const gidA = 'summary-a';
    const gidB = 'summary-b';
    const since = 1700000000000;
    await createTestGroup(baseUrl, gidA);
    await createTestGroup(baseUrl, gidB);
    const jsonHeaders = { 'Content-Type': 'application/json' };

    await fetch(`${baseUrl}/api/groups/${gidA}/members/me`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ user_id: 'sam', display_name: 'Sam', color: '#00FF00' }),
    });

    const annotate = (id: string, authorId: string, createdAt: number, extra: object = {}) =>
      fetch(`${baseUrl}/api/groups/${gidA}/annotations`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ id, doc_hash: 'hash-sum', author_id: authorId, anchor: NOTE_ANCHOR, created_at: createdAt, ...extra }),
      });
    await annotate('sum-old', 'sam', since - 1000);
    await annotate('sum-new', 'sam', since + 1000);
    await annotate('sum-deleted', 'other', since + 2000, { deleted_at: since + 2000 });
    await annotate('sum-new-2', 'other', since + 3000);

    const socket = await connectSocket(baseUrl.replace(/^http/, 'ws'), gidA, 'sam');
    try {
      const res = await fetch(
        `${baseUrl}/api/groups/summary?ids=${gidA},${gidB},does-not-exist&since=${gidA}:${since}`
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<
        string,
        {
          member_count: number;
          members: Array<{ user_id: string; display_name: string | null; color: string | null; progress_pct: number | null }>;
          online_user_ids: string[];
          new_annotation_count: number;
        }
      >;
      expect(body['does-not-exist']).toBeUndefined();

      const a = body[gidA];
      expect(a.member_count).toBe(2); // sam (registered) + other (annotation author only)
      expect(a.new_annotation_count).toBe(2); // sum-new and sum-new-2; tombstone and pre-since excluded
      expect(a.members).toHaveLength(2);
      expect(a.members[0]).toMatchObject({ user_id: 'sam', display_name: 'Sam', color: '#00FF00' });
      expect(a.online_user_ids).toEqual(['sam']);

      const b = body[gidB];
      expect(b).toMatchObject({ member_count: 0, members: [], online_user_ids: [], new_annotation_count: 0 });

      // Without since, every non-deleted annotation counts as new.
      const noSince = await fetch(`${baseUrl}/api/groups/summary?ids=${gidA}`);
      const noSinceBody = (await noSince.json()) as Record<string, { new_annotation_count: number }>;
      expect(noSinceBody[gidA].new_annotation_count).toBe(3);

      const tooMany = Array.from({ length: 51 }, (_, i) => `g${i}`).join(',');
      expect((await fetch(`${baseUrl}/api/groups/summary?ids=${tooMany}`)).status).toBe(400);
    } finally {
      await closeSocket(socket);
    }
  });

  it('excludes the listed author ids from new_annotation_count', async () => {
    const gid = 'summary-exclude';
    const since = 1700000000000;
    await createTestGroup(baseUrl, gid);
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const annotate = (id: string, authorId: string) =>
      fetch(`${baseUrl}/api/groups/${gid}/annotations`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ id, doc_hash: 'hash-ex', author_id: authorId, anchor: NOTE_ANCHOR, created_at: since + 1000 }),
      });
    await annotate('ex-mine', 'me-ex');
    await annotate('ex-other-1', 'other-ex');
    await annotate('ex-other-2', 'other-ex');

    const counts = async (query: string) => {
      const res = await fetch(`${baseUrl}/api/groups/summary?ids=${gid}&since=${gid}:${since}${query}`);
      const body = (await res.json()) as Record<string, { new_annotation_count: number }>;
      return body[gid].new_annotation_count;
    };
    expect(await counts('')).toBe(3);
    expect(await counts('&exclude=me-ex')).toBe(2);
    expect(await counts('&exclude=me-ex,other-ex')).toBe(0);

    const tooMany = Array.from({ length: 21 }, (_, i) => `x${i}`).join(',');
    expect((await fetch(`${baseUrl}/api/groups/summary?ids=${gid}&exclude=${tooMany}`)).status).toBe(400);
  });

  it('broadcasts de-duplicated PRESENCE frames on connect and disconnect', async () => {
    const gid = 'presence-room';
    await createTestGroup(baseUrl, gid);
    const wsBase = baseUrl.replace(/^http/, 'ws');

    const alice1 = await connectSocket(wsBase, gid, 'alice');
    await waitForPresence(alice1, 'alice', ['alice']);

    const bob = await connectSocket(wsBase, gid, 'bob');
    await waitForPresence(alice1, 'bob', ['alice', 'bob']);
    await waitForPresence(bob, 'bob', ['alice', 'bob']);

    // Second tab for alice: she still counts once.
    const alice2 = await connectSocket(wsBase, gid, 'alice');
    await waitForPresence(alice1, 'alice', ['alice', 'bob']);
    await waitForPresence(bob, 'alice', ['alice', 'bob']);

    // Closing one of alice's two tabs must not change the online set, so nothing is broadcast.
    const countBeforeClose = presenceFrames(alice1).length;
    await closeSocket(alice2);
    await sleep(150);
    expect(presenceFrames(alice1)).toHaveLength(countBeforeClose);

    // Bob leaving changes the set and is broadcast to the remaining socket.
    await closeSocket(bob);
    const frame = await waitForPresence(alice1, 'bob', ['alice']);
    expect(frame).toMatchObject({ type: 'PRESENCE', groupId: gid, userId: 'bob' });
    expect(frame.payload.online).toEqual(['alice']);

    await closeSocket(alice1);
  });

  it('refuses a note without a complete place in the book, but takes sealed notes and deletions', async () => {
    const gid = 'incomplete-notes';
    await createTestGroup(baseUrl, gid);
    const post = async (id: string, extra: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/groups/${gid}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, doc_hash: 'd', author_id: 'bob', created_at: 1, ...extra }),
      });
      return { status: res.status, code: ((await res.json()) as { code?: string }).code };
    };
    const { source_cts_hash: _gone, ...noSource } = NOTE_ANCHOR;
    const refused = { status: 400, code: 'INVALID_NOTE' };
    expect(await post('n1', {})).toEqual(refused);
    expect(await post('n1', { anchor: noSource })).toEqual(refused);
    expect(await post('n1', { anchor: { ...NOTE_ANCHOR, end_offset: -1 } })).toEqual(refused);
    expect(await post('n1', { anchor: NOTE_ANCHOR, created_at: null })).toEqual(refused);

    const sealed = { ...NOTE_ANCHOR, exact: '', prefix: '', suffix: '' };
    const e2ee = { v: 1, iv: 'aa', ct: 'bb' };
    expect((await post('n2', { anchor: sealed, e2ee })).status).toBe(200);
    expect((await post('n3', { deleted_at: 5 })).status).toBe(200);
    const list = await fetch(`${baseUrl}/api/groups/${gid}/annotations`);
    const { annotations } = (await list.json()) as { annotations: Array<{ id: string }> };
    expect(annotations.map((a) => a.id).sort()).toEqual(['n2', 'n3']);
  });

  it('supports delta sync via ?since_seq=N and rejects stale HLC updates', async () => {
    const gid = 'delta-hlc';
    await createTestGroup(baseUrl, gid);
    const jsonHeaders = { 'Content-Type': 'application/json' };

    const post1 = await fetch(`${baseUrl}/api/groups/${gid}/annotations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'ann-d1',
        doc_hash: 'doc-d',
        anchor: NOTE_ANCHOR,
        author_id: 'alice',
        body_text: 'v1',
        hlc: '001700000000000-0001-alice',
        created_at: 1000,
      }),
    });
    expect(post1.status).toBe(200);
    const p1Json = (await post1.json()) as { seq: number };
    expect(p1Json.seq).toBe(1);

    const post2 = await fetch(`${baseUrl}/api/groups/${gid}/annotations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'ann-d2',
        doc_hash: 'doc-d',
        anchor: NOTE_ANCHOR,
        author_id: 'bob',
        body_text: 'second',
        hlc: '001700000000010-0000-bob',
        created_at: 1010,
      }),
    });
    const p2Json = (await post2.json()) as { seq: number };
    expect(p2Json.seq).toBe(2);

    // Delta pull since seq=1 returns only ann-d2
    const news = await fetch(`${baseUrl}/api/groups/${gid}/news`);
    expect(await news.json()).toEqual({ marker: '2' });

    const deltaRes = await fetch(`${baseUrl}/api/groups/${gid}/annotations?since_seq=1`);
    expect(deltaRes.status).toBe(200);
    const deltaJson = (await deltaRes.json()) as {
      annotations: Array<{ id: string }>;
      latest_seq: number;
    };
    expect(deltaJson.latest_seq).toBe(2);
    expect(deltaJson.annotations.map((a) => a.id)).toEqual(['ann-d2']);

    // Stale HLC for ann-d1 must not overwrite newer HLC
    await fetch(`${baseUrl}/api/groups/${gid}/annotations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'ann-d1',
        doc_hash: 'doc-d',
        anchor: NOTE_ANCHOR,
        author_id: 'alice',
        body_text: 'stale-v0',
        hlc: '001600000000000-0000-alice',
        created_at: 900,
      }),
    });
    const allRes = await fetch(`${baseUrl}/api/groups/${gid}/annotations`);
    const allJson = (await allRes.json()) as { annotations: Array<{ id: string; body_text: string }> };
    expect(allJson.annotations.find((a) => a.id === 'ann-d1')?.body_text).toBe('v1');
  });

  it('enables WAL journal mode on file-backed SQLite databases', async () => {
    const diskDbPath = path.join(tmpDir, 'wal-check.db');
    const diskSrv = createMargeServer({
      dbPath: diskDbPath,
      blobsDir: path.join(tmpDir, 'blobs-wal'),
      port: 0,
    });
    await diskSrv.start(0);
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const checkDb = new DatabaseSync(diskDbPath);
      const row = checkDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      expect(row.journal_mode.toLowerCase()).toBe('wal');
      checkDb.close();
    } finally {
      await diskSrv.close();
    }
  });

  it('returns graceful fallback from POST /api/transcribe when OPENAI_API_KEY is unset', async () => {
    const res = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/webm' },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { transcript: string | null; provider: string };
    expect(json).toEqual({ transcript: null, provider: 'none' });
  });

  it('supports author_beta revisions, telemetry aggregation, and chapter checkpoints', async () => {
    const gid = 'beta-studio-2';
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const identity = await generateSigningKeyPair();
    serverRepo.createGroup({
      id: gid,
      mode: 'author_beta',
      title: 'Beta Novel',
      cts_hash: 'draft-1-hash',
      shingle_signature: [1, 2, 3],
      host_user_id: 'author-1',
      author_epub_key: 'draft1.epub',
      plan_tier: 'author_pass',
      host_public_jwk: JSON.stringify(identity.publicJwk),
    });

    // Revisions
    const revPayload = {
      cts_hash: 'draft-2-hash',
      shingle_signature: [1, 2, 4],
      author_epub_key: 'draft2.epub',
      label: 'Draft 2',
    };
    const revRes = await fetch(`${baseUrl}/api/groups/${gid}/revisions`, {
      method: 'POST',
      headers: { ...jsonHeaders, 'x-marge-sig': await signPayload(identity.privateJwk, revPayload) },
      body: JSON.stringify(revPayload),
    });
    expect(revRes.status).toBe(201);
    const revJson = (await revRes.json()) as { revision_number: number; label: string };
    expect(revJson.revision_number).toBe(1);
    expect(revJson.label).toBe('Draft 2');

    const revsList = (await (await fetch(`${baseUrl}/api/groups/${gid}/revisions`)).json()) as {
      revisions: Array<{ revision_number: number }>;
    };
    expect(revsList.revisions).toHaveLength(1);

    // Telemetry
    const telPost = await fetch(`${baseUrl}/api/groups/${gid}/telemetry`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        entries: [{ block_index: 4, dwell_ms: 12000, reread_count: 2 }],
      }),
    });
    expect(telPost.status).toBe(200);
    const telGet = (await (await fetch(`${baseUrl}/api/groups/${gid}/telemetry`)).json()) as {
      blocks: Array<{ block_index: number; total_dwell_ms: number; total_rereads: number }>;
    };
    expect(telGet.blocks[0]).toMatchObject({
      block_index: 4,
      total_dwell_ms: 12000,
      total_rereads: 2,
    });

    // Checkpoints
    const cpPayload = {
      id: 'cp-ch1',
      chapter_index: 0,
      prompt_text: 'Did the opening hook work?',
    };
    const cpPost = await fetch(`${baseUrl}/api/groups/${gid}/checkpoints`, {
      method: 'POST',
      headers: { ...jsonHeaders, 'x-marge-sig': await signPayload(identity.privateJwk, cpPayload) },
      body: JSON.stringify(cpPayload),
    });
    expect(cpPost.status).toBe(201);

    const respPost = await fetch(`${baseUrl}/api/groups/${gid}/checkpoints/cp-ch1/respond`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ user_id: 'reader-a', choice: 'Landed well' }),
    });
    expect(respPost.status).toBe(200);

    const cpList = (await (await fetch(`${baseUrl}/api/groups/${gid}/checkpoints`)).json()) as {
      checkpoints: Array<{ id: string; total_responses: number; tallies: Record<string, number> }>;
    };
    expect(cpList.checkpoints[0]).toMatchObject({
      id: 'cp-ch1',
      total_responses: 1,
      tallies: { 'Landed well': 1 },
    });
  });

  it('moves the live revision pointer and mirror when a revision is posted (S0)', async () => {
    const gid = 'beta-pointer-1';
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const identity = await generateSigningKeyPair();
    serverRepo.createGroup({
      id: gid,
      mode: 'author_beta',
      title: 'Pointer Novel',
      cts_hash: 'draft-1-hash',
      shingle_signature: [1, 1, 1],
      host_user_id: 'author-ptr',
      author_epub_key: 'ptr-draft1.epub',
      plan_tier: 'author_pass',
      host_public_jwk: JSON.stringify(identity.publicJwk),
    });

    const before = (await (await fetch(`${baseUrl}/api/groups/${gid}`)).json()) as Record<
      string,
      unknown
    >;
    expect(before.cts_hash).toBe('draft-1-hash');
    expect(before.current_revision).toBeNull();

    const rev1Payload = {
      cts_hash: 'draft-2-hash',
      shingle_signature: [1, 2, 4],
      author_epub_key: 'ptr-draft2.epub',
      label: 'Draft 2',
    };
    const rev1 = await fetch(`${baseUrl}/api/groups/${gid}/revisions`, {
      method: 'POST',
      headers: {
        ...jsonHeaders,
        'x-marge-sig': await signPayload(identity.privateJwk, rev1Payload),
      },
      body: JSON.stringify(rev1Payload),
    });
    expect(rev1.status).toBe(201);
    const rev1Json = (await rev1.json()) as { id: number; revision_number: number };
    expect(rev1Json.revision_number).toBe(1);

    const after1 = (await (await fetch(`${baseUrl}/api/groups/${gid}`)).json()) as Record<
      string,
      unknown
    >;
    // Join/Discover/notifications read the mirror; current_revision is the truth.
    expect(after1.cts_hash).toBe('draft-2-hash');
    expect(after1.author_epub_key).toBe('ptr-draft2.epub');
    expect(after1.shingle_signature).toEqual([1, 2, 4]);
    expect(after1.current_revision).toMatchObject({
      id: rev1Json.id,
      revision_number: 1,
      cts_hash: 'draft-2-hash',
      label: 'Draft 2',
    });

    const rev2Payload = {
      cts_hash: 'draft-3-hash',
      shingle_signature: [9, 9],
      author_epub_key: 'ptr-draft3.epub',
      label: 'Draft 3',
    };
    const rev2Res = await fetch(`${baseUrl}/api/groups/${gid}/revisions`, {
      method: 'POST',
      headers: {
        ...jsonHeaders,
        'x-marge-sig': await signPayload(identity.privateJwk, rev2Payload),
      },
      body: JSON.stringify(rev2Payload),
    });
    expect(rev2Res.status).toBe(201);
    const rev2Json = (await rev2Res.json()) as { revision_number: number };
    expect(rev2Json.revision_number).toBe(2);

    const after2 = (await (await fetch(`${baseUrl}/api/groups/${gid}`)).json()) as Record<
      string,
      unknown
    >;
    expect(after2.current_revision).toMatchObject({
      revision_number: 2,
      cts_hash: 'draft-3-hash',
    });
    expect(after2.cts_hash).toBe('draft-3-hash');
  });

  it('upgrades a pre-pointer database and backfills current_revision_id (S0)', async () => {
    const dbPath = path.join(tmpDir, 'legacy-schema.db');
    const { DatabaseSync } = await import('node:sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE groups (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        cts_hash TEXT NOT NULL,
        shingle_signature TEXT NOT NULL,
        host_user_id TEXT NOT NULL,
        author_epub_key TEXT,
        plan_tier TEXT NOT NULL DEFAULT 'free',
        paystack_reference TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE group_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        revision_number INTEGER NOT NULL,
        cts_hash TEXT NOT NULL,
        shingle_signature TEXT NOT NULL,
        author_epub_key TEXT NOT NULL,
        label TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO groups (id, mode, title, cts_hash, shingle_signature, host_user_id, author_epub_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('legacy-beta', 'author_beta', 'Legacy Novel', 'stale-hash', '[0]', 'host-legacy', 'stale.epub', 1000);
    legacy
      .prepare(
        `INSERT INTO group_revisions (group_id, revision_number, cts_hash, shingle_signature, author_epub_key, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run('legacy-beta', 1, 'legacy-draft2', '[7, 8]', 'legacy2.epub', 'Draft 2', 2000);
    legacy.close();

    const repo = createServerRepository(dbPath);
    try {
      const group = repo.getGroup('legacy-beta');
      expect(group?.current_revision_id).not.toBeNull();
      expect(group?.cts_hash).toBe('legacy-draft2');
      expect(group?.author_epub_key).toBe('legacy2.epub');
      expect(group?.shingle_signature).toEqual([7, 8]);
      const current = repo.getCurrentRevision('legacy-beta');
      expect(current?.revision_number).toBe(1);
      expect(current?.cts_hash).toBe('legacy-draft2');
    } finally {
      repo.close();
    }
  });

  it('stores and delta-pulls encrypted personal vault ops', async () => {
    const vid = 'vault-xyz';
    const post = await fetch(`${baseUrl}/api/vaults/${vid}/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op_id: 'prog:dev1',
        hlc: '001700000000000-0000-dev1',
        ciphertext_json: JSON.stringify({ v: 1, iv: 'abc', ct: 'xyz' }),
      }),
    });
    expect(post.status).toBe(200);
    const postJson = (await post.json()) as { ok: boolean; seq: number };
    expect(postJson.seq).toBe(1);

    const pull0 = (await (await fetch(`${baseUrl}/api/vaults/${vid}/ops?since_seq=0`)).json()) as {
      ops: Array<{ op_id: string }>;
      latest_seq: number;
    };
    expect(pull0.latest_seq).toBe(1);
    expect(pull0.ops.map((o) => o.op_id)).toEqual(['prog:dev1']);

    const pull1 = (await (await fetch(`${baseUrl}/api/vaults/${vid}/ops?since_seq=1`)).json()) as {
      ops: Array<{ op_id: string }>;
      latest_seq: number;
    };
    expect(pull1.ops).toHaveLength(0);
  });

  it('publishes and lists Living Edition commentary tracks', async () => {
    const post = await fetch(`${baseUrl}/api/editions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cts_hash: 'odyssey-hash',
        title: 'The Odyssey',
        shingle_signature: [10, 20, 30],
        creator_name: 'Dr. Ada',
        edition_title: 'Classics Seminar Track',
        track_kind: 'study_guide',
        blob_key: 'edition_odyssey.marge',
        annotation_count: 14,
      }),
    });
    expect(post.status).toBe(201);

    const listRes = (await (await fetch(`${baseUrl}/api/editions`)).json()) as {
      editions: Array<{ edition_title: string; creator_name: string; annotation_count: number }>;
    };
    expect(listRes.editions.some((e) => e.edition_title === 'Classics Seminar Track')).toBe(true);
  });

  it('creates a public Discover club with category and description', async () => {
    const res = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'discover-public-club',
        mode: 'byo_epub',
        title: 'Open Fiction Circle',
        cts_hash: 'hash-open-fiction',
        shingle_signature: [1, 2, 3],
        host_user_id: 'host-open',
        is_public: true,
        category: 'Fiction',
        description: 'A warm weekly circle reading new Nigerian fiction.',
      }),
    });
    expect(res.status).toBe(201);
    const club = (await res.json()) as Record<string, unknown>;
    expect(club.is_public).toBe(true);
    expect(club.category).toBe('Fiction');
    expect(club.description).toBe('A warm weekly circle reading new Nigerian fiction.');

    const fetched = (await (await fetch(`${baseUrl}/api/groups/discover-public-club`)).json()) as Record<
      string,
      unknown
    >;
    expect(fetched.is_public).toBe(true);
    expect(fetched.category).toBe('Fiction');

    const discover = (await (
      await fetch(`${baseUrl}/api/discover?q=Open%20Fiction`)
    ).json()) as {
      clubs: Array<Record<string, unknown>>;
      editions: unknown[];
    };
    const found = discover.clubs.find((c) => c.id === 'discover-public-club');
    expect(found).toBeTruthy();
    expect(found?.category).toBe('Fiction');
    expect(found?.description).toBe('A warm weekly circle reading new Nigerian fiction.');
    expect(found?.max_members).toBe(3);
    expect(typeof found?.host_name).toBe('string');
  });

  it('filters Discover by q, category, kind, and excludes archived/private clubs', async () => {
    const createClub = async (body: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'byo_epub',
          cts_hash: `hash-${String(body.id)}`,
          shingle_signature: [9, 8, 7],
          host_user_id: 'host-discover',
          ...body,
        }),
      });
      expect(res.status).toBe(201);
    };

    await createClub({
      id: 'discover-tech-club',
      title: 'Lagos Tech Salon',
      is_public: true,
      category: 'Tech',
      description: 'Builders reading systems design and product books.',
    });
    await createClub({
      id: 'discover-faith-club',
      title: 'Sunday Faith Circle',
      is_public: true,
      category: 'Faith',
      description: 'Slow reading through classics of the faith.',
    });
    await createClub({
      id: 'discover-archived-club',
      title: 'Archived Tech Circle',
      is_public: true,
      category: 'Tech',
      description: 'This Circle was archived by its host.',
    });
    await createClub({
      id: 'discover-private-club',
      title: 'Private Tech Circle',
      is_public: false,
      category: 'Tech',
      description: 'Invite-only, never listed in Discover.',
    });

    serverRepo.archiveGroup('discover-archived-club');

    const editionRes = await fetch(`${baseUrl}/api/editions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'discover-tech-edition',
        cts_hash: 'tech-edition-hash',
        title: 'Designing Data-Intensive Applications',
        shingle_signature: [4, 5, 6],
        creator_name: 'Ada Systems',
        edition_title: 'Systems Reading Track',
        track_kind: 'commentary',
        blob_key: 'discover_tech_track.marge',
        annotation_count: 12,
        category: 'Tech',
      }),
    });
    expect(editionRes.status).toBe(201);

    async function discover(query: string) {
      return (await (await fetch(`${baseUrl}/api/discover?${query}`)).json()) as {
        clubs: Array<Record<string, unknown>>;
        editions: Array<Record<string, unknown>>;
      };
    }

    // Free-text matches the title.
    const byTitle = await discover('q=Lagos%20Tech');
    expect(byTitle.clubs.map((c) => c.id)).toContain('discover-tech-club');
    expect(byTitle.clubs.map((c) => c.id)).not.toContain('discover-faith-club');

    // Free-text also matches the description.
    const byDescription = await discover('q=systems%20design');
    expect(byDescription.clubs.map((c) => c.id)).toContain('discover-tech-club');

    // Category narrows both clubs and editions.
    const byCategory = await discover('category=Tech');
    expect(byCategory.clubs.map((c) => c.id)).toContain('discover-tech-club');
    expect(byCategory.clubs.map((c) => c.id)).not.toContain('discover-faith-club');
    expect(byCategory.editions.map((e) => e.id)).toContain('discover-tech-edition');

    // Archived and private clubs never leak.
    const all = await discover('');
    const allIds = all.clubs.map((c) => c.id);
    expect(allIds).toContain('discover-tech-club');
    expect(allIds).not.toContain('discover-archived-club');
    expect(allIds).not.toContain('discover-private-club');

    // kind=clubs returns no editions; kind=editions returns no clubs.
    const clubsOnly = await discover('kind=clubs');
    expect(clubsOnly.clubs.length).toBeGreaterThan(0);
    expect(clubsOnly.editions).toEqual([]);

    const editionsOnly = await discover('kind=editions');
    expect(editionsOnly.clubs).toEqual([]);
    expect(editionsOnly.editions.map((e) => e.id)).toContain('discover-tech-edition');
  });

  it('relays LASER_HIGHLIGHT and WEBRTC_SIGNAL WebSocket frames on a Pro Circle', async () => {
    const gid = 'live-stage-room';
    await createTestGroup(baseUrl, gid);
    // Client-supplied plan_tier is ignored, so upgrade through the billing path.
    const upgrade = await fetch(`${baseUrl}/api/paystack/initialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tier: 'book_club_pro',
        groupId: gid,
        email: 'live-stage@marge.app',
      }),
    });
    expect(upgrade.status).toBe(200);
    const wsBase = baseUrl.replace(/^http/, 'ws');

    const alice = await connectSocket(wsBase, gid, 'alice');
    const bob = await connectSocket(wsBase, gid, 'bob');
    await waitForPresence(bob, 'bob', ['alice', 'bob']);

    alice.ws.send(
      JSON.stringify({
        type: 'LASER_HIGHLIGHT',
        payload: { anchor: { block_index: 2, exact: 'Look here' }, authorName: 'Alice' },
      })
    );

    const frame = await waitUntil(
      () => bob.frames.find((f) => f.type === 'LASER_HIGHLIGHT'),
      'LASER_HIGHLIGHT frame'
    );
    expect(frame.type).toBe('LASER_HIGHLIGHT');
    expect(frame.userId).toBe('alice');

    await closeSocket(alice);
    await closeSocket(bob);
  });

  it('reflects a concrete Origin with credentials for cross-origin cookie sessions', async () => {
    const crossOrigin = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://app.example.com' },
    });
    expect(crossOrigin.headers.get('access-control-allow-origin')).toBe(
      'https://app.example.com'
    );
    expect(crossOrigin.headers.get('access-control-allow-credentials')).toBe('true');
    expect(crossOrigin.headers.get('vary')).toContain('Origin');
    expect(crossOrigin.headers.get('access-control-allow-headers')).toContain('Authorization');

    const sameOrigin = await fetch(`${baseUrl}/api/health`);
    expect(sameOrigin.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('reports an enhanced health payload backed by SQLite and live sockets', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const health = (await res.json()) as {
      ok: boolean;
      uptime_s: number;
      db: string;
      active_ws_clients: number;
      version: string;
    };
    expect(health.ok).toBe(true);
    expect(health.db).toBe('ok');
    expect(typeof health.uptime_s).toBe('number');
    expect(health.uptime_s).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(health.active_ws_clients)).toBe(true);
    expect(typeof health.version).toBe('string');
    expect(health.version.length).toBeGreaterThan(0);

    const groupId = 'health-ws-clients';
    await createTestGroup(baseUrl, groupId);
    const wsBase = baseUrl.replace(/^http/, 'ws');
    const socket = await connectSocket(wsBase, groupId, 'health-reader');
    try {
      const withClient = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
        active_ws_clients: number;
        db: string;
      };
      expect(withClient.db).toBe('ok');
      expect(withClient.active_ws_clients).toBe(health.active_ws_clients + 1);
    } finally {
      await closeSocket(socket);
    }
  });

  it('rejects oversized JSON payloads with 413 Payload Too Large', async () => {
    const hugeTitle = 'x'.repeat(600 * 1024);
    const res = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'byo_epub',
        title: hugeTitle,
        cts_hash: 'huge-hash',
        shingle_signature: [1, 2, 3],
        host_user_id: 'host-1',
      }),
    });
    expect(res.status).toBe(413);
  });

  it('enforces per-IP sliding-window rate limits with 429 Too Many Requests', async () => {
    const rlDir = mkdtempSync(path.join(os.tmpdir(), 'marge-rl-'));
    const rlServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: rlDir,
      port: 0,
      rateLimitPerMinute: 3,
    });
    await rlServer.start();
    try {
      const addr = rlServer.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const rlBase = `http://127.0.0.1:${port}`;

      expect((await fetch(`${rlBase}/api/health`)).status).toBe(200);
      expect((await fetch(`${rlBase}/api/health`)).status).toBe(200);
      expect((await fetch(`${rlBase}/api/health`)).status).toBe(200);
      const fourth = await fetch(`${rlBase}/api/health`);
      expect(fourth.status).toBe(429);
      expect(fourth.headers.get('retry-after')).toBe('60');
    } finally {
      await rlServer.close();
      rmSync(rlDir, { recursive: true, force: true });
    }
  });

  it('enforces per-Circle blob storage quotas with 413 STORAGE_QUOTA_EXCEEDED', async () => {
    const gid = 'quota-free-circle';
    await createTestGroup(baseUrl, gid);
    const quota = 50 * 1024 * 1024;
    serverRepo.recordBlobObject({
      key: 'quota-seed.bin',
      group_id: gid,
      bytes: quota - 10,
    });

    const rejected = await fetch(`${baseUrl}/api/blobs/quota-over.bin?groupId=${gid}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(20),
    });
    expect(rejected.status).toBe(413);
    const body = (await rejected.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      error: 'Circle storage quota reached',
      code: 'STORAGE_QUOTA_EXCEEDED',
      used_bytes: quota - 10,
      quota_bytes: quota,
    });

    // The x-marge-group-id header is equivalent to the query parameter and the
    // accepted upload is recorded against the Circle.
    const accepted = await fetch(`${baseUrl}/api/blobs/quota-ok.bin`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-marge-group-id': gid,
      },
      body: new Uint8Array(5),
    });
    expect(accepted.status).toBe(200);
    expect(serverRepo.sumBlobBytesForGroup(gid)).toBe(quota - 5);

    // Pro Circles get the larger 500 MB ceiling.
    const proGid = 'quota-pro-circle';
    await createTestGroup(baseUrl, proGid);
    const upgrade = await fetch(`${baseUrl}/api/paystack/initialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tier: 'book_club_pro',
        groupId: proGid,
        email: 'quota@marge.app',
      }),
    });
    expect(upgrade.status).toBe(200);
    serverRepo.recordBlobObject({
      key: 'quota-pro-seed.bin',
      group_id: proGid,
      bytes: quota + 1024,
    });
    const proAccepted = await fetch(`${baseUrl}/api/blobs/quota-pro-ok.bin`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-marge-group-id': proGid,
      },
      body: new Uint8Array(10),
    });
    expect(proAccepted.status).toBe(200);
    expect(serverRepo.sumBlobBytesForGroup(proGid)).toBe(quota + 1024 + 10);
  });

  it('signs authenticated R2 PUT and GET requests', async () => {
    const originalFetch = globalThis.fetch;
    const r2Calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        // The storage limit measures the bucket before the first upload.
        if (rawUrl.startsWith('https://r2.test/marge-bucket?list-type=2')) {
          return new Response('<ListBucketResult></ListBucketResult>');
        }
        if (rawUrl.startsWith('https://r2.test/')) {
          r2Calls.push({ url: rawUrl, init: init ?? {} });
          if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
            return new Response('{}', { status: 200 });
          }
          return new Response(new Uint8Array([9, 8, 7, 6]), {
            status: 200,
            headers: { 'Content-Type': 'audio/ogg' },
          });
        }
        return originalFetch(input as RequestInfo, init);
      }
    );

    const r2Dir = mkdtempSync(path.join(os.tmpdir(), 'marge-r2-test-'));
    const r2Server = createMargeServer({
      dbPath: ':memory:',
      blobsDir: r2Dir,
      port: 0,
      r2Config: {
        endpoint: 'https://r2.test',
        bucket: 'marge-bucket',
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
      },
    });
    await r2Server.start(0);
    const addr = r2Server.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const r2Base = `http://127.0.0.1:${port}`;
    const payload = new Uint8Array([1, 2, 3, 4]);

    try {
      const put = await fetch(`${r2Base}/api/blobs/voice_r2.opus`, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/ogg' },
        body: payload,
      });
      expect(put.status).toBe(200);
      expect(r2Calls).toHaveLength(1);
      const putCall = r2Calls[0];
      expect(putCall.url).toBe('https://r2.test/marge-bucket/voice_r2.opus');
      const putHeaders = putCall.init.headers as Record<string, string>;
      expect(putHeaders.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      expect(putHeaders.Authorization).toContain('Credential=test-key/');
      expect(putHeaders.Authorization).toContain('/auto/s3/aws4_request');
      expect(putHeaders.Authorization).toContain(
        'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date'
      );
      expect(putHeaders['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
      expect(putHeaders['x-amz-content-sha256']).toBe(
        crypto.createHash('sha256').update(payload).digest('hex')
      );
      expect(putHeaders['Content-Type']).toBe('audio/ogg');

      const get = await fetch(`${r2Base}/api/blobs/voice_r2.opus`);
      expect(get.status).toBe(200);
      expect(Array.from(new Uint8Array(await get.arrayBuffer()))).toEqual([9, 8, 7, 6]);
      expect(r2Calls).toHaveLength(2);
      expect(r2Calls[1].init.method).toBe('GET');
      const getHeaders = r2Calls[1].init.headers as Record<string, string>;
      expect(getHeaders.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      expect(getHeaders.Authorization).toContain(
        'SignedHeaders=host;x-amz-content-sha256;x-amz-date'
      );
      expect(getHeaders['x-amz-content-sha256']).toBe(
        crypto.createHash('sha256').update('').digest('hex')
      );
    } finally {
      await r2Server.close();
      fetchSpy.mockRestore();
      rmSync(r2Dir, { recursive: true, force: true });
    }
  });

  it('installs a 25s WebSocket heartbeat and clears it on close', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const hbDir = mkdtempSync(path.join(os.tmpdir(), 'marge-hb-test-'));
    try {
      const hbServer = createMargeServer({
        dbPath: ':memory:',
        blobsDir: hbDir,
        port: 0,
        wsHeartbeatMs: 25_000,
      });
      await hbServer.start(0);
      const index = setIntervalSpy.mock.calls.findIndex((args) => args[1] === 25_000);
      expect(index).toBeGreaterThanOrEqual(0);
      const handle = setIntervalSpy.mock.results[index]?.value;
      expect(handle).toBeDefined();

      await hbServer.close();
      expect(clearIntervalSpy).toHaveBeenCalledWith(handle);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      rmSync(hbDir, { recursive: true, force: true });
    }
  });

  it('verifies ECDSA P-256 host signature on checkpoint mutations when host_public_jwk is set', async () => {
    const identity = await generateSigningKeyPair();
    const gid = 'signed-host-room';
    const createRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: gid,
        mode: 'byo_epub',
        title: 'Signed Circle',
        cts_hash: 'signed-hash',
        shingle_signature: [1, 2, 3],
        host_user_id: 'host-signed',
        host_public_jwk: JSON.stringify(identity.publicJwk),
      }),
    });
    expect(createRes.status).toBe(201);

    const cpPayload = { chapter_index: 1, prompt_text: 'How did chapter 1 land?' };

    const missingSig = await fetch(`${baseUrl}/api/groups/${gid}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cpPayload),
    });
    expect(missingSig.status).toBe(401);

    const badSig = await fetch(`${baseUrl}/api/groups/${gid}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-marge-sig': 'invalid-sig' },
      body: JSON.stringify(cpPayload),
    });
    expect(badSig.status).toBe(403);

    const validSig = await signPayload(identity.privateJwk, cpPayload);
    const okRes = await fetch(`${baseUrl}/api/groups/${gid}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-marge-sig': validSig },
      body: JSON.stringify(cpPayload),
    });
    expect(okRes.status).toBe(201);
  });
});

interface AuthUserJson {
  id: string;
  email: string;
  google_sub: string | null;
  display_name: string | null;
  color: string | null;
  pro_expires_at: number | null;
  created_at: number;
}

interface AuthMeJson {
  user: AuthUserJson | null;
  entitlements: {
    tier: 'guest' | 'free' | 'book_club_pro';
    pro_expires_at: number | null;
    max_hosted_circles: number;
    max_circle_members: number;
    max_voice_memos_per_circle: number;
  };
}

interface OtpRequestJson {
  ok: boolean;
  devCode?: string;
}

interface AuthSessionJson {
  user: AuthUserJson;
  token: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('Marge passwordless accounts', () => {
  let authTmpDir: string;
  let authBase: string;
  let authServer: ReturnType<typeof createMargeServer>;

  const googleIdentities: Record<string, GoogleIdentity> = {
    'google-good-token': {
      sub: 'google-sub-1',
      email: 'grace@example.com',
      name: 'Grace Hopper',
      aud: 'test-client-id',
    },
    'google-wrong-audience': {
      sub: 'google-sub-2',
      email: 'wrong-audience@example.com',
      name: 'Wrong Audience',
      aud: 'someone-elses-client',
    },
  };

  beforeAll(async () => {
    authTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-auth-test-'));
    authServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(authTmpDir, 'blobs'),
      port: 0,
      googleClientId: 'test-client-id',
      googleTokenVerifier: async (idToken) => googleIdentities[idToken] ?? null,
    });
    const port = await authServer.start(0);
    authBase = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await authServer.close();
    rmSync(authTmpDir, { recursive: true, force: true });
  });

  function postJson(pathname: string, body: unknown, token?: string): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${authBase}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  async function requestCode(email: string): Promise<OtpRequestJson> {
    const res = await postJson('/api/auth/otp/request', { email });
    expect(res.status).toBe(200);
    return (await res.json()) as OtpRequestJson;
  }

  function verifyCode(body: unknown): Promise<Response> {
    return postJson('/api/auth/otp/verify', body);
  }

  it('requests an OTP, verifies it, and exposes the session via bearer and cookie', async () => {
    const requested = await requestCode(' Ada@Example.com ');
    expect(requested.ok).toBe(true);
    expect(requested.devCode).toMatch(/^\d{6}$/);

    const verifyRes = await verifyCode({
      email: 'ADA@EXAMPLE.COM',
      code: requested.devCode,
      guestUserId: 'guest-otp-1',
      displayName: 'Ada',
      color: '#B45309',
    });
    expect(verifyRes.status).toBe(200);
    const cookieHeader = verifyRes.headers.get('set-cookie') ?? '';
    expect(cookieHeader).toContain('marge_session=');
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('SameSite=Lax');
    expect(cookieHeader).toContain('Path=/');

    const verified = (await verifyRes.json()) as AuthSessionJson;
    expect(verified.user.email).toBe('ada@example.com');
    expect(verified.user.display_name).toBe('Ada');
    expect(verified.user.color).toBe('#B45309');
    expect(verified.user.google_sub).toBeNull();
    expect(typeof verified.token).toBe('string');
    expect(verified.token.length).toBeGreaterThan(20);

    const meRes = await fetch(`${authBase}/api/auth/me`, {
      headers: { Authorization: `Bearer ${verified.token}` },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as AuthMeJson;
    expect(me.user).toMatchObject({ id: verified.user.id, email: 'ada@example.com' });
    expect(me.entitlements.tier).toBe('free');
    expect(me.entitlements.pro_expires_at).toBeNull();
    expect(me.entitlements.max_hosted_circles).toBeGreaterThan(0);
    expect(me.entitlements.max_circle_members).toBeGreaterThan(0);
    expect(me.entitlements.max_voice_memos_per_circle).toBeGreaterThan(0);

    // The same token also works from the HttpOnly cookie.
    const cookieMe = await fetch(`${authBase}/api/auth/me`, {
      headers: { Cookie: `marge_session=${verified.token}` },
    });
    expect(((await cookieMe.json()) as AuthMeJson).user?.email).toBe('ada@example.com');

    const logoutRes = await postJson('/api/auth/logout', {}, verified.token);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie') ?? '').toContain('marge_session=;');

    const afterLogout = await fetch(`${authBase}/api/auth/me`, {
      headers: { Authorization: `Bearer ${verified.token}` },
    });
    const afterJson = (await afterLogout.json()) as AuthMeJson;
    expect(afterJson.user).toBeNull();
    expect(afterJson.entitlements.tier).toBe('guest');
  });

  it('returns guest entitlements when signed out', async () => {
    const res = await fetch(`${authBase}/api/auth/me`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuthMeJson;
    expect(body.user).toBeNull();
    expect(body.entitlements).toMatchObject({
      tier: 'guest',
      pro_expires_at: null,
      max_hosted_circles: 0,
      max_circle_members: 0,
      max_voice_memos_per_circle: 0,
    });
  });

  it('rejects invalid emails and missing or malformed codes', async () => {
    expect((await postJson('/api/auth/otp/request', { email: 'not-an-email' })).status).toBe(400);
    expect((await postJson('/api/auth/otp/request', {})).status).toBe(400);

    const missing = await verifyCode({ email: 'nobody@example.com', code: '123456' });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toMatch(/No sign-in code/i);

    const malformed = await verifyCode({ email: 'nobody@example.com', code: '12ab' });
    expect(malformed.status).toBe(400);
  });

  it('rejects wrong codes and locks the address after five failed attempts', async () => {
    const email = 'lockout@example.com';
    const requested = await requestCode(email);
    const wrong = requested.devCode === '000000' ? '111111' : '000000';

    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await verifyCode({ email, code: wrong });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; attempts_left?: number };
      expect(body.error).toMatch(/Incorrect code/i);
      expect(body.attempts_left).toBe(5 - attempt);
    }

    // The fifth wrong attempt exhausts the budget and locks the code.
    expect((await verifyCode({ email, code: wrong })).status).toBe(429);
    // Even the correct code no longer works until a new one is requested.
    expect((await verifyCode({ email, code: requested.devCode })).status).toBe(429);

    const fresh = await requestCode(email);
    expect(fresh.devCode).toBeDefined();
    const ok = await verifyCode({ email, code: fresh.devCode });
    expect(ok.status).toBe(200);
  });

  it('rejects an expired OTP', async () => {
    authServer.repo.createOtp('expired@example.com', '123456', { ttlMs: -1000 });
    const res = await verifyCode({ email: 'expired@example.com', code: '123456' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/expired/i);
  });

  it('throttles OTP requests to five per email every fifteen minutes', async () => {
    const email = 'throttle@example.com';
    for (let i = 0; i < 5; i++) {
      expect((await postJson('/api/auth/otp/request', { email })).status).toBe(200);
    }
    const sixth = await postJson('/api/auth/otp/request', { email });
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { error: string }).error).toMatch(/too many/i);

    // A different address is unaffected.
    expect((await postJson('/api/auth/otp/request', { email: 'other-throttle@example.com' })).status).toBe(
      200
    );
  });

  it('verifies Google ID tokens, checks the audience, and reuses the account', async () => {
    const good = await postJson('/api/auth/google', {
      idToken: 'google-good-token',
      guestUserId: 'guest-google-1',
    });
    expect(good.status).toBe(200);
    const goodJson = (await good.json()) as AuthSessionJson;
    expect(goodJson.user).toMatchObject({
      email: 'grace@example.com',
      google_sub: 'google-sub-1',
      display_name: 'Grace Hopper',
    });
    expect(typeof goodJson.token).toBe('string');

    expect((await postJson('/api/auth/google', { idToken: 'not-a-token' })).status).toBe(401);
    expect((await postJson('/api/auth/google', { idToken: 'google-wrong-audience' })).status).toBe(
      401
    );
    expect((await postJson('/api/auth/google', {})).status).toBe(400);

    const again = await postJson('/api/auth/google', { idToken: 'google-good-token' });
    expect(again.status).toBe(200);
    expect(((await again.json()) as AuthSessionJson).user.id).toBe(goodJson.user.id);
  });

  it('migrates a guest host and member rows to the signed-in user', async () => {
    const guestUserId = 'guest-migrate-1';
    const groupId = 'guest-owned-circle';

    const createRes = await postJson('/api/groups', {
      id: groupId,
      mode: 'byo_epub',
      title: 'Guest Circle',
      cts_hash: 'hash-guest-circle',
      shingle_signature: [1, 2, 3],
      host_user_id: guestUserId,
    });
    expect(createRes.status).toBe(201);

    const memberRes = await fetch(`${authBase}/api/groups/${groupId}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: guestUserId,
        display_name: 'Guest Reader',
        color: '#047857',
      }),
    });
    expect(memberRes.status).toBe(200);

    const requested = await requestCode('migrate@example.com');
    const verifyRes = await verifyCode({
      email: 'migrate@example.com',
      code: requested.devCode,
      guestUserId,
    });
    expect(verifyRes.status).toBe(200);
    const { user } = (await verifyRes.json()) as AuthSessionJson;

    const groupAfter = (await (
      await fetch(`${authBase}/api/groups/${groupId}`)
    ).json()) as { host_user_id: string };
    expect(groupAfter.host_user_id).toBe(user.id);

    const members = (await (
      await fetch(`${authBase}/api/groups/${groupId}/members`)
    ).json()) as Array<{ user_id: string; display_name: string | null }>;
    expect(members.map((m) => m.user_id)).toContain(user.id);
    expect(members.map((m) => m.user_id)).not.toContain(guestUserId);
    expect(members.find((m) => m.user_id === user.id)?.display_name).toBe('Guest Reader');
  });

  it('reports active Book Club Pro entitlements', async () => {
    const proExpiry = Date.now() + 24 * 60 * 60 * 1000;
    const user = authServer.repo.upsertUserByEmail({
      email: 'pro@example.com',
      pro_expires_at: proExpiry,
    });
    const token = 'pro-session-token';
    authServer.repo.createSession(user.id, sha256Hex(token));

    const res = await fetch(`${authBase}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as AuthMeJson;
    expect(body.user?.id).toBe(user.id);
    expect(body.entitlements.tier).toBe('book_club_pro');
    expect(body.entitlements.pro_expires_at).toBe(proExpiry);
    expect(body.entitlements.max_hosted_circles).toBeGreaterThan(2);
  });

  it('treats an expired session cookie as signed out', async () => {
    const user = authServer.repo.upsertUserByEmail({ email: 'expired-session@example.com' });
    const token = 'expired-session-token';
    authServer.repo.createSession(user.id, sha256Hex(token), { ttlMs: -1000 });

    const res = await fetch(`${authBase}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as AuthMeJson;
    expect(body.user).toBeNull();
    expect(body.entitlements.tier).toBe('guest');
  });
});

interface GroupEntitlementsJson {
  effectiveTier: 'free' | 'book_club_pro' | 'author_pass';
  maxMembers: number;
  maxVoiceMemos: number | null;
  liveStageAllowed: boolean;
  editorialAllowed: boolean;
  isExpired: boolean;
}

interface GroupDetailJson {
  id: string;
  host_user_id: string;
  plan_tier: string;
  plan_expires_at: number | null;
  entitlements: GroupEntitlementsJson;
  blocked_join_requests: Array<{
    id: string;
    user_id: string;
    display_name: string | null;
    attempted_at: number;
  }>;
}

describe('Sprint 1B three-tier entitlements', () => {
  let tierTmpDir: string;
  let tierBase: string;
  let tierServer: ReturnType<typeof createMargeServer>;

  beforeAll(async () => {
    tierTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-tier-test-'));
    tierServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tierTmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
    });
    const port = await tierServer.start(0);
    tierBase = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await tierServer.close();
    rmSync(tierTmpDir, { recursive: true, force: true });
  });

  function createAccount(
    email: string,
    proExpiresAt: number | null = null
  ): { id: string; token: string } {
    const user = tierServer.repo.upsertUserByEmail({ email, pro_expires_at: proExpiresAt });
    const token = `tier-token-${crypto.randomUUID()}`;
    tierServer.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function createGroup(overrides: Partial<Parameters<typeof tierServer.repo.createGroup>[0]> = {}) {
    const id = overrides.id ?? `tier-${crypto.randomUUID().slice(0, 8)}`;
    return tierServer.repo.createGroup({
      id,
      mode: 'byo_epub',
      title: `Tier Group ${id}`,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: 'tier-host',
      ...overrides,
    });
  }

  function authHeaders(token: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  }

  async function createCircle(token: string, id: string): Promise<Response> {
    return fetch(`${tierBase}/api/groups`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({
        id,
        mode: 'byo_epub',
        title: `Owned ${id}`,
        cts_hash: `hash-${id}`,
        shingle_signature: [4, 5, 6],
        host_user_id: 'ignored-when-signed-in',
      }),
    });
  }

  function putMember(
    groupId: string,
    userId: string,
    displayName: string | null = null
  ): Promise<Response> {
    return fetch(`${tierBase}/api/groups/${groupId}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, display_name: displayName }),
    });
  }

  function postVoice(groupId: string, id: string, authorId = 'voice-reader'): Promise<Response> {
    // Auth mode requires a member/capability actor: seed the author as a
    // guest member (as a guest join would) and present their capability, so
    // the stored author is the capability actor rather than a body claim.
    if (!tierServer.repo.isMember(groupId, authorId)) {
      tierServer.repo.upsertMember(groupId, authorId, { display_name: authorId });
    }
    const capabilityToken = tierServer.repo.issueCapability(groupId, authorId);
    return fetch(`${tierBase}/api/groups/${groupId}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-marge-capability': capabilityToken },
      body: JSON.stringify({
        id,
        doc_hash: `hash-${groupId}`,
        anchor: NOTE_ANCHOR,
        author_id: authorId,
        type: 'voice',
        body_text: JSON.stringify({ mimeType: 'audio/ogg', durationMs: 1000 }),
        created_at: Date.now(),
      }),
    });
  }

  it('blocks a second Free Circle and records the host as the signed-in account', async () => {
    const host = createAccount('free-circle-host@example.com');
    const first = await createCircle(host.token, 'free-host-first');
    expect(first.status).toBe(201);
    const firstJson = (await first.json()) as { host_user_id: string };
    expect(firstJson.host_user_id).toBe(host.id);

    const second = await createCircle(host.token, 'free-host-second');
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({ code: 'FREE_CIRCLE_LIMIT' });

    const pro = createAccount(
      'pro-circle-host@example.com',
      Date.now() + 24 * 60 * 60 * 1000
    );
    expect((await createCircle(pro.token, 'pro-host-first')).status).toBe(201);
    expect((await createCircle(pro.token, 'pro-host-second')).status).toBe(201);
  });

  it('ignores a client-supplied plan_tier when creating a Circle', async () => {
    const host = createAccount('forged-plan-host@example.com');
    const res = await fetch(`${tierBase}/api/groups`, {
      method: 'POST',
      headers: authHeaders(host.token),
      body: JSON.stringify({
        id: 'forged-author-pass',
        mode: 'byo_epub',
        title: 'Forged Author Pass',
        cts_hash: 'hash-forged-author-pass',
        shingle_signature: [1, 2, 3],
        host_user_id: host.id,
        plan_tier: 'author_pass',
      }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      plan_tier: string;
      entitlements: GroupEntitlementsJson;
    };
    expect(created.plan_tier).toBe('free');
    expect(created.entitlements.effectiveTier).toBe('free');
  });

  it('requires Pro or an active Author Pass host to publish editions when auth is required', async () => {
    const editionBody = (id: string) => ({
      id,
      cts_hash: `hash-${id}`,
      title: `Edition ${id}`,
      shingle_signature: [1, 2, 3],
      creator_name: 'Creator',
      edition_title: `Track ${id}`,
      track_kind: 'commentary',
      blob_key: `${id}.marge`,
      annotation_count: 1,
    });

    const anonymous = await fetch(`${tierBase}/api/editions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editionBody('edition-anon')),
    });
    expect(anonymous.status).toBe(403);

    const free = createAccount('edition-free@example.com');
    const freeRes = await fetch(`${tierBase}/api/editions`, {
      method: 'POST',
      headers: authHeaders(free.token),
      body: JSON.stringify(editionBody('edition-free')),
    });
    expect(freeRes.status).toBe(403);
    expect(await freeRes.json()).toMatchObject({ code: 'UPGRADE_REQUIRED' });

    const pro = createAccount('edition-pro@example.com', Date.now() + 24 * 60 * 60 * 1000);
    expect(
      (
        await fetch(`${tierBase}/api/editions`, {
          method: 'POST',
          headers: authHeaders(pro.token),
          body: JSON.stringify(editionBody('edition-pro')),
        })
      ).status
    ).toBe(201);

    const author = createAccount('edition-author@example.com');
    createGroup({
      id: 'edition-author-circle',
      mode: 'author_beta',
      host_user_id: author.id,
      author_epub_key: 'edition-author.epub',
      plan_tier: 'author_pass',
      plan_expires_at: Date.now() + 60_000,
    });
    expect(
      (
        await fetch(`${tierBase}/api/editions`, {
          method: 'POST',
          headers: authHeaders(author.token),
          body: JSON.stringify(editionBody('edition-author')),
        })
      ).status
    ).toBe(201);
  });

  it('turns away Reader #4, logs the attempt, and broadcasts JOIN_BLOCKED to the host', async () => {
    const host = createAccount('seat-host@example.com');
    const group = createGroup({ id: 'seat-cap', host_user_id: host.id });

    expect((await putMember(group.id, host.id, 'Host Hana')).status).toBe(200);
    expect((await putMember(group.id, 'friend-one', 'Ada')).status).toBe(200);
    expect((await putMember(group.id, 'friend-two', 'Bola')).status).toBe(200);

    const wsBase = tierBase.replace(/^http/, 'ws');
    const hostSocket = await connectSocket(wsBase, group.id, host.id, {
      Authorization: `Bearer ${host.token}`,
    });
    try {
      const fourth = await putMember(group.id, 'friend-four', 'Reader Four');
      expect(fourth.status).toBe(403);
      expect(await fourth.json()).toMatchObject({
        code: 'CIRCLE_FULL',
        member_count: 3,
        max_members: 3,
        host_name: 'Host Hana',
      });

      const frame = await waitUntil(
        () => hostSocket.frames.find((f) => f.type === 'JOIN_BLOCKED'),
        'JOIN_BLOCKED frame'
      );
      expect(frame.payload).toMatchObject({
        displayName: 'Reader Four',
        memberCount: 3,
        maxMembers: 3,
      });

      const detailRes = await fetch(`${tierBase}/api/groups/${group.id}`, {
        headers: { Authorization: `Bearer ${host.token}` },
      });
      const detail = (await detailRes.json()) as GroupDetailJson;
      expect(detail.entitlements).toMatchObject({
        effectiveTier: 'free',
        maxMembers: 3,
        maxVoiceMemos: 5,
        liveStageAllowed: false,
      });
      expect(detail.blocked_join_requests).toHaveLength(1);
      expect(detail.blocked_join_requests[0]).toMatchObject({
        user_id: 'friend-four',
        display_name: 'Reader Four',
      });

      const members = (await (
        await fetch(`${tierBase}/api/groups/${group.id}/members`)
      ).json()) as Array<{ user_id: string }>;
      expect(members.map((m) => m.user_id)).not.toContain('friend-four');

      const summary = (await (
        await fetch(`${tierBase}/api/groups/summary?ids=${group.id}`, {
          headers: { Authorization: `Bearer ${host.token}` },
        })
      ).json()) as Record<string, GroupDetailJson>;
      expect(summary[group.id].entitlements.maxMembers).toBe(3);
      expect(summary[group.id].blocked_join_requests).toHaveLength(1);

      const dismiss = await fetch(
        `${tierBase}/api/groups/${group.id}/join-attempts/dismiss`,
        {
          method: 'POST',
          headers: authHeaders(host.token),
          body: JSON.stringify({ user_id: host.id }),
        }
      );
      expect(dismiss.status).toBe(200);
      expect(await dismiss.json()).toMatchObject({ ok: true, dismissed: 1 });

      const dismissedDetail = (await (
        await fetch(`${tierBase}/api/groups/${group.id}`)
      ).json()) as GroupDetailJson;
      expect(dismissedDetail.blocked_join_requests).toHaveLength(0);
    } finally {
      await closeSocket(hostSocket);
    }
  });

  it('does not let a progress ping add a fourth member past the seat cap', async () => {
    const host = createAccount('progress-seat-host@example.com');
    const group = createGroup({ id: 'progress-seat-cap', host_user_id: host.id });

    expect((await putMember(group.id, host.id, 'Host Hana')).status).toBe(200);
    expect((await putMember(group.id, 'progress-one', 'Ada')).status).toBe(200);
    expect((await putMember(group.id, 'progress-two', 'Bola')).status).toBe(200);

    const progress = await fetch(`${tierBase}/api/groups/${group.id}/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'progress-four',
        high_water_block: 2,
        total_blocks: 10,
        display_name: 'Reader Four',
      }),
    });
    expect(progress.status).toBe(200);

    const members = (await (
      await fetch(`${tierBase}/api/groups/${group.id}/members`)
    ).json()) as Array<{ user_id: string }>;
    expect(members).toHaveLength(3);
    expect(members.map((m) => m.user_id)).not.toContain('progress-four');
  });

  it('refuses to dismiss join attempts without the host session', async () => {
    const host = createAccount('dismiss-anon-host@example.com');
    const group = createGroup({ id: 'dismiss-anonymous', host_user_id: host.id });

    const res = await fetch(`${tierBase}/api/groups/${group.id}/join-attempts/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Even claiming the host's id in the body must not substitute for a session.
      body: JSON.stringify({ user_id: host.id }),
    });
    expect(res.status).toBe(403);
  });

  it('lets a Pro host fill 50 seats and passes unlimited voice memos to Free members', async () => {
    const host = createAccount(
      'pro-seats@example.com',
      Date.now() + 24 * 60 * 60 * 1000
    );
    const group = createGroup({ id: 'pro-seats', host_user_id: host.id });

    const detail = (await (
      await fetch(`${tierBase}/api/groups/${group.id}`)
    ).json()) as GroupDetailJson;
    expect(detail.entitlements).toMatchObject({
      effectiveTier: 'book_club_pro',
      maxMembers: 50,
      maxVoiceMemos: null,
      liveStageAllowed: true,
      editorialAllowed: false,
    });

    for (let i = 0; i < 50; i++) {
      const res = await putMember(group.id, `pro-reader-${i}`, `Reader ${i + 1}`);
      expect(res.status).toBe(200);
    }
    const members = (await (
      await fetch(`${tierBase}/api/groups/${group.id}/members`)
    ).json()) as Array<{ user_id: string }>;
    expect(members).toHaveLength(50);

    expect((await putMember(group.id, 'pro-reader-extra', 'Reader 51')).status).toBe(403);

    for (let i = 1; i <= 6; i++) {
      expect((await postVoice(group.id, `pro-voice-${i}`, 'pro-reader-0')).status).toBe(200);
    }
  });

  it('blocks a sixth voice memo on a Free Circle but allows editing an existing memo', async () => {
    const group = createGroup({ id: 'free-voice' });
    for (let i = 1; i <= 5; i++) {
      expect((await postVoice(group.id, `voice-${i}`)).status).toBe(200);
    }

    const sixth = await postVoice(group.id, 'voice-6');
    expect(sixth.status).toBe(403);
    expect(await sixth.json()).toMatchObject({ code: 'VOICE_MEMO_LIMIT', limit: 5 });

    // Re-saving an existing memo is an edit, not a new memo.
    expect((await postVoice(group.id, 'voice-5')).status).toBe(200);
  });

  it('ignores Live Stage frames on a Free Circle and tells the sender to upgrade', async () => {
    const group = createGroup({ id: 'free-live-stage' });
    const wsBase = tierBase.replace(/^http/, 'ws');
    const capFor = async (userId: string) =>
      ((await (await putMember(group.id, userId, userId)).json()) as { capability_token: string })
        .capability_token;
    const alice = await connectSocket(wsBase, group.id, 'alice', undefined, guestProtocols(await capFor('alice')));
    const bob = await connectSocket(wsBase, group.id, 'bob', undefined, guestProtocols(await capFor('bob')));
    try {
      await waitForPresence(bob, 'bob', ['alice', 'bob']);
      alice.ws.send(
        JSON.stringify({
          type: 'LASER_HIGHLIGHT',
          payload: { anchor: { block_index: 1, exact: 'Blocked' } },
        })
      );

      const error = await waitUntil(
        () => alice.frames.find((f) => f.type === 'ERROR'),
        'ERROR UPGRADE_REQUIRED frame'
      );
      expect(error).toMatchObject({ type: 'ERROR', code: 'UPGRADE_REQUIRED' });

      alice.ws.send(
        JSON.stringify({
          type: 'WEBRTC_SIGNAL',
          payload: { signalType: 'offer', data: { sdp: 'blocked' } },
        })
      );
      await waitUntil(
        () => alice.frames.filter((f) => f.type === 'ERROR').length >= 2,
        'second ERROR UPGRADE_REQUIRED frame'
      );

      await sleep(120);
      expect(bob.frames.some((f) => f.type === 'LASER_HIGHLIGHT')).toBe(false);
      expect(bob.frames.some((f) => f.type === 'WEBRTC_SIGNAL')).toBe(false);
    } finally {
      await closeSocket(alice);
      await closeSocket(bob);
    }
  });

  it('keeps an expired Author Pass readable for existing members while dropping paid features', async () => {
    const past = Date.now() - 60_000;
    const expired = createGroup({
      id: 'expired-author-pass',
      mode: 'author_beta',
      host_user_id: 'author-expired',
      author_epub_key: 'expired.epub',
      plan_tier: 'author_pass',
      plan_expires_at: past,
    });
    const detail = (await (
      await fetch(`${tierBase}/api/groups/${expired.id}`)
    ).json()) as GroupDetailJson;
    expect(detail.entitlements).toMatchObject({
      effectiveTier: 'free',
      maxMembers: 3,
      maxVoiceMemos: 5,
      liveStageAllowed: false,
      editorialAllowed: false,
      isExpired: true,
    });

    expect((await putMember(expired.id, 'author-expired', 'Author')).status).toBe(200);
    expect((await putMember(expired.id, 'beta-one', 'Beta One')).status).toBe(200);
    expect((await putMember(expired.id, 'beta-two', 'Beta Two')).status).toBe(200);

    // Existing members can still update their profile and read notes.
    expect((await putMember(expired.id, 'beta-one', 'Beta One Updated')).status).toBe(200);
    // Auth mode: beta-one acts through the guest capability minted at join.
    const betaCapability = tierServer.repo.issueCapability(expired.id, 'beta-one');
    const annotation = await fetch(`${tierBase}/api/groups/${expired.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-marge-capability': betaCapability },
      body: JSON.stringify({
        id: 'expired-note',
        doc_hash: 'expired-hash',
        anchor: NOTE_ANCHOR,
        author_id: 'beta-one',
        type: 'comment',
        body_text: 'Still readable',
        created_at: Date.now(),
      }),
    });
    expect(annotation.status).toBe(200);
    const notes = (await (
      await fetch(`${tierBase}/api/groups/${expired.id}/annotations`, {
        headers: { 'x-marge-capability': betaCapability },
      })
    ).json()) as { annotations: Array<{ id: string }> };
    expect(notes.annotations.map((n) => n.id)).toContain('expired-note');

    // A new fourth member is still turned away.
    expect((await putMember(expired.id, 'beta-three', 'Beta Three')).status).toBe(403);

    const future = createGroup({
      id: 'active-author-pass',
      mode: 'author_beta',
      host_user_id: 'author-active',
      author_epub_key: 'active.epub',
      plan_tier: 'author_pass',
      plan_expires_at: Date.now() + 60_000,
    });
    const futureDetail = (await (
      await fetch(`${tierBase}/api/groups/${future.id}`)
    ).json()) as GroupDetailJson;
    expect(futureDetail.entitlements).toMatchObject({
      effectiveTier: 'author_pass',
      maxMembers: 50,
      maxVoiceMemos: null,
      liveStageAllowed: true,
      editorialAllowed: true,
      isExpired: false,
    });
  });
});

describe('Sprint 1C Paystack monetization', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const sprintSecret = 'sk_test_sprint1c_hmac_secret_98765';
  let sprintTmpDir: string;
  let devServer: ReturnType<typeof createMargeServer>;
  let devBase: string;
  let secretServer: ReturnType<typeof createMargeServer>;
  let secretBase: string;

  beforeAll(async () => {
    sprintTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-sprint1c-'));
    devServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(sprintTmpDir, 'dev-blobs'),
      port: 0,
    });
    devBase = `http://127.0.0.1:${await devServer.start(0)}`;

    secretServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(sprintTmpDir, 'secret-blobs'),
      port: 0,
      paystackSecretKey: sprintSecret,
    });
    secretBase = `http://127.0.0.1:${await secretServer.start(0)}`;
  });

  afterAll(async () => {
    await devServer.close();
    await secretServer.close();
    rmSync(sprintTmpDir, { recursive: true, force: true });
  });

  function account(
    server: ReturnType<typeof createMargeServer>,
    email: string,
    proExpiresAt: number | null = null
  ): { id: string; token: string } {
    const user = server.repo.upsertUserByEmail({ email, pro_expires_at: proExpiresAt });
    const token = `s1c-token-${crypto.randomUUID()}`;
    server.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function groupFor(server: ReturnType<typeof createMargeServer>, hostUserId: string, id?: string) {
    const groupId = id ?? `s1c-${crypto.randomUUID().slice(0, 8)}`;
    return server.repo.createGroup({
      id: groupId,
      mode: 'byo_epub',
      title: `Sprint 1C ${groupId}`,
      cts_hash: `hash-${groupId}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostUserId,
    });
  }

  function bearer(token: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  }

  function postJson(base: string, pathname: string, body: unknown, token?: string) {
    return fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: token ? bearer(token) : { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function sendWebhook(base: string, secret: string, payload: unknown): Promise<Response> {
    const body = JSON.stringify(payload);
    const signature = crypto.createHmac('sha512', secret).update(body).digest('hex');
    return fetch(`${base}/api/paystack/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signature },
      body,
    });
  }

  it('sells all kobo-priced SKUs and extends the correct entitlement', async () => {
    // Monthly: ₦2,000 → +30 days on the host.
    const monthlyHost = account(devServer, 's1c-monthly@example.com');
    const monthlyGroup = groupFor(devServer, monthlyHost.id);
    const monthlyRes = await postJson(devBase, '/api/paystack/initialize', {
      sku: 'book_club_pro_monthly',
      groupId: monthlyGroup.id,
      email: 's1c-monthly@example.com',
    });
    expect(monthlyRes.status).toBe(200);
    expect(await monthlyRes.json()).toMatchObject({
      devUpgraded: true,
      plan_tier: 'book_club_pro',
      amount_kobo: 200000,
      sku: 'book_club_pro_monthly',
    });
    const afterMonthly = devServer.repo.getUserById(monthlyHost.id)!;
    const monthlyDelta = (afterMonthly.pro_expires_at ?? 0) - Date.now();
    expect(monthlyDelta).toBeGreaterThan(29.9 * DAY_MS);
    expect(monthlyDelta).toBeLessThan(30.1 * DAY_MS);

    // Yearly: ₦20,000 → +365 days.
    const yearlyHost = account(devServer, 's1c-yearly@example.com');
    const yearlyGroup = groupFor(devServer, yearlyHost.id);
    const yearlyRes = await postJson(devBase, '/api/paystack/initialize', {
      sku: 'book_club_pro_yearly',
      groupId: yearlyGroup.id,
      email: 's1c-yearly@example.com',
    });
    expect(yearlyRes.status).toBe(200);
    expect(await yearlyRes.json()).toMatchObject({ amount_kobo: 2000000, devUpgraded: true });
    const afterYearly = devServer.repo.getUserById(yearlyHost.id)!;
    const yearlyDelta = (afterYearly.pro_expires_at ?? 0) - Date.now();
    expect(yearlyDelta).toBeGreaterThan(364.9 * DAY_MS);
    expect(yearlyDelta).toBeLessThan(365.1 * DAY_MS);

    // Author Pass: ₦15,000 → author_pass for +90 days.
    const author = account(devServer, 's1c-author@example.com');
    const authorGroup = groupFor(devServer, author.id);
    const authorRes = await postJson(devBase, '/api/paystack/initialize', {
      sku: 'author_pass',
      groupId: authorGroup.id,
      email: 's1c-author@example.com',
    });
    expect(authorRes.status).toBe(200);
    expect(await authorRes.json()).toMatchObject({
      amount_kobo: 1500000,
      plan_tier: 'author_pass',
      devUpgraded: true,
    });
    const afterAuthor = devServer.repo.getGroup(authorGroup.id)!;
    expect(afterAuthor.plan_tier).toBe('author_pass');
    const authorDelta = (afterAuthor.plan_expires_at ?? 0) - Date.now();
    expect(authorDelta).toBeGreaterThan(89.9 * DAY_MS);
    expect(authorDelta).toBeLessThan(90.1 * DAY_MS);
  });

  it('extends another Circle host when a member sponsors the club', async () => {
    const host = account(devServer, 's1c-sponsor-host@example.com');
    const group = groupFor(devServer, host.id);
    const sponsor = account(devServer, 's1c-sponsor-member@example.com');

    const res = await postJson(
      devBase,
      '/api/paystack/initialize',
      {
        sku: 'book_club_pro_monthly',
        sponsorGroupId: group.id,
        email: 's1c-sponsor-member@example.com',
      },
      sponsor.token
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ devUpgraded: true, sku: 'book_club_pro_monthly' });

    const hostAfter = devServer.repo.getUserById(host.id)!;
    const delta = (hostAfter.pro_expires_at ?? 0) - Date.now();
    expect(delta).toBeGreaterThan(29.9 * DAY_MS);
    expect(delta).toBeLessThan(30.1 * DAY_MS);

    const summaryRes = await fetch(`${devBase}/api/billing/summary`, {
      headers: bearer(host.token),
    });
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      tier: string;
      pro_expires_at: number | null;
      hosted_circle_count: number;
      receipts: Array<{ sku: string; amount_kobo: number }>;
    };
    expect(summary.tier).toBe('book_club_pro');
    expect(summary.pro_expires_at).toBe(hostAfter.pro_expires_at);
    expect(summary.hosted_circle_count).toBe(1);
    expect(summary.receipts.some((r) => r.sku === 'book_club_pro_monthly')).toBe(true);
  });

  it('never double-extends when verify and webhook fire for the same reference', async () => {
    const host = account(secretServer, 's1c-idempotent@example.com');
    const group = groupFor(secretServer, host.id);
    const reference = 'ps_s1c_idempotent_1';
    const event = {
      event: 'charge.success',
      data: {
        reference,
        amount: 200000,
        metadata: { sku: 'book_club_pro_monthly', groupId: group.id },
      },
    };

    expect((await sendWebhook(secretBase, sprintSecret, event)).status).toBe(200);
    const afterFirst = secretServer.repo.getUserById(host.id)!;
    const firstExpiry = afterFirst.pro_expires_at!;
    expect(firstExpiry - Date.now()).toBeGreaterThan(29.9 * DAY_MS);

    // The same delivery again must be a no-op.
    expect((await sendWebhook(secretBase, sprintSecret, event)).status).toBe(200);
    expect(secretServer.repo.getUserById(host.id)!.pro_expires_at).toBe(firstExpiry);

    // Verify afterwards must also be a no-op, even though Paystack reports success.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api.paystack.co/transaction/verify/')) {
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              status: 'success',
              reference,
              amount: 200000,
              metadata: { sku: 'book_club_pro_monthly', groupId: group.id },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const verifyRes = await fetch(
        `${secretBase}/api/paystack/verify/${encodeURIComponent(reference)}`
      );
      expect(verifyRes.status).toBe(200);
      expect(await verifyRes.json()).toMatchObject({
        verified: true,
        already_processed: true,
        groupId: group.id,
      });
      expect(secretServer.repo.getUserById(host.id)!.pro_expires_at).toBe(firstExpiry);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('redeems promo codes and rejects them after max_uses is reached', async () => {
    const user = account(devServer, 's1c-promo@example.com');
    devServer.repo.createPromoCode({
      code: 'LAUNCHSEED',
      sku: 'book_club_pro_monthly',
      duration_days: 30,
      max_uses: 1,
    });

    const first = await postJson(
      devBase,
      '/api/billing/promo/redeem',
      { code: 'launchseed' },
      user.token
    );
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as {
      ok: boolean;
      duration_days: number;
      uses: number;
      pro_expires_at: number;
    };
    expect(firstJson).toMatchObject({ ok: true, duration_days: 30, uses: 1 });
    expect(firstJson.pro_expires_at - Date.now()).toBeGreaterThan(29.9 * DAY_MS);

    const second = await postJson(
      devBase,
      '/api/billing/promo/redeem',
      { code: 'LAUNCHSEED' },
      user.token
    );
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'PROMO_EXHAUSTED' });
    // The rejected redemption did not extend the plan again.
    expect(devServer.repo.getUserById(user.id)!.pro_expires_at).toBe(firstJson.pro_expires_at);

    const unknown = await postJson(
      devBase,
      '/api/billing/promo/redeem',
      { code: 'NOPE' },
      user.token
    );
    expect(unknown.status).toBe(404);
  });

  it('rejects an unauthenticated promo redemption even when an email is supplied', async () => {
    const res = await postJson(devBase, '/api/billing/promo/redeem', {
      code: 'LAUNCHSEED',
      email: 's1c-promo@example.com',
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('refuses the dev auto-upgrade fallback in production without a Paystack key', async () => {
    const prodDir = mkdtempSync(path.join(os.tmpdir(), 'marge-prod-guard-'));
    const prodServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: prodDir,
      port: 0,
    });
    const prodBase = `http://127.0.0.1:${await prodServer.start(0)}`;
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await postJson(prodBase, '/api/paystack/initialize', {
        sku: 'book_club_pro_monthly',
        email: 'prod@example.com',
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'BILLING_UNAVAILABLE' });
    } finally {
      process.env.NODE_ENV = previous;
      await prodServer.close();
      rmSync(prodDir, { recursive: true, force: true });
    }
  });

  it('unlocks a paid edition before the .marge blob can be downloaded', async () => {
    const buyer = account(devServer, 's1c-edition-buyer@example.com');
    const other = account(devServer, 's1c-edition-other@example.com');
    const blob = new Uint8Array([0x4d, 0x41, 0x52, 0x47, 0x45, 1, 2, 3, 4]);

    const blobRes = await fetch(`${devBase}/api/blobs/paid_edition.marge`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
    });
    expect(blobRes.status).toBe(200);

    const publishRes = await postJson(devBase, '/api/editions', {
      id: 'paid-edition-1',
      cts_hash: 'paid-edition-hash',
      title: 'The Paid Odyssey',
      shingle_signature: [10, 20, 30],
      creator_name: 'Creator Ada',
      edition_title: 'Premium Seminar Track',
      track_kind: 'study_guide',
      blob_key: 'paid_edition.marge',
      annotation_count: 12,
      price_kobo: 250000,
    });
    expect(publishRes.status).toBe(201);

    const listBefore = (await (
      await fetch(`${devBase}/api/editions`, { headers: bearer(buyer.token) })
    ).json()) as { editions: Array<{ id: string; price_kobo: number; owned: boolean }> };
    const before = listBefore.editions.find((e) => e.id === 'paid-edition-1')!;
    expect(before.price_kobo).toBe(250000);
    expect(before.owned).toBe(false);

    // Anonymous and non-owners cannot download.
    expect((await fetch(`${devBase}/api/editions/paid-edition-1/download`)).status).toBe(401);
    const locked = await fetch(`${devBase}/api/editions/paid-edition-1/download`, {
      headers: bearer(other.token),
    });
    expect(locked.status).toBe(403);
    expect(await locked.json()).toMatchObject({ code: 'EDITION_LOCKED' });

    // The raw blob key is gated too, so the listing cannot be used as a bypass.
    expect((await fetch(`${devBase}/api/blobs/paid_edition.marge`)).status).toBe(401);
    expect(
      (
        await fetch(`${devBase}/api/blobs/paid_edition.marge`, {
          headers: bearer(other.token),
        })
      ).status
    ).toBe(403);

    // Buying the edition in dev mode grants a personal entitlement.
    const purchase = await postJson(
      devBase,
      '/api/paystack/initialize',
      {
        sku: 'edition_purchase',
        editionId: 'paid-edition-1',
        email: 's1c-edition-buyer@example.com',
      },
      buyer.token
    );
    expect(purchase.status).toBe(200);
    expect(await purchase.json()).toMatchObject({
      devUpgraded: true,
      sku: 'edition_purchase',
      amount_kobo: 250000,
    });
    expect(devServer.repo.getEditionEntitlement(buyer.id, 'paid-edition-1')).not.toBeNull();

    const listAfter = (await (
      await fetch(`${devBase}/api/editions`, { headers: bearer(buyer.token) })
    ).json()) as { editions: Array<{ id: string; owned: boolean }> };
    expect(listAfter.editions.find((e) => e.id === 'paid-edition-1')?.owned).toBe(true);

    const download = await fetch(`${devBase}/api/editions/paid-edition-1/download`, {
      headers: bearer(buyer.token),
    });
    expect(download.status).toBe(200);
    expect(Array.from(new Uint8Array(await download.arrayBuffer()))).toEqual(Array.from(blob));

    const rawBlob = await fetch(`${devBase}/api/blobs/paid_edition.marge`, {
      headers: bearer(buyer.token),
    });
    expect(rawBlob.status).toBe(200);

    // Another signed-in reader still needs their own purchase.
    const otherDownload = await fetch(`${devBase}/api/editions/paid-edition-1/download`, {
      headers: bearer(other.token),
    });
    expect(otherDownload.status).toBe(403);
  });
});

describe('Sprint 1D spoiler-safe web push & notifications', () => {
  let pushTmpDir: string;
  let pushBase: string;
  let pushServer: ReturnType<typeof createMargeServer>;
  const delivered: Array<{ endpoint: string; payload: PushPayload }> = [];
  const endpointStatus = new Map<string, number>();
  const vapidPublic = 'BTestVapidPublicKeySprint1D';

  beforeAll(async () => {
    pushTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-push-test-'));
    pushServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(pushTmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
      vapidPublicKey: vapidPublic,
      pushDispatcher: (subscription, payload) => {
        delivered.push({ endpoint: subscription.endpoint, payload });
        const status = endpointStatus.get(subscription.endpoint) ?? 201;
        if (status === 404 || status === 410) {
          return { ok: false, statusCode: status, shouldPrune: true };
        }
        return { ok: true, statusCode: status };
      },
    });
    pushBase = `http://127.0.0.1:${await pushServer.start(0)}`;
  });

  afterAll(async () => {
    await pushServer.close();
    rmSync(pushTmpDir, { recursive: true, force: true });
  });

  function account(email: string): { id: string; token: string } {
    const user = pushServer.repo.upsertUserByEmail({ email });
    const token = `push-token-${crypto.randomUUID()}`;
    pushServer.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function bearer(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
  }

  function postJson(
    pathname: string,
    body: unknown,
    token?: string
  ): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${pushBase}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  function putJson(
    pathname: string,
    body: unknown,
    token?: string
  ): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${pushBase}${pathname}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });
  }

  function createGroup(hostUserId: string, title: string) {
    const id = `s1d-${crypto.randomUUID().slice(0, 8)}`;
    return pushServer.repo.createGroup({
      id,
      mode: 'byo_epub',
      title,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostUserId,
    });
  }

  function joinCircle(
    groupId: string,
    userId: string,
    displayName: string
  ): Promise<Response> {
    return putJson(`/api/groups/${groupId}/members/me`, {
      user_id: userId,
      display_name: displayName,
    });
  }

  function setProgress(
    groupId: string,
    userId: string,
    highWaterBlock: number,
    totalBlocks = 100
  ): Promise<Response> {
    return postJson(`/api/groups/${groupId}/progress`, {
      user_id: userId,
      high_water_block: highWaterBlock,
      total_blocks: totalBlocks,
    });
  }

  function subscribe(
    token: string,
    endpoint: string,
    p256dh = 'test-p256dh',
    auth = 'test-auth'
  ): Promise<Response> {
    return postJson(
      '/api/push/subscribe',
      { endpoint, keys: { p256dh, auth } },
      token
    );
  }

  type NotificationJson = {
    id: string;
    kind: string;
    title: string;
    body: string;
    url: string;
    group_id: string | null;
    read_at: number | null;
    created_at: number;
  };

  async function notificationList(
    token: string
  ): Promise<{ notifications: NotificationJson[]; unread_count: number }> {
    const res = await fetch(`${pushBase}/api/notifications`, {
      headers: bearer(token),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      notifications: NotificationJson[];
      unread_count: number;
    };
  }

  it('exposes the VAPID key and saves, lists and removes push subscriptions', async () => {
    const keyRes = await fetch(`${pushBase}/api/push/vapid-key`);
    expect(keyRes.status).toBe(200);
    expect(await keyRes.json()).toEqual({ publicKey: vapidPublic });

    expect(
      (
        await postJson('/api/push/subscribe', {
          endpoint: 'https://push.example.com/anonymous',
          keys: { p256dh: 'p', auth: 'a' },
        })
      ).status
    ).toBe(401);

    const reader = account('s1d-subscriber@example.com');
    const other = account('s1d-subscriber-other@example.com');
    const endpoint = 'https://push.example.com/device-alpha';

    const saved = await subscribe(reader.token, endpoint, 'p256dh-alpha', 'auth-alpha');
    expect(saved.status).toBe(201);
    const subscriptions = pushServer.repo.listPushSubscriptions(reader.id);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({
      endpoint,
      user_id: reader.id,
      p256dh: 'p256dh-alpha',
      auth: 'auth-alpha',
    });

    const defaults = await fetch(`${pushBase}/api/notifications/prefs`, {
      headers: bearer(reader.token),
    });
    expect(await defaults.json()).toMatchObject({
      replies: true,
      circle_activity: true,
      live_stage: true,
      host_alerts: true,
    });
    const updated = await putJson(
      '/api/notifications/prefs',
      { circle_activity: false },
      reader.token
    );
    expect(await updated.json()).toMatchObject({
      replies: true,
      circle_activity: false,
      live_stage: true,
      host_alerts: true,
    });

    // Another account cannot delete this reader's subscription.
    const foreign = await fetch(`${pushBase}/api/push/subscribe`, {
      method: 'DELETE',
      headers: { ...bearer(other.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    });
    expect(await foreign.json()).toMatchObject({ ok: true, removed: false });
    expect(pushServer.repo.listPushSubscriptions(reader.id)).toHaveLength(1);

    const removed = await fetch(`${pushBase}/api/push/subscribe`, {
      method: 'DELETE',
      headers: { ...bearer(reader.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    });
    expect(await removed.json()).toMatchObject({ ok: true, removed: true });
    expect(pushServer.repo.listPushSubscriptions(reader.id)).toHaveLength(0);
  });

  it('tells friends once about notes written before their writer joined', async () => {
    const host = account('earlier-host@example.com');
    const ada = account('earlier-ada@example.com');
    const group = createGroup(host.id, 'The Marked Copy');
    await joinCircle(group.id, host.id, 'Host Hana');
    await joinCircle(group.id, ada.id, 'Ada');
    const send = (id: string, created_at: number, body_text: string) =>
      postJson(`/api/groups/${group.id}/annotations`, {
        id,
        doc_hash: group.cts_hash,
        author_id: ada.id,
        type: 'comment',
        body_text,
        created_at,
        anchor: {
          source_cts_hash: group.cts_hash,
          block_index: 0,
          start_offset: 0,
          end_offset: 1,
          relative_progress: 0,
          exact: 'x',
          prefix: '',
          suffix: '',
        },
      }, ada.token);
    for (let i = 0; i < 5; i++) {
      const sent = await send(`earlier-${i}`, Date.now() - 86_400_000 * (i + 1), 'Ask @Host Hana');
      expect(sent.status).toBe(200);
    }
    const titles = async () =>
      (await notificationList(host.token)).notifications.map((n: { title: string }) => n.title);
    expect(await titles()).toEqual(['Ada left you their earlier notes in The Marked Copy']);
    // A friend who joins in between is told as well, and the host is not told again.
    const tobi = account('earlier-tobi@example.com');
    await joinCircle(group.id, tobi.id, 'Tobi');
    await send('earlier-9', Date.now() - 86_400_000, 'One more');
    expect((await notificationList(tobi.token)).notifications).toHaveLength(1);
    expect(await titles()).toHaveLength(1);
    // Whatever Ada writes from now on is news of its own.
    await send('now', Date.now() + 1000, 'Hello');
    expect(await titles()).toHaveLength(2);
  });

  it('creates a host notification and dispatches push when Reader #4 is blocked', async () => {
    const host = account('s1d-seat-host@example.com');
    const group = createGroup(host.id, 'The Sealed Circle');
    expect((await joinCircle(group.id, host.id, 'Host Hana')).status).toBe(200);
    expect((await joinCircle(group.id, 'seat-one', 'Ada')).status).toBe(200);
    const news = (res: Response) => res.headers.get('x-marge-circle-news');
    expect(news(await joinCircle(group.id, 'seat-two', 'Bola'))).toBe('1');
    // An app says who it is on every sync. Were that news, friends' apps would never rest.
    expect(news(await joinCircle(group.id, 'seat-two', 'Bola'))).toBeNull();
    expect((await subscribe(host.token, 'https://push.example.com/host-seat')).status).toBe(
      201
    );
    delivered.length = 0;

    const fourth = await joinCircle(group.id, 'seat-four', 'Reader Four');
    expect(fourth.status).toBe(403);
    expect(await fourth.json()).toMatchObject({ code: 'CIRCLE_FULL', max_members: 3 });
    expect(news(fourth)).toBe('1');

    const inbox = await notificationList(host.token);
    expect(inbox.unread_count).toBe(1);
    expect(inbox.notifications).toHaveLength(1);
    expect(inbox.notifications[0]).toMatchObject({
      kind: 'join_blocked',
      group_id: group.id,
      title: 'Reader Four tried to join The Sealed Circle',
      body: 'Unlock up to 50 seats for ₦2,000/mo.',
      read_at: null,
    });
    expect(inbox.notifications[0].url).toContain('upgrade=circle');
    expect(inbox.notifications[0].url).toContain(`group=${group.id}`);

    const push = await waitUntil(
      () =>
        delivered.find((item) => item.endpoint === 'https://push.example.com/host-seat'),
      'host JOIN_BLOCKED push'
    );
    expect(push.payload).toMatchObject({
      kind: 'join_blocked',
      title: 'Reader Four tried to join The Sealed Circle',
    });
  });

  it('never leaks a note ahead of a member watermark into their inbox or push', async () => {
    const host = account('s1d-spoiler-host@example.com');
    const group = createGroup(host.id, 'The Quiet Tide');
    const author = account('s1d-spoiler-author@example.com');
    const safe = account('s1d-spoiler-safe@example.com');
    const behind = account('s1d-spoiler-behind@example.com');

    expect((await joinCircle(group.id, author.id, 'Ada Author')).status).toBe(200);
    expect((await joinCircle(group.id, safe.id, 'Safe Reader')).status).toBe(200);
    expect((await joinCircle(group.id, behind.id, 'Behind Reader')).status).toBe(200);
    expect(
      (await subscribe(safe.token, 'https://push.example.com/safe-reader')).status
    ).toBe(201);
    expect(
      (await subscribe(behind.token, 'https://push.example.com/behind-reader')).status
    ).toBe(201);
    delivered.length = 0;

    expect((await setProgress(group.id, safe.id, 90)).status).toBe(200);
    expect((await setProgress(group.id, behind.id, 20)).status).toBe(200);

    const secret = 'THE-SPOILER-SECRET-IS-THE-BUTLER';
    const posted = await postJson(`/api/groups/${group.id}/annotations`, {
      id: `ann-${crypto.randomUUID().slice(0, 8)}`,
      doc_hash: group.cts_hash,
      author_id: author.id,
      author_name: 'Ada',
      type: 'comment',
      anchor: {
        source_cts_hash: group.cts_hash,
        block_index: 80,
        start_offset: 0,
        end_offset: 8,
        relative_progress: 0.8,
        exact: 'The butler',
        prefix: '',
        suffix: '',
      },
      body_text: secret,
      created_at: Date.now(),
    }, author.token);
    expect(posted.status).toBe(200);

    const safeInbox = await notificationList(safe.token);
    const behindInbox = await notificationList(behind.token);
    expect(safeInbox.notifications).toHaveLength(1);
    expect(behindInbox.notifications).toHaveLength(1);

    const safeNote = safeInbox.notifications[0];
    expect(safeNote.kind).toBe('annotation');
    expect(safeNote.title).toBe('Ada left a note in The Quiet Tide');
    expect(safeNote.url).toContain('#notes/');
    expect(safeNote.title).not.toContain(secret);
    expect(safeNote.body).not.toContain(secret);

    const behindNote = behindInbox.notifications[0];
    expect(behindNote.kind).toBe('annotation');
    expect(behindNote.title).toBe('New notes waiting ahead in The Quiet Tide');
    expect(behindNote.body).toBe('Tap to catch up without spoilers.');
    expect(behindNote.url).toBe('/');
    expect(behindNote.title).not.toContain('80');
    expect(behindNote.body).not.toContain('80');
    expect(JSON.stringify(behindNote)).not.toContain(secret);

    const behindPush = await waitUntil(
      () =>
        delivered.find(
          (item) => item.endpoint === 'https://push.example.com/behind-reader'
        ),
      'spoiler-safe push'
    );
    expect(behindPush.payload.title).toBe('New notes waiting ahead in The Quiet Tide');
    expect(JSON.stringify(behindPush.payload)).not.toContain(secret);

    const safePush = await waitUntil(
      () =>
        delivered.find((item) => item.endpoint === 'https://push.example.com/safe-reader'),
      'safe push'
    );
    expect(safePush.payload.title).toBe('Ada left a note in The Quiet Tide');
    expect(JSON.stringify(safePush.payload)).not.toContain(secret);
  });

  it('notifies a parent note author about replies without leaking the reply text', async () => {
    const host = account('s1d-reply-host@example.com');
    const group = createGroup(host.id, 'Thread Book');
    const parentAuthor = account('s1d-reply-parent@example.com');
    const replier = account('s1d-reply-writer@example.com');
    expect((await joinCircle(group.id, parentAuthor.id, 'Parent Pat')).status).toBe(200);
    expect((await joinCircle(group.id, replier.id, 'Reply Rae')).status).toBe(200);

    const parentId = `parent-${crypto.randomUUID().slice(0, 8)}`;
    expect(
      (
        await postJson(`/api/groups/${group.id}/annotations`, {
          id: parentId,
          doc_hash: group.cts_hash,
          author_id: parentAuthor.id,
          type: 'comment',
          anchor: {
            source_cts_hash: group.cts_hash,
            block_index: 5,
            start_offset: 0,
            end_offset: 4,
            relative_progress: 0.05,
            exact: 'note',
            prefix: '',
            suffix: '',
          },
          body_text: 'What did you think of this line?',
          created_at: Date.now(),
        }, parentAuthor.token)
      ).status
    ).toBe(200);

    const replySecret = 'REPLY-ONLY-SECRET-TEXT';
    expect(
      (
        await postJson(`/api/groups/${group.id}/annotations`, {
          id: `reply-${crypto.randomUUID().slice(0, 8)}`,
          doc_hash: group.cts_hash,
          author_id: replier.id,
          author_name: 'Rae',
          parent_id: parentId,
          type: 'comment',
          anchor: {
            source_cts_hash: group.cts_hash,
            block_index: 5,
            start_offset: 0,
            end_offset: 4,
            relative_progress: 0.05,
            exact: 'note',
            prefix: '',
            suffix: '',
          },
          body_text: replySecret,
          created_at: Date.now(),
        }, replier.token)
      ).status
    ).toBe(200);

    const parentInbox = await notificationList(parentAuthor.token);
    expect(parentInbox.notifications).toHaveLength(1);
    expect(parentInbox.notifications[0]).toMatchObject({
      kind: 'reply',
      title: 'Rae replied to your note in Thread Book',
    });
    expect(JSON.stringify(parentInbox.notifications[0])).not.toContain(replySecret);
  });

  it('prunes a subscription when the push service answers 410 Gone', async () => {
    const host = account('s1d-stale-host@example.com');
    const group = createGroup(host.id, 'Gone Circle');
    expect((await joinCircle(group.id, host.id, 'Host')).status).toBe(200);
    expect((await joinCircle(group.id, 'gone-one', 'One')).status).toBe(200);
    expect((await joinCircle(group.id, 'gone-two', 'Two')).status).toBe(200);

    const endpoint = 'https://push.example.com/stale-device';
    expect((await subscribe(host.token, endpoint)).status).toBe(201);
    endpointStatus.set(endpoint, 410);
    delivered.length = 0;

    try {
      expect((await joinCircle(group.id, 'gone-four', 'Four')).status).toBe(403);
      await waitUntil(
        () => pushServer.repo.listPushSubscriptions(host.id).length === 0,
        'stale subscription pruning'
      );
      expect(delivered.some((item) => item.endpoint === endpoint)).toBe(true);
      // The inbox row survives even when the browser endpoint is gone.
      const inbox = await notificationList(host.token);
      expect(inbox.notifications.some((item) => item.kind === 'join_blocked')).toBe(true);
    } finally {
      endpointStatus.delete(endpoint);
    }
  });

  it('marks a single notification or the whole inbox read', async () => {
    const host = account('s1d-read-host@example.com');
    const group = createGroup(host.id, 'Read Circle');
    expect((await joinCircle(group.id, host.id, 'Host')).status).toBe(200);
    expect((await joinCircle(group.id, 'read-one', 'One')).status).toBe(200);
    expect((await joinCircle(group.id, 'read-two', 'Two')).status).toBe(200);
    expect((await joinCircle(group.id, 'read-four', 'Four')).status).toBe(403);
    expect((await joinCircle(group.id, 'read-five', 'Five')).status).toBe(403);

    const before = await notificationList(host.token);
    expect(before.notifications.length).toBeGreaterThanOrEqual(2);
    expect(before.unread_count).toBe(before.notifications.length);

    const specific = await postJson(
      '/api/notifications/read',
      { id: before.notifications[0].id },
      host.token
    );
    expect(specific.status).toBe(200);
    expect(await specific.json()).toMatchObject({
      ok: true,
      marked: 1,
      unread_count: before.notifications.length - 1,
    });

    const all = await postJson('/api/notifications/read', { all: true }, host.token);
    expect(all.status).toBe(200);
    expect(await all.json()).toMatchObject({ ok: true, unread_count: 0 });

    const after = await notificationList(host.token);
    expect(after.unread_count).toBe(0);
    expect(after.notifications.every((item) => item.read_at != null)).toBe(true);
  });
});

describe('Sprint 3A complete Circle management', () => {
  let opsTmpDir: string;
  let opsBase: string;
  let opsServer: ReturnType<typeof createMargeServer>;

  beforeAll(async () => {
    opsTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-sprint3a-'));
    opsServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(opsTmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
      rateLimitPerMinute: 0,
    });
    opsBase = `http://127.0.0.1:${await opsServer.start(0)}`;
  });

  afterAll(async () => {
    await opsServer.close();
    rmSync(opsTmpDir, { recursive: true, force: true });
  });

  function account(email: string): { id: string; token: string } {
    const user = opsServer.repo.upsertUserByEmail({ email });
    const token = `s3a-token-${crypto.randomUUID()}`;
    opsServer.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function bearer(token: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  }

  function createCircle(
    token: string,
    id: string
  ): Promise<Response> {
    return fetch(`${opsBase}/api/groups`, {
      method: 'POST',
      headers: bearer(token),
      body: JSON.stringify({
        id,
        mode: 'byo_epub',
        title: `Circle ${id}`,
        cts_hash: `hash-${id}`,
        shingle_signature: [1, 2, 3],
        host_user_id: 'ignored-when-signed-in',
      }),
    });
  }

  function joinCircle(
    groupId: string,
    userId: string,
    token?: string,
    extra: Record<string, unknown> = {}
  ): Promise<Response> {
    return fetch(`${opsBase}/api/groups/${groupId}/members/me`, {
      method: 'PUT',
      headers: token ? bearer(token) : { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: userId,
        display_name: `Reader ${userId.slice(0, 8)}`,
        ...extra,
      }),
    });
  }

  async function listMemberIds(groupId: string): Promise<string[]> {
    const res = await fetch(`${opsBase}/api/groups/${groupId}/members`);
    const members = (await res.json()) as Array<{ user_id: string }>;
    return members.map((member) => member.user_id);
  }

  it('generates a 10-character URL-safe invite token for every new Circle', async () => {
    const host = account('s3a-token-host@example.com');
    const res = await createCircle(host.token, 's3a-token-circle');
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      invite_token: string | null;
      archived_at: number | null;
    };
    expect(created.invite_token).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(created.archived_at).toBeNull();

    const detail = (await (
      await fetch(`${opsBase}/api/groups/s3a-token-circle`, { headers: bearer(host.token) })
    ).json()) as { invite_token: string; archived_at: number | null };
    expect(detail.invite_token).toBe(created.invite_token);
    expect(detail.archived_at).toBeNull();
  });

  it('lets the host kick and ban a member who then cannot rejoin', async () => {
    const host = account('s3a-kick-host@example.com');
    const member = account('s3a-kick-member@example.com');
    expect((await createCircle(host.token, 's3a-kick')).status).toBe(201);
    expect((await joinCircle('s3a-kick', member.id, member.token)).status).toBe(200);
    expect(await listMemberIds('s3a-kick')).toContain(member.id);

    const kick = await fetch(
      `${opsBase}/api/groups/s3a-kick/members/${encodeURIComponent(member.id)}?ban=1`,
      { method: 'DELETE', headers: bearer(host.token) }
    );
    expect(kick.status).toBe(200);
    expect(await kick.json()).toMatchObject({ ok: true, banned: true });
    expect(await listMemberIds('s3a-kick')).not.toContain(member.id);
    expect(opsServer.repo.isBannedFromGroup('s3a-kick', member.id)).toBe(true);

    const rejoin = await joinCircle('s3a-kick', member.id, member.token);
    expect(rejoin.status).toBe(403);
    expect(await rejoin.json()).toMatchObject({ code: 'BANNED_FROM_CIRCLE' });

    const bannedSocket = await connectSocket(
      opsBase.replace(/^http/, 'ws'),
      's3a-kick',
      member.id,
      { Authorization: `Bearer ${member.token}` }
    );
    try {
      const frame = await waitUntil(
        () =>
          bannedSocket.frames.find(
            (f) => f.type === 'ERROR' && (f as { code?: string }).code === 'BANNED_FROM_CIRCLE'
          ),
        'BANNED_FROM_CIRCLE WebSocket frame'
      );
      expect(frame.type).toBe('ERROR');
    } finally {
      await closeSocket(bannedSocket);
    }
  });

  it('lets a member leave without a ban while the host cannot leave', async () => {
    const host = account('s3a-leave-host@example.com');
    const member = account('s3a-leave-member@example.com');
    expect((await createCircle(host.token, 's3a-leave')).status).toBe(201);
    expect((await joinCircle('s3a-leave', member.id, member.token)).status).toBe(200);

    const leave = await fetch(
      `${opsBase}/api/groups/s3a-leave/members/${encodeURIComponent(member.id)}`,
      { method: 'DELETE', headers: bearer(member.token) }
    );
    expect(leave.status).toBe(200);
    expect(await leave.json()).toMatchObject({ ok: true, banned: false });
    expect(await listMemberIds('s3a-leave')).not.toContain(member.id);
    expect(opsServer.repo.isBannedFromGroup('s3a-leave', member.id)).toBe(false);

    const hostLeave = await fetch(
      `${opsBase}/api/groups/s3a-leave/members/${encodeURIComponent(host.id)}`,
      { method: 'DELETE', headers: bearer(host.token) }
    );
    expect(hostLeave.status).toBe(403);
    expect(await hostLeave.json()).toMatchObject({ code: 'HOST_CANNOT_LEAVE' });
  });

  it('rotates the invite link so the old token fails and the new one succeeds', async () => {
    const host = account('s3a-rotate-host@example.com');
    const first = await createCircle(host.token, 's3a-rotate');
    const created = (await first.json()) as { invite_token: string };
    const oldToken = created.invite_token;

    const rotate = await fetch(`${opsBase}/api/groups/s3a-rotate/invite/rotate`, {
      method: 'POST',
      headers: bearer(host.token),
    });
    expect(rotate.status).toBe(200);
    const rotated = (await rotate.json()) as { invite_token: string };
    expect(rotated.invite_token).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(rotated.invite_token).not.toBe(oldToken);

    const withOld = await joinCircle('s3a-rotate', 'rotate-old-reader', undefined, {
      invite_token: oldToken,
    });
    expect(withOld.status).toBe(403);
    expect(await withOld.json()).toMatchObject({ code: 'INVALID_INVITE_TOKEN' });

    const withoutToken = await joinCircle('s3a-rotate', 'rotate-no-token-reader');
    expect(withoutToken.status).toBe(403);
    expect(await withoutToken.json()).toMatchObject({ code: 'INVITE_TOKEN_REQUIRED' });

    const withNew = await joinCircle('s3a-rotate', 'rotate-new-reader', undefined, {
      invite_token: rotated.invite_token,
    });
    expect(withNew.status).toBe(200);
  });

  it('archives a Circle, frees the Free-plan slot and rejects new joins with 410', async () => {
    const host = account('s3a-archive-host@example.com');
    expect((await createCircle(host.token, 's3a-archive-first')).status).toBe(201);

    const blocked = await createCircle(host.token, 's3a-archive-second');
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: 'FREE_CIRCLE_LIMIT' });

    const archive = await fetch(`${opsBase}/api/groups/s3a-archive-first`, {
      method: 'DELETE',
      headers: bearer(host.token),
    });
    expect(archive.status).toBe(200);
    const archived = (await archive.json()) as { ok: boolean; archived_at: number };
    expect(archived.ok).toBe(true);
    expect(typeof archived.archived_at).toBe('number');

    // The archived Circle no longer counts against the Free one-Circle limit.
    expect((await createCircle(host.token, 's3a-archive-second')).status).toBe(201);

    const late = await joinCircle('s3a-archive-first', 'archive-late-reader');
    expect(late.status).toBe(410);
    expect(await late.json()).toMatchObject({ code: 'CIRCLE_ARCHIVED' });

    const detail = (await (
      await fetch(`${opsBase}/api/groups/s3a-archive-first`)
    ).json()) as { archived_at: number };
    expect(detail.archived_at).toBe(archived.archived_at);

    // A member's socket that reconnects to an archived Circle receives one CIRCLE_ARCHIVED frame.
    const lateSocket = await connectSocket(
      opsBase.replace(/^http/, 'ws'),
      's3a-archive-first',
      host.id,
      { Authorization: `Bearer ${host.token}` }
    );
    try {
      const frame = await waitUntil(
        () =>
          lateSocket.frames.find(
            (f) => f.type === 'ERROR' && (f as { code?: string }).code === 'CIRCLE_ARCHIVED'
          ),
        'CIRCLE_ARCHIVED WebSocket frame'
      );
      expect(frame.type).toBe('ERROR');
    } finally {
      await closeSocket(lateSocket);
    }
  });

  it('refuses kick, rotate and archive for anyone who is not the host', async () => {
    const host = account('s3a-guard-host@example.com');
    const member = account('s3a-guard-member@example.com');
    const target = account('s3a-guard-target@example.com');
    expect((await createCircle(host.token, 's3a-guard')).status).toBe(201);
    expect((await joinCircle('s3a-guard', member.id, member.token)).status).toBe(200);
    expect((await joinCircle('s3a-guard', target.id, target.token)).status).toBe(200);

    const kick = await fetch(
      `${opsBase}/api/groups/s3a-guard/members/${encodeURIComponent(target.id)}`,
      { method: 'DELETE', headers: bearer(member.token) }
    );
    expect(kick.status).toBe(403);
    expect(await kick.json()).toMatchObject({ code: 'HOST_ONLY' });

    const rotate = await fetch(`${opsBase}/api/groups/s3a-guard/invite/rotate`, {
      method: 'POST',
      headers: bearer(member.token),
    });
    expect(rotate.status).toBe(403);

    const archive = await fetch(`${opsBase}/api/groups/s3a-guard`, {
      method: 'DELETE',
      headers: bearer(member.token),
    });
    expect(archive.status).toBe(403);

    const anonymousRotate = await fetch(`${opsBase}/api/groups/s3a-guard/invite/rotate`, {
      method: 'POST',
    });
    expect(anonymousRotate.status).toBe(403);

    // The host's own tools still work.
    expect(
      (
        await fetch(`${opsBase}/api/groups/s3a-guard/invite/rotate`, {
          method: 'POST',
          headers: bearer(host.token),
        })
      ).status
    ).toBe(200);
  });
});

describe('Sprint 3B reading milestones & club chapter polls', () => {
  let msTmpDir: string;
  let msBase: string;
  let msServer: ReturnType<typeof createMargeServer>;

  beforeAll(async () => {
    msTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-sprint3b-'));
    msServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(msTmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
      rateLimitPerMinute: 0,
    });
    msBase = `http://127.0.0.1:${await msServer.start(0)}`;
  });

  afterAll(async () => {
    await msServer.close();
    rmSync(msTmpDir, { recursive: true, force: true });
  });

  function account(email: string): { id: string; token: string } {
    const user = msServer.repo.upsertUserByEmail({ email });
    const token = `s3b-token-${crypto.randomUUID()}`;
    msServer.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function bearer(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
  }

  function groupFor(hostUserId: string, title = 'Yejide & Akin') {
    const id = `s3b-${crypto.randomUUID().slice(0, 8)}`;
    return msServer.repo.createGroup({
      id,
      mode: 'byo_epub',
      title,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostUserId,
    });
  }

  function postMilestone(groupId: string, body: unknown, token?: string): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${msBase}/api/groups/${groupId}/milestones`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  interface MilestoneJson {
    id: string;
    group_id: string;
    title: string;
    target_chapter_index: number;
    target_block_index: number | null;
    due_at: number;
    created_at: number;
  }

  it('creates, lists and deletes host reading goals with host-only enforcement', async () => {
    const host = account('s3b-host@example.com');
    const member = account('s3b-member@example.com');
    const group = groupFor(host.id);
    const dueAt = Date.now() + 3 * 24 * 60 * 60 * 1000;

    expect(
      (await postMilestone(group.id, { title: 'Week 1', target_chapter_index: 3, due_at: dueAt }))
        .status
    ).toBe(401);

    const nonHost = await postMilestone(
      group.id,
      { title: 'Week 1', target_chapter_index: 3, due_at: dueAt },
      member.token
    );
    expect(nonHost.status).toBe(403);
    expect(await nonHost.json()).toMatchObject({ code: 'HOST_ONLY' });

    expect(
      (await postMilestone(group.id, { title: '', target_chapter_index: 3, due_at: dueAt }, host.token))
        .status
    ).toBe(400);
    expect(
      (
        await postMilestone(
          group.id,
          { title: 'Week 1', target_chapter_index: -1, due_at: dueAt },
          host.token
        )
      ).status
    ).toBe(400);
    expect(
      (
        await postMilestone(
          group.id,
          { title: 'Week 1', target_chapter_index: 3, due_at: 0 },
          host.token
        )
      ).status
    ).toBe(400);

    const created = await postMilestone(
      group.id,
      { title: 'Week 1: Chapters 1–4', target_chapter_index: 3, due_at: dueAt },
      host.token
    );
    expect(created.status).toBe(201);
    const milestone = (await created.json()) as MilestoneJson;
    expect(milestone).toMatchObject({
      group_id: group.id,
      title: 'Week 1: Chapters 1–4',
      target_chapter_index: 3,
      target_block_index: null,
    });

    const listed = (await (
      await fetch(`${msBase}/api/groups/${group.id}/milestones`)
    ).json()) as { milestones: MilestoneJson[] };
    expect(listed.milestones).toHaveLength(1);
    expect(listed.milestones[0].id).toBe(milestone.id);

    const blockedDelete = await fetch(
      `${msBase}/api/groups/${group.id}/milestones/${milestone.id}`,
      { method: 'DELETE', headers: bearer(member.token) }
    );
    expect(blockedDelete.status).toBe(403);

    const deleted = await fetch(
      `${msBase}/api/groups/${group.id}/milestones/${milestone.id}`,
      { method: 'DELETE', headers: bearer(host.token) }
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ ok: true, deleted: true });

    const after = (await (
      await fetch(`${msBase}/api/groups/${group.id}/milestones`)
    ).json()) as { milestones: MilestoneJson[] };
    expect(after.milestones).toHaveLength(0);
  });

  it('notifies circle members when the host adds a reading goal', async () => {
    const host = account('s3b-notify-host@example.com');
    const reader = account('s3b-notify-reader@example.com');
    const group = groupFor(host.id, 'The Book of Phoenix');
    msServer.repo.upsertMember(group.id, reader.id, { display_name: 'Reader' });

    const res = await postMilestone(
      group.id,
      {
        title: 'Week 1: Chapters 1–4',
        target_chapter_index: 3,
        due_at: Date.now() + 5 * 24 * 60 * 60 * 1000,
      },
      host.token
    );
    expect(res.status).toBe(201);

    const note = await waitUntil(
      () =>
        msServer.repo
          .listNotifications(reader.id)
          .notifications.find((item) => item.kind === 'milestone'),
      'milestone notification'
    );
    expect(note).toMatchObject({
      user_id: reader.id,
      kind: 'milestone',
      title: `New reading goal in ${group.title}: Week 1: Chapters 1–4`,
      group_id: group.id,
    });
    expect(note.url).toContain(`/#read/${encodeURIComponent(group.cts_hash)}`);
    expect(
      msServer.repo
        .listNotifications(host.id)
        .notifications.some((item) => item.kind === 'milestone')
    ).toBe(false);
  });

  it('lets a byo_epub book club create chapter polls and tally responses', async () => {
    const host = account('s3b-poll-host@example.com');
    const reader = account('s3b-poll-reader@example.com');
    const group = groupFor(host.id, 'Yejide & Akin');
    msServer.repo.upsertMember(group.id, reader.id, { display_name: 'Reader' });

    const created = await fetch(`${msBase}/api/groups/${group.id}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        chapter_index: 2,
        prompt_text: 'Did you side with Yejide or Akin?',
        options: ['Loved it', 'Shocked', 'Need to discuss'],
      }),
    });
    expect(created.status).toBe(201);
    const poll = (await created.json()) as { id: string; options: string[] };
    expect(poll.options).toEqual(['Loved it', 'Shocked', 'Need to discuss']);

    const responded = await fetch(
      `${msBase}/api/groups/${group.id}/checkpoints/${poll.id}/respond`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
        body: JSON.stringify({ user_id: reader.id, choice: 'Shocked', note_text: 'That twist!' }),
      }
    );
    expect(responded.status).toBe(200);

    const listed = (await (
      await fetch(`${msBase}/api/groups/${group.id}/checkpoints`, {
        headers: bearer(reader.token),
      })
    ).json()) as {
      checkpoints: Array<{
        id: string;
        chapter_index: number;
        prompt_text: string;
        total_responses: number;
        tallies: Record<string, number>;
      }>;
    };
    expect(listed.checkpoints).toHaveLength(1);
    expect(listed.checkpoints[0]).toMatchObject({
      id: poll.id,
      chapter_index: 2,
      prompt_text: 'Did you side with Yejide or Akin?',
      total_responses: 1,
      tallies: { Shocked: 1 },
    });
  });
});

describe('Sprint 3C spoiler-gated Chapter Lounge & @mentions', () => {
  let loungeTmpDir: string;
  let loungeBase: string;
  let loungeServer: ReturnType<typeof createMargeServer>;

  beforeAll(async () => {
    loungeTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-sprint3c-'));
    loungeServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(loungeTmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
      rateLimitPerMinute: 0,
    });
    loungeBase = `http://127.0.0.1:${await loungeServer.start(0)}`;
  });

  afterAll(async () => {
    await loungeServer.close();
    rmSync(loungeTmpDir, { recursive: true, force: true });
  });

  function account(email: string): { id: string; token: string } {
    const user = loungeServer.repo.upsertUserByEmail({ email });
    const token = `s3c-token-${crypto.randomUUID()}`;
    loungeServer.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function bearer(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
  }

  function groupFor(hostUserId: string, title = 'The Lagoon') {
    const id = `s3c-${crypto.randomUUID().slice(0, 8)}`;
    return loungeServer.repo.createGroup({
      id,
      mode: 'byo_epub',
      title,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostUserId,
    });
  }

  interface LoungeMessageJson {
    id: string;
    group_id: string;
    chapter_index: number;
    author_id: string;
    author_name: string | null;
    author_color: string | null;
    body: string;
    created_at: number;
  }

  function postMessage(
    groupId: string,
    body: Record<string, unknown>,
    token?: string
  ): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${loungeBase}/api/groups/${groupId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  async function getMessages(
    groupId: string,
    query: Record<string, string | number>
  ): Promise<{
    messages: LoungeMessageJson[];
    locked_chapter_counts: Record<string, number>;
  }> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) params.set(key, String(value));
    const res = await fetch(
      `${loungeBase}/api/groups/${groupId}/messages?${params.toString()}`
    );
    expect(res.status).toBe(200);
    return (await res.json()) as {
      messages: LoungeMessageJson[];
      locked_chapter_counts: Record<string, number>;
    };
  }

  it('creates, lists and deletes Lounge messages with membership and author checks', async () => {
    const host = account('s3c-host@example.com');
    const member = account('s3c-member@example.com');
    const outsider = account('s3c-outsider@example.com');
    const group = groupFor(host.id);
    loungeServer.repo.upsertMember(group.id, member.id, { display_name: 'Bola' });

    const welcome = await postMessage(
      group.id,
      {
        chapter_index: 0,
        body: '  Welcome to Chapter 1.  ',
        author_id: host.id,
        author_name: 'Host Hana',
      },
      host.token
    );
    expect(welcome.status).toBe(201);
    const welcomeMessage = (await welcome.json()) as LoungeMessageJson;
    expect(welcomeMessage).toMatchObject({
      group_id: group.id,
      chapter_index: 0,
      author_id: host.id,
      author_name: 'Host Hana',
      body: 'Welcome to Chapter 1.',
    });

    expect(
      (await postMessage(group.id, { chapter_index: 0, body: 'Hi', author_id: host.id })).status
    ).toBe(401);

    const mismatch = await postMessage(
      group.id,
      { chapter_index: 0, body: 'Impersonation', author_id: host.id },
      member.token
    );
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toMatchObject({ code: 'AUTHOR_MISMATCH' });

    const outsiderPost = await postMessage(
      group.id,
      { chapter_index: 0, body: 'I never joined', author_id: outsider.id },
      outsider.token
    );
    expect(outsiderPost.status).toBe(403);
    expect(await outsiderPost.json()).toMatchObject({ code: 'NOT_A_MEMBER' });

    expect(
      (
        await postMessage(
          group.id,
          { chapter_index: 0, body: '   ', author_id: member.id },
          member.token
        )
      ).status
    ).toBe(400);
    expect(
      (
        await postMessage(
          group.id,
          { chapter_index: 0, body: 'x'.repeat(2001), author_id: member.id },
          member.token
        )
      ).status
    ).toBe(400);
    expect(
      (
        await postMessage(
          group.id,
          { chapter_index: -1, body: 'Bad chapter', author_id: member.id },
          member.token
        )
      ).status
    ).toBe(400);

    const ahead = await postMessage(
      group.id,
      {
        chapter_index: 3,
        body: 'Chapter 4 spoilers',
        author_id: member.id,
        author_name: 'Bola',
      },
      member.token
    );
    expect(ahead.status).toBe(201);
    const aheadMessage = (await ahead.json()) as LoungeMessageJson;

    const chapterZero = await getMessages(group.id, { chapter: 0 });
    expect(chapterZero.messages.map((message) => message.id)).toEqual([welcomeMessage.id]);
    expect(chapterZero.locked_chapter_counts).toEqual({ 3: 1 });

    const upToTwo = await getMessages(group.id, { max_chapter: 2 });
    expect(upToTwo.messages.map((message) => message.id)).toEqual([welcomeMessage.id]);
    expect(upToTwo.locked_chapter_counts).toEqual({ 3: 1 });

    const upToThree = await getMessages(group.id, { max_chapter: 3 });
    expect(upToThree.messages.map((message) => message.id)).toEqual([
      welcomeMessage.id,
      aheadMessage.id,
    ]);
    expect(upToThree.locked_chapter_counts).toEqual({});

    const forbiddenDelete = await fetch(
      `${loungeBase}/api/groups/${group.id}/messages/${aheadMessage.id}`,
      { method: 'DELETE', headers: bearer(outsider.token) }
    );
    expect(forbiddenDelete.status).toBe(403);

    const authorDelete = await fetch(
      `${loungeBase}/api/groups/${group.id}/messages/${aheadMessage.id}`,
      { method: 'DELETE', headers: bearer(member.token) }
    );
    expect(authorDelete.status).toBe(200);
    expect(await authorDelete.json()).toMatchObject({ ok: true, deleted: true });

    const replacement = await postMessage(
      group.id,
      { chapter_index: 3, body: 'A new chapter 4 thought', author_id: member.id },
      member.token
    );
    const replacementMessage = (await replacement.json()) as LoungeMessageJson;
    const hostDelete = await fetch(
      `${loungeBase}/api/groups/${group.id}/messages/${replacementMessage.id}`,
      { method: 'DELETE', headers: bearer(host.token) }
    );
    expect(hostDelete.status).toBe(200);

    const afterDelete = await getMessages(group.id, { chapter: 3 });
    expect(afterDelete.messages).toHaveLength(0);
  });

  it('broadcasts LOUNGE_MESSAGE and sends spoiler-safe @mention notifications', async () => {
    const host = account('s3c-broadcast-host@example.com');
    const safe = account('s3c-broadcast-safe@example.com');
    const behind = account('s3c-broadcast-behind@example.com');
    const group = groupFor(host.id, 'The Lagoon');
    loungeServer.repo.upsertMember(group.id, safe.id, { display_name: 'Bola Safe' });
    loungeServer.repo.upsertMember(group.id, behind.id, { display_name: 'Chidi Behind' });
    loungeServer.repo.upsertProgress(group.id, safe.id, 90, 100, 90, 5);
    loungeServer.repo.upsertProgress(group.id, behind.id, 10, 100, 10, 1);

    const wsBase = loungeBase.replace(/^http/, 'ws');
    loungeServer.repo.upsertMember(group.id, 'lounge-observer', { display_name: 'Observer' });
    const observerCap = loungeServer.repo.issueCapability(group.id, 'lounge-observer', 'default');
    const observer = await connectSocket(
      wsBase,
      group.id,
      'lounge-observer',
      undefined,
      guestProtocols(observerCap)
    );
    try {
      const secret = 'THE-END-IS-THE-BUTLER';
      const posted = await postMessage(
        group.id,
        {
          chapter_index: 5,
          body: `@Bola and @Chidi, ${secret}`,
          author_id: host.id,
          author_name: 'Ada Author',
        },
        host.token
      );
      expect(posted.status).toBe(201);
      const message = (await posted.json()) as LoungeMessageJson;

      const frame = await waitUntil(
        () => observer.frames.find((item) => item.type === 'LOUNGE_MESSAGE'),
        'LOUNGE_MESSAGE WebSocket frame'
      );
      const broadcast = frame.payload as unknown as LoungeMessageJson;
      expect(broadcast).toMatchObject({
        id: message.id,
        group_id: group.id,
        chapter_index: 5,
        author_id: host.id,
        body: `@Bola and @Chidi, ${secret}`,
      });

      const safeNote = await waitUntil(
        () =>
          loungeServer.repo
            .listNotifications(safe.id)
            .notifications.find((item) => item.kind === 'mention'),
        'safe mention notification'
      );
      expect(safeNote.title).toBe('Ada Author mentioned you in The Lagoon');
      expect(safeNote.body).toBe('Tap to open the thread.');
      expect(JSON.stringify(safeNote)).not.toContain(secret);

      const behindNote = await waitUntil(
        () =>
          loungeServer.repo
            .listNotifications(behind.id)
            .notifications.find((item) => item.kind === 'mention'),
        'ahead mention notification'
      );
      expect(behindNote.title).toBe(
        'Ada Author mentioned you ahead in The Lagoon — catch up to unlock'
      );
      expect(behindNote.url).toBe('/');
      expect(JSON.stringify(behindNote)).not.toContain(secret);
      expect(behindNote.title).not.toContain('6');
      expect(behindNote.body).not.toContain('chapter');

      expect(
        loungeServer.repo
          .listNotifications(host.id)
          .notifications.some((item) => item.kind === 'mention')
      ).toBe(false);

      // Turning off reply notifications also silences targeted mentions.
      loungeServer.repo.updateNotificationPrefs(safe.id, { replies: false });
      const before = loungeServer.repo
        .listNotifications(safe.id)
        .notifications.filter((item) => item.kind === 'mention').length;
      const again = await postMessage(
        group.id,
        {
          chapter_index: 5,
          body: 'Quiet ping for @Bola',
          author_id: host.id,
          author_name: 'Ada Author',
        },
        host.token
      );
      expect(again.status).toBe(201);
      await sleep(80);
      const after = loungeServer.repo
        .listNotifications(safe.id)
        .notifications.filter((item) => item.kind === 'mention').length;
      expect(after).toBe(before);
    } finally {
      await closeSocket(observer);
    }
  });

  it('sends targeted @mention notifications from margin notes and replies', async () => {
    const host = account('s3c-note-host@example.com');
    const safe = account('s3c-note-safe@example.com');
    const behind = account('s3c-note-behind@example.com');
    const group = groupFor(host.id, 'The Quiet Tide');
    loungeServer.repo.upsertMember(group.id, safe.id, { display_name: 'Safe Reader' });
    loungeServer.repo.upsertMember(group.id, behind.id, { display_name: 'Behind Reader' });
    loungeServer.repo.upsertProgress(group.id, safe.id, 90, 100, 90);
    loungeServer.repo.upsertProgress(group.id, behind.id, 10, 100, 10);

    const secret = 'THE-SPOILER-SECRET-IS-THE-BUTLER';
    const posted = await fetch(`${loungeBase}/api/groups/${group.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        id: `ann-${crypto.randomUUID().slice(0, 8)}`,
        doc_hash: group.cts_hash,
        author_id: host.id,
        author_name: 'Ada',
        type: 'comment',
        anchor: {
          source_cts_hash: group.cts_hash,
          block_index: 80,
          start_offset: 0,
          end_offset: 8,
          relative_progress: 0.8,
          exact: 'The butler',
          prefix: '',
          suffix: '',
        },
        body_text: `@Safe Reader and @Behind Reader, ${secret}`,
        created_at: Date.now(),
      }),
    });
    expect(posted.status).toBe(200);

    const safeNote = await waitUntil(
      () =>
        loungeServer.repo
          .listNotifications(safe.id)
          .notifications.find((item) => item.kind === 'mention'),
      'safe annotation mention'
    );
    expect(safeNote.title).toBe('Ada mentioned you in The Quiet Tide');
    expect(JSON.stringify(safeNote)).not.toContain(secret);

    const behindNote = await waitUntil(
      () =>
        loungeServer.repo
          .listNotifications(behind.id)
          .notifications.find((item) => item.kind === 'mention'),
      'ahead annotation mention'
    );
    expect(behindNote.title).toBe(
      'Ada mentioned you ahead in The Quiet Tide — catch up to unlock'
    );
    expect(behindNote.url).toBe('/');
    expect(JSON.stringify(behindNote)).not.toContain(secret);
    expect(behindNote.title).not.toContain(secret);
  });

  it('never returns a chapter above max_chapter even when chapter names it', async () => {
    const host = account('s3c-ceiling-host@example.com');
    const group = groupFor(host.id, 'The Ceiling');

    const above = await postMessage(
      group.id,
      { chapter_index: 5, body: 'Chapter six secret', author_id: host.id },
      host.token
    );
    expect(above.status).toBe(201);
    const atCeiling = await postMessage(
      group.id,
      { chapter_index: 2, body: 'Chapter three, allowed', author_id: host.id },
      host.token
    );
    expect(atCeiling.status).toBe(201);

    // Naming the locked chapter as well must not bypass the ceiling.
    const blocked = await getMessages(group.id, { chapter: 5, max_chapter: 2 });
    expect(blocked.messages).toEqual([]);
    expect(blocked.locked_chapter_counts).toEqual({ 5: 1 });

    // A chapter at the ceiling is still readable.
    const visible = await getMessages(group.id, { chapter: 2, max_chapter: 2 });
    expect(visible.messages.map((message) => message.body)).toEqual([
      'Chapter three, allowed',
    ]);
    expect(visible.locked_chapter_counts).toEqual({ 5: 1 });
  });
});

describe('Sprint 3D TURN ICE config & Live Stage host controls', () => {
  let stageTmpDir: string;
  let stageServer: ReturnType<typeof createMargeServer>;
  let stageBase: string;
  let stunOnlyServer: ReturnType<typeof createMargeServer>;
  let stunOnlyBase: string;
  let authStageServer: ReturnType<typeof createMargeServer>;
  let authStageBase: string;

  beforeAll(async () => {
    stageTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-sprint3d-'));
    stageServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(stageTmpDir, 'blobs'),
      port: 0,
      rateLimitPerMinute: 0,
      // Comma-separated, the shape Cloudflare Calls / Metered dashboards hand out.
      turnServers: 'turn:relay.marge.test:3478, turns:relay.marge.test:5349',
      turnUsername: 'turn-reader',
      turnCredential: 'turn-secret',
    });
    stageBase = `http://127.0.0.1:${await stageServer.start(0)}`;

    stunOnlyServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(stageTmpDir, 'stun-blobs'),
      port: 0,
      rateLimitPerMinute: 0,
    });
    stunOnlyBase = `http://127.0.0.1:${await stunOnlyServer.start(0)}`;

    authStageServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(stageTmpDir, 'auth-blobs'),
      port: 0,
      rateLimitPerMinute: 0,
      requireAuth: true,
    });
    authStageBase = `http://127.0.0.1:${await authStageServer.start(0)}`;
  });

  afterAll(async () => {
    await stageServer.close();
    await stunOnlyServer.close();
    await authStageServer.close();
    rmSync(stageTmpDir, { recursive: true, force: true });
  });

  function stageGroup(hostUserId = 'stage-host', pro = false) {
    const id = `s3d-${crypto.randomUUID().slice(0, 8)}`;
    const group = stageServer.repo.createGroup({
      id,
      mode: 'byo_epub',
      title: `Stage ${id}`,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostUserId,
    });
    if (pro) {
      stageServer.repo.updateGroupPlan(
        id,
        'book_club_pro',
        null,
        Date.now() + 30 * 24 * 60 * 60 * 1000
      );
    }
    return group;
  }

  it('serves Google STUN by default and includes configured TURN credentials', async () => {
    const stunOnly = (await (
      await fetch(`${stunOnlyBase}/api/webrtc/ice-servers`)
    ).json()) as { iceServers: unknown[] };
    expect(stunOnly.iceServers).toEqual([{ urls: 'stun:stun.l.google.com:19302' }]);

    const configured = (await (
      await fetch(`${stageBase}/api/webrtc/ice-servers`)
    ).json()) as { iceServers: Array<{ urls: unknown; username?: string; credential?: string }> };
    expect(configured.iceServers).toHaveLength(2);
    expect(configured.iceServers[0]).toEqual({ urls: 'stun:stun.l.google.com:19302' });
    expect(configured.iceServers[1]).toEqual({
      urls: ['turn:relay.marge.test:3478', 'turns:relay.marge.test:5349'],
      username: 'turn-reader',
      credential: 'turn-secret',
    });
  });

  it('blocks STAGE_CONTROL with UPGRADE_REQUIRED on a Free Circle', async () => {
    const group = stageGroup();
    const wsBase = stageBase.replace(/^http/, 'ws');
    const alice = await connectSocket(wsBase, group.id, 'alice');
    const bob = await connectSocket(wsBase, group.id, 'bob');
    try {
      await waitForPresence(bob, 'bob', ['alice', 'bob']);
      alice.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: { action: 'RAISE_HAND', raised: true, userName: 'Alice' },
        })
      );

      const error = await waitUntil(
        () => alice.frames.find((frame) => frame.type === 'ERROR'),
        'ERROR UPGRADE_REQUIRED frame'
      );
      expect(error).toMatchObject({ type: 'ERROR', code: 'UPGRADE_REQUIRED' });

      await sleep(120);
      expect(bob.frames.some((frame) => frame.type === 'STAGE_CONTROL')).toBe(false);
    } finally {
      await closeSocket(alice);
      await closeSocket(bob);
    }
  });

  it('relays SYNC_PAGE and MUTE_ALL only when the Circle host sends them', async () => {
    const group = stageGroup('stage-host', true);
    const wsBase = stageBase.replace(/^http/, 'ws');
    const host = await connectSocket(wsBase, group.id, 'stage-host');
    const member = await connectSocket(wsBase, group.id, 'stage-member');
    try {
      await waitForPresence(member, 'stage-member', ['stage-host', 'stage-member']);

      // A member cannot move the room or mute it.
      member.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: {
            action: 'SYNC_PAGE',
            chapterIndex: 7,
            blockIndex: 99,
            hostName: 'Impostor',
          },
        })
      );
      member.ws.send(
        JSON.stringify({ type: 'STAGE_CONTROL', payload: { action: 'MUTE_ALL', hostName: 'Impostor' } })
      );
      await sleep(150);
      expect(host.frames.some((frame) => frame.type === 'STAGE_CONTROL')).toBe(false);

      host.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: { action: 'SYNC_PAGE', chapterIndex: 4, blockIndex: 42, hostName: 'Ada' },
        })
      );
      const sync = await waitUntil(
        () =>
          member.frames.find(
            (frame) =>
              frame.type === 'STAGE_CONTROL' &&
              (frame.payload as { action?: string }).action === 'SYNC_PAGE'
          ),
        'SYNC_PAGE WebSocket frame'
      );
      expect(sync.userId).toBe('stage-host');
      expect(sync.payload).toMatchObject({
        action: 'SYNC_PAGE',
        chapterIndex: 4,
        blockIndex: 42,
        hostName: 'Ada',
      });

      host.ws.send(
        JSON.stringify({ type: 'STAGE_CONTROL', payload: { action: 'MUTE_ALL', hostName: 'Ada' } })
      );
      const muteAll = await waitUntil(
        () =>
          member.frames.find(
            (frame) =>
              frame.type === 'STAGE_CONTROL' &&
              (frame.payload as { action?: string }).action === 'MUTE_ALL'
          ),
        'MUTE_ALL WebSocket frame'
      );
      expect(muteAll.userId).toBe('stage-host');
      expect(muteAll.payload).toMatchObject({ action: 'MUTE_ALL', hostName: 'Ada' });
    } finally {
      await closeSocket(host);
      await closeSocket(member);
    }
  });

  it('relays RAISE_HAND from any member on a Pro Circle', async () => {
    const group = stageGroup('raise-host', true);
    const wsBase = stageBase.replace(/^http/, 'ws');
    const host = await connectSocket(wsBase, group.id, 'raise-host');
    const member = await connectSocket(wsBase, group.id, 'raise-member');
    try {
      await waitForPresence(member, 'raise-member', ['raise-host', 'raise-member']);

      member.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: { action: 'RAISE_HAND', raised: true, userName: 'Bola' },
        })
      );
      const raised = await waitUntil(
        () => host.frames.find((frame) => frame.type === 'STAGE_CONTROL'),
        'RAISE_HAND WebSocket frame'
      );
      expect(raised.userId).toBe('raise-member');
      expect(raised.payload).toMatchObject({
        action: 'RAISE_HAND',
        raised: true,
        userName: 'Bola',
      });

      member.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: { action: 'RAISE_HAND', raised: false, userName: 'Bola' },
        })
      );
      const lowered = await waitUntil(
        () =>
          host.frames
            .filter((frame) => frame.type === 'STAGE_CONTROL')
            .find((frame) => (frame.payload as { raised?: boolean }).raised === false),
        'lowered RAISE_HAND frame'
      );
      expect(lowered.payload).toMatchObject({ action: 'RAISE_HAND', raised: false });
    } finally {
      await closeSocket(host);
      await closeSocket(member);
    }
  });

  it('resolves a signed-in reader from their session and ignores a spoofed userId', async () => {
    const hostUser = authStageServer.repo.upsertUserByEmail({
      email: 's3d-stage-host@example.com',
    });
    const attacker = authStageServer.repo.upsertUserByEmail({
      email: 's3d-stage-attacker@example.com',
    });
    const groupId = `s3d-${crypto.randomUUID().slice(0, 8)}`;
    authStageServer.repo.createGroup({
      id: groupId,
      mode: 'byo_epub',
      title: `Auth Stage ${groupId}`,
      cts_hash: `hash-${groupId}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostUser.id,
    });
    authStageServer.repo.updateGroupPlan(
      groupId,
      'book_club_pro',
      null,
      Date.now() + 30 * 24 * 60 * 60 * 1000
    );

    const attackerToken = `s3d-attacker-${crypto.randomUUID()}`;
    authStageServer.repo.createSession(attacker.id, sha256Hex(attackerToken));
    const hostToken = `s3d-host-${crypto.randomUUID()}`;
    authStageServer.repo.createSession(hostUser.id, sha256Hex(hostToken));
    const wsBase = authStageBase.replace(/^http/, 'ws');

    authStageServer.repo.upsertMember(groupId, 'auth-observer', { display_name: 'Observer' });
    authStageServer.repo.upsertMember(groupId, attacker.id, { display_name: 'Attacker' });
    const observerCap = authStageServer.repo.issueCapability(groupId, 'auth-observer', 'default');
    const observer = await connectSocket(
      wsBase,
      groupId,
      'auth-observer',
      undefined,
      guestProtocols(observerCap)
    );
    // The attacker (a member) puts the host's id in the query string but carries their own session.
    const attackerWs = await connectSocket(wsBase, groupId, hostUser.id, {
      Authorization: `Bearer ${attackerToken}`,
    });
    let hostWs: TestSocket | null = null;
    try {
      const presence = await waitUntil(
        () =>
          presenceFrames(observer).find((frame) =>
            frame.payload.online?.includes(attacker.id)
          ),
        'presence carrying the session identity'
      );
      expect(presence.payload.online).not.toContain(hostUser.id);

      attackerWs.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: { action: 'MUTE_ALL', hostName: 'Spoofed Host' },
        })
      );
      attackerWs.ws.send(
        JSON.stringify({
          type: 'STAGE_CONTROL',
          payload: {
            action: 'SYNC_PAGE',
            chapterIndex: 9,
            blockIndex: 90,
            hostName: 'Spoofed Host',
          },
        })
      );
      await sleep(150);
      expect(observer.frames.some((frame) => frame.type === 'STAGE_CONTROL')).toBe(false);
      expect(attackerWs.frames.some((frame) => frame.type === 'STAGE_CONTROL')).toBe(false);

      // The real host, authenticated as themselves, can still mute the room.
      hostWs = await connectSocket(wsBase, groupId, hostUser.id, {
        Authorization: `Bearer ${hostToken}`,
      });
      hostWs.ws.send(
        JSON.stringify({ type: 'STAGE_CONTROL', payload: { action: 'MUTE_ALL', hostName: 'Ada' } })
      );
      const relayed = await waitUntil(
        () =>
          observer.frames.find(
            (frame) =>
              frame.type === 'STAGE_CONTROL' &&
              (frame.payload as { action?: string }).action === 'MUTE_ALL'
          ),
        'authenticated host MUTE_ALL frame'
      );
      expect(relayed.userId).toBe(hostUser.id);
    } finally {
      await closeSocket(attackerWs);
      if (hostWs) await closeSocket(hostWs);
      await closeSocket(observer);
    }
  });
});

describe('Sprint 4C OG link previews & static delivery', () => {
  let tmpDir: string;
  let staticDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const groupTitle = 'Marge <script>alert(1)</script> & Friends';

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-og-test-'));
    staticDir = path.join(tmpDir, 'dist');
    mkdirSync(staticDir, { recursive: true });
    mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(staticDir, 'index.html'),
      `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta property="og:site_name" content="Marge" />
    <meta property="og:title" content="Marge — Read Together in the Margins" />
    <meta property="og:description" content="Spoiler-shielded book clubs, margin voice notes, and offline EPUB/PDF reading." />
    <meta name="twitter:card" content="summary_large_image" />
    <title>Marge — Read Together in the Margins</title>
  </head>
  <body><div id="root"></div></body>
</html>
`
    );
    writeFileSync(path.join(staticDir, 'app.js'), 'console.log("marge");');
    writeFileSync(path.join(staticDir, 'assets', 'app-123.js'), 'console.log("asset");');
    // A sibling file the static handler must never reach through ../ traversal.
    writeFileSync(path.join(tmpDir, 'secret.txt'), 'top-secret');

    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
      staticDir,
    });
    const port = await srv.start(0);
    baseUrl = `http://127.0.0.1:${port}`;
    closeServer = srv.close;
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seedCircle(id: string): Promise<void> {
    const created = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        mode: 'byo_epub',
        title: groupTitle,
        cts_hash: `hash-${id}`,
        shingle_signature: [7, 8, 9],
        host_user_id: 'og-host',
      }),
    });
    expect(created.status).toBe(201);

    for (const member of ['og-host', 'og-reader']) {
      const seated = await fetch(`${baseUrl}/api/groups/${id}/members/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: member, display_name: member }),
      });
      expect(seated.status).toBe(200);
    }

    for (const noteId of ['og-note-1', 'og-note-2']) {
      const pushed = await fetch(`${baseUrl}/api/groups/${id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: noteId,
          doc_hash: `hash-${id}`,
          author_id: 'og-host',
          body_text: 'A private margin note',
          anchor: { ...NOTE_ANCHOR, block_index: 4, start_offset: 0, end_offset: 6 },
          created_at: Date.now(),
        }),
      });
      expect(pushed.status).toBe(200);
    }
  }

  it('serves a 1200×630 SVG preview with an XML-escaped book title and live counts', async () => {
    await seedCircle('og-circle');

    const res = await fetch(`${baseUrl}/api/og-image?join=og-circle`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(res.headers.get('cache-control')).toContain('max-age=300');

    const svg = await res.text();
    expect(svg).toContain('width="1200"');
    expect(svg).toContain('height="630"');
    // The title's markup is escaped rather than executed by a preview renderer.
    expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('2 readers');
    expect(svg).toContain('2 margin notes');
    expect(svg).toContain('Spoilers stay locked');
  });

  it('renders an edition preview with creator, note count, and price', async () => {
    const created = await fetch(`${baseUrl}/api/editions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'og-edition',
        cts_hash: 'hash-og-edition',
        title: 'The Lagos Review',
        shingle_signature: [1, 4, 9],
        creator_name: 'Ada Author',
        edition_title: 'Notes on the city',
        blob_key: 'og-edition.marge',
        annotation_count: 12,
        price_kobo: 250000,
      }),
    });
    expect(created.status).toBe(201);

    const res = await fetch(`${baseUrl}/api/og-image?edition=og-edition`);
    expect(res.status).toBe(200);
    const svg = await res.text();
    expect(svg).toContain('Ada Author');
    expect(svg).toContain('12 notes');
    expect(svg).toContain('₦2,500');
  });

  it('injects dynamic og:title, og:description, and og:image into the SPA shell', async () => {
    await seedCircle('og-invite');

    const res = await fetch(`${baseUrl}/?join=og-invite`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');

    const html = await res.text();
    const title = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1] ?? '';
    const description =
      /<meta property="og:description" content="([^"]*)"/.exec(html)?.[1] ?? '';
    const image = /<meta property="og:image" content="([^"]*)"/.exec(html)?.[1] ?? '';

    expect(title).toContain('Join &quot;Marge &lt;script&gt;alert(1)&lt;/script&gt; &amp; Friends&quot; Book Club on Marge');
    expect(description).toContain('2 readers');
    expect(description).toContain('2 margin notes');
    expect(description).toContain('spoilers locked until you reach the page');
    expect(image).toContain('/api/og-image?join=og-invite');
    expect(html).toContain(`<title>${title}</title>`);
    // The default static tag is replaced, not duplicated.
    expect((html.match(/property="og:title"/g) ?? []).length).toBe(1);
    expect((html.match(/<title>/g) ?? []).length).toBe(1);
  });

  it('serves static assets and refuses paths outside staticDir', async () => {
    const asset = await fetch(`${baseUrl}/assets/app-123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    expect(await asset.text()).toContain('asset');

    const traversal = await fetch(`${baseUrl}/%2e%2e%2fsecret.txt`);
    expect(traversal.status).toBe(404);
    expect(await traversal.text()).not.toContain('top-secret');

    const missing = await fetch(`${baseUrl}/assets/does-not-exist.js`);
    expect(missing.status).toBe(404);
  });

  it('returns a clear error when no preview target is supplied', async () => {
    const res = await fetch(`${baseUrl}/api/og-image`);
    expect(res.status).toBe(400);
    const unknown = await fetch(`${baseUrl}/api/og-image?join=no-such-circle`);
    expect(unknown.status).toBe(404);
  });
});

describe('Sprint 5B safety controls', () => {
  let safetyTmpDir: string;
  let safetyBase: string;
  let safetyServer: ReturnType<typeof createMargeServer>;

  beforeAll(async () => {
    safetyTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-safety-test-'));
    safetyServer = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(safetyTmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
    });
    const port = await safetyServer.start(0);
    safetyBase = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await safetyServer.close();
    rmSync(safetyTmpDir, { recursive: true, force: true });
  });

  function createAccount(email: string): { id: string; token: string } {
    const user = safetyServer.repo.upsertUserByEmail({ email });
    const token = `safety-token-${crypto.randomUUID()}`;
    safetyServer.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function authHeaders(token: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  }

  async function postJson(pathname: string, body: unknown, token?: string): Promise<Response> {
    return fetch(`${safetyBase}${pathname}`, {
      method: 'POST',
      headers: token ? authHeaders(token) : { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function seedGroup(hostId: string, id: string) {
    return safetyServer.repo.createGroup({
      id,
      mode: 'byo_epub',
      title: `Safety ${id}`,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostId,
    });
  }

  it('blocks and unblocks a reader, and rejects a self-block', async () => {
    const blocker = createAccount('blocker@example.com');
    const target = createAccount('target@example.com');

    const empty = await fetch(`${safetyBase}/api/safety/blocks`, {
      headers: authHeaders(blocker.token),
    });
    expect(empty.status).toBe(200);
    expect((await empty.json()) as { blocked_user_ids: string[] }).toEqual({
      blocked_user_ids: [],
    });

    const self = await postJson('/api/safety/blocks', { user_id: blocker.id }, blocker.token);
    expect(self.status).toBe(400);
    expect(await self.json()).toMatchObject({ code: 'SELF_BLOCK' });

    const blocked = await postJson('/api/safety/blocks', { user_id: target.id }, blocker.token);
    expect(blocked.status).toBe(201);
    const blockedJson = (await blocked.json()) as { blocked_user_ids: string[] };
    expect(blockedJson.blocked_user_ids).toContain(target.id);

    // Blocking twice is idempotent.
    expect(
      (await postJson('/api/safety/blocks', { user_id: target.id }, blocker.token)).status
    ).toBe(201);

    const listed = await fetch(`${safetyBase}/api/safety/blocks`, {
      headers: authHeaders(blocker.token),
    });
    expect(((await listed.json()) as { blocked_user_ids: string[] }).blocked_user_ids).toEqual([
      target.id,
    ]);

    const removed = await fetch(`${safetyBase}/api/safety/blocks/${target.id}`, {
      method: 'DELETE',
      headers: authHeaders(blocker.token),
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ ok: true, removed: true });

    const after = await fetch(`${safetyBase}/api/safety/blocks`, {
      headers: authHeaders(blocker.token),
    });
    expect(((await after.json()) as { blocked_user_ids: string[] }).blocked_user_ids).toEqual([]);
  });

  it('hides a blocked reader\'s annotations and lounge messages from the blocker', async () => {
    const blocker = createAccount('reader-blocker@example.com');
    const noisy = createAccount('reader-noisy@example.com');
    const friend = createAccount('reader-friend@example.com');
    const group = seedGroup(blocker.id, 'safety-hidden');
    const now = Date.now();

    for (const [author, id, body] of [
      [noisy.id, 'ann-noisy', 'Noisy note'],
      [friend.id, 'ann-friend', 'Friendly note'],
    ] as const) {
      safetyServer.repo.upsertAnnotation(
        group.id,
        group.cts_hash,
        author,
        id,
        {
          id,
          group_id: group.id,
          doc_hash: group.cts_hash,
          author_id: author,
          type: 'comment',
          anchor: { ...NOTE_ANCHOR, exact: body, prefix: '', suffix: '', block_index: 0 },
          body_text: body,
          created_at: now,
        },
        now
      );
    }

    for (const [author, id, body] of [
      [noisy.id, 'msg-noisy', 'Noisy Lounge message'],
      [friend.id, 'msg-friend', 'Friendly Lounge message'],
    ] as const) {
      safetyServer.repo.createGroupMessage({
        id,
        group_id: group.id,
        chapter_index: 0,
        author_id: author,
        body,
        created_at: now,
      });
    }

    const before = await fetch(`${safetyBase}/api/groups/${group.id}/annotations`, {
      headers: authHeaders(blocker.token),
    });
    const beforeAnnotations = (await before.json()) as { annotations: Array<{ id: string }> };
    expect(beforeAnnotations.annotations.map((a) => a.id).sort()).toEqual([
      'ann-friend',
      'ann-noisy',
    ]);

    expect(
      (await postJson('/api/safety/blocks', { user_id: noisy.id }, blocker.token)).status
    ).toBe(201);

    const after = await fetch(`${safetyBase}/api/groups/${group.id}/annotations`, {
      headers: authHeaders(blocker.token),
    });
    const afterAnnotations = (await after.json()) as { annotations: Array<{ id: string }> };
    expect(afterAnnotations.annotations.map((a) => a.id)).toEqual(['ann-friend']);

    const delta = await fetch(
      `${safetyBase}/api/groups/${group.id}/annotations?since_seq=0`,
      { headers: authHeaders(blocker.token) }
    );
    const deltaJson = (await delta.json()) as { annotations: Array<{ id: string }> };
    expect(deltaJson.annotations.map((a) => a.id)).toEqual(['ann-friend']);

    const lounge = await fetch(
      `${safetyBase}/api/groups/${group.id}/messages?chapter=0`,
      { headers: authHeaders(blocker.token) }
    );
    const loungeJson = (await lounge.json()) as { messages: Array<{ id: string }> };
    expect(loungeJson.messages.map((m) => m.id)).toEqual(['msg-friend']);

    // Signed-out readers still see the full public Lounge.
    const anonymous = await fetch(
      `${safetyBase}/api/groups/${group.id}/messages?chapter=0`
    );
    const anonymousJson = (await anonymous.json()) as { messages: Array<{ id: string }> };
    expect(anonymousJson.messages.map((m) => m.id).sort()).toEqual([
      'msg-friend',
      'msg-noisy',
    ]);

    // Unblocking restores the noisy reader's content.
    await fetch(`${safetyBase}/api/safety/blocks/${noisy.id}`, {
      method: 'DELETE',
      headers: authHeaders(blocker.token),
    });
    const restored = await fetch(`${safetyBase}/api/groups/${group.id}/annotations`, {
      headers: authHeaders(blocker.token),
    });
    const restoredJson = (await restored.json()) as { annotations: Array<{ id: string }> };
    expect(restoredJson.annotations.map((a) => a.id).sort()).toEqual([
      'ann-friend',
      'ann-noisy',
    ]);
  });

  it('creates an abuse report and validates its reason, details and target kind', async () => {
    const reporter = createAccount('reporter@example.com');

    const created = await postJson(
      '/api/safety/reports',
      {
        target_kind: 'annotation',
        target_id: 'ann-123',
        group_id: 'safety-group',
        reason: 'Harassment',
        details: 'Repeated personal attacks in the margin thread.',
      },
      reporter.token
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; status: string };
    expect(createdJson.status).toBe('open');
    expect(createdJson.id).toMatch(/[0-9a-f-]{36}/);

    const reports = safetyServer.repo.listAbuseReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      reporter_user_id: reporter.id,
      target_kind: 'annotation',
      target_id: 'ann-123',
      group_id: 'safety-group',
      reason: 'Harassment',
      status: 'open',
    });

    expect(
      (await postJson('/api/safety/reports', {
        target_kind: 'message',
        target_id: 'msg-1',
        reason: '',
      }, reporter.token)).status
    ).toBe(400);
    expect(
      (await postJson('/api/safety/reports', {
        target_kind: 'message',
        target_id: 'msg-1',
        reason: 'x'.repeat(81),
      }, reporter.token)).status
    ).toBe(400);
    expect(
      (await postJson('/api/safety/reports', {
        target_kind: 'message',
        target_id: 'msg-1',
        reason: 'Spam',
        details: 'x'.repeat(1001),
      }, reporter.token)).status
    ).toBe(400);
    expect(
      (await postJson('/api/safety/reports', {
        target_kind: 'nonsense',
        target_id: 'msg-1',
        reason: 'Spam',
      }, reporter.token)).status
    ).toBe(400);
    expect(
      (await postJson('/api/safety/reports', {
        target_kind: 'user',
        target_id: 'reader-9',
        reason: 'Spam',
      })).status
    ).toBe(401);

    // A valid report with no details and the Other reason is accepted.
    expect(
      (await postJson('/api/safety/reports', {
        target_kind: 'user',
        target_id: 'reader-9',
        reason: 'Other',
      }, reporter.token)).status
    ).toBe(201);
    expect(safetyServer.repo.listAbuseReports()).toHaveLength(2);
  });
});

describe('Author Beta S1 auth, blob gate & responses', () => {
  let s1TmpDir: string;
  let s1Base: string;
  let s1Server: ReturnType<typeof createMargeServer>;

  beforeAll(async () => {
    s1TmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-s1-test-'));
    s1Server = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(s1TmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
    });
    s1Base = `http://127.0.0.1:${await s1Server.start(0)}`;
  });

  afterAll(async () => {
    await s1Server.close();
    rmSync(s1TmpDir, { recursive: true, force: true });
  });

  function account(email: string): { id: string; token: string } {
    const user = s1Server.repo.upsertUserByEmail({ email });
    const token = `s1-token-${crypto.randomUUID()}`;
    s1Server.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function bearer(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
  }

  function betaGroup(hostId: string, overrides: Record<string, unknown> = {}) {
    const id = `s1-${crypto.randomUUID().slice(0, 8)}`;
    s1Server.repo.createGroup({
      id,
      mode: 'author_beta',
      title: `S1 Beta ${id}`,
      cts_hash: `hash-${id}`,
      shingle_signature: [1, 2, 3],
      host_user_id: hostId,
      author_epub_key: `ms-${id}.epub`,
      plan_tier: 'author_pass',
      ...(overrides as object),
    });
    return s1Server.repo.getGroup(id)!;
  }

  it('strips manuscript secrets from non-member previews and gates blob GET', async () => {
    const host = account('s1-host@example.com');
    const member = account('s1-member@example.com');
    const group = betaGroup(host.id);
    s1Server.repo.upsertMember(group.id, member.id, { display_name: 'Member' });

    const put = await fetch(`${s1Base}/api/blobs/${group.author_epub_key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/epub+zip', ...bearer(host.token) },
      body: new Uint8Array([80, 75, 3, 4]),
    });
    // Key already referenced by the Circle: overwrite attempts are rejected.
    expect(put.status).toBe(409);

    // Seed the blob file directly (repo-created group bypasses the HTTP claim path).
    const { writeFileSync: wf } = await import('node:fs');
    wf(path.join(s1TmpDir, 'blobs', group.author_epub_key!), new Uint8Array([80, 75, 3, 4]));

    const preview = (await (
      await fetch(`${s1Base}/api/groups/${group.id}`)
    ).json()) as Record<string, unknown>;
    expect(preview.author_epub_key).toBeNull();
    expect(preview.invite_token).toBeNull();
    expect(preview.cts_hash).toBeNull();
    expect(preview.title).toBe(group.title);

    const anonBlob = await fetch(`${s1Base}/api/blobs/${group.author_epub_key}`);
    expect(anonBlob.status).toBe(404);

    const memberBlob = await fetch(`${s1Base}/api/blobs/${group.author_epub_key}`, {
      headers: bearer(member.token),
    });
    expect(memberBlob.status).toBe(200);
    expect(Array.from(new Uint8Array(await memberBlob.arrayBuffer()))).toEqual([80, 75, 3, 4]);
  });

  it('issues guest capabilities at putMember and revokes them on kick', async () => {
    const host = account('s1-cap-host@example.com');
    const group = betaGroup(host.id);
    const { writeFileSync: wf } = await import('node:fs');
    wf(path.join(s1TmpDir, 'blobs', group.author_epub_key!), new Uint8Array([1, 2, 3]));

    const joined = await fetch(`${s1Base}/api/groups/${group.id}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 's1-guest', display_name: 'Guest' }),
    });
    expect(joined.status).toBe(200);
    const joinedJson = (await joined.json()) as { capability_token?: string };
    expect(joinedJson.capability_token).toBeTruthy();

    const okRes = await fetch(`${s1Base}/api/blobs/${group.author_epub_key}`, {
      headers: { 'x-marge-capability': joinedJson.capability_token! },
    });
    expect(okRes.status).toBe(200);

    const kicked = await fetch(`${s1Base}/api/groups/${group.id}/members/s1-guest`, {
      method: 'DELETE',
      headers: bearer(host.token),
    });
    expect(kicked.status).toBe(200);

    const denied = await fetch(`${s1Base}/api/blobs/${group.author_epub_key}`, {
      headers: { 'x-marge-capability': joinedJson.capability_token! },
    });
    expect(denied.status).toBe(404);
  });

  it('fails closed on unsigned revisions and gates free-tier editorial writes', async () => {
    const host = account('s1-rev-host@example.com');
    const group = betaGroup(host.id); // author_pass, no JWK enrolled
    const payload = {
      cts_hash: 's1-draft2',
      shingle_signature: [4, 5],
      author_epub_key: 's1-draft2.epub',
      label: 'Draft 2',
    };
    const unsigned = await fetch(`${s1Base}/api/groups/${group.id}/revisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(unsigned.status).toBe(401);

    const freeGroup = betaGroup(host.id, { plan_tier: 'free' });
    const freePost = await fetch(`${s1Base}/api/groups/${freeGroup.id}/revisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify(payload),
    });
    expect(freePost.status).toBe(403);
    expect(await freePost.json()).toMatchObject({ code: 'UPGRADE_REQUIRED' });
  });

  it('surfaces checkpoint note_text to the host only', async () => {
    const host = account('s1-cp-host@example.com');
    const reader = account('s1-cp-reader@example.com');
    const group = betaGroup(host.id);
    s1Server.repo.upsertMember(group.id, reader.id, { display_name: 'Reader' });

    const created = await fetch(`${s1Base}/api/groups/${group.id}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({ chapter_index: 0, prompt_text: 'Hook landed?' }),
    });
    expect(created.status).toBe(201);
    const poll = (await created.json()) as { id: string };

    const responded = await fetch(
      `${s1Base}/api/groups/${group.id}/checkpoints/${poll.id}/respond`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
        body: JSON.stringify({
          user_id: 'spoofed-victim',
          choice: 'Landed well',
          note_text: 'The opening image stayed with me',
        }),
      }
    );
    expect(responded.status).toBe(200);

    const generic = (await (
      await fetch(`${s1Base}/api/groups/${group.id}/checkpoints`, {
        headers: bearer(reader.token),
      })
    ).json()) as { checkpoints: Array<Record<string, unknown>> };
    expect(JSON.stringify(generic)).not.toContain('stayed with me');

    const hostView = await fetch(
      `${s1Base}/api/groups/${group.id}/checkpoints/${poll.id}/responses`,
      { headers: bearer(host.token) }
    );
    expect(hostView.status).toBe(200);
    const hostJson = (await hostView.json()) as {
      responses: Array<{ user_id: string; choice: string; note_text: string | null }>;
    };
    expect(hostJson.responses).toHaveLength(1);
    expect(hostJson.responses[0]).toMatchObject({
      user_id: reader.id,
      choice: 'Landed well',
      note_text: 'The opening image stayed with me',
    });

    const readerView = await fetch(
      `${s1Base}/api/groups/${group.id}/checkpoints/${poll.id}/responses`,
      { headers: bearer(reader.token) }
    );
    expect(readerView.status).toBe(403);
  });

  it('gates telemetry reads/writes to host-editorial and members in auth mode', async () => {
    const host = account('s1-tel-host@example.com');
    const outsider = account('s1-tel-outsider@example.com');
    const group = betaGroup(host.id);

    const telGet = await fetch(`${s1Base}/api/groups/${group.id}/telemetry`, {
      headers: bearer(outsider.token),
    });
    expect(telGet.status).toBe(403);

    const telPost = await fetch(`${s1Base}/api/groups/${group.id}/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(outsider.token) },
      body: JSON.stringify({ entries: [{ block_index: 1, dwell_ms: 1000, reread_count: 0 }] }),
    });
    expect(telPost.status).toBe(403);
  });

  it('persists revision migration sidecars and applies host triage rules (S2)', async () => {
    const host = account('s1-mig-host@example.com');
    const member = account('s1-mig-member@example.com');
    const group = betaGroup(host.id);
    s1Server.repo.upsertMember(group.id, host.id, { display_name: 'Host' });
    s1Server.repo.upsertMember(group.id, member.id, { display_name: 'Member' });

    const ann = await fetch(`${s1Base}/api/groups/${group.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(member.token) },
      body: JSON.stringify({
        id: 's1-ann-1',
        doc_hash: group.cts_hash,
        author_id: member.id,
        type: 'comment',
        body_text: 'This passage drags',
        anchor: { ...NOTE_ANCHOR, block_index: 3, start_offset: 0, end_offset: 5, exact: 'This ' },
        created_at: Date.now(),
      }),
    });
    expect(ann.status).toBe(200);

    const revRes = await fetch(`${s1Base}/api/groups/${group.id}/revisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        cts_hash: 's1-draft2',
        shingle_signature: [7],
        author_epub_key: 's1-draft2.epub',
        label: 'Draft 2',
      }),
    });
    expect(revRes.status).toBe(201);
    const revision = (await revRes.json()) as { id: number };

    const migRes = await fetch(
      `${s1Base}/api/groups/${group.id}/revisions/${revision.id}/migration`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
        body: JSON.stringify({
          summary: { total: 2, unchanged: 1, edited: 1, orphaned: 0 },
          items: [
            { annotation_id: 's1-ann-1', status: 'edited', resolved_block_index: 4 },
            { annotation_id: 'does-not-exist', status: 'unchanged', resolved_block_index: 0 },
          ],
        }),
      }
    );
    expect(migRes.status).toBe(201);
    expect(await migRes.json()).toMatchObject({ saved_items: 1 });

    const triage = s1Server.repo.listAnnotationTriage(group.id);
    expect(triage).toHaveLength(1);
    expect(triage[0]).toMatchObject({
      annotation_id: 's1-ann-1',
      migration_status: 'edited',
      resolved_block_index: 4,
      triage_status: null,
    });

    const intentionalNoNote = await fetch(
      `${s1Base}/api/groups/${group.id}/annotations/s1-ann-1/triage`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
        body: JSON.stringify({ status: 'intentional' }),
      }
    );
    expect(intentionalNoNote.status).toBe(400);

    const addressed = await fetch(`${s1Base}/api/groups/${group.id}/annotations/s1-ann-1/triage`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({ status: 'addressed' }),
    });
    expect(addressed.status).toBe(200);
    expect(s1Server.repo.listAnnotationTriage(group.id)[0].triage_status).toBe('addressed');

    const memberTriage = await fetch(
      `${s1Base}/api/groups/${group.id}/annotations/s1-ann-1/triage`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...bearer(member.token) },
        body: JSON.stringify({ status: 'open' }),
      }
    );
    expect(memberTriage.status).toBe(403);

    const fetched = await fetch(
      `${s1Base}/api/groups/${group.id}/revisions/${revision.id}/migration`,
      { headers: bearer(host.token) }
    );
    expect(fetched.status).toBe(200);
    const fetchedJson = (await fetched.json()) as { migration: { summary: unknown } | null };
    expect(fetchedJson.migration?.summary).toMatchObject({ edited: 1 });
  });

  it('deduplicates telemetry v2 batches and computes dossier medians (P1)', async () => {
    const host = account('s1-v2-host@example.com');
    const group = betaGroup(host.id);
    const readers = [
      account('s1-v2-r1@example.com'),
      account('s1-v2-r2@example.com'),
      account('s1-v2-r3@example.com'),
    ];
    for (const r of readers) {
      s1Server.repo.upsertMember(group.id, r.id, { display_name: r.id.slice(0, 6) });
    }

    const blocksSave = await fetch(`${s1Base}/api/groups/${group.id}/revision-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        cts_hash: group.cts_hash,
        blocks: [{ block_index: 5, chapter_index: 0, word_count: 100, block_hash: 'abc' }],
      }),
    });
    expect(blocksSave.status).toBe(200);

    const dwells = [100_000, 50_000, 5_000]; // 100w blocks -> 100, 50, 5 s/100w; median 50
    for (let i = 0; i < readers.length; i++) {
      const batchId = `batch-${i}`;
      const body = {
        cts_hash: group.cts_hash,
        batch_id: batchId,
        session_id: `sess-${i}`,
        install_id: `inst-${i}`,
        entries: [
          { block_index: 5, chapter_index: 0, word_count: 100, dwell_ms: dwells[i], reread_count: i === 0 ? 2 : 0 },
        ],
      };
      const first = await fetch(`${s1Base}/api/groups/${group.id}/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(readers[i].token) },
        body: JSON.stringify(body),
      });
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ applied: true });

      const replay = await fetch(`${s1Base}/api/groups/${group.id}/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(readers[i].token) },
        body: JSON.stringify(body),
      });
      expect(await replay.json()).toMatchObject({ applied: false });
    }

    // Progress for the funnel (current revision only).
    for (const r of readers) {
      await fetch(`${s1Base}/api/groups/${group.id}/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(r.token) },
        body: JSON.stringify({
          user_id: r.id,
          cts_hash: group.cts_hash,
          high_water_block: 9,
          total_blocks: 10,
          progress_pct: 95,
        }),
      });
    }

    const dossierRes = await fetch(`${s1Base}/api/groups/${group.id}/dossier`, {
      headers: bearer(host.token),
    });
    expect(dossierRes.status).toBe(200);
    const dossier = (await dossierRes.json()) as {
      funnel: Record<string, number>;
      blocks: Array<{ block_index: number; readers: number; median_sec_per_100w: number | null; reread_share: number | null }>;
      chapters: Array<{ chapter_index: number; readers: number; suppressed: boolean }>;
    };
    expect(dossier.funnel.joined).toBe(3);
    expect(dossier.funnel.started).toBe(3);
    expect(dossier.funnel.reached_end).toBe(0);
    const block5 = dossier.blocks.find((b) => b.block_index === 5);
    expect(block5?.readers).toBe(3);
    expect(block5?.median_sec_per_100w).toBeCloseTo(50, 5);
    expect(block5?.reread_share).toBeCloseTo(1 / 3, 5);
    // Only 100 exposed words in chapter 0 per reader -> chapter needs >=100: exactly 100 qualifies.
    expect(dossier.chapters[0]?.readers).toBe(3);

    const memberDossier = await fetch(`${s1Base}/api/groups/${group.id}/dossier`, {
      headers: bearer(readers[0].token),
    });
    expect(memberDossier.status).toBe(403);
  });

  it('stores structured form responses host-only (P1)', async () => {
    const host = account('s1-form-host@example.com');
    const reader = account('s1-form-reader@example.com');
    const group = betaGroup(host.id);
    s1Server.repo.upsertMember(group.id, reader.id, { display_name: 'Reader' });

    const created = await fetch(`${s1Base}/api/groups/${group.id}/forms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        kind: 'chapter',
        chapter_index: 0,
        title: 'Chapter 1 feedback',
        questions: [
          { id: 'never_lost', label: 'I never felt lost', type: 'scale', required: true },
          { id: 'carrying_question', label: 'What are you wondering now?', type: 'text' },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const form = (await created.json()) as { id: string };

    const responded = await fetch(`${s1Base}/api/groups/${group.id}/forms/${form.id}/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
      body: JSON.stringify({
        user_id: reader.id,
        answers: { never_lost: 4, carrying_question: 'Who sent the letter?' },
      }),
    });
    expect(responded.status).toBe(200);

    const hostView = await fetch(`${s1Base}/api/groups/${group.id}/forms/${form.id}/responses`, {
      headers: bearer(host.token),
    });
    expect(hostView.status).toBe(200);
    const hostJson = (await hostView.json()) as {
      responses: Array<{ user_id: string; answers: Record<string, unknown> }>;
    };
    expect(hostJson.responses[0]?.answers).toMatchObject({ never_lost: 4 });

    const readerView = await fetch(`${s1Base}/api/groups/${group.id}/forms/${form.id}/responses`, {
      headers: bearer(reader.token),
    });
    expect(readerView.status).toBe(403);
  });

  it('stores beta roles + confidentiality ack, closes access, nudges, blocks author self-verify (P2)', async () => {
    const host = account('s1-p2-host@example.com');
    const reader = account('s1-p2-reader@example.com');
    const group = betaGroup(host.id);

    const ackAt = Date.now();
    const joined = await fetch(`${s1Base}/api/groups/${group.id}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
      body: JSON.stringify({
        user_id: reader.id,
        display_name: 'Beta Reader',
        role: 'developmental',
        confidentiality_ack_at: ackAt,
      }),
    });
    expect(joined.status).toBe(200);
    const members = s1Server.repo.listMembers(group.id);
    const me = members.find((m) => m.user_id === reader.id);
    expect(me?.role).toBe('developmental');
    expect(me?.confidentiality_ack_at).toBe(ackAt);

    // Nudge: non-host denied, host ok and a notification lands in the reader inbox.
    const badNudge = await fetch(`${s1Base}/api/groups/${group.id}/nudge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
      body: JSON.stringify({ user_id: reader.id }),
    });
    expect(badNudge.status).toBe(403);
    const goodNudge = await fetch(`${s1Base}/api/groups/${group.id}/nudge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({ user_id: reader.id }),
    });
    expect(goodNudge.status).toBe(200);
    const inbox = s1Server.repo.listNotifications(reader.id);
    expect(inbox.notifications.some((n) => n.kind === 'nudge')).toBe(true);

    // Retest: seed an addressed annotation, host verdict is refused, reader's sticks.
    s1Server.repo.upsertAnnotation(
      group.id,
      group.cts_hash,
      reader.id,
      's1-p2-ann',
      { id: 's1-p2-ann', body_text: 'draggy here' },
      Date.now()
    );
    s1Server.repo.setAnnotationTriage(group.id, 's1-p2-ann', { status: 'addressed' }, host.id);

    const hostVerdict = await fetch(
      `${s1Base}/api/groups/${group.id}/annotations/s1-p2-ann/retest`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
        body: JSON.stringify({ user_id: host.id, verdict: 'fixed' }),
      }
    );
    expect(hostVerdict.status).toBe(403);

    const readerVerdict = await fetch(
      `${s1Base}/api/groups/${group.id}/annotations/s1-p2-ann/retest`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
        body: JSON.stringify({ user_id: reader.id, verdict: 'fixed' }),
      }
    );
    expect(readerVerdict.status).toBe(200);
    expect(s1Server.repo.listAnnotationTriage(group.id)[0]?.triage_status).toBe('verified');

    // Access window: closing it blocks new joins but existing members still resolve.
    const closed = await fetch(`${s1Base}/api/groups/${group.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({ access_until: Date.now() - 1000 }),
    });
    expect(closed.status).toBe(200);

    const lateJoin = await fetch(`${s1Base}/api/groups/${group.id}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'late-reader', display_name: 'Late' }),
    });
    expect(lateJoin.status).toBe(403);
    expect(await lateJoin.json()).toMatchObject({ code: 'ACCESS_CLOSED' });

    const reopened = await fetch(`${s1Base}/api/groups/${group.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({ access_until: null }),
    });
    expect(reopened.status).toBe(200);
    expect(s1Server.repo.getGroup(group.id)?.access_until).toBeNull();
  });

  it('does not mint a host capability for an unauthenticated host claim (R1)', async () => {
    const host = account('s1-imp-host@example.com');
    const group = betaGroup(host.id);

    const claimed = await fetch(`${s1Base}/api/groups/${group.id}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: host.id, display_name: 'Definitely The Host' }),
    });
    expect(claimed.status).toBe(200);
    const claimedJson = (await claimed.json()) as { capability_token?: string };
    expect(claimedJson.capability_token).toBeUndefined();

    // Guest e2e: new guest member -> capability -> bare GET group carries the key.
    const guestJoin = await fetch(`${s1Base}/api/groups/${group.id}/members/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 's1-guest-e2e', display_name: 'Guest E2E' }),
    });
    expect(guestJoin.status).toBe(200);
    const guestJson = (await guestJoin.json()) as { capability_token?: string };
    expect(guestJson.capability_token).toBeTruthy();

    const bareGroup = (await (
      await fetch(`${s1Base}/api/groups/${group.id}`, {
        headers: { 'x-marge-capability': guestJson.capability_token! },
      })
    ).json()) as Record<string, unknown>;
    expect(bareGroup.author_epub_key).toBe(group.author_epub_key);
    expect(bareGroup.cts_hash).toBe(group.cts_hash);

    // The capability alone never grants host powers (dossier stays session-only).
    const dossierWithCap = await fetch(`${s1Base}/api/groups/${group.id}/dossier`, {
      headers: { 'x-marge-capability': guestJson.capability_token! },
    });
    expect(dossierWithCap.status).toBe(403);
  });

  it('rejects outsider form/checkpoint responses and retest abuse (R1)', async () => {
    const host = account('s1-neg-host@example.com');
    const reader = account('s1-neg-reader@example.com');
    const outsider = account('s1-neg-outsider@example.com');
    const group = betaGroup(host.id);
    s1Server.repo.upsertMember(group.id, reader.id, { display_name: 'Reader' });

    const formRes = await fetch(`${s1Base}/api/groups/${group.id}/forms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        kind: 'chapter',
        chapter_index: 0,
        questions: [{ id: 'q1', label: 'Q', type: 'text' }],
      }),
    });
    const form = (await formRes.json()) as { id: string };
    const outsiderForm = await fetch(
      `${s1Base}/api/groups/${group.id}/forms/${form.id}/respond`,
      {
        method: 'POST',
        headers: bearer(outsider.token),
        body: JSON.stringify({ user_id: reader.id, answers: { q1: 'forged' } }),
      }
    );
    expect(outsiderForm.status).toBe(403);

    const cpRes = await fetch(`${s1Base}/api/groups/${group.id}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({ chapter_index: 0, prompt_text: 'Hook?' }),
    });
    const poll = (await cpRes.json()) as { id: string };
    const crossGroup = await fetch(
      `${s1Base}/api/groups/${group.id}/checkpoints/nope/respond`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
        body: JSON.stringify({ user_id: reader.id, choice: 'x' }),
      }
    );
    expect(crossGroup.status).toBe(404);
    const outsiderCp = await fetch(
      `${s1Base}/api/groups/${group.id}/checkpoints/${poll.id}/respond`,
      {
        method: 'POST',
        headers: bearer(outsider.token),
        body: JSON.stringify({ user_id: reader.id, choice: 'x' }),
      }
    );
    expect(outsiderCp.status).toBe(403);

    // Retest on a note that was never addressed -> 409, no state change.
    s1Server.repo.upsertAnnotation(
      group.id,
      group.cts_hash,
      reader.id,
      's1-neg-ann',
      { id: 's1-neg-ann', body_text: 'note' },
      Date.now()
    );
    const migRev = s1Server.repo.createRevision({
      group_id: group.id,
      cts_hash: 's1-neg-draft2',
      shingle_signature: [2],
      author_epub_key: 's1-neg-draft2.epub',
      label: 'Draft 2',
    });
    s1Server.repo.saveRevisionMigration({
      group_id: group.id,
      to_revision_id: migRev.id,
      summary: { total: 1, unchanged: 0, edited: 1, orphaned: 0 },
      items: [{ annotation_id: 's1-neg-ann', status: 'edited', resolved_block_index: 1 }],
      created_by: host.id,
    });
    const retestEarly = await fetch(
      `${s1Base}/api/groups/${group.id}/annotations/s1-neg-ann/retest`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(reader.token) },
        body: JSON.stringify({ user_id: reader.id, verdict: 'fixed' }),
      }
    );
    expect(retestEarly.status).toBe(409);
  });

  it('rejects edition-key overwrites and shadow-group manuscript keys (R1)', async () => {
    const host = account('s1-blob-host@example.com');
    const group = betaGroup(host.id);

    const edition = s1Server.repo.publishEdition({
      id: 's1-edition-1',
      cts_hash: 'ed-hash',
      title: 'Book',
      shingle_signature: [1],
      creator_name: 'Creator',
      edition_title: 'Commentary',
      description: null,
      track_kind: 'commentary',
      blob_key: 'edition-owned-key.zip',
      annotation_count: 1,
    });
    expect(edition.id).toBeTruthy();
    const overwrite = await fetch(`${s1Base}/api/blobs/edition-owned-key.zip`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/zip', ...bearer(host.token) },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(overwrite.status).toBe(409);

    const shadow = await fetch(`${s1Base}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        mode: 'author_beta',
        title: 'Shadow',
        cts_hash: 'shadow-hash',
        shingle_signature: [1],
        host_user_id: host.id,
        author_epub_key: group.author_epub_key,
      }),
    });
    expect(shadow.status).toBe(409);

    // Revision-level shadow: reusing another Circle's manuscript key on a
    // revision POST is also rejected (different cts_hash, so no retry excuse).
    const other = betaGroup(host.id);
    const shadowRev = await fetch(`${s1Base}/api/groups/${group.id}/revisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        cts_hash: 'shadow-rev-hash',
        shingle_signature: [3],
        author_epub_key: other.author_epub_key,
        label: 'Shadow rev',
      }),
    });
    expect(shadowRev.status).toBe(409);

    // Unrelated-group member hinting their OWN group must get 403 (authz against
    // the owning group), never the claimed-key 409.
    const outsider = account('s1-blob-outsider@example.com');
    s1Server.repo.upsertMember(other.id, outsider.id, { display_name: 'Outsider' });
    const hintedPut = await fetch(`${s1Base}/api/blobs/${group.author_epub_key}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/epub+zip',
        'x-marge-group-id': other.id,
        ...bearer(outsider.token),
      },
      body: new Uint8Array([9, 9]),
    });
    expect(hintedPut.status).toBe(403);
  });

  it('counts duplicate word-count blocks separately in chapter exposure (R1)', async () => {
    const host = account('s1-dup-host@example.com');
    const group = betaGroup(host.id);
    const readers = [
      account('s1-dup-r1@example.com'),
      account('s1-dup-r2@example.com'),
      account('s1-dup-r3@example.com'),
    ];
    for (const r of readers) s1Server.repo.upsertMember(group.id, r.id, { display_name: 'R' });

    await fetch(`${s1Base}/api/groups/${group.id}/revision-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(host.token) },
      body: JSON.stringify({
        cts_hash: group.cts_hash,
        blocks: [
          { block_index: 0, chapter_index: 0, word_count: 60 },
          { block_index: 1, chapter_index: 0, word_count: 60 },
        ],
      }),
    });

    for (let i = 0; i < readers.length; i++) {
      const res = await fetch(`${s1Base}/api/groups/${group.id}/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(readers[i].token) },
        body: JSON.stringify({
          cts_hash: group.cts_hash,
          batch_id: `dup-batch-${i}`,
          session_id: `dup-sess-${i}`,
          install_id: `dup-inst-${i}`,
          entries: [
            { block_index: 0, chapter_index: 0, word_count: 60, dwell_ms: 60_000, reread_count: 0 },
            { block_index: 1, chapter_index: 0, word_count: 60, dwell_ms: 60_000, reread_count: 0 },
          ],
        }),
      });
      expect(res.status).toBe(200);
    }

    const dossier = (await (
      await fetch(`${s1Base}/api/groups/${group.id}/dossier`, { headers: bearer(host.token) })
    ).json()) as { chapters: Array<{ chapter_index: number; readers: number; median_sec_per_100w: number | null }> };
    // 60+60=120 exposed words per reader (>=100 threshold): median (120s/120w*100)=100.
    expect(dossier.chapters).toHaveLength(1);
    expect(dossier.chapters[0]?.readers).toBe(3);
    expect(dossier.chapters[0]?.median_sec_per_100w).toBeCloseTo(100, 5);
  });
});
