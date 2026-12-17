import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateReadingPlan, parseIcsCalendar, type ReadingPlan } from '../src/core/circles';
import { createMargeServer } from './index';

/**
 * Circle Rhythm server tests: reading plans, scheduled sessions, revocable
 * calendar-feed tokens and the ICS feed endpoint.
 *
 * Auth model under test (requireAuth server): reads are member/capability
 * gated like annotations and checkpoints; plan/session writes are
 * session-host only like the milestone endpoints (401 signed-out, 403
 * signed-in non-host or capability guest); archived Circles reject writes
 * with 410 and read as NOT_A_MEMBER for non-hosts. A legacy
 * requireAuth:false server is covered at the bottom for the dev-console
 * fallback behaviour.
 */

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function makePlan(targetDate: string): ReadingPlan {
  return generateReadingPlan({
    units: [
      { title: 'Chapter 1', weight: 100 },
      { title: 'Chapter 2', weight: 100 },
      { title: 'Chapter 3', weight: 200 },
    ],
    startDate: '2026-01-05',
    targetDate,
    cadenceDays: 7,
  });
}

interface Account {
  id: string;
  token: string;
}

type Actor = 'host' | 'member' | 'guest' | 'capability' | 'outsider' | 'anon';

describe('Circle Rhythm (reading plans, sessions, calendar feeds)', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let repo: ReturnType<typeof createMargeServer>['repo'];
  let host: Account;
  let member: Account;
  let outsider: Account;
  let guest: Account;
  let groupSeq = 0;

  const SESSION_START_MS = Date.UTC(2026, 0, 10, 18, 0, 0);
  const SESSION_START_ISO = '2026-01-10T18:00:00.000Z';

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-circle-rhythm-'));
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
    host = makeAccount('rhythm-host@example.com');
    member = makeAccount('rhythm-member@example.com');
    outsider = makeAccount('rhythm-outsider@example.com');
    guest = makeAccount('rhythm-guest@example.com');
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeAccount(email: string): Account {
    const user = repo.upsertUserByEmail({ email });
    const token = 'rhythm-token-' + crypto.randomUUID();
    repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  interface Fixture {
    groupId: string;
    capabilityToken: string;
  }

  function makeGroup(): Fixture {
    groupSeq += 1;
    const groupId = 'rhythm-group-' + groupSeq;
    repo.createGroup({
      id: groupId,
      mode: 'byo_epub',
      title: 'Rhythm Circle ' + groupSeq,
      cts_hash: 'rhythm-hash-' + groupSeq,
      shingle_signature: [1, 2, 3],
      host_user_id: host.id,
      plan_tier: 'free',
    });
    repo.upsertMember(groupId, host.id, { display_name: 'SECRET-HOST-NAME' });
    repo.upsertMember(groupId, member.id, { display_name: 'SECRET-MEMBER-NAME' });
    repo.upsertMember(groupId, guest.id, { display_name: 'Guest Reader' });
    const capabilityToken = repo.issueCapability(groupId, guest.id);
    return { groupId, capabilityToken };
  }

  function headersFor(fx: Fixture, actor: Actor): Record<string, string> {
    switch (actor) {
      case 'host':
        return { Authorization: 'Bearer ' + host.token };
      case 'member':
        return { Authorization: 'Bearer ' + member.token };
      case 'guest':
        return { Authorization: 'Bearer ' + guest.token };
      case 'outsider':
        return { Authorization: 'Bearer ' + outsider.token };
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
    init: { method?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    return fetch(baseUrl + pathname, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined || init.rawBody !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...headersFor(fx, actor),
        ...(init.headers ?? {}),
      },
      body: init.rawBody ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    });
  }

  async function putPlanAsHost(fx: Fixture, plan: ReadingPlan): Promise<Response> {
    return call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: plan,
    });
  }

  async function createSessionAsHost(
    fx: Fixture,
    overrides: Record<string, unknown> = {}
  ): Promise<Response> {
    return call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions', {
      method: 'POST',
      body: {
        title: 'Saturday discussion',
        starts_at: SESSION_START_MS,
        duration_minutes: 60,
        spoiler_scope_fraction: 0.5,
        ...overrides,
      },
    });
  }

  async function createTokenAs(
    fx: Fixture,
    actor: Actor
  ): Promise<{ status: number; body: Record<string, any> }> {
    const res = await call(fx, actor, '/api/groups/' + fx.groupId + '/calendar-token', {
      method: 'POST',
      body: {},
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it('round-trips a host plan: PUT bumps version, members and capability guests read it', async () => {
    const fx = makeGroup();
    const emptyRes = await call(fx, 'member', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(emptyRes.status).toBe(200);
    const empty = (await emptyRes.json()) as Record<string, any>;
    expect(empty.plan).toBeNull();
    expect(empty.version).toBe(0);

    const plan = makePlan('2026-01-26');
    const putRes = await putPlanAsHost(fx, plan);
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as Record<string, any>;
    expect(saved.version).toBe(1);
    expect(saved.updated_by).toBe(host.id);
    expect(saved.plan.milestones).toHaveLength(plan.milestones.length);
    expect(saved.plan.milestones[saved.plan.milestones.length - 1].targetFraction).toBe(1);

    const plan2 = makePlan('2026-02-02');
    const put2 = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: { plan: plan2 },
    });
    expect(put2.status).toBe(200);
    expect(((await put2.json()) as Record<string, any>).version).toBe(2);

    for (const actor of ['member', 'guest', 'capability'] as Actor[]) {
      const res = await call(fx, actor, '/api/groups/' + fx.groupId + '/reading-plan');
      expect(res.status, actor).toBe(200);
      const body = (await res.json()) as Record<string, any>;
      expect(body.version).toBe(2);
      expect(body.plan.targetDate).toBe('2026-02-02');
    }
  });

  it('denies plan writes to members, outsiders, capability guests and signed-out callers', async () => {
    const fx = makeGroup();
    const plan = makePlan('2026-01-26');
    const memberRes = await call(fx, 'member', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: plan,
    });
    expect(memberRes.status).toBe(403);
    expect(((await memberRes.json()) as Record<string, any>).code).toBe('HOST_ONLY');

    const outsiderRes = await call(fx, 'outsider', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: plan,
    });
    expect(outsiderRes.status).toBe(403);

    const capabilityRes = await call(fx, 'capability', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: plan,
    });
    expect(capabilityRes.status).toBe(401);

    const anonRes = await call(fx, 'anon', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: plan,
    });
    expect(anonRes.status).toBe(401);
    expect(((await anonRes.json()) as Record<string, any>).code).toBe('AUTH_REQUIRED');

    const outsiderGet = await call(fx, 'outsider', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(outsiderGet.status).toBe(403);
    expect(((await outsiderGet.json()) as Record<string, any>).code).toBe('NOT_A_MEMBER');

    const anonGet = await call(fx, 'anon', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(anonGet.status).toBe(401);

    const missing = await call(fx, 'host', '/api/groups/rhythm-no-such-group/reading-plan');
    expect(missing.status).toBe(404);
  });

  it('rejects malformed plans and invalid JSON without storing anything', async () => {
    const fx = makeGroup();
    const good = makePlan('2026-01-26');
    const tampered = {
      ...good,
      milestones: good.milestones.map((m, i) =>
        i === good.milestones.length - 1 ? { ...m, targetFraction: 0.5 } : m
      ),
    };
    const tamperedRes = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: tampered,
    });
    expect(tamperedRes.status).toBe(400);
    const tamperedBody = (await tamperedRes.json()) as Record<string, any>;
    expect(tamperedBody.code).toBe('INVALID_READING_PLAN');
    expect(Array.isArray(tamperedBody.errors)).toBe(true);

    const garbageRes = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: { not: 'a plan' },
    });
    expect(garbageRes.status).toBe(400);

    const badJsonRes = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      rawBody: '{not json',
    });
    expect(badJsonRes.status).toBe(400);
    expect(((await badJsonRes.json()) as Record<string, any>).code).toBe('INVALID_JSON');

    const after = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(((await after.json()) as Record<string, any>).plan).toBeNull();
  });

  it('lets the host delete the plan once, then reports it gone', async () => {
    const fx = makeGroup();
    expect((await putPlanAsHost(fx, makePlan('2026-01-26'))).status).toBe(200);
    const memberDelete = await call(fx, 'member', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'DELETE',
    });
    expect(memberDelete.status).toBe(403);
    const del = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
    const again = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'DELETE',
    });
    expect(again.status).toBe(404);
    const get = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(((await get.json()) as Record<string, any>).plan).toBeNull();
  });

  it('keeps plan version and milestone SEQUENCE monotonic across delete and recreate', async () => {
    const fx = makeGroup();
    const first = await putPlanAsHost(fx, makePlan('2026-01-26'));
    expect(first.status).toBe(200);
    expect(((await first.json()) as Record<string, any>).version).toBe(1);
    const second = await putPlanAsHost(fx, makePlan('2026-02-02'));
    expect(second.status).toBe(200);
    expect(((await second.json()) as Record<string, any>).version).toBe(2);

    const { body } = await createTokenAs(fx, 'member');
    const milestoneUid = 'plan-' + fx.groupId + '-milestone-1@marge.circles';
    const beforeFeed = await fetch(baseUrl + body.feed_path);
    expect(beforeFeed.status).toBe(200);
    const beforeEvent = parseIcsCalendar(await beforeFeed.text()).find((e) => e.uid === milestoneUid);
    expect(beforeEvent?.sequence).toBe(2);

    const deleted = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);

    const recreatedRes = await putPlanAsHost(fx, makePlan('2026-02-09'));
    expect(recreatedRes.status).toBe(200);
    const recreated = (await recreatedRes.json()) as Record<string, any>;
    expect(recreated.version).toBe(3);
    expect(recreated.version).toBeGreaterThan(2);

    const afterFeed = await fetch(baseUrl + body.feed_path);
    expect(afterFeed.status).toBe(200);
    const afterEvent = parseIcsCalendar(await afterFeed.text()).find((e) => e.uid === milestoneUid);
    expect(afterEvent?.uid).toBe(beforeEvent?.uid);
    expect(afterEvent?.sequence).toBe(3);
    expect(afterEvent!.sequence).toBeGreaterThan(beforeEvent!.sequence);
  });

  it('serves a feed for a max-date (9999-12-31) milestone without overflowing DTEND', async () => {
    const fx = makeGroup();
    const maxDatePlan: ReadingPlan = {
      startDate: '9999-12-30',
      targetDate: '9999-12-31',
      units: [{ id: 'unit-1', title: 'Chapter 1', weight: 1 }],
      totalWeight: 1,
      allowedWeekdays: [0, 1, 2, 3, 4, 5, 6],
      blackoutDates: [],
      milestones: [
        {
          id: 'milestone-1',
          label: 'Far future',
          targetFraction: 1,
          dueDate: '9999-12-31',
          unitIndex: 0,
          unitTitle: 'Chapter 1',
        },
      ],
    };
    const saved = await putPlanAsHost(fx, maxDatePlan);
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as Record<string, any>).plan.milestones[0].dueDate).toBe('9999-12-31');

    const { body } = await createTokenAs(fx, 'member');
    const feed = await fetch(baseUrl + body.feed_path);
    expect(feed.status).toBe(200);
    const text = await feed.text();
    expect(text).toContain('DTSTART;VALUE=DATE:99991231');
    expect(text).not.toContain('DURATION');
    expect(text).not.toContain('10000');
    const events = parseIcsCalendar(text);
    expect(events).toHaveLength(1);
    expect(events[0].time).toEqual({ kind: 'all-day', date: '9999-12-31' });
    expect(events[0].uid).toBe('plan-' + fx.groupId + '-milestone-1@marge.circles');
  });

  it('rejects oversize plan bodies with 413', async () => {
    const fx = makeGroup();
    const huge = makePlan('2026-01-26');
    huge.milestones[0].label = 'x'.repeat(600 * 1024);
    const res = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan', {
      method: 'PUT',
      body: huge,
    });
    expect(res.status).toBe(413);
    await res.text();
  });

  it('creates, lists, patches and cancels sessions with host-only writes', async () => {
    const fx = makeGroup();
    const created = await createSessionAsHost(fx, { starts_at: SESSION_START_ISO });
    expect(created.status).toBe(201);
    const session = (await created.json()) as Record<string, any>;
    expect(session.starts_at).toBe(SESSION_START_MS);
    expect(session.duration_minutes).toBe(60);
    expect(session.spoiler_scope_fraction).toBe(0.5);
    expect(session.scope_label).toBeNull();
    expect(session.sequence).toBe(0);
    expect(session.cancelled_at).toBeNull();
    expect(session.created_by).toBe(host.id);

    const list = await call(fx, 'member', '/api/groups/' + fx.groupId + '/sessions');
    expect(list.status).toBe(200);
    expect(((await list.json()) as Record<string, any>).sessions).toHaveLength(1);

    const memberPost = await call(fx, 'member', '/api/groups/' + fx.groupId + '/sessions', {
      method: 'POST',
      body: { title: 'Nope', starts_at: SESSION_START_MS, duration_minutes: 30 },
    });
    expect(memberPost.status).toBe(403);
    const anonPost = await call(fx, 'anon', '/api/groups/' + fx.groupId + '/sessions', {
      method: 'POST',
      body: { title: 'Nope', starts_at: SESSION_START_MS, duration_minutes: 30 },
    });
    expect(anonPost.status).toBe(401);
    const capabilityPost = await call(fx, 'capability', '/api/groups/' + fx.groupId + '/sessions', {
      method: 'POST',
      body: { title: 'Nope', starts_at: SESSION_START_MS, duration_minutes: 30 },
    });
    expect(capabilityPost.status).toBe(401);
    const outsiderGet = await call(fx, 'outsider', '/api/groups/' + fx.groupId + '/sessions');
    expect(outsiderGet.status).toBe(403);

    const patched = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      {
        method: 'PATCH',
        body: { title: 'Rescheduled discussion', starts_at: SESSION_START_MS + 86_400_000 },
      }
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as Record<string, any>;
    expect(patchedBody.sequence).toBe(1);
    expect(patchedBody.title).toBe('Rescheduled discussion');
    expect(patchedBody.starts_at).toBe(SESSION_START_MS + 86_400_000);

    const memberPatch = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      { method: 'PATCH', body: { title: 'Nope' } }
    );
    expect(memberPatch.status).toBe(403);

    const missingPatch = await call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions/nope', {
      method: 'PATCH',
      body: { title: 'Nope' },
    });
    expect(missingPatch.status).toBe(404);

    const cancelled = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      { method: 'DELETE' }
    );
    expect(cancelled.status).toBe(200);
    const cancelledBody = (await cancelled.json()) as Record<string, any>;
    expect(cancelledBody.session.sequence).toBe(2);
    expect(typeof cancelledBody.session.cancelled_at).toBe('number');

    const cancelledAgain = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      { method: 'DELETE' }
    );
    expect(cancelledAgain.status).toBe(200);
    expect(((await cancelledAgain.json()) as Record<string, any>).session.sequence).toBe(2);

    const patchCancelled = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      { method: 'PATCH', body: { title: 'Too late' } }
    );
    expect(patchCancelled.status).toBe(409);

    const missingGroup = await call(fx, 'host', '/api/groups/rhythm-no-such-group/sessions');
    expect(missingGroup.status).toBe(404);
  });

  it('rejects zero, negative and huge session fields', async () => {
    const fx = makeGroup();
    const badBodies: Array<Record<string, unknown>> = [
      { title: 'Ok', starts_at: SESSION_START_MS, duration_minutes: 0 },
      { title: 'Ok', starts_at: SESSION_START_MS, duration_minutes: -30 },
      { title: 'Ok', starts_at: SESSION_START_MS, duration_minutes: 100000 },
      { title: 'Ok', starts_at: SESSION_START_MS, duration_minutes: 30.5 },
      { title: 'Ok', starts_at: -5, duration_minutes: 30 },
      { title: 'Ok', starts_at: 0, duration_minutes: 30 },
      { title: 'Ok', starts_at: Number.MAX_SAFE_INTEGER, duration_minutes: 30 },
      { title: 'Ok', starts_at: 'not-a-date', duration_minutes: 30 },
      { title: '', starts_at: SESSION_START_MS, duration_minutes: 30 },
      { title: 'x'.repeat(121), starts_at: SESSION_START_MS, duration_minutes: 30 },
      { title: 'Ok', starts_at: SESSION_START_MS, duration_minutes: 30, spoiler_scope_fraction: 1.5 },
      { title: 'Ok', starts_at: SESSION_START_MS, duration_minutes: 30, spoiler_scope_fraction: -0.1 },
      { starts_at: SESSION_START_MS, duration_minutes: 30 },
    ];
    for (const body of badBodies) {
      const res = await call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions', {
        method: 'POST',
        body,
      });
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      await res.text();
    }
    const list = await call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions');
    expect(((await list.json()) as Record<string, any>).sessions).toHaveLength(0);

    const created = await createSessionAsHost(fx);
    const session = (await created.json()) as Record<string, any>;
    const emptyPatch = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      { method: 'PATCH', body: {} }
    );
    expect(emptyPatch.status).toBe(400);
    const clearScope = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/sessions/' + session.id,
      { method: 'PATCH', body: { spoiler_scope_fraction: null, scope_label: 'Chapters 4-6' } }
    );
    expect(clearScope.status).toBe(200);
    const cleared = (await clearScope.json()) as Record<string, any>;
    expect(cleared.spoiler_scope_fraction).toBeNull();
    expect(cleared.scope_label).toBe('Chapters 4-6');
    expect(cleared.sequence).toBe(1);
  });

  it('mints calendar tokens once and stores only their hash', async () => {
    const fx = makeGroup();
    const { status, body } = await createTokenAs(fx, 'member');
    expect(status).toBe(201);
    expect(typeof body.token).toBe('string');
    expect(body.token.length).toBeGreaterThanOrEqual(40);
    expect(body.feed_path).toBe('/api/calendar/' + body.token + '.ics');
    expect(body.user_id).toBe(member.id);
    expect(typeof body.token_id).toBe('string');

    const record = repo.getCalendarTokenByHash(sha256Hex(body.token));
    expect(record).not.toBeNull();
    expect(record?.token_hash).toBe(sha256Hex(body.token));
    expect(record?.token_hash).not.toBe(body.token);
    expect(JSON.stringify(record)).not.toContain(body.token);
    expect(record?.user_id).toBe(member.id);
    expect(record?.revoked_at).toBeNull();
    expect(repo.getCalendarTokenById(body.token_id)?.token_hash).toBe(sha256Hex(body.token));

    const outsider = await createTokenAs(fx, 'outsider');
    expect(outsider.status).toBe(403);
    const anon = await createTokenAs(fx, 'anon');
    expect(anon.status).toBe(401);
    const missingGroup = await fetch(baseUrl + '/api/groups/rhythm-no-such-group/calendar-token', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + member.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(missingGroup.status).toBe(404);
    await missingGroup.text();
  });

  it('serves a parseable ICS feed with plan milestones and sessions, free of private text', async () => {
    const fx = makeGroup();
    repo.createGroupMessage({
      group_id: fx.groupId,
      chapter_index: 0,
      author_id: member.id,
      author_name: 'SECRET-MEMBER-NAME',
      body: 'SECRET-LOUNGE-NOTE-TEXT',
    });
    const plan = makePlan('2026-01-26');
    expect((await putPlanAsHost(fx, plan)).status).toBe(200);
    const live = (await (await createSessionAsHost(fx)).json()) as Record<string, any>;
    const goneRes = await createSessionAsHost(fx, { title: 'Cancelled salon' });
    const gone = (await goneRes.json()) as Record<string, any>;
    const cancelRes = await call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions/' + gone.id, {
      method: 'DELETE',
    });
    expect(cancelRes.status).toBe(200);

    const { body } = await createTokenAs(fx, 'member');
    const feed = await fetch(baseUrl + body.feed_path);
    expect(feed.status).toBe(200);
    expect(feed.headers.get('content-type')).toContain('text/calendar');
    expect(feed.headers.get('cache-control')).toContain('no-store');
    const text = await feed.text();
    const events = parseIcsCalendar(text);
    const dated = plan.milestones.filter((m) => m.dueDate !== null);
    expect(events).toHaveLength(dated.length + 2);
    for (const milestone of dated) {
      const event = events.find(
        (e) =>
          e.summary === milestone.label &&
          e.time.kind === 'all-day' &&
          e.time.date === milestone.dueDate
      );
      expect(event, milestone.label).toBeDefined();
    }
    const liveEvent = events.find((e) => e.summary === 'Saturday discussion');
    expect(liveEvent?.time).toEqual({
      kind: 'timed',
      startUtcMs: SESSION_START_MS,
      endUtcMs: SESSION_START_MS + 60 * 60_000,
    });
    expect(liveEvent?.sequence).toBe(0);
    expect(liveEvent?.status).toBe('CONFIRMED');
    expect(liveEvent?.description).toContain('50%');
    const cancelledEvent = events.find((e) => e.summary === 'Cancelled salon');
    expect(cancelledEvent?.status).toBe('CANCELLED');
    expect(cancelledEvent?.sequence).toBe(1);
    expect(cancelledEvent?.uid).toBe('session-' + fx.groupId + '-' + gone.id + '@marge.circles');
    expect(liveEvent?.uid).toBe('session-' + fx.groupId + '-' + live.id + '@marge.circles');
    expect(text).not.toContain('SECRET-LOUNGE-NOTE-TEXT');
    expect(text).not.toContain('SECRET-MEMBER-NAME');
    expect(text).not.toContain('SECRET-HOST-NAME');
    expect(text).not.toContain('pace');
  });

  it('keeps session UIDs stable while SEQUENCE climbs on reschedule and cancel', async () => {
    const fx = makeGroup();
    const created = (await (await createSessionAsHost(fx)).json()) as Record<string, any>;
    const { body } = await createTokenAs(fx, 'member');
    const readFeed = async () => {
      const res = await fetch(baseUrl + body.feed_path);
      expect(res.status).toBe(200);
      return parseIcsCalendar(await res.text())[0];
    };
    const first = await readFeed();
    expect(first.sequence).toBe(0);
    const patch = await call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions/' + created.id, {
      method: 'PATCH',
      body: { starts_at: SESSION_START_MS + 3_600_000 },
    });
    expect(patch.status).toBe(200);
    const second = await readFeed();
    expect(second.uid).toBe(first.uid);
    expect(second.sequence).toBe(1);
    expect(second.time).toEqual({
      kind: 'timed',
      startUtcMs: SESSION_START_MS + 3_600_000,
      endUtcMs: SESSION_START_MS + 3_600_000 + 60 * 60_000,
    });
    const del = await call(fx, 'host', '/api/groups/' + fx.groupId + '/sessions/' + created.id, {
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
    const third = await readFeed();
    expect(third.uid).toBe(first.uid);
    expect(third.sequence).toBe(2);
    expect(third.status).toBe('CANCELLED');
  });

  it('escapes hostile session titles in ICS TEXT', async () => {
    const fx = makeGroup();
    const hostileTitle = 'Team, sync; plan\\now\nsecond line';
    const createdRes = await createSessionAsHost(fx, { title: hostileTitle, scope_label: 'Scope, A; B' });
    expect(createdRes.status).toBe(201);
    const { body } = await createTokenAs(fx, 'member');
    const feed = await fetch(baseUrl + body.feed_path);
    const text = await feed.text();
    expect(text).toContain('Team\\, sync\\; plan\\\\now\\nsecond line');
    const events = parseIcsCalendar(text);
    expect(events[0].summary).toBe(hostileTitle);
    expect(events[0].description).toBe('Scope, A; B');
  });

  it('denies invalid and revoked tokens, and member revocation rules hold', async () => {
    const fx = makeGroup();
    const invalid = await fetch(baseUrl + '/api/calendar/not-a-real-token.ics');
    expect(invalid.status).toBe(404);
    await invalid.text();

    const first = await createTokenAs(fx, 'member');
    const second = await createTokenAs(fx, 'member');
    expect(first.body.token).not.toBe(second.body.token);

    const guestToken = await createTokenAs(fx, 'guest');
    const steal = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/calendar-token/' + guestToken.body.token_id,
      { method: 'DELETE' }
    );
    expect(steal.status).toBe(404);
    const guestFeed = await fetch(baseUrl + guestToken.body.feed_path);
    expect(guestFeed.status).toBe(200);
    await guestFeed.text();

    const revokeOne = await call(
      fx,
      'member',
      '/api/groups/' + fx.groupId + '/calendar-token/' + first.body.token_id,
      { method: 'DELETE' }
    );
    expect(revokeOne.status).toBe(200);
    expect((await fetch(baseUrl + first.body.feed_path)).status).toBe(404);
    expect((await fetch(baseUrl + second.body.feed_path)).status).toBe(200);

    const hostRevoke = await call(
      fx,
      'host',
      '/api/groups/' + fx.groupId + '/calendar-token/' + guestToken.body.token_id,
      { method: 'DELETE' }
    );
    expect(hostRevoke.status).toBe(200);
    expect((await fetch(baseUrl + guestToken.body.feed_path)).status).toBe(404);

    const revokeAll = await call(fx, 'member', '/api/groups/' + fx.groupId + '/calendar-token', {
      method: 'DELETE',
    });
    expect(revokeAll.status).toBe(200);
    expect(((await revokeAll.json()) as Record<string, any>).revoked).toBeGreaterThanOrEqual(1);
    expect((await fetch(baseUrl + second.body.feed_path)).status).toBe(404);
  });

  it('cuts feed access for removed members and archived Circles with live tokens', async () => {
    const fx = makeGroup();
    const { body } = await createTokenAs(fx, 'member');
    expect((await fetch(baseUrl + body.feed_path)).status).toBe(200);
    expect(repo.removeMember(fx.groupId, member.id)).toBe(true);
    const record = repo.getCalendarTokenByHash(sha256Hex(body.token));
    expect(record?.revoked_at).toBeNull();
    expect((await fetch(baseUrl + body.feed_path)).status).toBe(404);

    const fx2 = makeGroup();
    const hostToken = await createTokenAs(fx2, 'host');
    expect(hostToken.status).toBe(201);
    expect((await fetch(baseUrl + hostToken.body.feed_path)).status).toBe(200);
    repo.archiveGroup(fx2.groupId);
    expect((await fetch(baseUrl + hostToken.body.feed_path)).status).toBe(404);
  });

  it('applies archived-Circle behaviour: writes 410, member reads 403, host reads still work', async () => {
    const fx = makeGroup();
    expect((await putPlanAsHost(fx, makePlan('2026-01-26'))).status).toBe(200);
    repo.archiveGroup(fx.groupId);

    const putPlan = await putPlanAsHost(fx, makePlan('2026-02-02'));
    expect(putPlan.status).toBe(410);
    expect(((await putPlan.json()) as Record<string, any>).code).toBe('CIRCLE_ARCHIVED');

    const postSession = await createSessionAsHost(fx);
    expect(postSession.status).toBe(410);

    const memberGet = await call(fx, 'member', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(memberGet.status).toBe(403);
    const hostGet = await call(fx, 'host', '/api/groups/' + fx.groupId + '/reading-plan');
    expect(hostGet.status).toBe(200);
    expect(((await hostGet.json()) as Record<string, any>).plan).not.toBeNull();
  });
});

describe('Circle Rhythm legacy server (requireAuth: false)', () => {
  let tmpDir: string;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let repo: ReturnType<typeof createMargeServer>['repo'];

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marge-circle-rhythm-legacy-'));
    const srv = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmpDir, 'blobs'),
      port: 0,
      rateLimitPerMinute: 0,
    });
    repo = srv.repo;
    baseUrl = 'http://127.0.0.1:' + (await srv.start(0));
    closeServer = srv.close;
    repo.createGroup({
      id: 'legacy-rhythm-group',
      mode: 'byo_epub',
      title: 'Legacy Rhythm',
      cts_hash: 'legacy-rhythm-hash',
      shingle_signature: [1],
      host_user_id: 'legacy-host',
      plan_tier: 'free',
    });
  });

  afterAll(async () => {
    await closeServer();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps the milestone-style dev fallback: anonymous host writes and body user_id token mint', async () => {
    const put = await fetch(baseUrl + '/api/groups/legacy-rhythm-group/reading-plan', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makePlan('2026-01-26')),
    });
    expect(put.status).toBe(200);
    await put.text();

    const created = await fetch(baseUrl + '/api/groups/legacy-rhythm-group/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Legacy salon',
        starts_at: Date.UTC(2026, 0, 12, 19, 0, 0),
        duration_minutes: 45,
      }),
    });
    expect(created.status).toBe(201);
    await created.text();

    const tokenRes = await fetch(baseUrl + '/api/groups/legacy-rhythm-group/calendar-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'legacy-host' }),
    });
    expect(tokenRes.status).toBe(201);
    const tokenBody = (await tokenRes.json()) as Record<string, any>;
    const feed = await fetch(baseUrl + tokenBody.feed_path);
    expect(feed.status).toBe(200);
    expect(await feed.text()).toContain('Legacy salon');

    const user = repo.upsertUserByEmail({ email: 'legacy-outsider@example.com' });
    const rawToken = 'legacy-outsider-' + crypto.randomUUID();
    repo.createSession(user.id, sha256Hex(rawToken));
    const denied = await fetch(baseUrl + '/api/groups/legacy-rhythm-group/reading-plan', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + rawToken,
      },
      body: JSON.stringify(makePlan('2026-01-26')),
    });
    expect(denied.status).toBe(403);
    await denied.text();
  });
});
