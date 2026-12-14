import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  decryptJson,
  encryptJson,
  generateGroupKey,
  isEncryptedEnvelope,
  type EncryptedEnvelope,
} from '../src/core/e2ee';
import type { Annotation } from '../src/core/types';
import type { SyncedAnnotationWire } from '../src/workers/syncClient';
import { toDeletionWire, toWireAnnotation } from '../src/ui/useGroupSync';
import { createMargeServer } from './index';

/**
 * E2EE sync smoke test: the real encrypted outer wire, end to end.
 *
 * Drives the exact presentation `useGroupSync`'s `encryptWire` produces —
 * routing fields plus the outer HLC/`deleted_at` in the clear, anchor context
 * blanked, and the inner annotation (body, full anchor) inside the AES-GCM
 * envelope — through the real HTTP handler with a real `fetch` POST and a
 * real delta pull. The server is zero-knowledge: it must store and redeliver
 * the envelope untouched, guard LWW on the outer HLC it can see, and never
 * see the plaintext body.
 *
 * Covers the full lifecycle a synced note actually travels: encrypted upsert,
 * encrypted deletion tombstone, a stale encrypted upsert that must not
 * resurrect the tombstone, and a fresh-HLC undo-restore upsert.
 */

// `synced_annotations.id` is a global PRIMARY KEY and the server's LWW guard
// keys on the annotation id alone (not id+group): reusing one annotation id
// across tests/groups with the same HLC ladder makes each test inherit the
// previous test's stored HLC/group — a tombstone left by one test stale-
// rejects the next test's writes. Group and annotation ids are therefore
// unique per test and per run.
const RUN_ID = randomUUID().slice(0, 8);

const DOC_HASH = 'e2ee-sync-doc';
const AUTHOR_ID = 'alice-e2ee';
const CREATED_AT = 1_700_000_000_000;
const DELETED_AT = 1_700_000_060_000;

// Distinctive plaintext sentinels: if any of these ever appear in an outer
// wire (POSTed or pulled), the envelope leaked.
const SECRET_BODY = 'E2EE-PLAINTEXT-BODY-do-not-leak';
const RESTORED_BODY = 'E2EE-PLAINTEXT-RESTORED-do-not-leak';
const SECRET_EXACT = 'E2EE-PLAINTEXT-EXACT-do-not-leak';
const SECRET_PREFIX = 'E2EE-PLAINTEXT-PREFIX-do-not-leak';
const SECRET_SUFFIX = 'E2EE-PLAINTEXT-SUFFIX-do-not-leak';

const HLC_V1 = '001700000000000-0001-local-device';
const HLC_DELETE = '001700000000000-0002-local-device';
const HLC_RESTORE = '001700000000000-0003-local-device';

interface EncryptedOuterWire {
  id: string;
  doc_hash: string;
  group_id: string;
  author_id: string;
  type: Annotation['type'];
  anchor: Annotation['anchor'];
  created_at: number;
  hlc?: string;
  deleted_at?: number;
  e2ee?: EncryptedEnvelope;
  seq?: number;
  body_text?: string;
}

describe('E2EE outer-wire sync (real server, real fetch)', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let groupKey: CryptoKey;

  const jsonHeaders = { 'Content-Type': 'application/json' };

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-e2ee-sync-test-'));
    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
      requireAuth: false,
    });
    baseUrl = `http://127.0.0.1:${await srv.start(0)}`;
    closeServer = srv.close;
    groupKey = (await generateGroupKey()).key;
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
        cts_hash: DOC_HASH,
        shingle_signature: [1, 2, 3],
        host_user_id: AUTHOR_ID,
      }),
    });
    expect(res.status).toBe(201);
  }

  /**
   * Mirrors `encryptWire` in `useGroupSync` exactly: the server sees routing
   * fields, the blanked anchor, and the outer HLC/`deleted_at` it needs for
   * LWW — the inner wire exists only inside the envelope.
   */
  async function encryptWire(
    wire: SyncedAnnotationWire
  ): Promise<EncryptedOuterWire> {
    const envelope = await encryptJson(groupKey, wire);
    return {
      id: wire.id,
      doc_hash: wire.doc_hash,
      group_id: wire.group_id,
      author_id: wire.author_id,
      type: wire.type,
      anchor: {
        ...wire.anchor,
        exact: '',
        prefix: '',
        suffix: '',
      },
      created_at: wire.created_at,
      ...(wire.hlc ? { hlc: wire.hlc } : {}),
      ...(wire.deleted_at ? { deleted_at: wire.deleted_at } : {}),
      e2ee: envelope,
    };
  }

  function makeAnnotation(
    groupId: string,
    annotationId: string,
    overrides: Partial<Annotation> = {}
  ): Annotation {
    return {
      id: annotationId,
      doc_hash: DOC_HASH,
      group_id: groupId,
      author_id: AUTHOR_ID,
      type: 'comment',
      anchor: {
        source_cts_hash: DOC_HASH,
        block_index: 4,
        start_offset: 0,
        end_offset: 18,
        relative_progress: 0.2,
        exact: SECRET_EXACT,
        prefix: SECRET_PREFIX,
        suffix: SECRET_SUFFIX,
      },
      body_text: SECRET_BODY,
      created_at: CREATED_AT,
      hlc: HLC_V1,
      ...overrides,
    };
  }

  async function postAnnotation(
    groupId: string,
    outer: EncryptedOuterWire
  ): Promise<{ seq: number }> {
    const res = await fetch(`${baseUrl}/api/groups/${groupId}/annotations`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(outer),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { seq: number };
  }

  async function pullDelta(groupId: string, sinceSeq = 0) {
    const res = await fetch(
      `${baseUrl}/api/groups/${groupId}/annotations?since_seq=${sinceSeq}`
    );
    expect(res.status).toBe(200);
    return (await res.json()) as {
      annotations: EncryptedOuterWire[];
      latest_seq: number;
    };
  }

  /**
   * Post-mutation assertions read the full GET (no `since_seq`), so they
   * never depend on a delta cursor position — only on awaited POSTs having
   * committed. The delta endpoint itself is exercised explicitly in the
   * upsert test below.
   */
  async function pullOuter(groupId: string, annotationId: string): Promise<EncryptedOuterWire> {
    const res = await fetch(`${baseUrl}/api/groups/${groupId}/annotations`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { annotations: EncryptedOuterWire[] };
    const found = body.annotations.find((a) => a.id === annotationId);
    expect(found, `annotation ${annotationId} present in full pull`).toBeTruthy();
    return found!;
  }

  /** Assert an outer wire carries the envelope and no plaintext anywhere. */
  function expectNoPlaintext(outer: EncryptedOuterWire): void {
    expect(isEncryptedEnvelope(outer.e2ee)).toBe(true);
    expect(outer.body_text).toBeUndefined();
    expect(outer.anchor.exact).toBe('');
    expect(outer.anchor.prefix).toBe('');
    expect(outer.anchor.suffix).toBe('');
    const serialized = JSON.stringify(outer);
    expect(serialized).not.toContain(SECRET_BODY);
    expect(serialized).not.toContain(RESTORED_BODY);
    expect(serialized).not.toContain(SECRET_EXACT);
    expect(serialized).not.toContain(SECRET_PREFIX);
    expect(serialized).not.toContain(SECRET_SUFFIX);
  }

  async function decryptOuter(outer: EncryptedOuterWire): Promise<SyncedAnnotationWire> {
    expect(isEncryptedEnvelope(outer.e2ee)).toBe(true);
    return decryptJson<SyncedAnnotationWire>(groupKey, outer.e2ee!);
  }

  it('round-trips an encrypted upsert: envelope stored verbatim, inner body/anchor/hlc survive', async () => {
    const gid = `e2ee-sync-upsert-${RUN_ID}`;
    await createTestGroup(gid);
    const ann = makeAnnotation(gid, `e2ee-ann-upsert-${RUN_ID}`);

    const inner = toWireAnnotation(ann);
    const outer = await encryptWire(inner);

    // The outer presentation is exactly the routing surface plus the envelope.
    expect(outer).toMatchObject({
      id: ann.id,
      doc_hash: DOC_HASH,
      group_id: gid,
      author_id: AUTHOR_ID,
      type: 'comment',
      created_at: CREATED_AT,
      hlc: HLC_V1,
    });
    expect(outer.anchor).toEqual({ ...ann.anchor, exact: '', prefix: '', suffix: '' });
    expectNoPlaintext(outer);

    const posted = await postAnnotation(gid, outer);
    expect(posted.seq).toBeGreaterThan(0);

    // Real delta pull (fresh cursor since_seq=0): the server redelivers the
    // outer wire untouched, at the seq the POST returned.
    const delta = await pullDelta(gid, 0);
    expect(delta.latest_seq).toBe(posted.seq);
    expect(delta.annotations).toHaveLength(1);
    const pulled = delta.annotations[0];
    expect(pulled.id).toBe(ann.id);
    expect(pulled.seq).toBe(posted.seq);
    expect(pulled.hlc).toBe(HLC_V1);
    expect(pulled.group_id).toBe(gid);
    expectNoPlaintext(pulled);

    const decrypted = await decryptOuter(pulled);
    expect(decrypted.body_text).toBe(SECRET_BODY);
    expect(decrypted.anchor).toEqual(ann.anchor);
    expect(decrypted.hlc).toBe(HLC_V1);
    expect(decrypted.id).toBe(ann.id);
    expect(decrypted.author_id).toBe(AUTHOR_ID);
    expect(decrypted.created_at).toBe(CREATED_AT);
    expect(decrypted.deleted_at).toBeUndefined();
  });

  it('syncs an encrypted deletion tombstone and the outer-HLC LWW guard rejects a stale encrypted upsert', async () => {
    const gid = `e2ee-sync-delete-${RUN_ID}`;
    await createTestGroup(gid);
    const ann = makeAnnotation(gid, `e2ee-ann-delete-${RUN_ID}`);

    const upsertOuter = await encryptWire(toWireAnnotation(ann));
    const upsertPosted = await postAnnotation(gid, upsertOuter);

    // Inner tombstone: fresh HLC strictly above the note's own, no body.
    const deletionInner = toDeletionWire(ann, { now: DELETED_AT, hlc: HLC_DELETE });
    expect(deletionInner.hlc).toBe(HLC_DELETE);
    expect(deletionInner.hlc! > HLC_V1).toBe(true);
    expect(deletionInner.deleted_at).toBe(DELETED_AT);
    expect(deletionInner.body_text).toBeUndefined();

    const deletionOuter = await encryptWire(deletionInner);
    // The server guards LWW on the outer HLC/deleted_at — it cannot read the envelope.
    expect(deletionOuter.hlc).toBe(HLC_DELETE);
    expect(deletionOuter.deleted_at).toBe(DELETED_AT);
    expectNoPlaintext(deletionOuter);

    const deletePosted = await postAnnotation(gid, deletionOuter);
    // A genuinely accepted write advances the group's seq; a silent LWW
    // no-op would hand back the previous seq instead.
    expect(deletePosted.seq).toBeGreaterThan(upsertPosted.seq);

    const pulledDelete = await pullOuter(gid, ann.id);
    expect(pulledDelete.hlc).toBe(HLC_DELETE);
    expect(pulledDelete.deleted_at).toBe(DELETED_AT);
    expectNoPlaintext(pulledDelete);

    const tombstone = await decryptOuter(pulledDelete);
    expect(tombstone.deleted_at).toBe(DELETED_AT);
    expect(tombstone.hlc).toBe(HLC_DELETE);
    expect(tombstone.body_text).toBeUndefined();

    // A stale retried upsert (the pre-delete outer wire, HLC_V1) must not
    // resurrect the note: the guard only ever saw the outer HLCs.
    const beforeStale = await pullDelta(gid, 0);
    const stalePosted = await postAnnotation(gid, upsertOuter);
    const afterStale = await pullDelta(gid, 0);
    expect(stalePosted.seq).toBe(deletePosted.seq);
    expect(afterStale.latest_seq).toBe(beforeStale.latest_seq);

    const pulledStale = await pullOuter(gid, ann.id);
    expect(pulledStale.hlc).toBe(HLC_DELETE);
    expect(pulledStale.deleted_at).toBe(DELETED_AT);
    expectNoPlaintext(pulledStale);
    const afterStaleInner = await decryptOuter(pulledStale);
    expect(afterStaleInner.deleted_at).toBe(DELETED_AT);
    expect(afterStaleInner.body_text).toBeUndefined();
  });

  it('restores via a fresh-HLC encrypted upsert (undo), and a replayed encrypted delete cannot re-tombstone it', async () => {
    const gid = `e2ee-sync-restore-${RUN_ID}`;
    await createTestGroup(gid);
    const ann = makeAnnotation(gid, `e2ee-ann-restore-${RUN_ID}`);

    const upsertPosted = await postAnnotation(
      gid,
      await encryptWire(toWireAnnotation(ann))
    );

    const deletionOuter = await encryptWire(
      toDeletionWire(ann, { now: DELETED_AT, hlc: HLC_DELETE })
    );
    const deletePosted = await postAnnotation(gid, deletionOuter);
    expect(deletePosted.seq).toBeGreaterThan(upsertPosted.seq);
    expect((await pullOuter(gid, ann.id)).deleted_at).toBe(DELETED_AT);

    // Undo-restore: the full note again, under a fresh HLC above the tombstone's.
    const restoredAnn = makeAnnotation(gid, ann.id, {
      body_text: RESTORED_BODY,
      hlc: HLC_RESTORE,
    });
    const restoreOuter = await encryptWire(toWireAnnotation(restoredAnn));
    expect(restoreOuter.hlc).toBe(HLC_RESTORE);
    expect(restoreOuter.deleted_at).toBeUndefined();
    expectNoPlaintext(restoreOuter);

    const restorePosted = await postAnnotation(gid, restoreOuter);
    expect(restorePosted.seq).toBeGreaterThan(deletePosted.seq);

    const pulled = await pullOuter(gid, ann.id);
    expect(pulled.hlc).toBe(HLC_RESTORE);
    expect(pulled.deleted_at).toBeUndefined();
    expectNoPlaintext(pulled);

    const decrypted = await decryptOuter(pulled);
    expect(decrypted.deleted_at).toBeUndefined();
    expect(decrypted.body_text).toBe(RESTORED_BODY);
    expect(decrypted.anchor).toEqual(restoredAnn.anchor);
    expect(decrypted.hlc).toBe(HLC_RESTORE);

    // The original delete redelivered (lost response, outbox retry) loses to
    // the newer restore on the outer HLC alone.
    const replayPosted = await postAnnotation(gid, deletionOuter);
    expect(replayPosted.seq).toBe(restorePosted.seq);
    const afterReplay = await pullOuter(gid, ann.id);
    expect(afterReplay.hlc).toBe(HLC_RESTORE);
    expect(afterReplay.deleted_at).toBeUndefined();
    const replayInner = await decryptOuter(afterReplay);
    expect(replayInner.body_text).toBe(RESTORED_BODY);
  });
});
