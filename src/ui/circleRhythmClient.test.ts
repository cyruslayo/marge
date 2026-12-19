import { describe, expect, it, vi } from 'vitest';
import { generateReadingPlan, type ReadingPlan } from '../core/circles';
import {
  buildCalendarFeedUrl,
  createCircleRhythmClient,
  CircleRhythmHttpError,
  formatFinishByLabel,
  isReadingPlan,
  localTodayCivilDate,
  planWithFinishBy,
  type CircleSession,
} from './circleRhythmClient';

function makePlan(): ReadingPlan {
  return generateReadingPlan({
    units: [
      { title: 'Chapter 1', weight: 3 },
      { title: 'Chapter 2', weight: 1 },
    ],
    startDate: '2026-01-05',
    targetDate: '2026-01-26',
    allowedWeekdays: [1, 2, 3, 4, 5],
    cadenceDays: 7,
  });
}

const SESSION: CircleSession = {
  id: 'sess-1',
  group_id: 'group-1',
  title: 'Saturday discussion',
  starts_at: Date.UTC(2027, 0, 10, 18, 0, 0),
  duration_minutes: 60,
  spoiler_scope_fraction: 0.5,
  scope_label: null,
  created_by: 'host-1',
  created_at: 1000,
  updated_at: 2000,
  cancelled_at: null,
  sequence: 0,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function clientWith(fetchFn: ReturnType<typeof vi.fn>, origin = 'https://marge.example') {
  return createCircleRhythmClient({
    fetchFn: fetchFn as unknown as typeof fetch,
    origin,
  });
}

describe('circleRhythmClient reading plan', () => {
  it('GETs the plan with credentials and encoded group id', async () => {
    const plan = makePlan();
    const fetchFn = vi.fn(async () =>
      jsonResponse({ group_id: 'a/b c', plan, version: 2, updated_by: 'host-1', updated_at: 42 })
    );
    const client = clientWith(fetchFn);
    const res = await client.getReadingPlan('a/b c');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/a%2Fb%20c/reading-plan');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('include');
    expect(res).toMatchObject({ group_id: 'a/b c', version: 2 });
    expect(res.plan?.milestones[res.plan.milestones.length - 1].targetFraction).toBe(1);
  });

  it('parses an empty plan response', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ group_id: 'g1', plan: null, version: 0, updated_by: null, updated_at: null })
    );
    const res = await clientWith(fetchFn).getReadingPlan('g1');
    expect(res.plan).toBeNull();
    expect(res.version).toBe(0);
  });

  it('PUTs the bare plan body (server also accepts {plan})', async () => {
    const plan = makePlan();
    const fetchFn = vi.fn(async () =>
      jsonResponse({ group_id: 'g1', plan, version: 1, updated_by: 'host-1', updated_at: 1 })
    );
    await clientWith(fetchFn).putReadingPlan('g1', plan);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/g1/reading-plan');
    expect(init.method).toBe('PUT');
    expect(init.credentials).toBe('include');
    expect(JSON.parse(String(init.body))).toEqual(plan);
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('refuses to send a malformed plan', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}));
    const bad = { ...makePlan(), milestones: [] } as unknown as ReadingPlan;
    await expect(clientWith(fetchFn).putReadingPlan('g1', bad)).rejects.toThrowError(
      CircleRhythmHttpError
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(isReadingPlan(makePlan())).toBe(true);
    expect(isReadingPlan({ plan: makePlan() })).toBe(false);
  });

  it('DELETEs the plan', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ ok: true, deleted: true }));
    const res = await clientWith(fetchFn).deleteReadingPlan('g1');
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/g1/reading-plan');
    expect(init.method).toBe('DELETE');
    expect(res).toEqual({ ok: true, deleted: true });
  });
});

describe('circleRhythmClient sessions', () => {
  it('lists sessions and parses the envelope', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ sessions: [SESSION] }));
    const sessions = await clientWith(fetchFn).listSessions('group-1');
    expect(sessions).toEqual([SESSION]);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/group-1/sessions');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('include');
  });

  it('POSTs a new session with the wire fields', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(SESSION, 201));
    const created = await clientWith(fetchFn).createSession('group-1', {
      title: SESSION.title,
      starts_at: SESSION.starts_at,
      duration_minutes: 60,
      spoiler_scope_fraction: 0.5,
    });
    expect(created).toEqual(SESSION);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/group-1/sessions');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({
      title: 'Saturday discussion',
      starts_at: SESSION.starts_at,
      duration_minutes: 60,
      spoiler_scope_fraction: 0.5,
    });
  });

  it('rejects invalid session input before fetching', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(SESSION));
    await expect(
      clientWith(fetchFn).createSession('group-1', {
        title: 'Ok',
        starts_at: SESSION.starts_at,
        duration_minutes: 0,
      })
    ).rejects.toMatchObject({ code: 'INVALID_SESSION_INPUT' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('PATCHes a session with an encoded session id', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ ...SESSION, title: 'Moved', sequence: 1 }));
    const updated = await clientWith(fetchFn).patchSession('group-1', 'sess/1', { title: 'Moved' });
    expect(updated.title).toBe('Moved');
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/group-1/sessions/sess%2F1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ title: 'Moved' });
  });

  it('DELETEs (cancels) a session and parses the nested session', async () => {
    const cancelled = { ...SESSION, cancelled_at: 3000, sequence: 2 };
    const fetchFn = vi.fn(async () => jsonResponse({ ok: true, cancelled: true, session: cancelled }));
    const res = await clientWith(fetchFn).cancelSession('group-1', 'sess-1');
    expect(res).toEqual({ ok: true, cancelled: true, session: cancelled });
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('DELETE');
  });

  it('throws INVALID_RESPONSE on a malformed session element', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ sessions: [{ id: 'x' }] }));
    await expect(clientWith(fetchFn).listSessions('group-1')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
});

describe('circleRhythmClient calendar feed', () => {
  it('mints a token via POST {} and keeps feed_path', async () => {
    const body = {
      token_id: 'tok-1',
      token: 'raw-secret-token',
      feed_path: '/api/calendar/raw-secret-token.ics',
      group_id: 'group-1',
      user_id: 'member-1',
      created_at: 123,
    };
    const fetchFn = vi.fn(async () => jsonResponse(body, 201));
    const created = await clientWith(fetchFn).createCalendarToken('group-1');
    expect(created).toEqual(body);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/group-1/calendar-token');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({});
  });

  it('builds the feed URL from feed_path + origin without double slashes', () => {
    expect(buildCalendarFeedUrl('/api/calendar/tok.ics', 'https://marge.example')).toBe(
      'https://marge.example/api/calendar/tok.ics'
    );
    expect(buildCalendarFeedUrl('/api/calendar/tok.ics', 'https://marge.example/')).toBe(
      'https://marge.example/api/calendar/tok.ics'
    );
    expect(buildCalendarFeedUrl('https://elsewhere.example/feed.ics', 'https://marge.example')).toBe(
      'https://elsewhere.example/feed.ics'
    );
    const client = clientWith(vi.fn(), 'https://marge.example');
    expect(client.buildCalendarFeedUrl('/api/calendar/tok.ics')).toBe(
      'https://marge.example/api/calendar/tok.ics'
    );
  });

  it('fetches feed text from the built URL and surfaces feed errors', async () => {
    const fetchFn = vi.fn(async (_url?: unknown) => new Response('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', { status: 200 }));
    const text = await clientWith(fetchFn).fetchCalendarFeed('/api/calendar/tok.ics');
    expect(text).toContain('BEGIN:VCALENDAR');
    expect(String(fetchFn.mock.calls[0][0])).toBe('https://marge.example/api/calendar/tok.ics');

    const failing = vi.fn(async () =>
      jsonResponse({ error: 'Calendar feed not found', code: 'CALENDAR_FEED_NOT_FOUND' }, 404)
    );
    await expect(clientWith(failing).fetchCalendarFeed('/api/calendar/nope.ics')).rejects.toMatchObject({
      status: 404,
      code: 'CALENDAR_FEED_NOT_FOUND',
    });
  });

  it('revokes all own tokens, and one token by id', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ ok: true, revoked: 2 }));
    const res = await clientWith(fetchFn).revokeCalendarTokens('group-1');
    expect(res).toEqual({ ok: true, revoked: 2 });
    let [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/group-1/calendar-token');
    expect(init.method).toBe('DELETE');

    const one = vi.fn(async () => jsonResponse({ ok: true, revoked: true, token_id: 'tok 1' }));
    const res1 = await clientWith(one).revokeCalendarToken('group-1', 'tok 1');
    expect(res1.revoked).toBe(true);
    [url, init] = one.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/groups/group-1/calendar-token/tok%201');
    expect(init.method).toBe('DELETE');
  });
});

describe('circleRhythmClient error handling', () => {
  it('maps the {error, code} envelope to CircleRhythmHttpError', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ error: 'Only the Circle host can do that', code: 'HOST_ONLY' }, 403)
    );
    const err = await clientWith(fetchFn).getReadingPlan('g1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CircleRhythmHttpError);
    expect(err).toMatchObject({ status: 403, code: 'HOST_ONLY', message: 'Only the Circle host can do that' });
  });

  it('preserves server validation error lists', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(
        { error: 'Invalid reading plan', code: 'INVALID_READING_PLAN', errors: ['startDate is bad'] },
        400
      )
    );
    const err = await clientWith(fetchFn)
      .putReadingPlan('g1', makePlan())
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 400, code: 'INVALID_READING_PLAN', errors: ['startDate is bad'] });
  });

  it('forwards AbortSignal to fetch', async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(async () =>
      jsonResponse({ group_id: 'g1', plan: null, version: 0, updated_by: null, updated_at: null })
    );
    await clientWith(fetchFn).getReadingPlan('g1', { signal: controller.signal });
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
  });
});
describe('finish-by date on the reading plan', () => {
  it('regenerates an existing plan with the new target and keeps its units and schedule', () => {
    const current = makePlan();
    const next = planWithFinishBy(current, '2099-03-01', {
      title: 'Ignored',
      weight: 1,
      startDate: '2000-01-01',
    });
    expect(next.targetDate).toBe('2099-03-01');
    expect(next.startDate).toBe(current.startDate);
    expect(next.units).toEqual(current.units);
    expect(next.allowedWeekdays).toEqual(current.allowedWeekdays);
    // The final milestone snaps to an allowed reading day on or before the target.
    const lastDue = next.milestones[next.milestones.length - 1].dueDate;
    expect(lastDue).not.toBeNull();
    expect(lastDue! <= '2099-03-01').toBe(true);
  });

  it('clears the target date while keeping the plan', () => {
    const dated = planWithFinishBy(makePlan(), '2099-03-01', {
      title: 'Ignored',
      weight: 1,
      startDate: '2000-01-01',
    });
    const cleared = planWithFinishBy(dated, null, { title: 'Ignored', weight: 1, startDate: '2000-01-01' });
    expect(cleared.targetDate).toBeNull();
    expect(cleared.units).toEqual(dated.units);
    expect(cleared.milestones.every((m) => m.dueDate === null)).toBe(true);
  });

  it('builds a one-unit plan from the fallback when the circle has no plan yet', () => {
    const plan = planWithFinishBy(null, '2099-03-01', {
      title: 'The Lantern',
      weight: 1,
      startDate: '2099-01-01',
    });
    expect(plan.units).toEqual([{ title: 'The Lantern', weight: 1 }]);
    expect(plan.startDate).toBe('2099-01-01');
    expect(plan.targetDate).toBe('2099-03-01');
  });

  it('rejects a finish date before the start date', () => {
    expect(() =>
      planWithFinishBy(null, '2000-01-01', { title: 'Book', weight: 1, startDate: '2099-01-01' })
    ).toThrow();
  });

  it('formats a label and omits the year in the current year', () => {
    const now = new Date(2026, 5, 1);
    expect(formatFinishByLabel('2026-02-14', now)).toMatch(/^Finish by .*14/);
    expect(formatFinishByLabel('2027-02-14', now)).toMatch(/2027/);
    expect(formatFinishByLabel(null, now)).toBeNull();
    expect(formatFinishByLabel('not-a-date', now)).toBeNull();
  });

  it('gives today as a local civil date', () => {
    expect(localTodayCivilDate(new Date(2026, 11, 18, 23, 30))).toBe('2026-12-18');
  });
});
