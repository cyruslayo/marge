import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMargeServer } from './index';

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
});
