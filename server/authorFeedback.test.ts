/**
 * Author Feedback Loop server tests.
 *
 * Auth model under test (requireAuth server): the session host is the
 * editor (prompt/digest management, response triage, feedback
 * transitions); session/capability members are readers (respond as
 * self only, block-unlock gated by stored progress, own responses and
 * feedback status only, published digests only); signed-in
 * non-members, signed-out callers, and archived Circles fail closed.
 */
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateSigningKeyPair, signPayload } from '../src/core/signing';
import { createMargeServer } from './index';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

interface Account {
  id: string;
  token: string;
}

type Actor = 'host' | 'member' | 'peer' | 'capability' | 'guest' | 'anon';

const BLOCK0_REV1 = 'The quick brown fox jumps over the lazy dog near the river bank today.';
const BLOCK1_REV1 = 'A quiet harbour repeated the same warning bell twice at dawn.';
const BLOCK0_REV2 = 'Morning light: the quick brown fox jumps over the lazy dog near the river bank today.';

function anchorFor(blockIndex: number, text: string, exact: string, withContext = false) {
  const start = text.indexOf(exact);
  const end = start + exact.length;
  return {
    block_index: blockIndex,
    start_offset: start,
    end_offset: end,
    exact,
    ...(withContext
      ? { prefix: text.slice(0, start).trim(), suffix: text.slice(end).trim() }
      : {}),
  };
}

describe('Author Feedback Loop server API', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let repo: ReturnType<typeof createMargeServer>['repo'];
  let host: Account;
  let member: Account;
  let peer: Account;
  let guest: Account;
  let groupSeq = 0;

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-author-feedback-'));
    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
      requireAuth: true,
      rateLimitPerMinute: 0,
    });
    repo = srv.repo;
    baseUrl = 'http://127.0.0.1:' + (await srv.start(0));
    closeServer = srv.close;
    host = makeAccount('af-host@example.com');
    member = makeAccount('af-member@example.com');
    peer = makeAccount('af-peer@example.com');
    guest = makeAccount('af-guest@example.com');
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeAccount(email: string): Account {
    const user = repo.upsertUserByEmail({ email });
    const token = 'af-token-' + crypto.randomUUID();
    repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  interface Fixture {
    groupId: string;
    rev1: string;
    rev2: string;
    hash1: string;
    hash2: string;
    capabilityToken: string;
  }

  function makeGroup(overrides: { host_public_jwk?: string } = {}): Fixture {
    groupSeq += 1;
    const n = groupSeq;
    const groupId = 'af-group-' + n;
    const hash1 = 'af-hash-' + n + '-1';
    const hash2 = 'af-hash-' + n + '-2';
    repo.createGroup({
      id: groupId,
      mode: 'author_beta',
      title: 'AF Circle ' + n,
      cts_hash: hash1,
      shingle_signature: [n],
      host_user_id: host.id,
      author_epub_key: 'af-key-' + n + '-1',
      plan_tier: 'author_pass',
      ...(overrides.host_public_jwk ? { host_public_jwk: overrides.host_public_jwk } : {}),
    });
    repo.upsertMember(groupId, host.id, { display_name: 'Host' });
    repo.upsertMember(groupId, member.id, { display_name: 'Member' });
    repo.upsertMember(groupId, peer.id, { display_name: 'Peer' });
    const rev1 = repo.createRevision({
      group_id: groupId,
      cts_hash: hash1,
      shingle_signature: [n],
      author_epub_key: 'af-key-' + n + '-1',
    });
    const rev2 = repo.createRevision({
      group_id: groupId,
      cts_hash: hash2,
      shingle_signature: [n + 100],
      author_epub_key: 'af-key-' + n + '-2',
    });
    const blocks = (hash: string) =>
      repo.saveRevisionBlocks(groupId, hash, [
        { block_index: 0, chapter_index: 0, word_count: 20 },
        { block_index: 1, chapter_index: 0, word_count: 20 },
        { block_index: 2, chapter_index: 0, word_count: 20 },
      ]);
    blocks(hash1);
    blocks(hash2);
    // Member has read through block 2; peer only through block 1.
    repo.upsertProgress(groupId, member.id, 4, 5, null, null, hash1);
    repo.upsertProgress(groupId, peer.id, 1, 5, null, null, hash1);
    const capabilityToken = repo.issueCapability(groupId, peer.id);
    return { groupId, rev1: String(rev1.id), rev2: String(rev2.id), hash1, hash2, capabilityToken };
  }

  function headersFor(fx: Fixture, actor: Actor): Record<string, string> {
    switch (actor) {
      case 'host':
        return { Authorization: 'Bearer ' + host.token };
      case 'member':
        return { Authorization: 'Bearer ' + member.token };
      case 'peer':
        return { Authorization: 'Bearer ' + peer.token };
      case 'guest':
        return { Authorization: 'Bearer ' + guest.token };
      case 'capability':
        return { 'x-marge-capability': fx.capabilityToken };
      case 'anon':
        return {};
    }
  }

  async function call(
    fx: Fixture,
    actor: Actor,
    pathname: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    return fetch(baseUrl + pathname, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headersFor(fx, actor),
        ...(init.headers ?? {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }

  async function createPrompt(
    fx: Fixture,
    overrides: Record<string, unknown> = {}
  ): Promise<{ status: number; body: any }> {
    const res = await call(fx, 'host', '/api/groups/' + fx.groupId + '/passage-prompts', {
      method: 'POST',
      body: {
        revision_id: fx.rev1,
        anchor: anchorFor(0, BLOCK0_REV1, 'quick brown fox'),
        question: 'Does this image land?',
        response_type: 'text',
        ...overrides,
      },
    });
    return { status: res.status, body: await res.json() };
  }

  it('creates prompts as host and rejects invalid anchors/config', async () => {
    const fx = makeGroup();
    const ok = await createPrompt(fx);
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('open');
    expect(ok.body.revision_id).toBe(fx.rev1);
    expect(ok.body.anchor.exact).toBe('quick brown fox');

    // Offsets must span the exact text.
    const badAnchor = await createPrompt(fx, {
      anchor: { block_index: 0, start_offset: 4, end_offset: 10, exact: 'quick brown fox' },
    });
    expect(badAnchor.status).toBe(400);

    // Block must exist in the stored revision block map.
    const badBlock = await createPrompt(fx, {
      anchor: { block_index: 99, start_offset: 0, end_offset: 5, exact: 'xxxxx' },
    });
    expect(badBlock.status).toBe(400);

    const badQuestion = await createPrompt(fx, { question: '   ' });
    expect(badQuestion.status).toBe(400);

    const badChoice = await createPrompt(fx, {
      response_type: 'single_choice',
      options: ['only-one'],
    });
    expect(badChoice.status).toBe(400);

    const dupChoice = await createPrompt(fx, {
      response_type: 'single_choice',
      options: ['a', 'a'],
    });
    expect(dupChoice.status).toBe(400);

    const badRating = await createPrompt(fx, {
      response_type: 'rating',
      rating_min: 5,
      rating_max: 1,
    });
    expect(badRating.status).toBe(400);

    const foreignRevision = await createPrompt(fx, { revision_id: '999999' });
    expect(foreignRevision.status).toBe(400);
  });

  it('resolves revision hash, numeric id and revision_number aliases to one canonical id', async () => {
    const fx = makeGroup();
    const revisions = repo.listRevisions(fx.groupId);
    const rev2Row = revisions.find((r) => String(r.id) === fx.rev2)!;
    expect(rev2Row).toBeDefined();

    // Current group.cts_hash (== rev2 cts_hash) must resolve to numeric rev2.
    const byCurrentHash = await createPrompt(fx, {
      revision_id: fx.hash2,
      anchor: anchorFor(0, BLOCK0_REV2, 'quick brown fox'),
    });
    expect(byCurrentHash.status).toBe(201);
    expect(byCurrentHash.body.revision_id).toBe(fx.rev2);

    const byNumeric = await createPrompt(fx, {
      revision_id: fx.rev2,
      anchor: anchorFor(1, BLOCK0_REV2, 'lazy dog'),
    });
    expect(byNumeric.status).toBe(201);
    expect(byNumeric.body.revision_id).toBe(fx.rev2);

    const byRevisionNumber = await createPrompt(fx, {
      revision_id: String(rev2Row.revision_number),
      anchor: anchorFor(2, BLOCK0_REV2, 'river bank'),
    });
    expect(byRevisionNumber.status).toBe(201);
    expect(byRevisionNumber.body.revision_id).toBe(fx.rev2);

    // Older revision hash also canonicalizes to its row's numeric id.
    const oldByHash = await createPrompt(fx, {
      revision_id: fx.hash1,
      anchor: anchorFor(0, BLOCK0_REV1, 'quick brown fox'),
    });
    expect(oldByHash.status).toBe(201);
    expect(oldByHash.body.revision_id).toBe(fx.rev1);

    const rev2Ids = [byCurrentHash.body.id, byNumeric.body.id, byRevisionNumber.body.id];
    for (const alias of [fx.rev2, fx.hash2, String(rev2Row.revision_number)]) {
      const list = await call(
        fx,
        'host',
        '/api/groups/' + fx.groupId + '/passage-prompts?revision_id=' + encodeURIComponent(alias)
      );
      expect(list.status, alias).toBe(200);
      const ids = ((await list.json()) as any).prompts.map((p: any) => p.id);
      for (const id of rev2Ids) expect(ids, alias).toContain(id);
      expect(ids).not.toContain(oldByHash.body.id);
    }
    for (const alias of [fx.rev1, fx.hash1]) {
      const list = await call(
        fx,
        'host',
        '/api/groups/' + fx.groupId + '/passage-prompts?revision_id=' + encodeURIComponent(alias)
      );
      expect(list.status, alias).toBe(200);
      const ids = ((await list.json()) as any).prompts.map((p: any) => p.id);
      expect(ids).toEqual([oldByHash.body.id]);
    }

    // Digest created via current hash form stores canonical rev2 + rev1 prev,
    // and assembles prompts stored under either numeric or hash-created forms.
    const digestRes = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: {
        id: 'af-alias-digest-' + fx.groupId,
        revision_id: fx.hash2,
        previous_revision_id: fx.hash1,
        old_text: 'the cat sat',
        new_text: 'the dog sat quickly',
      },
    });
    expect(digestRes.status).toBe(201);
    const digest = (await digestRes.json()) as any;
    expect(digest.revision_id).toBe(fx.rev2);
    expect(digest.previous_revision_id).toBe(fx.rev1);
    const citations = [
      ...digest.sections.what_changed,
      ...digest.sections.what_we_heard,
      ...digest.sections.still_open,
    ].map((i: any) => i.citation.kind + ':' + i.citation.id);
    for (const id of rev2Ids) expect(citations).toContain('prompt_result:' + id);
    expect(citations).not.toContain('prompt_result:' + oldByHash.body.id);

    // Omitted previous_revision_id still derives rev1 from hash-addressed rev2,
    // and digest filters work through both numeric and hash aliases.
    const digest2Res = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: { id: 'af-alias-digest-2-' + fx.groupId, revision_id: fx.rev2 },
    });
    expect(digest2Res.status).toBe(201);
    const digest2 = (await digest2Res.json()) as any;
    expect(digest2.revision_id).toBe(fx.rev2);
    expect(digest2.previous_revision_id).toBe(fx.rev1);

    for (const alias of [fx.rev2, fx.hash2]) {
      const list = await call(
        fx,
        'host',
        '/api/groups/' + fx.groupId + '/digests?revision_id=' + encodeURIComponent(alias)
      );
      expect(list.status, alias).toBe(200);
      const ids = ((await list.json()) as any).digests.map((d: any) => d.id);
      expect(ids, alias).toEqual(expect.arrayContaining([digest.id, digest2.id]));
    }
  });

  it('gates prompt creation/edit/close to the host', async () => {
    const fx = makeGroup();
    const { body } = await createPrompt(fx);
    const memberCreate = await call(fx, 'member', '/api/groups/' + fx.groupId + '/passage-prompts', {
      method: 'POST',
      body: {
        revision_id: fx.rev1,
        anchor: anchorFor(0, BLOCK0_REV1, 'quick brown fox'),
        question: 'hi',
        response_type: 'text',
      },
    });
    expect(memberCreate.status).toBe(403);
    const anonCreate = await call(fx, 'anon', '/api/groups/' + fx.groupId + '/passage-prompts', {
      method: 'POST',
      body: { question: 'hi' },
    });
    expect(anonCreate.status).toBe(401);

    const memberPatch = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + body.id,
      { method: 'PATCH', body: { status: 'closed' } }
    );
    expect(memberPatch.status).toBe(403);

    const hostPatch = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + body.id,
      { method: 'PATCH', body: { status: 'closed' } }
    );
    expect(hostPatch.status).toBe(200);
    expect((await hostPatch.json()).status).toBe('closed');
  });

  it('routes prompt deletion through host signature + Author Pass gates and cascades responses/feedback', async () => {
    const identity = await generateSigningKeyPair();
    const fx = makeGroup({ host_public_jwk: JSON.stringify(identity.publicJwk) });
    const promptBody = {
      revision_id: fx.rev1,
      anchor: anchorFor(0, BLOCK0_REV1, 'quick brown fox'),
      question: 'Signed delete?',
      response_type: 'text',
    };
    const createRes = await call(fx, 'host', '/api/groups/' + fx.groupId + '/passage-prompts', {
      method: 'POST',
      body: promptBody,
      headers: { 'x-marge-sig': await signPayload(identity.privateJwk, promptBody) },
    });
    expect(createRes.status).toBe(201);
    const prompt = (await createRes.json()) as any;

    const putRes = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'Keep me safe' } } }
    );
    expect(putRes.status).toBe(201);
    expect(repo.listPromptResponses(fx.groupId, prompt.id)).toHaveLength(1);
    expect(repo.listFeedbackStatus(fx.groupId).filter((f) => f.prompt_id === prompt.id)).toHaveLength(1);

    const promptPath = '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id;
    const missingSig = await call(fx, 'host', promptPath, { method: 'DELETE' });
    expect(missingSig.status).toBe(401);
    const badSig = await call(fx, 'host', promptPath, {
      method: 'DELETE',
      headers: { 'x-marge-sig': 'invalid-sig' },
    });
    expect(badSig.status).toBe(403);
    // Failed gates leave the prompt and its cascade intact.
    expect(repo.getPassagePrompt(fx.groupId, prompt.id)).not.toBeNull();

    // Empty DELETE body canonicalizes to {} for signature verification.
    const validSig = await signPayload(identity.privateJwk, {});
    const deleted = await call(fx, 'host', promptPath, {
      method: 'DELETE',
      headers: { 'x-marge-sig': validSig },
    });
    expect(deleted.status).toBe(200);
    expect(repo.getPassagePrompt(fx.groupId, prompt.id)).toBeNull();
    expect(repo.listPromptResponses(fx.groupId, prompt.id)).toHaveLength(0);
    expect(repo.listFeedbackStatus(fx.groupId).filter((f) => f.prompt_id === prompt.id)).toHaveLength(0);
  });

  it('denies prompt deletion when the Author Pass has expired', async () => {
    const fx = makeGroup();
    const { body: prompt } = await createPrompt(fx);
    repo.updateGroupPlan(fx.groupId, 'author_pass', null, Date.now() - 1000);
    const promptPath = '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id;
    const denied = await call(fx, 'host', promptPath, { method: 'DELETE' });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).code).toBe('UPGRADE_REQUIRED');
    expect(repo.getPassagePrompt(fx.groupId, prompt.id)).not.toBeNull();
    const stillReadable = await call(fx, 'host', promptPath);
    expect(stillReadable.status).toBe(200);
  });

  it('lists prompts per caller: unlocked members only, hosts see all', async () => {
    const fx = makeGroup();
    const { body } = await createPrompt(fx, {
      anchor: anchorFor(2, BLOCK0_REV1, 'river bank'),
    });
    const memberList = await call(fx, 'member', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(memberList.status).toBe(200);
    const memberPrompts = (await memberList.json()).prompts;
    expect(memberPrompts.map((p: any) => p.id)).toContain(body.id);

    // Peer progress stops at block 1: block-2 prompt is spoiler-locked.
    const peerList = await call(fx, 'peer', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(peerList.status).toBe(200);
    expect((await peerList.json()).prompts.map((p: any) => p.id)).not.toContain(body.id);

    const peerSingle = await call(
      fx,
      'peer',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + body.id
    );
    expect(peerSingle.status).toBe(403);

    const guestList = await call(fx, 'guest', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(guestList.status).toBe(403);
    const anonList = await call(fx, 'anon', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(anonList.status).toBe(401);

    const hostList = await call(fx, 'host', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect((await hostList.json()).prompts.map((p: any) => p.id)).toContain(body.id);
  });

  it('unlocks prompts edition-independently: matching hash uses blocks, cross-hash requires progress_pct', async () => {
    const fx = makeGroup();
    // Prompt on rev2 (hash2) block 1. Member's stored progress is from hash1
    // with a block index well ahead (4 > 1) but no whole-book percentage.
    const { body: prompt } = await createPrompt(fx, {
      revision_id: fx.rev2,
      anchor: anchorFor(1, BLOCK0_REV2, 'lazy dog'),
    });
    const singlePath = '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id;
    const memberList = await call(fx, 'member', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect((await memberList.json()).prompts.map((p: any) => p.id)).not.toContain(prompt.id);
    const lockedSingle = await call(fx, 'member', singlePath);
    expect(lockedSingle.status).toBe(403);
    expect(((await lockedSingle.json()) as any).code).toBe('SPOILER_LOCKED');
    const lockedPut = await call(
      fx,
      'member',
      singlePath + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'too early' } } }
    );
    expect(lockedPut.status).toBe(403);
    expect(((await lockedPut.json()) as any).code).toBe('SPOILER_LOCKED');

    // Percentage below the prompt block's cumulative share (block 1 of 3
    // equal-word blocks ends at 66.7%) stays locked.
    repo.upsertProgress(fx.groupId, member.id, 4, 5, 40, null, fx.hash1);
    const stillLocked = await call(fx, 'member', singlePath);
    expect(stillLocked.status).toBe(403);

    // Percentage past the anchored block unlocks even though cts_hash differs.
    repo.upsertProgress(fx.groupId, member.id, 4, 5, 80, null, fx.hash1);
    const unlockedList = await call(fx, 'member', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(((await unlockedList.json()) as any).prompts.map((p: any) => p.id)).toContain(prompt.id);
    const unlockedSingle = await call(fx, 'member', singlePath);
    expect(unlockedSingle.status).toBe(200);
    const unlockedPut = await call(
      fx,
      'member',
      singlePath + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'now unlocked' } } }
    );
    expect(unlockedPut.status).toBe(201);

    // Matching cts_hash still compares blocks even when progress_pct is null.
    const { body: matching } = await createPrompt(fx, {
      revision_id: fx.rev1,
      anchor: anchorFor(1, BLOCK1_REV1, 'warning bell'),
    });
    const peerSingle = await call(
      fx,
      'peer',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + matching.id
    );
    expect(peerSingle.status).toBe(200);

    // A revision with no stored block map fails closed on the percentage path.
    const unmappedRevision = repo.createRevision({
      group_id: fx.groupId,
      cts_hash: fx.hash2 + '-unmapped',
      shingle_signature: [999],
      author_epub_key: 'af-key-' + fx.groupId + '-3',
    });
    const unmappedPrompt = repo.createPassagePrompt({
      id: 'af-unmapped-prompt-' + fx.groupId,
      group_id: fx.groupId,
      revision_id: String(unmappedRevision.id),
      block_index: 0,
      start_offset: 0,
      end_offset: 5,
      exact: 'hello',
      question: 'Unmapped?',
      response_type: 'text',
      created_by: host.id,
    });
    const unmappedSingle = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + unmappedPrompt.id
    );
    expect(unmappedSingle.status).toBe(403);
    expect(((await unmappedSingle.json()) as any).code).toBe('SPOILER_LOCKED');
  });

  it('records private responses: self upsert, spoof-proof, peer/aggregate denied', async () => {
    const fx = makeGroup();
    const { body: prompt } = await createPrompt(fx);

    const put = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      {
        method: 'PUT',
        body: { value: { kind: 'text', text: 'Loved it.' }, reader_id: host.id, user_id: host.id },
      }
    );
    expect(put.status).toBe(201);
    const saved = await put.json();
    expect(saved.reader_id).toBe(member.id);
    expect(saved.value.text).toBe('Loved it.');

    // Edit keeps the same response id (upsert semantics).
    const edit = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'Revised take.' } } }
    );
    expect(edit.status).toBe(200);
    expect((await edit.json()).id).toBe(saved.id);

    const mine = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me'
    );
    expect(mine.status).toBe(200);
    expect((await mine.json()).value.text).toBe('Revised take.');

    // Host cannot respond (editors triage, readers respond).
    const hostPut = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'host take' } } }
    );
    expect(hostPut.status).toBe(403);

    // Peers and guests never see the response list or aggregates.
    for (const actor of ['peer', 'guest', 'capability'] as Actor[]) {
      const list = await call(
        fx,
        actor,
        '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses'
      );
      expect(list.status).toBe(actor === 'guest' ? 403 : 403);
      const agg = await call(
        fx,
        actor,
        '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/aggregate'
      );
      expect(agg.status).toBe(403);
    }
    const anonList = await call(
      fx,
      'anon',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses'
    );
    expect(anonList.status).toBe(401);

    // Host triage surfaces work.
    const hostList = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses'
    );
    expect(hostList.status).toBe(200);
    const responses = (await hostList.json()).responses;
    expect(responses).toHaveLength(1);
    expect(responses[0].value.text).toBe('Revised take.');

    const aggRes = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/aggregate'
    );
    expect(aggRes.status).toBe(200);
    const aggregate = (await aggRes.json()).aggregate;
    expect(aggregate.responseCount).toBe(1);
    expect(aggregate.textResponseCount).toBe(1);
    expect(aggregate.distinctRespondentCount).toBe(1);

    // Withdrawal removes own response.
    const del = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'DELETE' }
    );
    expect(del.status).toBe(200);
    const after = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me'
    );
    expect(after.status).toBe(404);
  });

  it('validates response values by prompt type and lock state', async () => {
    const fx = makeGroup();
    const { body: choicePrompt } = await createPrompt(fx, {
      response_type: 'single_choice',
      options: ['Landed', 'Confusing'],
    });
    const badChoice = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + choicePrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'single_choice', choice: 'Nope' } } }
    );
    expect(badChoice.status).toBe(400);
    const goodChoice = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + choicePrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'single_choice', choice: 'Landed' } } }
    );
    expect(goodChoice.status).toBe(201);

    const { body: ratingPrompt } = await createPrompt(fx, {
      response_type: 'rating',
      rating_min: 1,
      rating_max: 5,
    });
    const badRating = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + ratingPrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'rating', rating: 9 } } }
    );
    expect(badRating.status).toBe(400);

    const { body: multiPrompt } = await createPrompt(fx, {
      response_type: 'multi_choice',
      options: ['a', 'b', 'c'],
      anchor: anchorFor(1, BLOCK1_REV1, 'warning bell'),
    });
    const dupMulti = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + multiPrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'multi_choice', choices: ['a', 'a'] } } }
    );
    expect(dupMulti.status).toBe(400);

    // Peer (progress through block 1) can respond to the block-1 prompt via capability.
    const capPut = await call(
      fx,
      'capability',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + multiPrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'multi_choice', choices: ['a', 'c'] } } }
    );
    expect(capPut.status).toBe(201);
    expect((await capPut.json()).reader_id).toBe(peer.id);

    // Locked block: peer cannot respond to a block-2 prompt.
    const { body: lockedPrompt } = await createPrompt(fx, {
      anchor: anchorFor(2, BLOCK0_REV1, 'river bank'),
    });
    const lockedPut = await call(
      fx,
      'peer',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + lockedPrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'spoiler!' } } }
    );
    expect(lockedPut.status).toBe(403);
    expect(((await lockedPut.json()) as any).code).toBe('SPOILER_LOCKED');

    // Closed prompt rejects responses with 409.
    await call(fx, 'host', '/api/groups/' + fx.groupId + '/passage-prompts/' + choicePrompt.id, {
      method: 'PATCH',
      body: { status: 'closed' },
    });
    const closedPut = await call(
      fx,
      'peer',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + choicePrompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'single_choice', choice: 'Confusing' } } }
    );
    expect(closedPut.status).toBe(409);
  });

  it('migrates prompts safely: mapped only on unique exact+context match', async () => {
    const fx = makeGroup();
    const { body: prompt } = await createPrompt(fx, {
      anchor: anchorFor(0, BLOCK0_REV1, 'quick brown fox', true),
    });
    const migrate = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/migrate',
      {
        method: 'POST',
        body: {
          target_revision_id: fx.rev2,
          blocks: [
            { block_index: 0, text: BLOCK0_REV2 },
            { block_index: 1, text: BLOCK1_REV1 },
            { block_index: 2, text: 'Unrelated closing words here.' },
          ],
        },
      }
    );
    expect(migrate.status).toBe(200);
    const migrated = await migrate.json();
    expect(migrated.migration.status).toBe('mapped');
    expect(migrated.migration.previous_revision_id).toBe(fx.rev1);
    expect(migrated.migration.matched_block_index).toBe(0);
    expect(migrated.prompt.revision_id).toBe(fx.rev2);
    expect(migrated.prompt.status).toBe('open');
    expect(BLOCK0_REV2.slice(migrated.prompt.anchor.start_offset, migrated.prompt.anchor.end_offset)).toBe(
      migrated.prompt.anchor.exact
    );

    // Ambiguous: same exact text in two blocks, no recorded context.
    const { body: ambiguous } = await createPrompt(fx, {
      anchor: anchorFor(0, BLOCK0_REV1, 'the lazy dog'),
    });
    const amb = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + ambiguous.id + '/migrate',
      {
        method: 'POST',
        body: {
          target_revision_id: fx.rev2,
          blocks: [
            { block_index: 0, text: '...' + ' the lazy dog sleeps.' },
            { block_index: 1, text: 'again the lazy dog wakes.' },
          ],
        },
      }
    );
    const ambBody = await amb.json();
    expect(ambBody.migration.status).toBe('unresolved');
    expect(ambBody.migration.reason).toBe('ambiguous');
    expect(ambBody.prompt.status).toBe('unresolved');

    // Members never see unresolved prompts and cannot respond to them.
    const memberList = await call(fx, 'member', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect((await memberList.json()).prompts.map((p: any) => p.id)).not.toContain(ambiguous.id);
    const respond = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + ambiguous.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'hi' } } }
    );
    expect(respond.status).toBe(409);
    expect(((await respond.json()) as any).code).toBe('PROMPT_UNRESOLVED');

    // No match: passage deleted in the new revision.
    const { body: deleted } = await createPrompt(fx, {
      anchor: anchorFor(1, BLOCK1_REV1, 'warning bell'),
    });
    const del = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + deleted.id + '/migrate',
      {
        method: 'POST',
        body: {
          target_revision_id: fx.rev2,
          blocks: [{ block_index: 0, text: 'Completely rewritten opening.' }],
        },
      }
    );
    const delBody = await del.json();
    expect(delBody.migration.status).toBe('unresolved');
    expect(delBody.migration.reason).toBe('no_match');
    // Anchor retained verbatim for inspection; never pointed at guessed text.
    expect(delBody.prompt.anchor.exact).toBe('warning bell');
    expect(delBody.prompt.anchor.block_index).toBe(1);

    // Migration without block texts fails closed with 400.
    const noTexts = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/migrate',
      { method: 'POST', body: { target_revision_id: fx.rev1 } }
    );
    expect(noTexts.status).toBe(400);
  });

  async function setupDigestScene(fx: Fixture) {
    // Member progress is edition-independent (whole-book percentage) so the
    // rev2 prompt (different cts_hash from the fixture's hash1) still unlocks.
    repo.upsertProgress(fx.groupId, member.id, 4, 5, 100, null, fx.hash1);
    repo.upsertAnnotation(fx.groupId, fx.hash1, member.id, 'af-ann-1', {
      id: 'af-ann-1',
      doc_hash: fx.hash1,
      author_id: member.id,
    });
    repo.setAnnotationTriage(
      fx.groupId,
      'af-ann-1',
      { status: 'addressed', note: 'Pacing fixed in draft two' },
      host.id
    );
    const { body: prompt } = await createPrompt(fx, {
      revision_id: fx.rev2,
      anchor: anchorFor(0, BLOCK0_REV2, 'quick brown fox'),
    });
    const put = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'Much clearer now.' } } }
    );
    const response = await put.json();
    const patch = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/feedback-status/prompt_response/' + response.id,
      { method: 'PATCH', body: { status: 'addressed' } }
    );
    expect(patch.status).toBe(200);
    return { prompt, response };
  }

  it('assembles, edits, publishes digests; drafts hidden from members', async () => {
    const fx = makeGroup();
    const { prompt, response } = await setupDigestScene(fx);

    const create = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: {
        id: 'af-digest-1',
        revision_id: fx.rev2,
        old_text: 'the cat sat',
        new_text: 'the dog sat quickly',
        triage_note_ids: ['af-ann-1'],
      },
    });
    expect(create.status).toBe(201);
    const digest = await create.json();
    expect(digest.status).toBe('draft');
    expect(digest.previous_revision_id).toBe(fx.rev1);
    const citations = [
      ...digest.sections.what_changed,
      ...digest.sections.what_we_heard,
      ...digest.sections.still_open,
    ].map((i: any) => i.citation.kind + ':' + i.citation.id);
    expect(citations.some((c: string) => c.startsWith('diff_hunk:'))).toBe(true);
    expect(citations).toContain('triage_note:af-ann-1');
    expect(citations).toContain('prompt_result:' + prompt.id);
    expect(digest.counts.total).toBe(
      digest.counts.what_changed + digest.counts.what_we_heard + digest.counts.still_open
    );

    // Members cannot see drafts; guests/anon neither.
    const memberList = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/digests?revision_id=' + fx.rev2
    );
    expect(memberList.status).toBe(200);
    expect((await memberList.json()).digests).toHaveLength(0);
    const memberSingle = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/digests/' + digest.id
    );
    expect(memberSingle.status).toBe(403);

    // Member cannot edit or publish.
    const memberEdit = await call(fx, 'member', '/api/groups/' + fx.groupId + '/digests/' + digest.id, {
      method: 'PATCH',
      body: { edits: [{ item_id: 'x', text: 'y' }] },
    });
    expect(memberEdit.status).toBe(403);
    const memberPublish = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/digests/' + digest.id + '/publish',
      { method: 'POST', body: {} }
    );
    expect(memberPublish.status).toBe(403);

    // Host edits text without touching citations.
    const itemId = digest.sections.what_we_heard[0].id;
    const originalCitation = digest.sections.what_we_heard[0].citation;
    const edit = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests/' + digest.id, {
      method: 'PATCH',
      body: { edits: [{ item_id: itemId, text: 'Edited reader-facing text', citation: { kind: 'retest', id: 'forged' } }] },
    });
    expect(edit.status).toBe(200);
    const edited = await edit.json();
    const editedItem = edited.sections.what_we_heard.find((i: any) => i.id === itemId);
    expect(editedItem.text).toBe('Edited reader-facing text');
    expect(editedItem.citation).toEqual(originalCitation);

    const badEdit = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests/' + digest.id, {
      method: 'PATCH',
      body: { edits: [{ item_id: 'no-such-item', text: 'x' }] },
    });
    expect(badEdit.status).toBe(400);

    // Publish is idempotent.
    const pub1 = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests/' + digest.id + '/publish', {
      method: 'POST',
      body: {},
    });
    expect(pub1.status).toBe(200);
    const published = await pub1.json();
    expect(published.status).toBe('published');
    const pub2 = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests/' + digest.id + '/publish', {
      method: 'POST',
      body: {},
    });
    expect(pub2.status).toBe(200);
    expect((await pub2.json()).published_at).toBe(published.published_at);

    // Members now see the published digest for this revision only.
    const memberList2 = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/digests?revision_id=' + fx.rev2
    );
    expect((await memberList2.json()).digests.map((d: any) => d.id)).toContain(digest.id);
    const memberSingle2 = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/digests/' + digest.id
    );
    expect(memberSingle2.status).toBe(200);
    void response;
  });

  it('rejects ungrounded or foreign digest citations', async () => {
    const fx = makeGroup();
    await setupDigestScene(fx);
    const other = makeGroup();
    repo.upsertAnnotation(other.groupId, other.hash1, member.id, 'af-ann-foreign', {
      id: 'af-ann-foreign',
      doc_hash: other.hash1,
      author_id: member.id,
    });

    const create = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: {
        id: 'af-digest-good',
        revision_id: fx.rev2,
        old_text: 'the cat sat',
        new_text: 'the dog sat quickly',
        triage_note_ids: ['af-ann-1'],
      },
    });
    const good = await create.json();
    expect(create.status).toBe(201);

    // Tampered citation: well-formed content, invented source.
    const tampered = JSON.parse(JSON.stringify(good));
    tampered.sections.what_we_heard[0].citation = { kind: 'triage_note', id: 'invented-note' };
    const tamperedPost = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: {
        id: 'af-digest-tampered',
        revision_id: fx.rev2,
        old_text: 'the cat sat',
        new_text: 'the dog sat quickly',
        triage_note_ids: ['af-ann-1'],
        digest: { sections: tampered.sections, counts: tampered.counts },
      },
    });
    expect(tamperedPost.status).toBe(422);
    expect(((await tamperedPost.json()) as any).code).toBe('DIGEST_NOT_GROUNDED');

    // Foreign citation: a note from another Circle.
    const foreign = JSON.parse(JSON.stringify(good));
    foreign.sections.what_we_heard.push({
      id: 'foreign-item',
      section: 'what_we_heard',
      text: 'foreign claim',
      citation: { kind: 'triage_note', id: 'af-ann-foreign' },
    });
    foreign.counts.what_we_heard += 1;
    foreign.counts.total += 1;
    const foreignPost = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: {
        id: 'af-digest-foreign',
        revision_id: fx.rev2,
        old_text: 'the cat sat',
        new_text: 'the dog sat quickly',
        triage_note_ids: ['af-ann-1'],
        digest: { sections: foreign.sections, counts: foreign.counts },
      },
    });
    expect(foreignPost.status).toBe(422);

    // Unknown assembly filter id is a 400, never silently widened.
    const badFilter = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: { revision_id: fx.rev2, triage_note_ids: ['af-ann-foreign'] },
    });
    expect(badFilter.status).toBe(400);

    // Cross-group digest reads are scoped 404s.
    const cross = await call(
      fx,
      'host',
      '/api/groups/' + other.groupId + '/digests/' + good.id
    );
    expect(cross.status).toBe(404);
  });

  it('marks older digests stale when a new revision is published', async () => {
    const fx = makeGroup();
    await setupDigestScene(fx);
    const create = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests', {
      method: 'POST',
      body: {
        id: 'af-digest-stale',
        revision_id: fx.rev2,
        old_text: 'the cat sat',
        new_text: 'the dog sat quickly',
        triage_note_ids: ['af-ann-1'],
      },
    });
    const digest = await create.json();
    const publish = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/digests/' + digest.id + '/publish',
      { method: 'POST', body: {} }
    );
    expect(publish.status).toBe(200);

    const revCreate = await call(fx, 'host', '/api/groups/' + fx.groupId + '/revisions', {
      method: 'POST',
      body: {
        cts_hash: fx.hash2 + '-next',
        shingle_signature: [7],
        author_epub_key: 'af-key-' + fx.groupId + '-3',
        label: 'Draft three',
      },
    });
    expect(revCreate.status).toBe(201);

    const after = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests/' + digest.id);
    expect(after.status).toBe(200);
    const stale = await after.json();
    expect(stale.status).toBe('stale');
    expect(stale.stale_for_revision_id).toBe(String((await revCreate.clone().json().catch(() => ({})))?.id ?? stale.stale_for_revision_id));

    const stalePublish = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/digests/' + digest.id + '/publish',
      { method: 'POST', body: {} }
    );
    expect(stalePublish.status).toBe(409);

    const memberList = await call(fx, 'member', '/api/groups/' + fx.groupId + '/digests');
    expect((await memberList.json()).digests.map((d: any) => d.id)).not.toContain(digest.id);
  });

  it('walks feedback status transitions with history and role enforcement', async () => {
    const fx = makeGroup();
    const { body: prompt } = await createPrompt(fx);
    const put = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'Needs work.' } } }
    );
    const response = await put.json();

    const me = await call(fx, 'member', '/api/groups/' + fx.groupId + '/feedback-status/me');
    expect(me.status).toBe(200);
    const records = (await me.json()).records;
    expect(records).toHaveLength(1);
    expect(records[0].status).toBe('open');
    expect(records[0].history).toHaveLength(1);
    expect(records[0].history[0].from).toBeNull();
    expect(records[0].history[0].to).toBe('open');

    const peerMe = await call(fx, 'peer', '/api/groups/' + fx.groupId + '/feedback-status/me');
    expect((await peerMe.json()).records).toHaveLength(0);
    const guestMe = await call(fx, 'guest', '/api/groups/' + fx.groupId + '/feedback-status/me');
    expect(guestMe.status).toBe(403);
    const anonMe = await call(fx, 'anon', '/api/groups/' + fx.groupId + '/feedback-status/me');
    expect(anonMe.status).toBe(401);

    const patchPath = '/api/groups/' + fx.groupId + '/feedback-status/prompt_response/' + response.id;
    const memberPatch = await call(fx, 'member', patchPath, {
      method: 'PATCH',
      body: { status: 'addressed' },
    });
    expect(memberPatch.status).toBe(403);

    const hostPatch = await call(fx, 'host', patchPath, {
      method: 'PATCH',
      body: { status: 'addressed', note: 'Fixed in draft two' },
    });
    expect(hostPatch.status).toBe(200);
    const addressed = (await hostPatch.json()).record;
    expect(addressed.status).toBe('addressed');
    expect(addressed.history).toHaveLength(2);
    expect(addressed.history[1].from).toBe('open');
    expect(addressed.history[1].to).toBe('addressed');
    expect(addressed.history[1].actor_id).toBe(host.id);
    expect(addressed.history[1].note).toBe('Fixed in draft two');

    // Graph-invalid: addressed -> retested directly.
    const skip = await call(fx, 'host', patchPath, {
      method: 'PATCH',
      body: { status: 'retested' },
    });
    expect(skip.status).toBe(409);

    const requestRetest = await call(fx, 'host', patchPath, {
      method: 'PATCH',
      body: { status: 'retest_requested' },
    });
    expect(requestRetest.status).toBe(200);

    // Only the respondent may confirm the retest.
    const peerConfirm = await call(fx, 'peer', patchPath, {
      method: 'PATCH',
      body: { status: 'retested' },
    });
    expect(peerConfirm.status).toBe(403);

    const confirm = await call(fx, 'member', patchPath, {
      method: 'PATCH',
      body: { status: 'retested' },
    });
    expect(confirm.status).toBe(200);
    const retested = (await confirm.json()).record;
    expect(retested.status).toBe('retested');
    expect(retested.history).toHaveLength(4);

    // Regression reopen: retested -> open by host.
    const reopen = await call(fx, 'host', patchPath, {
      method: 'PATCH',
      body: { status: 'open' },
    });
    expect(reopen.status).toBe(200);
    expect((await reopen.json()).record.status).toBe('open');

    // Triage-note targets resolve their reader from the annotation author.
    repo.upsertAnnotation(fx.groupId, fx.hash1, peer.id, 'af-ann-2', {
      id: 'af-ann-2',
      doc_hash: fx.hash1,
      author_id: peer.id,
    });
    const triagePatch = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/feedback-status/triage_note/af-ann-2',
      { method: 'PATCH', body: { status: 'retest_requested' } }
    );
    expect(triagePatch.status).toBe(200);
    const triageRecord = (await triagePatch.json()).record;
    expect(triageRecord.reader_id).toBe(peer.id);
    expect(triageRecord.history).toHaveLength(2);

    const peerConfirmTriage = await call(
      fx,
      'peer',
      '/api/groups/' + fx.groupId + '/feedback-status/triage_note/af-ann-2',
      { method: 'PATCH', body: { status: 'retested' } }
    );
    expect(peerConfirmTriage.status).toBe(200);
  });

  it('fails closed on archived Circles: host reads, member reads denied, writes 410', async () => {
    const fx = makeGroup();
    const { body: prompt } = await createPrompt(fx);
    repo.archiveGroup(fx.groupId);

    const hostList = await call(fx, 'host', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(hostList.status).toBe(200);
    expect((await hostList.json()).prompts.map((p: any) => p.id)).toContain(prompt.id);

    const memberList = await call(fx, 'member', '/api/groups/' + fx.groupId + '/passage-prompts');
    expect(memberList.status).toBe(403);

    const hostCreate = await call(fx, 'host', '/api/groups/' + fx.groupId + '/passage-prompts', {
      method: 'POST',
      body: {
        revision_id: fx.rev1,
        anchor: anchorFor(0, BLOCK0_REV1, 'quick brown fox'),
        question: 'late?',
        response_type: 'text',
      },
    });
    expect(hostCreate.status).toBe(410);

    const memberPut = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/passage-prompts/' + prompt.id + '/responses/me',
      { method: 'PUT', body: { value: { kind: 'text', text: 'too late' } } }
    );
    expect(memberPut.status).toBe(410);

    const hostDigests = await call(fx, 'host', '/api/groups/' + fx.groupId + '/digests');
    expect(hostDigests.status).toBe(200);
    const memberDigests = await call(fx, 'member', '/api/groups/' + fx.groupId + '/digests');
    expect(memberDigests.status).toBe(403);
  });

  it('scopes prompts and responses to their own Circle', async () => {
    const fx = makeGroup();
    const other = makeGroup();
    const { body: prompt } = await createPrompt(fx);

    // Same host, different Circle: ids do not resolve cross-group.
    const crossSingle = await call(
      fx,
      'host',
      '/api/groups/' + other.groupId + '/passage-prompts/' + prompt.id
    );
    expect(crossSingle.status).toBe(404);
    const crossList = await call(fx, 'host', '/api/groups/' + other.groupId + '/passage-prompts');
    expect((await crossList.json()).prompts.map((p: any) => p.id)).not.toContain(prompt.id);
  });
});