import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createMargeServer } from './index';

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

function connectSocket(wsBase: string, groupId: string, userId: string): Promise<TestSocket> {
  const ws = new WebSocket(
    `${wsBase}/ws?groupId=${encodeURIComponent(groupId)}&userId=${encodeURIComponent(userId)}`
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

describe('Marge Sync, Blob, AI & Paystack Server', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const testSecret = 'sk_test_marge_hmac_secret_12345';

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-server-test-'));
    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
    });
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

  it('produces grounded AI synthesis JSON for book_club and author_editorial', async () => {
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

    await fetch(`${baseUrl}/api/groups/${group.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'ann-ph-1',
        doc_hash: 'hash-ph',
        author_id: 'reader-1',
        type: 'comment',
        anchor: { block_index: 7, exact: 'Things started to fall apart at home.' },
        body_text: 'Chilling opening line.',
        created_at: Date.now(),
      }),
    });

    const clubRes = await fetch(`${baseUrl}/api/groups/${group.id}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'book_club',
        chapterTitle: 'Breaking Gods',
        hotspots: [{ local_block_index: 7, distinct_authors: 2, annotation_count: 3 }],
      }),
    });
    expect(clubRes.status).toBe(200);
    const clubJson = (await clubRes.json()) as {
      mode: string;
      prompts: Array<{
        topic_title: string;
        discussion_question: string;
        hands_on_nudge: string;
        cts_anchor: { block_index: number; exact: string };
        referenced_annotation_ids: string[];
      }>;
    };
    expect(clubJson.mode).toBe('book_club');
    expect(clubJson.prompts.length).toBeGreaterThan(0);
    expect(clubJson.prompts[0].topic_title).toBeTruthy();
    expect(clubJson.prompts[0].discussion_question).toBeTruthy();
    expect(clubJson.prompts[0].hands_on_nudge).toBeTruthy();
    expect(clubJson.prompts[0].cts_anchor.block_index).toBe(7);
    expect(clubJson.prompts[0].referenced_annotation_ids).toContain('ann-ph-1');

    const editorialRes = await fetch(`${baseUrl}/api/groups/${group.id}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'author_editorial',
        chapterTitle: 'Breaking Gods',
        hotspots: [{ local_block_index: 7, distinct_authors: 2, annotation_count: 3 }],
      }),
    });
    expect(editorialRes.status).toBe(200);
    const editorialJson = (await editorialRes.json()) as {
      mode: string;
      editorial_summary?: string;
      insights?: Array<{ category: string; title: string; detail: string }>;
    };
    expect(editorialJson.mode).toBe('author_editorial');
    expect(editorialJson.editorial_summary).toBeTruthy();
    expect(editorialJson.insights?.length).toBeGreaterThan(0);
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
        body: JSON.stringify({ id, doc_hash: 'hash-sum', author_id: authorId, created_at: createdAt, ...extra }),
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
        body: JSON.stringify({ id, doc_hash: 'hash-ex', author_id: authorId, created_at: since + 1000 }),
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
});
