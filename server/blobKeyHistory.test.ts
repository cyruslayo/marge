import crypto from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServerRepository, type ServerRepository } from './db';
import { createMargeServer } from './index';

/**
 * Regression tests for the blob-key first-wins misattribution hole:
 *
 * `claimBlobKey(K, B)` used to record B in `group_blob_keys` even when its
 * `UPDATE blob_objects ... WHERE group_id IS NULL` claimed 0 rows because K
 * already belonged to A. When A's blob_objects claim existed but its
 * history row lagged (or never existed), that inserted B as the first —
 * and only — history mapping, so `findGroupsByBlobKey(K)` resolved to B
 * and B's members could read A's manuscript.
 *
 * `claimBlobKey` must now record history only when (a) no blob_objects row
 * exists, (b) the UPDATE actually claimed an unclaimed row, or (c) the row
 * already belongs to the claiming group. And `findGroupsByBlobKey` must
 * also resolve claimed blob_objects rows directly, so a lagged history
 * insert cannot hide (or steal) ownership.
 */

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeGroup(
  repo: ServerRepository,
  id: string,
  hostUserId: string,
  authorEpubKey: string | null
): void {
  repo.createGroup({
    id,
    mode: 'author_beta',
    title: `Circle ${id}`,
    cts_hash: `hash-${id}`,
    shingle_signature: [1, 2, 3],
    host_user_id: hostUserId,
    author_epub_key: authorEpubKey,
    plan_tier: 'author_pass',
    plan_expires_at: Date.now() + 3_600_000,
  });
}

describe('claimBlobKey / findGroupsByBlobKey (repository)', () => {
  it('claimed key owned by A: rival claim by B does not map the key to B', () => {
    const repo = createServerRepository(':memory:');
    try {
      const key = 'owned-by-a.epub';
      // A owns K solely through a claimed blob_objects row: A's live
      // manuscript pointer is a different key, so no group_blob_keys
      // history exists for K yet (the lagged-history case).
      makeGroup(repo, 'group-a', 'host-a', 'a-other.epub');
      makeGroup(repo, 'group-b', 'host-b', 'b-other.epub');
      repo.upsertMember('group-a', 'member-a', { display_name: 'A Member' });
      repo.upsertMember('group-b', 'member-b', { display_name: 'B Member' });
      repo.recordBlobObject({
        key,
        group_id: 'group-a',
        owner_user_id: 'host-a',
        bytes: 9,
        content_type: 'application/epub+zip',
      });

      // Claimed blob_objects row resolves even without history (see also
      // the dedicated test below).
      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);

      expect(() => repo.claimBlobKey(key, 'group-b')).not.toThrow();

      // No B history mapping, no ownership steal, still only A.
      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);
      expect(repo.findGroupsByBlobKey(key)).not.toContain('group-b');
      expect(repo.getBlobObject(key)?.group_id).toBe('group-a');

      // A B member does not gain manuscript access through the key:
      // no resolved group for K has the B member as a member.
      expect(repo.isMember('group-b', 'member-b')).toBe(true);
      expect(
        repo.findGroupsByBlobKey(key).some((g) => repo.isMember(g, 'member-b'))
      ).toBe(false);
      expect(
        repo.findGroupsByBlobKey(key).some((g) => repo.isMember(g, 'member-a'))
      ).toBe(true);

      // Re-claiming by the owning group stays a harmless no-op attribution.
      expect(() => repo.claimBlobKey(key, 'group-a')).not.toThrow();
      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);
    } finally {
      repo.close();
    }
  });

  it('live manuscript key of A: rival claim by B leaves resolution at A only', () => {
    const repo = createServerRepository(':memory:');
    try {
      const key = 'a-manuscript.epub';
      makeGroup(repo, 'group-a', 'host-a', key);
      makeGroup(repo, 'group-b', 'host-b', 'b-manuscript.epub');
      repo.recordBlobObject({
        key,
        group_id: 'group-a',
        owner_user_id: 'host-a',
        bytes: 9,
        content_type: 'application/epub+zip',
      });

      repo.claimBlobKey(key, 'group-b');

      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);
      expect(repo.getBlobObject(key)?.group_id).toBe('group-a');
    } finally {
      repo.close();
    }
  });

  it('unclaimed blob key claimed by A works and resolves to A', () => {
    const repo = createServerRepository(':memory:');
    try {
      const key = 'unclaimed.epub';
      makeGroup(repo, 'group-a', 'host-a', 'a-other.epub');
      makeGroup(repo, 'group-b', 'host-b', 'b-other.epub');
      repo.recordBlobObject({
        key,
        group_id: null,
        owner_user_id: 'host-a',
        bytes: 9,
        content_type: 'application/epub+zip',
      });

      repo.claimBlobKey(key, 'group-a');

      expect(repo.getBlobObject(key)?.group_id).toBe('group-a');
      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);

      // A later rival claim must not steal it either.
      repo.claimBlobKey(key, 'group-b');
      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);
      expect(repo.getBlobObject(key)?.group_id).toBe('group-a');
    } finally {
      repo.close();
    }
  });

  it('key with no blob_objects row claimed by A records history and resolves to A', () => {
    const repo = createServerRepository(':memory:');
    try {
      const key = 'direct-seeded.epub';
      makeGroup(repo, 'group-a', 'host-a', 'a-other.epub');

      // No blob_objects row at all (direct-seeded manuscript file).
      expect(repo.getBlobObject(key)).toBeNull();
      repo.claimBlobKey(key, 'group-a');

      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);
    } finally {
      repo.close();
    }
  });

  it('claimed blob_objects row without history resolves via findGroupsByBlobKey', () => {
    const repo = createServerRepository(':memory:');
    try {
      const key = 'claimed-no-history.epub';
      // Neither the live group pointer, a revision, nor group_blob_keys
      // references this key — only the claimed blob_objects row does.
      makeGroup(repo, 'group-a', 'host-a', 'a-other.epub');
      repo.recordBlobObject({
        key,
        group_id: 'group-a',
        owner_user_id: 'host-a',
        bytes: 9,
        content_type: 'application/epub+zip',
      });

      expect(repo.findGroupsByBlobKey(key)).toEqual(['group-a']);
    } finally {
      repo.close();
    }
  });
});

describe('blob GET authorization after a rival claimBlobKey (real HTTP server)', () => {
  let tmpDir: string;
  let blobsDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let repo: ReturnType<typeof createMargeServer>['repo'];

  const key = 'http-owned-by-a.epub';
  const manuscriptBytes = 'HTTP-MANUSCRIPT-A';
  const groupA = 'http-group-a';
  const groupB = 'http-group-b';
  let memberAToken = '';
  let memberBToken = '';

  function makeAccount(label: string): { id: string; token: string } {
    const user = repo.upsertUserByEmail({ email: label });
    const token = `bk-token-${crypto.randomUUID()}`;
    repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-blob-key-history-'));
    blobsDir = path.join(tmpDir, 'blobs');
    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir,
      port: 0,
      requireAuth: true,
      rateLimitPerMinute: 0,
    });
    repo = srv.repo;
    baseUrl = `http://127.0.0.1:${await srv.start(0)}`;
    closeServer = srv.close;

    const hostA = makeAccount('bk-host-a@example.com');
    const memberA = makeAccount('bk-member-a@example.com');
    const hostB = makeAccount('bk-host-b@example.com');
    const memberB = makeAccount('bk-member-b@example.com');
    memberAToken = memberA.token;
    memberBToken = memberB.token;

    makeGroup(repo, groupA, hostA.id, key);
    makeGroup(repo, groupB, hostB.id, 'http-b-manuscript.epub');
    repo.upsertMember(groupA, hostA.id, { display_name: 'Host A' });
    repo.upsertMember(groupA, memberA.id, { display_name: 'Member A' });
    repo.upsertMember(groupB, hostB.id, { display_name: 'Host B' });
    repo.upsertMember(groupB, memberB.id, { display_name: 'Member B' });

    writeFileSync(path.join(blobsDir, key), manuscriptBytes);
    repo.recordBlobObject({
      key,
      group_id: groupA,
      owner_user_id: hostA.id,
      bytes: manuscriptBytes.length,
      content_type: 'application/epub+zip',
    });

    // The rival claim that used to misattribute the key to B.
    repo.claimBlobKey(key, groupB);
    expect(repo.findGroupsByBlobKey(key)).toEqual([groupA]);
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('signed-out blob GET is hidden as 404', async () => {
    const res = await fetch(`${baseUrl}/api/blobs/${key}`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(manuscriptBytes);
  });

  it('other-Circle member blob GET is hidden as 404 after the rival claim', async () => {
    const res = await fetch(`${baseUrl}/api/blobs/${key}`, {
      headers: { Authorization: `Bearer ${memberBToken}` },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(manuscriptBytes);
  });

  it('owner-Circle member blob GET returns the bytes', async () => {
    const res = await fetch(`${baseUrl}/api/blobs/${key}`, {
      headers: { Authorization: `Bearer ${memberAToken}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(manuscriptBytes);
  });
});
