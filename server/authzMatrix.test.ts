import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  generateSigningKeyPair,
  signPayload,
  type DeviceSigningIdentity,
} from '../src/core/signing';
import { createMargeServer } from './index';
import type { GroupRecord } from './db';

/**
 * Route-level actor/action authorization matrix (requireAuth server).
 *
 * One server (`requireAuth: true`, in-memory DB, temp blobs) and one fresh
 * fixture per case, so a mutating case (kick, archive, revision publish,
 * invite rotation) cannot pollute the next case through the live-revision
 * pointer, synthetic annotation-author members, or seat counts.
 *
 * Actors: host / member / capability guest / signed-out / outsider (member
 * of a different Circle only) / banned / kicked / blocker / pro host.
 * States: active author_pass, free, expired author_pass, byo_epub,
 * archived, access-closed, seat-full (free 3 / pro 50), invite rotated,
 * paid edition locked/unlocked.
 *
 * The previously ungated surfaces (anonymous annotation sync including
 * archived-Circle POSTs, anonymous telemetry opt-out, the public checkpoint
 * list, and superseded manuscript keys) are now strict denials in the main
 * matrix below. Rate limiting (429) is covered separately at the bottom by
 * a second low-limit server instance; there are no remaining probe-only
 * authorization gaps in this file.
 */

type ActorName =
  | 'host'
  | 'member'
  | 'capability'
  | 'anon'
  | 'outsider'
  | 'banned'
  | 'kicked'
  | 'blocker'
  | 'proHost';

interface Account {
  id: string;
  token: string;
}

interface FixtureOptions {
  mode?: 'byo_epub' | 'author_beta';
  planTier?: 'free' | 'book_club_pro' | 'author_pass';
  planExpiresAt?: number | null;
  includeCapabilityGuest?: boolean;
  capabilityRevoked?: boolean;
  withBanned?: boolean;
  withKicked?: boolean;
  withBlocker?: boolean;
  withVoiceBlob?: boolean;
  voiceFull?: boolean;
  fullFree?: boolean;
  fullPro?: boolean;
  archived?: boolean;
  accessClosed?: boolean;
  rotateInvite?: boolean;
  seedJoinAttempt?: boolean;
  seedRevision?: boolean;
  seedHostMessage?: boolean;
  seedGuestMessage?: boolean;
  seedLockedLounge?: boolean;
  editionOwner?: boolean;
  withJwk?: DeviceSigningIdentity;
}

interface Fixture {
  seq: number;
  groupId: string;
  group: GroupRecord;
  otherGroupId: string;
  host: Account;
  member: Account;
  outsider: Account;
  proHost: Account;
  banned?: Account;
  kicked?: Account;
  blocker?: Account;
  blockedAuthor?: Account;
  guestUserId: string;
  capabilityToken: string;
  crossCapabilityToken: string;
  manuscriptKey: string;
  manuscriptBytes: string;
  checkpointId: string;
  loungeMessageId: string;
  inviteToken: string | null;
  oldInviteToken: string | null;
  hostIdentity?: DeviceSigningIdentity;
  voiceBlobKey?: string;
}

interface MatrixCase {
  name: string;
  actor: ActorName;
  setup?: () => Promise<Fixture>;
  request: (ctx: Fixture) => Promise<Response>;
  expected: number;
  code?: string;
  bodyIncludes?: string;
  bodyExcludes?: string;
  verify?: (ctx: Fixture, text: string) => void | Promise<void>;
}

const FREE_EDITION_ID = 'mx-edition-free';
const PAID_EDITION_ID = 'mx-edition-paid';
const PAID_EDITION_BYTES = 'PAID-EDITION-BYTES';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function jsonBody(text: string): Record<string, any> {
  return JSON.parse(text) as Record<string, any>;
}

describe('route authorization matrix (requireAuth)', () => {
  let tmpDir: string;
  let blobsDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let repo: ReturnType<typeof createMargeServer>['repo'];
  let fixtureSeq = 0;

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-authz-matrix-'));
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

    writeFileSync(path.join(blobsDir, 'mx-free.marge'), 'FREE-EDITION-BYTES');
    writeFileSync(path.join(blobsDir, 'mx-paid.marge'), PAID_EDITION_BYTES);
    repo.publishEdition({
      id: FREE_EDITION_ID,
      cts_hash: 'mx-free-hash',
      title: 'Free Book',
      shingle_signature: [1],
      creator_name: 'Creator',
      edition_title: 'Free Track',
      description: null,
      track_kind: 'commentary',
      blob_key: 'mx-free.marge',
      annotation_count: 1,
      price_kobo: 0,
    });
    repo.publishEdition({
      id: PAID_EDITION_ID,
      cts_hash: 'mx-paid-hash',
      title: 'Paid Book',
      shingle_signature: [1],
      creator_name: 'Creator',
      edition_title: 'Paid Track',
      description: null,
      track_kind: 'commentary',
      blob_key: 'mx-paid.marge',
      annotation_count: 1,
      price_kobo: 250000,
    });
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeAccount(label: string, pro = false): Account {
    const user = repo.upsertUserByEmail({
      email: label,
      pro_expires_at: pro ? Date.now() + 24 * 60 * 60 * 1000 : null,
    });
    const token = `mx-token-${crypto.randomUUID()}`;
    repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  function headersFor(ctx: Fixture, actor: ActorName): Record<string, string> {
    switch (actor) {
      case 'host':
        return { Authorization: `Bearer ${ctx.host.token}` };
      case 'member':
        return { Authorization: `Bearer ${ctx.member.token}` };
      case 'outsider':
        return { Authorization: `Bearer ${ctx.outsider.token}` };
      case 'proHost':
        return { Authorization: `Bearer ${ctx.proHost.token}` };
      case 'banned':
        if (!ctx.banned) throw new Error('fixture has no banned actor');
        return { Authorization: `Bearer ${ctx.banned.token}` };
      case 'kicked':
        if (!ctx.kicked) throw new Error('fixture has no kicked actor');
        return { Authorization: `Bearer ${ctx.kicked.token}` };
      case 'blocker':
        if (!ctx.blocker) throw new Error('fixture has no blocker actor');
        return { Authorization: `Bearer ${ctx.blocker.token}` };
      case 'capability':
        return { 'x-marge-capability': ctx.capabilityToken };
      case 'anon':
        return {};
    }
  }

  function req(
    ctx: Fixture,
    actor: ActorName,
    pathname: string,
    init: RequestInit = {}
  ): Promise<Response> {
    return fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...headersFor(ctx, actor) },
    });
  }

  function getAs(ctx: Fixture, actor: ActorName, pathname: string): Promise<Response> {
    return req(ctx, actor, pathname);
  }

  function postAs(
    ctx: Fixture,
    actor: ActorName,
    pathname: string,
    body: unknown,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return req(ctx, actor, pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  function putAs(
    ctx: Fixture,
    actor: ActorName,
    pathname: string,
    body: unknown,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return req(ctx, actor, pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  function deleteAs(
    ctx: Fixture,
    actor: ActorName,
    pathname: string,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return req(ctx, actor, pathname, { method: 'DELETE', headers });
  }

  function putBlob(
    ctx: Fixture,
    actor: ActorName,
    key: string,
    groupHint = true
  ): Promise<Response> {
    const hint = groupHint ? `?groupId=${ctx.groupId}` : '';
    return req(ctx, actor, `/api/blobs/${key}${hint}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: 'BLOB-BYTES',
    });
  }

  async function setupJoin(
    ctx: { groupId: string },
    userId: string,
    token?: string,
    extra: Record<string, unknown> = {}
  ): Promise<Response> {
    return fetch(`${baseUrl}/api/groups/${ctx.groupId}/members/me`, {
      method: 'PUT',
      headers: token
        ? { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
        : { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, display_name: 'Mx Reader', ...extra }),
    });
  }

  async function makeFixture(opts: FixtureOptions = {}): Promise<Fixture> {
    const seq = ++fixtureSeq;
    const groupId = `mx-${seq}`;
    const host = makeAccount(`mx${seq}-host@example.com`);
    const member = makeAccount(`mx${seq}-member@example.com`);
    const outsider = makeAccount(`mx${seq}-outsider@example.com`);
    const proHost = makeAccount(`mx${seq}-pro@example.com`, true);
    const mode = opts.mode ?? 'author_beta';
    const planTier = opts.planTier ?? (mode === 'author_beta' ? 'author_pass' : 'free');
    const manuscriptKey = `ms-${groupId}.epub`;
    const manuscriptBytes = `MANUSCRIPT-${groupId}`;
    const group = repo.createGroup({
      id: groupId,
      mode,
      title: `Matrix ${groupId}`,
      cts_hash: `hash-${groupId}`,
      shingle_signature: [1, 2, 3],
      host_user_id: host.id,
      author_epub_key: mode === 'author_beta' ? manuscriptKey : null,
      plan_tier: planTier,
      plan_expires_at:
        opts.planExpiresAt ??
        (planTier === 'free' ? null : Date.now() + 3_600_000),
      host_public_jwk: opts.withJwk ? JSON.stringify(opts.withJwk.publicJwk) : null,
    });

    // The outsider belongs to a different Circle only (cross-group actor).
    // That Circle is hosted by a dummy so the outsider's own hosted count
    // stays zero for the group-create cases.
    const otherHost = makeAccount(`mx${seq}-otherhost@example.com`);
    const otherGroupId = `mx-other-${seq}`;
    repo.createGroup({
      id: otherGroupId,
      mode: 'byo_epub',
      title: `Other ${otherGroupId}`,
      cts_hash: `hash-${otherGroupId}`,
      shingle_signature: [4, 5, 6],
      host_user_id: otherHost.id,
    });
    repo.upsertMember(otherGroupId, outsider.id, { display_name: 'Outsider' });
    const crossCapabilityToken = repo.issueCapability(otherGroupId, outsider.id);

    repo.upsertMember(groupId, host.id, { display_name: 'Host' });
    repo.upsertMember(groupId, member.id, { display_name: 'Member' });

    let blocker: Account | undefined;
    let blockedAuthor: Account | undefined;
    if (opts.withBlocker) {
      blocker = makeAccount(`mx${seq}-blocker@example.com`);
      blockedAuthor = makeAccount(`mx${seq}-blocked@example.com`);
      repo.upsertMember(groupId, blocker.id, { display_name: 'Blocker' });
      repo.upsertMember(groupId, blockedAuthor.id, { display_name: 'Blocked' });
      repo.blockUser(blocker.id, blockedAuthor.id);
    }

    const guestUserId = `guest-${groupId}`;
    let capabilityToken = '';
    if (opts.includeCapabilityGuest !== false) {
      const joined = await setupJoin({ groupId }, guestUserId);
      expect(joined.status, `setup guest join for ${groupId}`).toBe(200);
      capabilityToken = (jsonBody(await joined.text()) as { capability_token?: string })
        .capability_token ?? '';
      expect(capabilityToken, `setup guest capability for ${groupId}`).toBeTruthy();
    }

    let banned: Account | undefined;
    if (opts.withBanned) {
      banned = makeAccount(`mx${seq}-banned@example.com`);
      const joined = await setupJoin({ groupId }, banned.id, banned.token);
      expect(joined.status, 'setup banned join').toBe(200);
      await joined.text();
      const kick = await fetch(
        `${baseUrl}/api/groups/${groupId}/members/${encodeURIComponent(banned.id)}?ban=1`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${host.token}` } }
      );
      expect(kick.status, 'setup ban').toBe(200);
      await kick.text();
    }

    let kicked: Account | undefined;
    if (opts.withKicked) {
      kicked = makeAccount(`mx${seq}-kicked@example.com`);
      const joined = await setupJoin({ groupId }, kicked.id, kicked.token);
      expect(joined.status, 'setup kicked join').toBe(200);
      await joined.text();
      const kick = await fetch(
        `${baseUrl}/api/groups/${groupId}/members/${encodeURIComponent(kicked.id)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${host.token}` } }
      );
      expect(kick.status, 'setup kick').toBe(200);
      await kick.text();
    }

    if (opts.fullFree) {
      let i = 0;
      while (repo.listMembers(groupId).length < 3) {
        repo.upsertMember(groupId, `fill-${seq}-${i++}`, { display_name: 'Filler' });
      }
    }
    if (opts.fullPro) {
      let i = 0;
      while (repo.listMembers(groupId).length < 50) {
        repo.upsertMember(groupId, `fill-${seq}-${i++}`, { display_name: 'Filler' });
      }
    }

    if (mode === 'author_beta') {
      writeFileSync(path.join(blobsDir, manuscriptKey), manuscriptBytes);
    }
    repo.upsertAnnotation(
      groupId,
      group.cts_hash,
      member.id,
      `ann-seed-${seq}`,
      {
        id: `ann-seed-${seq}`,
        doc_hash: group.cts_hash,
        author_id: member.id,
        type: 'comment',
        body_text: 'SEED-NOTE',
        created_at: Date.now(),
      },
      Date.now()
    );
    if (opts.voiceFull) {
      for (let i = 0; i < 5; i++) {
        repo.upsertAnnotation(
          groupId,
          group.cts_hash,
          member.id,
          `voice-seed-${seq}-${i}`,
          {
            id: `voice-seed-${seq}-${i}`,
            doc_hash: group.cts_hash,
            author_id: member.id,
            type: 'voice',
            body_text: 'voice',
            created_at: Date.now(),
          },
          Date.now()
        );
      }
    }
    if (blocker && blockedAuthor) {
      repo.upsertAnnotation(
        groupId,
        group.cts_hash,
        blockedAuthor.id,
        `ann-blocked-${seq}`,
        {
          id: `ann-blocked-${seq}`,
          doc_hash: group.cts_hash,
          author_id: blockedAuthor.id,
          type: 'comment',
          body_text: 'BLOCKED-AUTHOR-NOTE',
          created_at: Date.now(),
        },
        Date.now()
      );
      repo.createGroupMessage({
        id: `msg-blocked-${seq}`,
        group_id: groupId,
        chapter_index: 0,
        author_id: blockedAuthor.id,
        author_name: 'Blocked',
        body: 'BLOCKED-LOUNGE-SECRET',
        created_at: Date.now(),
      });
    }

    const checkpointId = `cp-${seq}`;
    repo.createCheckpoint({
      id: checkpointId,
      group_id: groupId,
      chapter_index: 0,
      prompt_text: 'Hook landed?',
      options: ['Landed well', 'Confusing'],
    });
    const loungeMessageId = `msg-${seq}`;
    repo.createGroupMessage({
      id: loungeMessageId,
      group_id: groupId,
      chapter_index: 0,
      author_id: member.id,
      author_name: 'Member',
      body: 'MEMBER-LOUNGE',
      created_at: Date.now(),
    });
    if (opts.seedHostMessage) {
      repo.createGroupMessage({
        id: `msg-host-${seq}`,
        group_id: groupId,
        chapter_index: 0,
        author_id: host.id,
        author_name: 'Host',
        body: 'HOST-LOUNGE',
        created_at: Date.now(),
      });
    }
    if (opts.seedGuestMessage) {
      repo.createGroupMessage({
        id: `msg-guest-${seq}`,
        group_id: groupId,
        chapter_index: 0,
        author_id: guestUserId,
        author_name: 'Guest',
        body: 'GUEST-LOUNGE',
        created_at: Date.now(),
      });
    }
    if (opts.seedLockedLounge) {
      repo.createGroupMessage({
        id: `msg-locked-${seq}`,
        group_id: groupId,
        chapter_index: 5,
        author_id: member.id,
        author_name: 'Member',
        body: 'LOCKED-CHAPTER-SECRET',
        created_at: Date.now(),
      });
    }
    repo.upsertTelemetry(groupId, [{ block_index: 3, dwell_ms: 7000, reread_count: 2 }]);
    if (opts.seedRevision) {
      repo.createRevision({
        group_id: groupId,
        cts_hash: `rev-seed-${seq}`,
        shingle_signature: [9],
        author_epub_key: `rev-seed-${seq}.epub`,
        label: 'SeedRev',
      });
    }

    let voiceBlobKey: string | undefined;
    if (opts.withVoiceBlob) {
      voiceBlobKey = `claimed-${seq}.opus`;
      const put = await fetch(`${baseUrl}/api/blobs/${voiceBlobKey}?groupId=${groupId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'audio/ogg',
          Authorization: `Bearer ${member.token}`,
        },
        body: 'CLAIMED-VOICE-BYTES',
      });
      expect(put.status, 'setup claimed voice blob').toBe(200);
      await put.text();
    }

    if (opts.editionOwner) {
      repo.grantEditionEntitlement(member.id, PAID_EDITION_ID, `mx-ref-${seq}`, Date.now());
    }
    if (opts.seedJoinAttempt) {
      repo.recordJoinAttempt(groupId, 'attempted-joiner', 'Attempted Reader');
    }

    if (opts.capabilityRevoked && capabilityToken) {
      const kick = await fetch(
        `${baseUrl}/api/groups/${groupId}/members/${encodeURIComponent(guestUserId)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${host.token}` } }
      );
      expect(kick.status, 'setup capability kick').toBe(200);
      await kick.text();
    }
    if (opts.accessClosed) {
      repo.setAccessUntil(groupId, Date.now() - 1000);
    }

    let inviteToken = repo.getGroup(groupId)?.invite_token ?? null;
    let oldInviteToken: string | null = null;
    if (opts.rotateInvite) {
      oldInviteToken = inviteToken;
      const rotated = await fetch(`${baseUrl}/api/groups/${groupId}/invite/rotate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${host.token}` },
      });
      expect(rotated.status, 'setup invite rotate').toBe(200);
      inviteToken = (jsonBody(await rotated.text()) as { invite_token?: string }).invite_token ?? null;
    }

    if (opts.archived) {
      const archived = await fetch(`${baseUrl}/api/groups/${groupId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${host.token}` },
      });
      expect(archived.status, 'setup archive').toBe(200);
      await archived.text();
    }

    return {
      seq,
      groupId,
      group,
      otherGroupId,
      host,
      member,
      outsider,
      proHost,
      banned,
      kicked,
      blocker,
      blockedAuthor,
      guestUserId,
      capabilityToken,
      crossCapabilityToken,
      manuscriptKey,
      manuscriptBytes,
      checkpointId,
      loungeMessageId,
      inviteToken,
      oldInviteToken,
      hostIdentity: opts.withJwk,
      voiceBlobKey,
    };
  }

  const jwkSetup = async (): Promise<Fixture> =>
    makeFixture({ withJwk: await generateSigningKeyPair() });

  const seedResponseWithNote = async (opts: FixtureOptions = {}): Promise<Fixture> => {
    const ctx = await makeFixture(opts);
    repo.respondCheckpoint(ctx.checkpointId, ctx.member.id, 'Landed well', 'HOST-ONLY-NOTE');
    return ctx;
  };

  const seedMemberTelemetryV2 = async (
    ctx: Fixture,
    actor: 'member' | 'capability'
  ): Promise<Fixture> => {
    const res = await postAs(ctx, actor, `/api/groups/${ctx.groupId}/telemetry`, {
      cts_hash: ctx.group.cts_hash,
      batch_id: `batch-${ctx.seq}`,
      session_id: `sess-${ctx.seq}`,
      entries: [{ block_index: 7, dwell_ms: 5000, reread_count: 1 }],
    });
    expect(res.status, 'setup telemetry v2').toBe(200);
    await res.text();
    return ctx;
  };

  const annotationBody = (ctx: Fixture, authorId: string, idSuffix = '') => ({
    id: `ann-case-${ctx.seq}${idSuffix}`,
    doc_hash: ctx.group.cts_hash,
    author_id: authorId,
    type: 'comment',
    body_text: 'matrix note',
    anchor: {
      source_cts_hash: ctx.group.cts_hash,
      block_index: 0,
      start_offset: 0,
      end_offset: 4,
      relative_progress: 0,
      exact: 'text',
      prefix: '',
      suffix: '',
    },
    created_at: Date.now(),
  });

  const revisionBody = (ctx: Fixture) => ({
    cts_hash: `draft2-${ctx.seq}`,
    shingle_signature: [7, 8],
    author_epub_key: `draft2-${ctx.seq}.epub`,
    label: 'Draft 2',
  });

  const manuscript = (present: boolean) => (ctx: Fixture, text: string) => {
    if (present) expect(text).toContain(ctx.manuscriptBytes);
    else expect(text).not.toContain(ctx.manuscriptBytes);
  };

  const matrixCases: MatrixCase[] = [
    // ---- Group detail: member view vs preview ----
    {
      name: 'group GET returns the manuscript key to the host',
      actor: 'host',
      request: (ctx) => getAs(ctx, 'host', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (ctx, text) => {
        const body = jsonBody(text);
        expect(body.author_epub_key).toBe(ctx.manuscriptKey);
        expect(body.cts_hash).toBe(ctx.group.cts_hash);
        expect(body.invite_token).toBeTruthy();
      },
    },
    {
      name: 'group GET returns the manuscript key to a member',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (ctx, text) => {
        expect(jsonBody(text).author_epub_key).toBe(ctx.manuscriptKey);
      },
    },
    {
      name: 'group GET returns the manuscript key to a capability guest',
      actor: 'capability',
      request: (ctx) => getAs(ctx, 'capability', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (ctx, text) => {
        expect(jsonBody(text).author_epub_key).toBe(ctx.manuscriptKey);
      },
    },
    {
      name: 'group GET strips manuscript secrets for a cross-group outsider',
      actor: 'outsider',
      request: (ctx) => getAs(ctx, 'outsider', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (ctx, text) => {
        const body = jsonBody(text);
        expect(body.author_epub_key).toBeNull();
        expect(body.cts_hash).toBeNull();
        expect(body.invite_token).toBeNull();
        expect(body.shingle_signature).toEqual([]);
        expect(body.blocked_join_requests).toEqual([]);
        expect(text).not.toContain(ctx.manuscriptKey);
      },
    },
    {
      name: 'group GET strips manuscript secrets for a signed-out caller',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (_ctx, text) => {
        expect(jsonBody(text).author_epub_key).toBeNull();
        expect(jsonBody(text).cts_hash).toBeNull();
      },
    },
    {
      name: 'group GET shows blocked join requests only to the host (host)',
      actor: 'host',
      setup: () => makeFixture({ seedJoinAttempt: true }),
      request: (ctx) => getAs(ctx, 'host', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (_ctx, text) => {
        const body = jsonBody(text);
        expect(body.blocked_join_requests).toHaveLength(1);
        expect(body.blocked_join_requests[0]).toMatchObject({
          user_id: 'attempted-joiner',
          display_name: 'Attempted Reader',
        });
      },
    },
    {
      name: 'group GET hides blocked join requests from a member',
      actor: 'member',
      setup: () => makeFixture({ seedJoinAttempt: true }),
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (_ctx, text) => {
        expect(jsonBody(text).blocked_join_requests).toEqual([]);
      },
    },

    // ---- Annotations ----
    {
      name: 'annotation POST by a member as themselves is stored',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.member.id)),
      expected: 200,
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(true);
      },
    },
    {
      name: 'annotation POST by a capability guest as themselves is stored',
      actor: 'capability',
      request: (ctx) =>
        postAs(ctx, 'capability', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.guestUserId)),
      expected: 200,
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(true);
      },
    },
    {
      name: 'annotation GET by a member returns the notes',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`),
      expected: 200,
      bodyIncludes: 'SEED-NOTE',
    },
    {
      name: 'annotation POST signed-out is denied (401) and stores nothing',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.member.id)),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'annotation GET signed-out is denied (401) without notes',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', `/api/groups/${ctx.groupId}/annotations`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      bodyExcludes: 'SEED-NOTE',
    },
    {
      name: 'annotation GET by a cross-group outsider is denied (403) without notes',
      actor: 'outsider',
      request: (ctx) => getAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/annotations`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      bodyExcludes: 'SEED-NOTE',
    },
    {
      name: 'annotation POST by a cross-group outsider is denied (403) and stores nothing',
      actor: 'outsider',
      request: (ctx) =>
        postAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.outsider.id)),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'annotation POST by a member stores under the session actor despite a spoofed body author',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.outsider.id)),
      expected: 200,
      verify: (ctx) => {
        const saved = repo.getAnnotation(`ann-case-${ctx.seq}`);
        expect(saved?.author_id).toBe(ctx.member.id);
        expect(
          (JSON.parse(saved!.payload_json) as { author_id?: string }).author_id
        ).toBe(ctx.member.id);
      },
    },
    {
      name: 'annotation POST by a capability guest stores under the guest actor despite a spoofed body author',
      actor: 'capability',
      request: (ctx) =>
        postAs(ctx, 'capability', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.member.id)),
      expected: 200,
      verify: (ctx) => {
        const saved = repo.getAnnotation(`ann-case-${ctx.seq}`);
        expect(saved?.author_id).toBe(ctx.guestUserId);
        expect(
          (JSON.parse(saved!.payload_json) as { author_id?: string }).author_id
        ).toBe(ctx.guestUserId);
      },
    },
    {
      name: 'group GET shows a book club fingerprint to an outsider, to match their own edition',
      actor: 'outsider',
      setup: () => makeFixture({ mode: 'byo_epub' }),
      request: (ctx) => getAs(ctx, 'outsider', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (ctx, text) => {
        const body = jsonBody(text);
        expect(body.shingle_signature).toEqual(ctx.group.shingle_signature);
        expect(body.shingle_signature.length).toBeGreaterThan(0);
        expect(body.invite_token).toBeNull();
      },
    },
    {
      name: 'annotation GET from an archived Circle tells a member it was archived (410)',
      actor: 'member',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`),
      expected: 410,
      code: 'CIRCLE_ARCHIVED',
    },
    {
      name: 'annotation GET from an archived Circle tells a guest whose access ended the same (410)',
      actor: 'capability',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) => getAs(ctx, 'capability', `/api/groups/${ctx.groupId}/annotations`),
      expected: 410,
      code: 'CIRCLE_ARCHIVED',
    },
    {
      name: 'annotation POST to an archived Circle by a member is gone (410) and stores nothing',
      actor: 'member',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.member.id)),
      expected: 410,
      code: 'CIRCLE_ARCHIVED',
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'annotation POST to an archived Circle by the host is gone (410) and stores nothing',
      actor: 'host',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) =>
        postAs(ctx, 'host', `/api/groups/${ctx.groupId}/annotations`, annotationBody(ctx, ctx.host.id)),
      expected: 410,
      code: 'CIRCLE_ARCHIVED',
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'annotation GET for a missing Circle is 404',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', '/api/groups/mx-no-such-group/annotations'),
      expected: 404,
    },
    {
      name: 'annotation POST for a missing Circle is 404 and stores nothing',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', '/api/groups/mx-no-such-group/annotations', annotationBody(ctx, ctx.member.id)),
      expected: 404,
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'annotation GET hides notes from a reader the viewer blocked',
      actor: 'blocker',
      setup: () => makeFixture({ withBlocker: true }),
      request: (ctx) => getAs(ctx, 'blocker', `/api/groups/${ctx.groupId}/annotations`),
      expected: 200,
      bodyIncludes: 'SEED-NOTE',
      bodyExcludes: 'BLOCKED-AUTHOR-NOTE',
    },
    {
      name: 'annotation POST of a 6th voice memo on a Free Circle hits the quota',
      actor: 'member',
      setup: () =>
        makeFixture({ mode: 'byo_epub', planTier: 'free', voiceFull: true, includeCapabilityGuest: false }),
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`, {
          ...annotationBody(ctx, ctx.member.id, '-v6'),
          type: 'voice',
        }),
      expected: 403,
      code: 'VOICE_MEMO_LIMIT',
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}-v6`)).toBe(false);
      },
    },
    {
      name: 'annotation POST of a 6th voice memo on an Author Pass Circle is allowed',
      actor: 'member',
      setup: () => makeFixture({ voiceFull: true }),
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/annotations`, {
          ...annotationBody(ctx, ctx.member.id, '-v6'),
          type: 'voice',
        }),
      expected: 200,
      verify: (ctx) => {
        expect(repo.hasAnnotation(`ann-case-${ctx.seq}-v6`)).toBe(true);
      },
    },
    // ---- Blobs PUT ----
    {
      name: 'blob PUT with a group hint by the host is stored for the Circle',
      actor: 'host',
      request: (ctx) => putBlob(ctx, 'host', `voice-put-${ctx.seq}.opus`),
      expected: 200,
      verify: (ctx) => {
        expect(existsSync(path.join(blobsDir, `voice-put-${ctx.seq}.opus`))).toBe(true);
        expect(repo.getBlobObject(`voice-put-${ctx.seq}.opus`)?.group_id).toBe(ctx.groupId);
      },
    },
    {
      name: 'blob PUT with a group hint by a member is stored',
      actor: 'member',
      request: (ctx) => putBlob(ctx, 'member', `voice-put-${ctx.seq}.opus`),
      expected: 200,
    },
    {
      name: 'blob PUT with a group hint by a capability guest is stored',
      actor: 'capability',
      request: (ctx) => putBlob(ctx, 'capability', `voice-put-${ctx.seq}.opus`),
      expected: 200,
    },
    {
      name: 'blob PUT with a group hint by a signed-out caller is denied',
      actor: 'anon',
      request: (ctx) => putBlob(ctx, 'anon', `voice-put-${ctx.seq}.opus`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(existsSync(path.join(blobsDir, `voice-put-${ctx.seq}.opus`))).toBe(false);
      },
    },
    {
      name: 'blob PUT with a group hint by a cross-group outsider is denied',
      actor: 'outsider',
      request: (ctx) => putBlob(ctx, 'outsider', `voice-put-${ctx.seq}.opus`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(existsSync(path.join(blobsDir, `voice-put-${ctx.seq}.opus`))).toBe(false);
      },
    },
    {
      name: 'blob PUT with a group hint by a banned reader is denied',
      actor: 'banned',
      setup: () => makeFixture({ withBanned: true }),
      request: (ctx) => putBlob(ctx, 'banned', `voice-put-${ctx.seq}.opus`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(existsSync(path.join(blobsDir, `voice-put-${ctx.seq}.opus`))).toBe(false);
      },
    },
    {
      name: 'blob PUT with a group hint by a member of an archived Circle is denied',
      actor: 'member',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) => putBlob(ctx, 'member', `voice-put-${ctx.seq}.opus`),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },
    {
      name: 'blob PUT without a group hint by a signed-out caller needs a session',
      actor: 'anon',
      request: (ctx) => putBlob(ctx, 'anon', `voice-put-${ctx.seq}.opus`, false),
      expected: 401,
      code: 'AUTH_REQUIRED',
    },
    {
      name: 'blob PUT over a claimed manuscript key by a member conflicts',
      actor: 'member',
      request: (ctx) => putBlob(ctx, 'member', ctx.manuscriptKey),
      expected: 409,
      code: 'BLOB_KEY_IN_USE',
    },
    {
      name: 'blob PUT over a claimed manuscript key by an outsider is denied first',
      actor: 'outsider',
      request: (ctx) => putBlob(ctx, 'outsider', ctx.manuscriptKey),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },

    // ---- Blobs GET (manuscript + claimed) ----
    {
      name: 'manuscript blob GET by the host returns the bytes',
      actor: 'host',
      request: (ctx) => getAs(ctx, 'host', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 200,
      verify: manuscript(true),
    },
    {
      name: 'manuscript blob GET by a member returns the bytes',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 200,
      verify: manuscript(true),
    },
    {
      name: 'manuscript blob GET by a capability guest returns the bytes',
      actor: 'capability',
      request: (ctx) => getAs(ctx, 'capability', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 200,
      verify: manuscript(true),
    },
    {
      name: 'manuscript blob GET by a signed-out caller is hidden as 404',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 404,
      verify: manuscript(false),
    },
    {
      name: 'manuscript blob GET by a cross-group outsider is hidden as 404',
      actor: 'outsider',
      request: (ctx) => getAs(ctx, 'outsider', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 404,
      verify: manuscript(false),
    },
    {
      name: 'manuscript blob GET by a banned reader is hidden as 404',
      actor: 'banned',
      setup: () => makeFixture({ withBanned: true }),
      request: (ctx) => getAs(ctx, 'banned', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 404,
      verify: manuscript(false),
    },
    {
      name: 'manuscript blob GET by a kicked reader is hidden as 404',
      actor: 'kicked',
      setup: () => makeFixture({ withKicked: true }),
      request: (ctx) => getAs(ctx, 'kicked', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 404,
      verify: manuscript(false),
    },
    {
      name: 'manuscript blob GET with a capability revoked by a kick is hidden',
      actor: 'capability',
      setup: () => makeFixture({ capabilityRevoked: true }),
      request: (ctx) => getAs(ctx, 'capability', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 404,
      verify: (ctx, text) => {
        manuscript(false)(ctx, text);
        expect(repo.verifyCapability(ctx.groupId, ctx.capabilityToken)).toBeNull();
      },
    },
    {
      name: 'manuscript blob GET by a member after access closes is hidden',
      actor: 'member',
      setup: () => makeFixture({ accessClosed: true }),
      request: (ctx) => getAs(ctx, 'member', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 404,
      verify: manuscript(false),
    },
    {
      name: 'manuscript blob GET by the host after access closes still works',
      actor: 'host',
      setup: () => makeFixture({ accessClosed: true }),
      request: (ctx) => getAs(ctx, 'host', `/api/blobs/${ctx.manuscriptKey}`),
      expected: 200,
      verify: manuscript(true),
    },
    {
      name: 'manuscript blob GET with another Circle capability is hidden (cross-group)',
      actor: 'outsider',
      request: (ctx) =>
        fetch(`${baseUrl}/api/blobs/${ctx.manuscriptKey}`, {
          headers: { 'x-marge-capability': ctx.crossCapabilityToken },
        }),
      expected: 404,
      verify: manuscript(false),
    },
    {
      name: 'claimed voice blob GET by a signed-out caller is hidden as 404',
      actor: 'anon',
      setup: () => makeFixture({ withVoiceBlob: true }),
      request: (ctx) => getAs(ctx, 'anon', `/api/blobs/${ctx.voiceBlobKey}`),
      expected: 404,
      bodyExcludes: 'CLAIMED-VOICE-BYTES',
    },
    {
      // Reproduced via real HTTP publish: when the superseded manuscript key
      // has a claimed blob_objects row (the upload-then-create flow calls
      // claimBlobKey at group creation), the claimed-blob gate still hides
      // it after the live pointer moves. The unclaimed-key variants below
      // stay hidden through the durable group_blob_keys history instead.
      name: 'superseded manuscript key with a claimed blob row stays hidden after publish',
      actor: 'anon',
      setup: async () => {
        const ctx = await makeFixture();
        repo.recordBlobObject({
          key: ctx.manuscriptKey,
          group_id: ctx.groupId,
          owner_user_id: ctx.host.id,
          bytes: ctx.manuscriptBytes.length,
          content_type: 'application/epub+zip',
        });
        return ctx;
      },
      request: async (ctx) => {
        const published = await postAs(
          ctx,
          'host',
          `/api/groups/${ctx.groupId}/revisions`,
          revisionBody(ctx)
        );
        expect(published.status, 'setup revision publish for superseded-key case').toBe(201);
        await published.text();
        return getAs(ctx, 'anon', `/api/blobs/${ctx.manuscriptKey}`);
      },
      expected: 404,
      verify: (ctx, text) => {
        manuscript(false)(ctx, text);
        expect(repo.getGroup(ctx.groupId)?.author_epub_key).toBe(`draft2-${ctx.seq}.epub`);
      },
    },
    {
      // Member counterpart of the claimed-key case above: a superseded key
      // (with a claimed blob row) must still serve its bytes to members.
      name: 'superseded manuscript key with a claimed blob row stays readable by a member after publish',
      actor: 'member',
      setup: async () => {
        const ctx = await makeFixture();
        repo.recordBlobObject({
          key: ctx.manuscriptKey,
          group_id: ctx.groupId,
          owner_user_id: ctx.host.id,
          bytes: ctx.manuscriptBytes.length,
          content_type: 'application/epub+zip',
        });
        return ctx;
      },
      request: async (ctx) => {
        const published = await postAs(
          ctx,
          'host',
          `/api/groups/${ctx.groupId}/revisions`,
          revisionBody(ctx)
        );
        expect(published.status, 'setup revision publish for claimed superseded-key member case').toBe(201);
        await published.text();
        return getAs(ctx, 'member', `/api/blobs/${ctx.manuscriptKey}`);
      },
      expected: 200,
      verify: (ctx, text) => {
        expect(text).toBe(ctx.manuscriptBytes);
        expect(repo.getGroup(ctx.groupId)?.author_epub_key).toBe(`draft2-${ctx.seq}.epub`);
      },
    },
    {
      // Unclaimed variant: no blob_objects row for the original key. The
      // durable group_blob_keys history (recorded at group creation and at
      // revision publish) must keep the superseded key resolving to its
      // Circle so the member gate hides it from signed-out callers.
      name: 'superseded manuscript key is hidden signed-out after revision publish (unclaimed key)',
      actor: 'anon',
      request: async (ctx) => {
        const published = await postAs(
          ctx,
          'host',
          `/api/groups/${ctx.groupId}/revisions`,
          revisionBody(ctx)
        );
        expect(published.status, 'setup revision publish for unclaimed superseded-key case').toBe(201);
        await published.text();
        return getAs(ctx, 'anon', `/api/blobs/${ctx.manuscriptKey}`);
      },
      expected: 404,
      verify: (ctx, text) => {
        manuscript(false)(ctx, text);
        expect(repo.getGroup(ctx.groupId)?.author_epub_key).toBe(`draft2-${ctx.seq}.epub`);
      },
    },
    {
      name: 'superseded manuscript key stays readable by a member after revision publish (unclaimed key)',
      actor: 'member',
      request: async (ctx) => {
        const published = await postAs(
          ctx,
          'host',
          `/api/groups/${ctx.groupId}/revisions`,
          revisionBody(ctx)
        );
        expect(published.status, 'setup revision publish for unclaimed superseded-key member case').toBe(201);
        await published.text();
        return getAs(ctx, 'member', `/api/blobs/${ctx.manuscriptKey}`);
      },
      expected: 200,
      verify: (ctx, text) => {
        expect(text).toBe(ctx.manuscriptBytes);
        expect(repo.getGroup(ctx.groupId)?.author_epub_key).toBe(`draft2-${ctx.seq}.epub`);
      },
    },

    // ---- Revisions ----
    {
      name: 'revision publish by the host on an Author Pass Circle moves the pointer',
      actor: 'host',
      request: (ctx) => postAs(ctx, 'host', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 201,
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(1);
        expect(repo.getGroup(ctx.groupId)?.cts_hash).toBe(`draft2-${ctx.seq}`);
      },
    },
    {
      name: 'revision publish by a member session is host-only',
      actor: 'member',
      request: (ctx) => postAs(ctx, 'member', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 403,
      code: 'HOST_ONLY',
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(0);
      },
    },
    {
      name: 'revision publish signed-out fails closed',
      actor: 'anon',
      request: (ctx) => postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(0);
      },
    },
    {
      name: 'revision publish with only a capability fails closed (session-only host gate)',
      actor: 'capability',
      request: (ctx) => postAs(ctx, 'capability', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 401,
      code: 'AUTH_REQUIRED',
    },
    {
      name: 'revision publish by the host on a free-tier beta Circle needs Author Pass',
      actor: 'host',
      setup: () => makeFixture({ planTier: 'free' }),
      request: (ctx) => postAs(ctx, 'host', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 403,
      code: 'UPGRADE_REQUIRED',
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(0);
      },
    },
    {
      name: 'revision publish by the host with an expired Author Pass needs renewal',
      actor: 'host',
      setup: () => makeFixture({ planExpiresAt: Date.now() - 1000 }),
      request: (ctx) => postAs(ctx, 'host', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 403,
      code: 'UPGRADE_REQUIRED',
    },
    {
      name: 'revision publish on a byo_epub Circle is not an editorial surface',
      actor: 'host',
      setup: () => makeFixture({ mode: 'byo_epub', planTier: 'free' }),
      request: (ctx) => postAs(ctx, 'host', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 403,
      code: 'NOT_AUTHOR_BETA',
    },
    {
      name: 'revision publish on a JWK Circle without a signature is rejected',
      actor: 'host',
      setup: jwkSetup,
      request: (ctx) => postAs(ctx, 'host', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx)),
      expected: 401,
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(0);
      },
    },
    {
      name: 'revision publish on a JWK Circle with a bad signature is rejected',
      actor: 'member',
      setup: jwkSetup,
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/revisions`, revisionBody(ctx), {
          'x-marge-sig': 'invalid-sig',
        }),
      expected: 403,
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(0);
      },
    },
    {
      name: 'revision publish on a JWK Circle with a valid signature needs no session',
      actor: 'anon',
      setup: jwkSetup,
      request: async (ctx) => {
        const payload = revisionBody(ctx);
        const sig = await signPayload(ctx.hostIdentity!.privateJwk, payload);
        return postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/revisions`, payload, {
          'x-marge-sig': sig,
        });
      },
      expected: 201,
      verify: (ctx) => {
        expect(repo.listRevisions(ctx.groupId)).toHaveLength(1);
      },
    },
    {
      name: 'revision list by a member returns the seeded revision',
      actor: 'member',
      setup: () => makeFixture({ seedRevision: true }),
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}/revisions`),
      expected: 200,
      bodyIncludes: 'SeedRev',
    },
    {
      name: 'revision list by a cross-group outsider is denied without leaking',
      actor: 'outsider',
      setup: () => makeFixture({ seedRevision: true }),
      request: (ctx) => getAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/revisions`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      bodyExcludes: 'SeedRev',
    },
    {
      name: 'revision list signed-out is denied',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', `/api/groups/${ctx.groupId}/revisions`),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },
    {
      name: 'revision list with another Circle capability is denied (cross-group)',
      actor: 'capability',
      request: (ctx) =>
        fetch(`${baseUrl}/api/groups/${ctx.otherGroupId}/revisions`, {
          headers: { 'x-marge-capability': ctx.capabilityToken },
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },

    // ---- Telemetry ----
    {
      name: 'telemetry aggregates are readable by the host on an editorial Circle',
      actor: 'host',
      request: (ctx) => getAs(ctx, 'host', `/api/groups/${ctx.groupId}/telemetry`),
      expected: 200,
      verify: (_ctx, text) => {
        const body = jsonBody(text);
        expect(body.blocks[0]).toMatchObject({ block_index: 3, total_dwell_ms: 7000 });
      },
    },
    {
      name: 'telemetry aggregates are host/editorial only for a member',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}/telemetry`),
      expected: 403,
      code: 'UPGRADE_REQUIRED',
    },
    {
      name: 'telemetry aggregates stay closed to the host on a free-tier Circle',
      actor: 'host',
      setup: () => makeFixture({ planTier: 'free' }),
      request: (ctx) => getAs(ctx, 'host', `/api/groups/${ctx.groupId}/telemetry`),
      expected: 403,
      code: 'UPGRADE_REQUIRED',
    },
    {
      name: 'telemetry POST by a member is accepted into the aggregates',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/telemetry`, {
          entries: [{ block_index: 9, dwell_ms: 1000, reread_count: 1 }],
        }),
      expected: 200,
      verify: (ctx) => {
        expect(repo.listTelemetry(ctx.groupId).some((b) => b.block_index === 9)).toBe(true);
      },
    },
    {
      name: 'telemetry POST by a capability guest is accepted',
      actor: 'capability',
      request: (ctx) =>
        postAs(ctx, 'capability', `/api/groups/${ctx.groupId}/telemetry`, {
          entries: [{ block_index: 9, dwell_ms: 1000, reread_count: 1 }],
        }),
      expected: 200,
    },
    {
      name: 'telemetry POST by a cross-group outsider is denied without mutating aggregates',
      actor: 'outsider',
      request: (ctx) =>
        postAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/telemetry`, {
          entries: [{ block_index: 99, dwell_ms: 1000, reread_count: 1 }],
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(repo.listTelemetry(ctx.groupId).some((b) => b.block_index === 99)).toBe(false);
      },
    },
    {
      name: 'telemetry POST signed-out is denied',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/telemetry`, {
          entries: [{ block_index: 99, dwell_ms: 1000, reread_count: 1 }],
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(repo.listTelemetry(ctx.groupId).some((b) => b.block_index === 99)).toBe(false);
      },
    },
    {
      name: 'telemetry POST by a banned reader is denied',
      actor: 'banned',
      setup: () => makeFixture({ withBanned: true }),
      request: (ctx) =>
        postAs(ctx, 'banned', `/api/groups/${ctx.groupId}/telemetry`, {
          entries: [{ block_index: 99, dwell_ms: 1000, reread_count: 1 }],
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },
    {
      name: 'telemetry DELETE /me by a member purges only their v2 rows',
      actor: 'member',
      setup: async () => seedMemberTelemetryV2(await makeFixture(), 'member'),
      request: (ctx) => deleteAs(ctx, 'member', `/api/groups/${ctx.groupId}/telemetry/me`),
      expected: 200,
      verify: (ctx) => {
        expect(repo.listTelemetryV2(ctx.groupId, ctx.group.cts_hash)).toHaveLength(0);
      },
    },
    {
      name: 'telemetry DELETE /me by a capability guest purges their v2 rows',
      actor: 'capability',
      setup: async () => seedMemberTelemetryV2(await makeFixture(), 'capability'),
      request: (ctx) => deleteAs(ctx, 'capability', `/api/groups/${ctx.groupId}/telemetry/me`),
      expected: 200,
      verify: (ctx) => {
        expect(repo.listTelemetryV2(ctx.groupId, ctx.group.cts_hash)).toHaveLength(0);
      },
    },
    {
      name: 'telemetry DELETE /me signed-out is denied (401) and keeps the member rows',
      actor: 'anon',
      setup: async () => seedMemberTelemetryV2(await makeFixture(), 'member'),
      request: (ctx) => deleteAs(ctx, 'anon', `/api/groups/${ctx.groupId}/telemetry/me`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.listTelemetryV2(ctx.groupId, ctx.group.cts_hash).length).toBeGreaterThan(0);
      },
    },
    {
      name: 'telemetry DELETE /me by a cross-group outsider is denied (403) and keeps the member rows',
      actor: 'outsider',
      setup: async () => seedMemberTelemetryV2(await makeFixture(), 'member'),
      request: (ctx) => deleteAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/telemetry/me`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(repo.listTelemetryV2(ctx.groupId, ctx.group.cts_hash).length).toBeGreaterThan(0);
      },
    },
    // ---- Checkpoints ----
    {
      name: 'checkpoint create by the host on a byo_epub Circle is allowed',
      actor: 'host',
      setup: () => makeFixture({ mode: 'byo_epub', planTier: 'free' }),
      request: (ctx) =>
        postAs(ctx, 'host', `/api/groups/${ctx.groupId}/checkpoints`, {
          id: `cp-new-${ctx.seq}`,
          chapter_index: 0,
          prompt_text: 'Landed?',
        }),
      expected: 201,
      verify: (ctx) => {
        expect(repo.listCheckpoints(ctx.groupId).some((c) => c.id === `cp-new-${ctx.seq}`)).toBe(true);
      },
    },
    {
      name: 'checkpoint create by a member is host-only',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/checkpoints`, {
          id: `cp-new-${ctx.seq}`,
          chapter_index: 0,
          prompt_text: 'Landed?',
        }),
      expected: 403,
      code: 'HOST_ONLY',
      verify: (ctx) => {
        expect(repo.listCheckpoints(ctx.groupId).some((c) => c.id === `cp-new-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'checkpoint create signed-out needs a host session',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/checkpoints`, {
          chapter_index: 0,
          prompt_text: 'Landed?',
        }),
      expected: 401,
      code: 'AUTH_REQUIRED',
    },
    {
      name: 'checkpoint list by a member returns the prompts and tallies',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', `/api/groups/${ctx.groupId}/checkpoints`),
      expected: 200,
      bodyIncludes: 'Hook landed?',
    },
    {
      name: 'checkpoint list by a capability guest returns the prompts and tallies',
      actor: 'capability',
      request: (ctx) => getAs(ctx, 'capability', `/api/groups/${ctx.groupId}/checkpoints`),
      expected: 200,
      bodyIncludes: 'Hook landed?',
    },
    {
      name: 'checkpoint list signed-out is denied (401) without prompts or notes',
      actor: 'anon',
      setup: () => seedResponseWithNote(),
      request: (ctx) => getAs(ctx, 'anon', `/api/groups/${ctx.groupId}/checkpoints`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      bodyExcludes: 'Hook landed?',
    },
    {
      name: 'checkpoint list by a cross-group outsider is denied (403) without prompts',
      actor: 'outsider',
      request: (ctx) => getAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/checkpoints`),
      expected: 403,
      code: 'NOT_A_MEMBER',
      bodyExcludes: 'Hook landed?',
    },
    {
      name: 'checkpoint respond by a member ignores a spoofed body user_id',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/checkpoints/${ctx.checkpointId}/respond`, {
          user_id: ctx.outsider.id,
          choice: 'Landed well',
          note_text: 'great',
        }),
      expected: 200,
      verify: (ctx) => {
        const responses = repo.listCheckpointResponses(ctx.groupId, ctx.checkpointId);
        expect(responses).toHaveLength(1);
        expect(responses[0].user_id).toBe(ctx.member.id);
      },
    },
    {
      name: 'checkpoint respond by a capability guest is recorded under the guest id',
      actor: 'capability',
      request: (ctx) =>
        postAs(ctx, 'capability', `/api/groups/${ctx.groupId}/checkpoints/${ctx.checkpointId}/respond`, {
          user_id: ctx.outsider.id,
          choice: 'Confusing',
        }),
      expected: 200,
      verify: (ctx) => {
        const responses = repo.listCheckpointResponses(ctx.groupId, ctx.checkpointId);
        expect(responses[0]?.user_id).toBe(ctx.guestUserId);
      },
    },
    {
      name: 'checkpoint respond by a cross-group outsider is denied without a tally',
      actor: 'outsider',
      request: (ctx) =>
        postAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/checkpoints/${ctx.checkpointId}/respond`, {
          user_id: ctx.member.id,
          choice: 'Landed well',
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(
          repo.listCheckpoints(ctx.groupId).find((c) => c.id === ctx.checkpointId)?.total_responses
        ).toBe(0);
      },
    },
    {
      name: 'checkpoint respond signed-out is denied',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/checkpoints/${ctx.checkpointId}/respond`, {
          user_id: ctx.member.id,
          choice: 'Landed well',
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },
    {
      name: 'checkpoint respond with a checkpoint id from another Circle is 404 (cross-group)',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.otherGroupId}/checkpoints/${ctx.checkpointId}/respond`, {
          user_id: ctx.member.id,
          choice: 'Landed well',
        }),
      expected: 404,
      verify: (ctx) => {
        expect(
          repo.listCheckpoints(ctx.groupId).find((c) => c.id === ctx.checkpointId)?.total_responses
        ).toBe(0);
      },
    },
    {
      name: 'checkpoint responses (with notes) are readable by the host',
      actor: 'host',
      setup: () => seedResponseWithNote(),
      request: (ctx) =>
        getAs(ctx, 'host', `/api/groups/${ctx.groupId}/checkpoints/${ctx.checkpointId}/responses`),
      expected: 200,
      bodyIncludes: 'HOST-ONLY-NOTE',
    },
    {
      name: 'checkpoint responses are denied to a member without leaking notes',
      actor: 'member',
      setup: () => seedResponseWithNote(),
      request: (ctx) =>
        getAs(ctx, 'member', `/api/groups/${ctx.groupId}/checkpoints/${ctx.checkpointId}/responses`),
      expected: 403,
      code: 'HOST_ONLY',
      bodyExcludes: 'HOST-ONLY-NOTE',
    },
    // ---- Lounge ----
    {
      name: 'lounge POST by a member as themselves is stored',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'MATRIX-LOUNGE-POST',
          author_id: ctx.member.id,
        }),
      expected: 201,
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.body === 'MATRIX-LOUNGE-POST')).toBe(true);
      },
    },
    {
      name: 'lounge POST by a cross-group outsider as themselves is denied',
      actor: 'outsider',
      request: (ctx) =>
        postAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'OUTSIDER-LOUNGE',
          author_id: ctx.outsider.id,
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.body === 'OUTSIDER-LOUNGE')).toBe(false);
      },
    },
    {
      name: 'lounge POST signed-out needs a session',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'ANON-LOUNGE',
          author_id: ctx.member.id,
        }),
      expected: 401,
      code: 'AUTH_REQUIRED',
    },
    {
      name: 'lounge POST with only a capability needs a session (session-only gate)',
      actor: 'capability',
      request: (ctx) =>
        postAs(ctx, 'capability', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'GUEST-LOUNGE-POST',
          author_id: ctx.guestUserId,
        }),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.body === 'GUEST-LOUNGE-POST')).toBe(false);
      },
    },
    {
      name: 'lounge POST spoofing another author is denied',
      actor: 'member',
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'SPOOFED-LOUNGE',
          author_id: ctx.host.id,
        }),
      expected: 403,
      code: 'AUTHOR_MISMATCH',
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.body === 'SPOOFED-LOUNGE')).toBe(false);
      },
    },
    {
      name: 'lounge POST by a banned reader as themselves is denied',
      actor: 'banned',
      setup: () => makeFixture({ withBanned: true }),
      request: (ctx) =>
        postAs(ctx, 'banned', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'BANNED-LOUNGE',
          author_id: ctx.banned!.id,
        }),
      expected: 403,
      code: 'NOT_A_MEMBER',
    },
    {
      name: 'lounge POST to an archived Circle is gone (410)',
      actor: 'member',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) =>
        postAs(ctx, 'member', `/api/groups/${ctx.groupId}/messages`, {
          chapter_index: 0,
          body: 'ARCHIVED-LOUNGE',
          author_id: ctx.member.id,
        }),
      expected: 410,
      code: 'CIRCLE_ARCHIVED',
    },
    {
      name: 'lounge GET above the reader ceiling returns counts, never bodies',
      actor: 'member',
      setup: () => makeFixture({ seedLockedLounge: true }),
      request: (ctx) =>
        getAs(ctx, 'member', `/api/groups/${ctx.groupId}/messages?chapter=5&max_chapter=2`),
      expected: 200,
      bodyExcludes: 'LOCKED-CHAPTER-SECRET',
      verify: (_ctx, text) => {
        const body = jsonBody(text);
        // chapter=5 with max_chapter=2: the ceiling wins, so no bodies at all.
        expect(body.messages).toEqual([]);
        expect(body.locked_chapter_counts).toMatchObject({ '5': 1 });
      },
    },
    {
      name: 'lounge GET hides messages from a reader the viewer blocked',
      actor: 'blocker',
      setup: () => makeFixture({ withBlocker: true }),
      request: (ctx) =>
        getAs(ctx, 'blocker', `/api/groups/${ctx.groupId}/messages?max_chapter=0`),
      expected: 200,
      bodyIncludes: 'MEMBER-LOUNGE',
      bodyExcludes: 'BLOCKED-LOUNGE-SECRET',
    },
    {
      name: 'lounge DELETE by the author (member session) removes the message',
      actor: 'member',
      request: (ctx) => deleteAs(ctx, 'member', `/api/groups/${ctx.groupId}/messages/${ctx.loungeMessageId}`),
      expected: 200,
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.id === ctx.loungeMessageId)).toBe(false);
      },
    },
    {
      name: 'lounge DELETE by the host removes a member message',
      actor: 'host',
      request: (ctx) => deleteAs(ctx, 'host', `/api/groups/${ctx.groupId}/messages/${ctx.loungeMessageId}`),
      expected: 200,
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.id === ctx.loungeMessageId)).toBe(false);
      },
    },
    {
      name: 'lounge DELETE by a cross-group outsider is denied and keeps the message',
      actor: 'outsider',
      request: (ctx) => deleteAs(ctx, 'outsider', `/api/groups/${ctx.groupId}/messages/${ctx.loungeMessageId}`),
      expected: 403,
      code: 'MESSAGE_DELETE_FORBIDDEN',
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.id === ctx.loungeMessageId)).toBe(true);
      },
    },
    {
      name: 'lounge DELETE signed-out needs a session and keeps the message',
      actor: 'anon',
      request: (ctx) => deleteAs(ctx, 'anon', `/api/groups/${ctx.groupId}/messages/${ctx.loungeMessageId}`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.id === ctx.loungeMessageId)).toBe(true);
      },
    },
    {
      name: 'lounge DELETE with only a capability needs a session (session-only gate)',
      actor: 'capability',
      setup: () => makeFixture({ seedGuestMessage: true }),
      request: (ctx) =>
        deleteAs(ctx, 'capability', `/api/groups/${ctx.groupId}/messages/msg-guest-${ctx.seq}`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.listGroupMessages(ctx.groupId).some((m) => m.id === `msg-guest-${ctx.seq}`)).toBe(true);
      },
    },

    // ---- Editions ----
    {
      name: 'free edition download by a signed-out caller returns the track',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', `/api/editions/${FREE_EDITION_ID}/download`),
      expected: 200,
      bodyIncludes: 'FREE-EDITION-BYTES',
    },
    {
      name: 'paid edition download signed-out is denied without bytes',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', `/api/editions/${PAID_EDITION_ID}/download`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      bodyExcludes: PAID_EDITION_BYTES,
    },
    {
      name: 'paid edition download by a non-owner session is locked',
      actor: 'member',
      request: (ctx) => getAs(ctx, 'member', `/api/editions/${PAID_EDITION_ID}/download`),
      expected: 403,
      code: 'EDITION_LOCKED',
      bodyExcludes: PAID_EDITION_BYTES,
    },
    {
      name: 'paid edition download by the entitlement owner returns the track',
      actor: 'member',
      setup: () => makeFixture({ editionOwner: true }),
      request: (ctx) => getAs(ctx, 'member', `/api/editions/${PAID_EDITION_ID}/download`),
      expected: 200,
      bodyIncludes: PAID_EDITION_BYTES,
    },
    {
      name: 'paid edition raw blob GET by a non-owner is locked (no listing bypass)',
      actor: 'outsider',
      request: (ctx) => getAs(ctx, 'outsider', '/api/blobs/mx-paid.marge'),
      expected: 403,
      code: 'EDITION_LOCKED',
      bodyExcludes: PAID_EDITION_BYTES,
    },
    {
      name: 'paid edition raw blob GET by the owner returns the track',
      actor: 'member',
      setup: () => makeFixture({ editionOwner: true }),
      request: (ctx) => getAs(ctx, 'member', '/api/blobs/mx-paid.marge'),
      expected: 200,
      bodyIncludes: PAID_EDITION_BYTES,
    },
    {
      name: 'edition download for a missing edition is 404',
      actor: 'anon',
      request: (ctx) => getAs(ctx, 'anon', '/api/editions/mx-no-such-edition/download'),
      expected: 404,
    },
    {
      name: 'edition publish signed-out needs Pro or Author Pass',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', '/api/editions', {
          id: `mx-edition-anon-${ctx.seq}`,
          cts_hash: 'mx-ed-hash',
          title: 'Book',
          shingle_signature: [1],
          creator_name: 'Creator',
          edition_title: 'Track',
          track_kind: 'commentary',
          blob_key: `mx-ed-anon-${ctx.seq}.marge`,
          annotation_count: 1,
        }),
      expected: 403,
      code: 'UPGRADE_REQUIRED',
      verify: (ctx) => {
        expect(repo.getEdition(`mx-edition-anon-${ctx.seq}`)).toBeNull();
      },
    },
    {
      name: 'edition publish by a Pro host is allowed',
      actor: 'proHost',
      request: (ctx) =>
        postAs(ctx, 'proHost', '/api/editions', {
          id: `mx-edition-pro-${ctx.seq}`,
          cts_hash: 'mx-pro-hash',
          title: 'Book',
          shingle_signature: [1],
          creator_name: 'Creator',
          edition_title: 'Track',
          track_kind: 'commentary',
          blob_key: `mx-ed-pro-${ctx.seq}.marge`,
          annotation_count: 1,
        }),
      expected: 201,
      verify: (ctx) => {
        expect(repo.getEdition(`mx-edition-pro-${ctx.seq}`)).not.toBeNull();
      },
    },

    // ---- Join (PUT members/me) ----
    {
      name: 'join as a new guest on an active Circle mints a capability',
      actor: 'anon',
      setup: () =>
        makeFixture({ mode: 'byo_epub', planTier: 'free', includeCapabilityGuest: false }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-${ctx.seq}`,
          display_name: 'Joiner',
        }),
      expected: 200,
      verify: (ctx, text) => {
        const userId = `joiner-${ctx.seq}`;
        expect(repo.isMember(ctx.groupId, userId)).toBe(true);
        const token = (jsonBody(text) as { capability_token?: string }).capability_token;
        expect(token).toBeTruthy();
        expect(repo.verifyCapability(ctx.groupId, token!)).toBe(userId);
      },
    },
    {
      name: 'join an archived Circle is gone (410) for a new guest',
      actor: 'anon',
      setup: () => makeFixture({ archived: true }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-${ctx.seq}`,
          display_name: 'Late',
        }),
      expected: 410,
      code: 'CIRCLE_ARCHIVED',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, `joiner-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'join by a banned reader is denied and records no membership',
      actor: 'banned',
      setup: () => makeFixture({ withBanned: true }),
      request: (ctx) =>
        putAs(ctx, 'banned', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: ctx.banned!.id,
          display_name: 'Back Again',
        }),
      expected: 403,
      code: 'BANNED_FROM_CIRCLE',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, ctx.banned!.id)).toBe(false);
      },
    },
    {
      name: 'join by a kicked (not banned) reader is allowed again',
      actor: 'kicked',
      setup: () => makeFixture({ withKicked: true }),
      request: (ctx) =>
        putAs(ctx, 'kicked', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: ctx.kicked!.id,
          display_name: 'Returned',
        }),
      expected: 200,
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, ctx.kicked!.id)).toBe(true);
        expect(repo.isBannedFromGroup(ctx.groupId, ctx.kicked!.id)).toBe(false);
      },
    },
    {
      name: 'join a seat-full Free Circle is denied and logs a join attempt',
      actor: 'anon',
      setup: () =>
        makeFixture({ mode: 'byo_epub', planTier: 'free', fullFree: true }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-full-${ctx.seq}`,
          display_name: 'Fourth',
        }),
      expected: 403,
      code: 'CIRCLE_FULL',
      verify: (ctx, text) => {
        expect(repo.isMember(ctx.groupId, `joiner-full-${ctx.seq}`)).toBe(false);
        expect(
          repo.listJoinAttempts(ctx.groupId).some((a) => a.requester_user_id === `joiner-full-${ctx.seq}`)
        ).toBe(true);
        expect(jsonBody(text)).toMatchObject({ member_count: 3, max_members: 3 });
      },
    },
    {
      name: 'join update by an existing member bypasses the seat cap',
      actor: 'member',
      setup: () =>
        makeFixture({ mode: 'byo_epub', planTier: 'free', fullFree: true }),
      request: (ctx) =>
        putAs(ctx, 'member', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: ctx.member.id,
          display_name: 'Member Updated',
        }),
      expected: 200,
      verify: (ctx) => {
        expect(repo.listMembers(ctx.groupId)).toHaveLength(3);
      },
    },
    {
      name: 'join a seat-full Pro Circle is denied at 50 seats',
      actor: 'anon',
      setup: () =>
        makeFixture({
          mode: 'byo_epub',
          planTier: 'book_club_pro',
          fullPro: true,
          includeCapabilityGuest: false,
        }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-pro-${ctx.seq}`,
          display_name: '51st',
        }),
      expected: 403,
      code: 'CIRCLE_FULL',
      verify: (ctx, text) => {
        expect(jsonBody(text)).toMatchObject({ member_count: 50, max_members: 50 });
        expect(repo.isMember(ctx.groupId, `joiner-pro-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'join after access closes is denied for a new reader',
      actor: 'anon',
      setup: () => makeFixture({ accessClosed: true }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-late-${ctx.seq}`,
          display_name: 'Late',
        }),
      expected: 403,
      code: 'ACCESS_CLOSED',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, `joiner-late-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'join update by an existing member still works after access closes',
      actor: 'member',
      setup: () => makeFixture({ accessClosed: true }),
      request: (ctx) =>
        putAs(ctx, 'member', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: ctx.member.id,
          display_name: 'Still Here',
        }),
      expected: 200,
    },
    {
      name: 'join after invite rotation without a token is denied',
      actor: 'anon',
      setup: () => makeFixture({ rotateInvite: true }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-rot-${ctx.seq}`,
          display_name: 'No Token',
        }),
      expected: 403,
      code: 'INVITE_TOKEN_REQUIRED',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, `joiner-rot-${ctx.seq}`)).toBe(false);
      },
    },
    {
      name: 'join after invite rotation with the old token is denied',
      actor: 'anon',
      setup: () => makeFixture({ rotateInvite: true }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-rot-${ctx.seq}`,
          display_name: 'Old Token',
          invite_token: ctx.oldInviteToken,
        }),
      expected: 403,
      code: 'INVALID_INVITE_TOKEN',
    },
    {
      name: 'join after invite rotation with the fresh token succeeds',
      actor: 'anon',
      setup: () => makeFixture({ rotateInvite: true }),
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: `joiner-rot-${ctx.seq}`,
          display_name: 'Fresh Token',
          invite_token: ctx.inviteToken,
        }),
      expected: 200,
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, `joiner-rot-${ctx.seq}`)).toBe(true);
      },
    },
    {
      name: 'join a missing Circle is 404',
      actor: 'anon',
      request: (ctx) =>
        putAs(ctx, 'anon', '/api/groups/mx-no-such-group/members/me', {
          user_id: `joiner-${ctx.seq}`,
          display_name: 'Nowhere',
        }),
      expected: 404,
    },
    {
      name: 'join claiming the host id signed-out mints no capability',
      actor: 'anon',
      request: (ctx) =>
        putAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/me`, {
          user_id: ctx.host.id,
          display_name: 'Definitely The Host',
        }),
      expected: 200,
      verify: (_ctx, text) => {
        expect((jsonBody(text) as { capability_token?: string }).capability_token).toBeUndefined();
      },
    },

    // ---- Member admin: kick / ban / leave / rotate / archive ----
    {
      name: 'member kick by the host removes without a ban',
      actor: 'host',
      request: (ctx) =>
        deleteAs(ctx, 'host', `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.member.id)}`),
      expected: 200,
      verify: (ctx, text) => {
        expect(jsonBody(text)).toMatchObject({ ok: true, removed: true, banned: false });
        expect(repo.isMember(ctx.groupId, ctx.member.id)).toBe(false);
        expect(repo.isBannedFromGroup(ctx.groupId, ctx.member.id)).toBe(false);
      },
    },
    {
      name: 'member ban by the host records the ban',
      actor: 'host',
      request: (ctx) =>
        deleteAs(
          ctx,
          'host',
          `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.member.id)}?ban=1`
        ),
      expected: 200,
      verify: (ctx, text) => {
        expect(jsonBody(text)).toMatchObject({ ok: true, removed: true, banned: true });
        expect(repo.isBannedFromGroup(ctx.groupId, ctx.member.id)).toBe(true);
      },
    },
    {
      name: 'member kick of another reader by a non-host member is denied',
      actor: 'member',
      setup: () => makeFixture({ withBlocker: true }),
      request: (ctx) =>
        deleteAs(
          ctx,
          'member',
          `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.blocker!.id)}`
        ),
      expected: 403,
      code: 'HOST_ONLY',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, ctx.blocker!.id)).toBe(true);
      },
    },
    {
      name: 'member kick signed-out needs a session',
      actor: 'anon',
      request: (ctx) =>
        deleteAs(ctx, 'anon', `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.member.id)}`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, ctx.member.id)).toBe(true);
      },
    },
    {
      name: 'member kick with only a capability needs a session',
      actor: 'capability',
      request: (ctx) =>
        deleteAs(ctx, 'capability', `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.member.id)}`),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, ctx.member.id)).toBe(true);
      },
    },
    {
      name: 'member self-leave removes the reader without a ban',
      actor: 'member',
      request: (ctx) =>
        deleteAs(ctx, 'member', `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.member.id)}`),
      expected: 200,
      verify: (ctx, text) => {
        expect(jsonBody(text)).toMatchObject({ ok: true, banned: false });
        expect(repo.isMember(ctx.groupId, ctx.member.id)).toBe(false);
      },
    },
    {
      name: 'host self-leave is denied (archive instead)',
      actor: 'host',
      request: (ctx) =>
        deleteAs(ctx, 'host', `/api/groups/${ctx.groupId}/members/${encodeURIComponent(ctx.host.id)}`),
      expected: 403,
      code: 'HOST_CANNOT_LEAVE',
      verify: (ctx) => {
        expect(repo.isMember(ctx.groupId, ctx.host.id)).toBe(true);
      },
    },
    {
      name: 'invite rotate by the host replaces the token',
      actor: 'host',
      request: (ctx) => postAs(ctx, 'host', `/api/groups/${ctx.groupId}/invite/rotate`, {}),
      expected: 200,
      verify: (ctx, text) => {
        const token = (jsonBody(text) as { invite_token?: string }).invite_token;
        expect(token).toBeTruthy();
        expect(token).not.toBe(ctx.inviteToken);
        expect(repo.getGroup(ctx.groupId)?.invite_token).toBe(token);
      },
    },
    {
      name: 'invite rotate by a member is denied and keeps the token',
      actor: 'member',
      request: (ctx) => postAs(ctx, 'member', `/api/groups/${ctx.groupId}/invite/rotate`, {}),
      expected: 403,
      code: 'HOST_ONLY',
      verify: (ctx) => {
        expect(repo.getGroup(ctx.groupId)?.invite_token).toBe(ctx.inviteToken);
      },
    },
    {
      name: 'invite rotate signed-out is denied (403, not 401) and keeps the token',
      actor: 'anon',
      request: (ctx) => postAs(ctx, 'anon', `/api/groups/${ctx.groupId}/invite/rotate`, {}),
      expected: 403,
      code: 'HOST_ONLY',
      verify: (ctx) => {
        expect(repo.getGroup(ctx.groupId)?.invite_token).toBe(ctx.inviteToken);
      },
    },
    {
      name: 'archive by the host revokes every capability',
      actor: 'host',
      request: (ctx) => deleteAs(ctx, 'host', `/api/groups/${ctx.groupId}`),
      expected: 200,
      verify: (ctx, text) => {
        expect(repo.getGroup(ctx.groupId)?.archived_at).not.toBeNull();
        expect(jsonBody(text).archived_at).toBe(repo.getGroup(ctx.groupId)?.archived_at);
        expect(repo.verifyCapability(ctx.groupId, ctx.capabilityToken)).toBeNull();
      },
    },
    {
      name: 'archive by a member is denied and the Circle stays active',
      actor: 'member',
      request: (ctx) => deleteAs(ctx, 'member', `/api/groups/${ctx.groupId}`),
      expected: 403,
      code: 'HOST_ONLY',
      verify: (ctx) => {
        expect(repo.getGroup(ctx.groupId)?.archived_at).toBeNull();
      },
    },

    // ---- Group create ----
    {
      name: 'group create signed-out needs a session',
      actor: 'anon',
      request: (ctx) =>
        postAs(ctx, 'anon', '/api/groups', {
          id: `mx-created-${ctx.seq}`,
          mode: 'byo_epub',
          title: 'Anon Circle',
          cts_hash: `hash-anon-${ctx.seq}`,
          shingle_signature: [1],
          host_user_id: 'anon-host',
        }),
      expected: 401,
      code: 'AUTH_REQUIRED',
      verify: (ctx) => {
        expect(repo.getGroup(`mx-created-${ctx.seq}`)).toBeNull();
      },
    },
    {
      name: 'group create by a free host with one active Circle hits the limit',
      actor: 'host',
      request: (ctx) =>
        postAs(ctx, 'host', '/api/groups', {
          id: `mx-second-${ctx.seq}`,
          mode: 'byo_epub',
          title: 'Second Circle',
          cts_hash: `hash-second-${ctx.seq}`,
          shingle_signature: [1],
          host_user_id: ctx.host.id,
        }),
      expected: 403,
      code: 'FREE_CIRCLE_LIMIT',
      verify: (ctx) => {
        expect(repo.getGroup(`mx-second-${ctx.seq}`)).toBeNull();
      },
    },
    {
      name: 'group create by a Pro host ignores a forged plan_tier',
      actor: 'proHost',
      request: (ctx) =>
        postAs(ctx, 'proHost', '/api/groups', {
          id: `mx-pro-created-${ctx.seq}`,
          mode: 'byo_epub',
          title: 'Pro Circle',
          cts_hash: `hash-pro-${ctx.seq}`,
          shingle_signature: [1],
          host_user_id: 'ignored-when-signed-in',
          plan_tier: 'author_pass',
        }),
      expected: 201,
      verify: (ctx, text) => {
        expect(jsonBody(text)).toMatchObject({
          host_user_id: ctx.proHost.id,
          plan_tier: 'free',
        });
      },
    },
    {
      name: 'group create by a signed-in free reader forces the session host id',
      actor: 'outsider',
      request: (ctx) =>
        postAs(ctx, 'outsider', '/api/groups', {
          id: `mx-outsider-created-${ctx.seq}`,
          mode: 'byo_epub',
          title: 'Outsider Circle',
          cts_hash: `hash-outsider-${ctx.seq}`,
          shingle_signature: [1],
          host_user_id: 'spoofed-host',
        }),
      expected: 201,
      verify: (ctx, text) => {
        expect(jsonBody(text).host_user_id).toBe(ctx.outsider.id);
      },
    },
  ];

  function runMatrixCase(matrixCase: MatrixCase): void {
    it(`${matrixCase.actor} | ${matrixCase.name} | ${matrixCase.expected}`, async () => {
      const ctx = await (matrixCase.setup ? matrixCase.setup() : makeFixture());
      const res = await matrixCase.request(ctx);
      const text = new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()));
      expect(
        res.status,
        `${matrixCase.name} (${matrixCase.actor}) body=${text.slice(0, 300)}`
      ).toBe(matrixCase.expected);
      if (matrixCase.code) {
        expect(jsonBody(text)).toMatchObject({ code: matrixCase.code });
      }
      if (matrixCase.bodyIncludes) expect(text).toContain(matrixCase.bodyIncludes);
      if (matrixCase.bodyExcludes) expect(text).not.toContain(matrixCase.bodyExcludes);
      await matrixCase.verify?.(ctx, text);
    });
  }

  for (const matrixCase of matrixCases) {
    runMatrixCase(matrixCase);
  }

  describe('rate limiting (separate low-limit server)', () => {
    let rlTmpDir: string;
    let rlBaseUrl = '';
    let rlClose: () => Promise<void>;

    beforeAll(async () => {
      rlTmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-authz-matrix-rl-'));
      const rlServer = createMargeServer({
        dbPath: ':memory:',
        blobsDir: path.join(rlTmpDir, 'blobs'),
        port: 0,
        requireAuth: true,
        rateLimitPerMinute: 2,
      });
      rlBaseUrl = `http://127.0.0.1:${await rlServer.start(0)}`;
      rlClose = rlServer.close;
    });

    afterAll(async () => {
      await rlClose();
      rmSync(rlTmpDir, { recursive: true, force: true });
    });

    it('anon | third /api request from the same IP is rate limited | 429', async () => {
      const first = await fetch(`${rlBaseUrl}/api/health`);
      const second = await fetch(`${rlBaseUrl}/api/health`);
      const third = await fetch(`${rlBaseUrl}/api/health`);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after')).toBe('60');
      expect(jsonBody(await third.text())).toMatchObject({ error: 'Too many requests' });
    });
  });
});
