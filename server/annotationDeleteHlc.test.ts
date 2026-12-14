import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMargeServer } from './index';

/**
 * Regression coverage for HLC-safe deletions.
 *
 * The tombstone HLC is the LWW version of a delete: it must be preserved on the
 * stored row (never overwritten with null), a stale upsert retried after a
 * delete must not resurrect the note, and a replayed delete must not erase a
 * newer undo-restore. Equal HLCs resolve tombstone-wins; equal-HLC same-kind
 * redelivery is an idempotent no-op (same seq back, state unchanged).
 */

interface WireAnnotation {
  id: string;
  body_text?: string;
  deleted_at?: number;
  hlc?: string;
  seq?: number;
  [key: string]: unknown;
}

describe('annotation deletion HLC (server)', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  const jsonHeaders = { 'Content-Type': 'application/json' };

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-delete-hlc-test-'));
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

  async function createTestGroup(id: string): Promise<void> {
    const res = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: jsonHeaders,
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

  function upsertPayload(id: string, body: string, hlc: string): Record<string, unknown> {
    return {
      id,
      doc_hash: 'doc-delete-hlc',
      author_id: 'alice',
      type: 'comment',
      anchor: {
        source_cts_hash: 'doc-delete-hlc',
        block_index: 0,
        start_offset: 0,
        end_offset: 1,
        relative_progress: 0,
        exact: 'x',
        prefix: '',
        suffix: '',
      },
      body_text: body,
      hlc,
      created_at: 1000,
    };
  }

  /** Mirrors the real deletion wire: fresh HLC greater than the note's, no body. */
  function deletionPayload(id: string, hlc: string): Record<string, unknown> {
    const { body_text: _body, ...rest } = upsertPayload(id, '', hlc);
    return { ...rest, deleted_at: 2000 };
  }

  async function postAnnotation(
    groupId: string,
    payload: Record<string, unknown>
  ): Promise<{ seq: number }> {
    const res = await fetch(`${baseUrl}/api/groups/${groupId}/annotations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { seq: number };
  }

  async function getAnnotation(groupId: string, id: string): Promise<WireAnnotation> {
    const res = await fetch(`${baseUrl}/api/groups/${groupId}/annotations`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { annotations: WireAnnotation[] };
    const found = body.annotations.find((a) => a.id === id);
    expect(found, `annotation ${id} present`).toBeTruthy();
    return found!;
  }

  it('rejects a stale retried upsert after a delete (no resurrection)', async () => {
    const gid = 'delete-hlc-stale-upsert';
    await createTestGroup(gid);

    await postAnnotation(gid, upsertPayload('ann-a', 'v2', '001700000000000-0002-alice'));
    await postAnnotation(gid, deletionPayload('ann-a', '001700000000000-0003-alice'));
    // Stale retry of the pre-delete write, as an outbox redelivery would send it.
    await postAnnotation(gid, upsertPayload('ann-a', 'v1-stale', '001700000000000-0001-alice'));

    const ann = await getAnnotation(gid, 'ann-a');
    expect(ann.deleted_at).toBe(2000);
    expect(ann.body_text).not.toBe('v1-stale');
  });

  it('rejects a replayed stale delete after a newer undo-restore', async () => {
    const gid = 'delete-hlc-stale-delete';
    await createTestGroup(gid);

    await postAnnotation(gid, upsertPayload('ann-b', 'v2', '001700000000000-0002-alice'));
    await postAnnotation(gid, deletionPayload('ann-b', '001700000000000-0003-alice'));
    // Undo-restore is a new write with a fresh, greater HLC.
    await postAnnotation(gid, upsertPayload('ann-b', 'v3-restored', '001700000000000-0004-alice'));
    // The original delete is redelivered (response lost, outbox retry).
    await postAnnotation(gid, deletionPayload('ann-b', '001700000000000-0003-alice'));

    const ann = await getAnnotation(gid, 'ann-b');
    expect(ann.deleted_at).toBeUndefined();
    expect(ann.body_text).toBe('v3-restored');
  });

  it('is idempotent under duplicate delivery of upserts and deletes', async () => {
    const gid = 'delete-hlc-duplicates';
    await createTestGroup(gid);

    const upsert = upsertPayload('ann-c', 'v1', '001700000000000-0001-alice');
    const firstUpsert = await postAnnotation(gid, upsert);
    const dupUpsert = await postAnnotation(gid, upsert);
    expect(dupUpsert.seq).toBe(firstUpsert.seq);

    const deletion = deletionPayload('ann-c', '001700000000000-0002-alice');
    const firstDelete = await postAnnotation(gid, deletion);
    const dupDelete = await postAnnotation(gid, deletion);
    expect(dupDelete.seq).toBe(firstDelete.seq);

    const ann = await getAnnotation(gid, 'ann-c');
    expect(ann.deleted_at).toBe(2000);
  });

  it('resolves equal HLCs tombstone-wins in both delivery orders', async () => {
    const gid = 'delete-hlc-equal';
    await createTestGroup(gid);
    const hlc = '001700000000000-0007-alice';

    await postAnnotation(gid, upsertPayload('ann-d', 'v1', hlc));
    // A delete carrying the very same HLC wins the tie.
    await postAnnotation(gid, deletionPayload('ann-d', hlc));
    let ann = await getAnnotation(gid, 'ann-d');
    expect(ann.deleted_at).toBe(2000);

    // The upsert redelivered at the same HLC must not resurrect it.
    await postAnnotation(gid, upsertPayload('ann-d', 'v1-again', hlc));
    ann = await getAnnotation(gid, 'ann-d');
    expect(ann.deleted_at).toBe(2000);
    expect(ann.body_text).not.toBe('v1-again');
  });

  it('preserves the greatest HLC across a legacy HLC-less delete', async () => {
    const gid = 'delete-hlc-legacy';
    await createTestGroup(gid);

    await postAnnotation(gid, upsertPayload('ann-e', 'v2', '001700000000000-0002-alice'));
    // Older clients delete without an HLC. The write still lands, but it must not
    // erase the stored HLC — otherwise the stale retry below would resurrect.
    const legacyDelete = deletionPayload('ann-e', '001700000000000-0003-alice');
    const { hlc: _hlc, ...legacy } = legacyDelete;
    await postAnnotation(gid, legacy);
    await postAnnotation(gid, upsertPayload('ann-e', 'v1-stale', '001700000000000-0001-alice'));

    const ann = await getAnnotation(gid, 'ann-e');
    expect(ann.deleted_at).toBe(2000);
    expect(ann.body_text).not.toBe('v1-stale');
  });

  it('rejects an HLC-less stale upsert after an HLC tombstone', async () => {
    const gid = 'delete-hlc-hlcless-upsert';
    await createTestGroup(gid);

    await postAnnotation(gid, upsertPayload('ann-g', 'v2', '001700000000000-0002-alice'));
    await postAnnotation(gid, deletionPayload('ann-g', '001700000000000-0003-alice'));
    // A stale retry from a client that never minted an HLC for the upsert.
    const { hlc: _hlc, ...hlclessUpsert } = upsertPayload('ann-g', 'v1-stale-hlcless', '');
    await postAnnotation(gid, hlclessUpsert);

    const ann = await getAnnotation(gid, 'ann-g');
    expect(ann.deleted_at).toBe(2000);
    expect(ann.body_text).not.toBe('v1-stale-hlcless');
  });

  it('still accepts an HLC-less delete on an upsert, including after a newer undo', async () => {
    const gid = 'delete-hlc-hlcless-delete';
    await createTestGroup(gid);

    await postAnnotation(gid, upsertPayload('ann-h', 'v1', '001700000000000-0001-alice'));
    // Legacy allowance: an HLC-less delete landing on an upsert still works.
    const { hlc: _delHlc, ...hlclessDelete } = deletionPayload(
      'ann-h',
      '001700000000000-0002-alice'
    );
    await postAnnotation(gid, hlclessDelete);
    let ann = await getAnnotation(gid, 'ann-h');
    expect(ann.deleted_at).toBe(2000);

    // Undo-restore wins over the HLC-bearing tombstone rules above, but a
    // subsequent HLC-less delete is still arrival-ordered (legacy allowance):
    // it cannot be ordered against the undo, so it lands and preserves the
    // greatest HLC stored.
    await postAnnotation(gid, upsertPayload('ann-h', 'v2-restored', '001700000000000-0003-alice'));
    ann = await getAnnotation(gid, 'ann-h');
    expect(ann.body_text).toBe('v2-restored');
    await postAnnotation(gid, hlclessDelete);
    ann = await getAnnotation(gid, 'ann-h');
    expect(ann.deleted_at).toBe(2000);
  });

  it('accepts a delete whose HLC is greater than the stored upsert', async () => {
    const gid = 'delete-hlc-fresh';
    await createTestGroup(gid);

    await postAnnotation(gid, upsertPayload('ann-f', 'v1', '001700000000000-0001-alice'));
    const saved = await postAnnotation(
      gid,
      deletionPayload('ann-f', '001700000000000-0009-alice')
    );
    expect(saved.seq).toBeGreaterThan(1);

    const ann = await getAnnotation(gid, 'ann-f');
    expect(ann.deleted_at).toBe(2000);
    expect(ann.hlc).toBe('001700000000000-0009-alice');
  });
});
