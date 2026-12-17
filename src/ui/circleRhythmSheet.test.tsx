// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateReadingPlan, type ReadingPlan } from '../core/circles';
import type { CanonicalDocument } from '../core/types';
import {
  CircleRhythmSheet,
  deriveReadingUnits,
  epochToLocalDateTimeInput,
  formatCivilDateDisplay,
  formatPercent,
  formatSessionDateTime,
  localDateTimeToEpoch,
  validateSessionForm,
} from './CircleRhythmSheet';
import type {
  CircleRhythmClient,
  CircleSession,
  SessionInput,
} from './circleRhythmClient';

const downloadTextFile = vi.hoisted(() => vi.fn());
vi.mock('./downloadFile', () => ({
  downloadTextFile,
  downloadMarkdown: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOC = {
  cts_hash: 'doc_rhythm',
  title: 'Alpha Quest',
  shingle_signature: [],
  total_blocks: 6,
  chapters: [
    { chapter_index: 0, title: 'The Lantern', start_block: 0 },
    { chapter_index: 1, title: 'The Letter', start_block: 3 },
  ],
  blocks: [
    { block_index: 0, text: 'a', normalized_text: '', chapter_index: 0 },
    { block_index: 1, text: 'b', normalized_text: '', chapter_index: 0 },
    { block_index: 2, text: 'c', normalized_text: '', chapter_index: 0 },
    { block_index: 3, text: 'd', normalized_text: '', chapter_index: 1 },
    { block_index: 4, text: 'e', normalized_text: '', chapter_index: 1 },
    { block_index: 5, text: 'f', normalized_text: '', chapter_index: 1 },
  ],
} as unknown as CanonicalDocument;

function makePlan(): ReadingPlan {
  return generateReadingPlan({
    units: [
      { title: 'The Lantern', weight: 3 },
      { title: 'The Letter', weight: 3 },
    ],
    startDate: '2026-01-05',
    targetDate: '2026-01-26',
    allowedWeekdays: [1, 2, 3, 4, 5],
    cadenceDays: 7,
  });
}

let sessionSeq = 0;
function makeSession(overrides: Partial<CircleSession> = {}): CircleSession {
  sessionSeq += 1;
  return {
    id: 'sess-' + sessionSeq,
    group_id: 'g1',
    title: 'Saturday discussion',
    starts_at: Date.UTC(2027, 0, 10, 18, 0, 0),
    duration_minutes: 60,
    spoiler_scope_fraction: 0.5,
    scope_label: null,
    created_by: 'host-1',
    created_at: 1000,
    updated_at: 1000,
    cancelled_at: null,
    sequence: 0,
    ...overrides,
  };
}

interface FakeState {
  plan: ReadingPlan | null;
  version: number;
  sessions: CircleSession[];
}

function makeFakeClient(initial: Partial<FakeState> = {}) {
  const state: FakeState = {
    plan: initial.plan ?? null,
    version: initial.plan ? 1 : 0,
    sessions: initial.sessions ?? [],
  };
  let nextId = 100;
  const planResponse = () => ({
    group_id: 'g1',
    plan: state.plan,
    version: state.version,
    updated_by: state.plan ? 'host-1' : null,
    updated_at: state.plan ? 42 : null,
  });
  const client: CircleRhythmClient = {
    getReadingPlan: vi.fn(async () => planResponse()),
    putReadingPlan: vi.fn(async (_groupId: string, plan: ReadingPlan) => {
      state.plan = plan;
      state.version += 1;
      return planResponse();
    }),
    deleteReadingPlan: vi.fn(async () => {
      state.plan = null;
      return { ok: true, deleted: true };
    }),
    listSessions: vi.fn(async () => [...state.sessions]),
    createSession: vi.fn(async (_groupId: string, input: SessionInput) => {
      nextId += 1;
      const session = makeSession({
        id: 'created-' + nextId,
        title: input.title,
        starts_at: input.starts_at,
        duration_minutes: input.duration_minutes,
        spoiler_scope_fraction: input.spoiler_scope_fraction ?? null,
        scope_label: input.scope_label ?? null,
      });
      state.sessions.push(session);
      return session;
    }),
    patchSession: vi.fn(async (_groupId: string, sessionId: string, patch: Partial<SessionInput>) => {
      const found = state.sessions.find((s) => s.id === sessionId);
      if (!found) throw new Error('missing session');
      if (patch.title !== undefined) found.title = patch.title;
      if (patch.starts_at !== undefined) found.starts_at = patch.starts_at;
      if (patch.duration_minutes !== undefined) found.duration_minutes = patch.duration_minutes;
      if (patch.spoiler_scope_fraction !== undefined) found.spoiler_scope_fraction = patch.spoiler_scope_fraction;
      if (patch.scope_label !== undefined) found.scope_label = patch.scope_label;
      found.sequence += 1;
      found.updated_at = 2000;
      return { ...found };
    }),
    cancelSession: vi.fn(async (_groupId: string, sessionId: string) => {
      const found = state.sessions.find((s) => s.id === sessionId);
      if (!found) throw new Error('missing session');
      if (found.cancelled_at === null) {
        found.cancelled_at = Date.now();
        found.sequence += 1;
      }
      return { ok: true, cancelled: true, session: { ...found } };
    }),
    createCalendarToken: vi.fn(async () => ({
      token_id: 'tok-1',
      token: 'raw-secret-token',
      feed_path: '/api/calendar/raw-secret-token.ics',
      group_id: 'g1',
      user_id: 'member-1',
      created_at: 42,
    })),
    revokeCalendarTokens: vi.fn(async () => ({ ok: true, revoked: 1 })),
    revokeCalendarToken: vi.fn(async () => ({ ok: true, revoked: true, token_id: 'tok-1' })),
    fetchCalendarFeed: vi.fn(async () => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'),
    buildCalendarFeedUrl: (path: string) =>
      /^https?:\/\//i.test(path) ? path : 'https://marge.test' + (path.startsWith('/') ? path : '/' + path),
  };
  return { client, state };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function withTimeZone<T>(tz: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

async function renderSheet(props: Partial<Parameters<typeof CircleRhythmSheet>[0]> & { client: CircleRhythmClient }) {
  await act(async () => {
    root.render(
      <CircleRhythmSheet open onClose={() => {}} groupId="g1" doc={DOC} {...props} />
    );
  });
  await flush();
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error('no button: ' + text);
  return found;
}

function buttonByTextOptional(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

function inputById(id: string): HTMLInputElement {
  const el = container.querySelector('#' + CSS.escape(id));
  if (!(el instanceof HTMLInputElement)) throw new Error('no input #' + id);
  return el;
}

async function setInputValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  downloadTextFile.mockReset();
  sessionSeq = 0;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('Circle Rhythm pure helpers', () => {
  it('derives weighted chapter units from the loaded book', () => {
    const derived = deriveReadingUnits(DOC);
    expect(derived.source).toBe('chapters');
    expect(derived.units).toEqual([
      { title: 'The Lantern', weight: 3, id: 'chapter-0' },
      { title: 'The Letter', weight: 3, id: 'chapter-1' },
    ]);
  });

  it('falls back to 10 equal parts without a book', () => {
    const derived = deriveReadingUnits(null);
    expect(derived.source).toBe('fallback');
    expect(derived.units).toHaveLength(10);
    expect(derived.units.every((u) => u.weight === 1)).toBe(true);
  });

  it('round-trips local date/time inputs and validates the session form', () => {
    const ms = localDateTimeToEpoch('2027-01-10', '18:30') ?? 0;
    expect(ms).toBeGreaterThan(0);
    expect(epochToLocalDateTimeInput(ms)).toEqual({ date: '2027-01-10', time: '18:30' });

    const bad = validateSessionForm({
      title: '',
      date: '',
      time: '',
      durationMinutes: '0',
      scopeLabel: 'x'.repeat(121),
      scopeFraction: '1.5',
    });
    expect(bad.input).toBeUndefined();
    expect(bad.errors.join(' ')).toContain('Duration');
    expect(bad.errors.join(' ')).toContain('0 and 1');

    const good = validateSessionForm({
      title: '  Chat  ',
      date: '2027-01-10',
      time: '18:00',
      durationMinutes: '45',
      scopeLabel: 'Chapters 4-6',
      scopeFraction: '',
    });
    expect(good.errors).toEqual([]);
    expect(good.input).toMatchObject({
      title: 'Chat',
      duration_minutes: 45,
      spoiler_scope_fraction: null,
      scope_label: 'Chapters 4-6',
    });
  });

  it('formats percents and session times with the local timezone', () => {
    expect(formatPercent(0.5)).toBe('50%');
    expect(formatPercent(1)).toBe('100%');
    const ms = Date.UTC(2027, 0, 10, 18, 0, 0);
    const expected = new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(ms));
    expect(formatSessionDateTime(ms)).toBe(expected);
    expect(formatCivilDateDisplay('2026-01-05')).toContain('2026');
  });

  it('formats civil dates in UTC even west of UTC', async () => {
    await withTimeZone('America/New_York', () => {
      // Ensure the runtime honored the timezone change so this catches a
      // missing timeZone: 'UTC' option rather than silently passing in UTC.
      expect(new Date(Date.UTC(2026, 0, 5, 12)).getTimezoneOffset()).toBe(300);
      const expectedUtc = new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(Date.UTC(2026, 0, 5)));
      expect(formatCivilDateDisplay('2026-01-05')).toBe(expectedUtc);
      expect(formatCivilDateDisplay('2026-01-05')).not.toContain('Jan 4');
    });
  });

  it('preserves seconds and the repeated DST-hour fold when validating edits', async () => {
    await withTimeZone('America/New_York', () => {
      expect(new Date(Date.UTC(2026, 10, 1, 12)).getTimezoneOffset()).toBe(300);
      // 01:30 on fall-back day happens twice: 05:30Z (EDT) and 06:30Z (EST).
      expect(localDateTimeToEpoch('2026-11-01', '01:30')).toBe(
        Date.UTC(2026, 10, 1, 5, 30, 0)
      );
      const secondOccurrence = Date.UTC(2026, 10, 1, 6, 30, 45);
      const unchanged = validateSessionForm({
        title: 'Fall back salon',
        date: '2026-11-01',
        time: '01:30',
        durationMinutes: '60',
        scopeLabel: '',
        scopeFraction: '',
        seconds: 45,
        originalStartsAt: secondOccurrence,
      });
      expect(unchanged.errors).toEqual([]);
      expect(unchanged.input?.starts_at).toBe(secondOccurrence);

      // Changing the wall time within the repeated hour keeps the original
      // occurrence (EST, UTC-5) and preserves hidden seconds.
      const movedWithinFold = validateSessionForm({
        title: 'Fall back salon',
        date: '2026-11-01',
        time: '01:45',
        durationMinutes: '60',
        scopeLabel: '',
        scopeFraction: '',
        seconds: 45,
        originalStartsAt: secondOccurrence,
      });
      expect(movedWithinFold.input?.starts_at).toBe(Date.UTC(2026, 10, 1, 6, 45, 45));

      // Changing to a different date/time validates and constructs the new instant.
      const rescheduled = validateSessionForm({
        title: 'Fall back salon',
        date: '2026-11-02',
        time: '18:00',
        durationMinutes: '60',
        scopeLabel: '',
        scopeFraction: '',
        seconds: 45,
        originalStartsAt: secondOccurrence,
      });
      expect(rescheduled.errors).toEqual([]);
      expect(rescheduled.input?.starts_at).toBe(Date.UTC(2026, 10, 2, 23, 0, 45));

      // Clearing the time still fails validation even while editing.
      const cleared = validateSessionForm({
        title: 'Fall back salon',
        date: '2026-11-01',
        time: '',
        durationMinutes: '60',
        scopeLabel: '',
        scopeFraction: '',
        seconds: 45,
        originalStartsAt: secondOccurrence,
      });
      expect(cleared.input).toBeUndefined();
      expect(cleared.errors.join(' ')).toContain('Choose a date and time.');
    });
  });
});

describe('Circle Rhythm member plan view', () => {
  it('shows the host plan read-only with next milestone and edition copy', async () => {
    const plan = makePlan();
    const { client } = makeFakeClient({ plan });
    await renderSheet({ client, isHost: false, readerFraction: 0.25 });
    expect(container.textContent).toContain('Current plan');
    expect(container.textContent).toContain(formatCivilDateDisplay(plan.startDate));
    expect(container.textContent).toContain(formatCivilDateDisplay(plan.targetDate ?? ''));
    expect(container.textContent).toContain('Next:');
    expect(container.textContent).toContain('come from the host');
    expect(container.textContent).toContain('Through');
    expect(container.textContent).toContain('100%');
    expect(buttonByTextOptional('Save reading plan')).toBeUndefined();
    expect(buttonByTextOptional('Delete reading plan')).toBeUndefined();
    expect(client.getReadingPlan).toHaveBeenCalledWith('g1', expect.objectContaining({ signal: expect.anything() }));
  });

  it('shows an honest empty state when no plan exists', async () => {
    const { client } = makeFakeClient();
    await renderSheet({ client, isHost: false });
    expect(container.textContent).toContain('host has not set a reading plan yet');
  });
});

describe('Circle Rhythm host plan builder', () => {
  it('previews from core generation and saves a valid plan', async () => {
    const { client, state } = makeFakeClient();
    await renderSheet({ client, isHost: true });
    expect(container.textContent).toContain('Set a reading plan');
    expect(container.textContent).toContain('Preview:');

    await setInputValue(inputById('rhythm-start-date'), '2026-01-05');
    await setInputValue(inputById('rhythm-target-date'), '2026-01-26');
    await click(buttonByText('Save reading plan'));

    expect(client.putReadingPlan).toHaveBeenCalledTimes(1);
    const saved = (client.putReadingPlan as ReturnType<typeof vi.fn>).mock.calls[0][1] as ReadingPlan;
    expect(saved.startDate).toBe('2026-01-05');
    expect(saved.targetDate).toBe('2026-01-26');
    expect(saved.units.map((u) => u.title)).toEqual(['The Lantern', 'The Letter']);
    expect(saved.milestones[saved.milestones.length - 1].targetFraction).toBe(1);
    expect(state.plan).toEqual(saved);
    expect(container.textContent).toContain('Reading plan saved.');
    // Save refreshes from the server.
    expect((client.getReadingPlan as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('shows inline validation and disables save for a bad plan', async () => {
    const { client } = makeFakeClient();
    await renderSheet({ client, isHost: true });
    await setInputValue(inputById('rhythm-start-date'), '');
    expect(container.textContent).toContain('Start date is needed.');
    expect(buttonByText('Save reading plan').disabled).toBe(true);
    expect(client.putReadingPlan).not.toHaveBeenCalled();
  });

  it('requires confirmation before deleting the plan, then refreshes', async () => {
    const { client, state } = makeFakeClient({ plan: makePlan() });
    await renderSheet({ client, isHost: true });
    await click(buttonByText('Delete reading plan'));
    expect(container.textContent).toContain('Delete this reading plan for everyone');
    expect(client.deleteReadingPlan).not.toHaveBeenCalled();
    await click(buttonByText('Yes, delete plan'));
    expect(client.deleteReadingPlan).toHaveBeenCalledWith('g1');
    expect(state.plan).toBeNull();
    expect(container.textContent).toContain('Reading plan deleted.');
  });
});

describe('Circle Rhythm sessions', () => {
  it('lists upcoming and cancelled sessions in the local timezone, read-only for members', async () => {
    const upcoming = makeSession({ title: 'Future salon' });
    const cancelled = makeSession({
      title: 'Cancelled salon',
      starts_at: Date.UTC(2026, 0, 10, 18, 0, 0),
      cancelled_at: 5000,
      sequence: 1,
    });
    const { client } = makeFakeClient({ sessions: [cancelled, upcoming] });
    await renderSheet({ client, isHost: false });
    await click(buttonByText('Sessions'));
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) expect(container.textContent).toContain(tz);
    expect(container.textContent).toContain('Future salon');
    expect(container.textContent).toContain(formatSessionDateTime(upcoming.starts_at));
    expect(container.textContent).toContain('Cancelled salon');
    expect(container.textContent).toContain('Cancelled');
    expect(container.textContent).toContain('Through 50% of the book');
    expect(buttonByTextOptional('Schedule session')).toBeUndefined();
    expect(buttonByTextOptional('Edit')).toBeUndefined();
  });

  it('validates, creates, edits and cancels sessions as host', async () => {
    const { client, state } = makeFakeClient();
    await renderSheet({ client, isHost: true });
    await click(buttonByText('Sessions'));

    await setInputValue(inputById('rhythm-session-title'), 'Saturday discussion');
    await setInputValue(inputById('rhythm-session-date'), '2027-01-10');
    await setInputValue(inputById('rhythm-session-time'), '18:00');
    await setInputValue(inputById('rhythm-session-duration'), '0');
    await click(buttonByText('Schedule session'));
    expect(container.textContent).toContain('Duration must be a whole number');
    expect(client.createSession).not.toHaveBeenCalled();

    await setInputValue(inputById('rhythm-session-duration'), '45');
    await setInputValue(inputById('rhythm-session-scope-label'), 'Chapters 4-6');
    await click(buttonByText('Schedule session'));
    expect(client.createSession).toHaveBeenCalledTimes(1);
    const createdInput = (client.createSession as ReturnType<typeof vi.fn>).mock.calls[0][1] as SessionInput;
    expect(createdInput.title).toBe('Saturday discussion');
    expect(createdInput.starts_at).toBe(localDateTimeToEpoch('2027-01-10', '18:00'));
    expect(createdInput.duration_minutes).toBe(45);
    expect(createdInput.scope_label).toBe('Chapters 4-6');
    expect(container.textContent).toContain('Session scheduled.');
    expect(state.sessions).toHaveLength(1);

    await flush();
    await click(buttonByText('Edit'));
    expect(inputById('rhythm-session-title').value).toBe('Saturday discussion');
    await setInputValue(inputById('rhythm-session-title'), 'Rescheduled discussion');
    await click(buttonByText('Save session changes'));
    expect(client.patchSession).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Session updated.');
    expect(container.textContent).toContain('Rescheduled discussion');

    await flush();
    await click(buttonByText('Cancel session'));
    expect(container.textContent).toContain('Calendar subscribers will see it as cancelled.');
    await click(buttonByText('Yes, cancel'));
    expect(client.cancelSession).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Session cancelled.');
    expect(buttonByTextOptional('Cancel session')).toBeUndefined();
  });

  it('never offers cancel again for an already-cancelled session', async () => {
    const cancelled = makeSession({ cancelled_at: 9000, sequence: 2 });
    const { client } = makeFakeClient({ sessions: [cancelled] });
    await renderSheet({ client, isHost: true });
    await click(buttonByText('Sessions'));
    expect(buttonByTextOptional('Cancel session')).toBeUndefined();
    expect(buttonByTextOptional('Edit')).toBeUndefined();
    expect(container.textContent).toContain('Cancelled');
  });

  it('editing a session in the repeated DST hour keeps its exact epoch and seconds', async () => {
    await withTimeZone('America/New_York', async () => {
      expect(new Date(Date.UTC(2026, 10, 1, 12)).getTimezoneOffset()).toBe(300);
      // Second 01:30 occurrence on 2026-11-01 (EST, UTC-5), with seconds.
      const originalStartsAt = Date.UTC(2026, 10, 1, 6, 30, 45);
      const session = makeSession({
        title: 'Fall back salon',
        starts_at: originalStartsAt,
        duration_minutes: 60,
      });
      const { client } = makeFakeClient({ sessions: [session] });
      await renderSheet({ client, isHost: true });
      await click(buttonByText('Sessions'));
      await click(buttonByText('Edit'));
      expect(inputById('rhythm-session-date').value).toBe('2026-11-01');
      expect(inputById('rhythm-session-time').value).toBe('01:30');

      await setInputValue(inputById('rhythm-session-title'), 'Renamed fallback salon');
      await click(buttonByText('Save session changes'));
      expect(client.patchSession).toHaveBeenCalledTimes(1);
      const patch = (client.patchSession as ReturnType<typeof vi.fn>).mock.calls[0][2] as Partial<SessionInput>;
      expect(patch.title).toBe('Renamed fallback salon');
      expect(patch.starts_at).toBe(originalStartsAt);
    });
  });

  it('editing a session with non-zero seconds preserves them when only the title changes', async () => {
    const originalStartsAt = Date.UTC(2027, 0, 10, 18, 0, 45);
    const session = makeSession({ title: 'Seconds salon', starts_at: originalStartsAt });
    const { client } = makeFakeClient({ sessions: [session] });
    await renderSheet({ client, isHost: true });
    await click(buttonByText('Sessions'));
    await click(buttonByText('Edit'));
    await setInputValue(inputById('rhythm-session-title'), 'Renamed seconds salon');
    await click(buttonByText('Save session changes'));
    const patch = (client.patchSession as ReturnType<typeof vi.fn>).mock.calls[0][2] as Partial<SessionInput>;
    expect(patch.starts_at).toBe(originalStartsAt);
  });
});

describe('Circle Rhythm calendar feed', () => {
  it('connects once, copies, downloads and revokes the feed', async () => {
    const { client } = makeFakeClient();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderSheet({ client, isHost: false });
    await click(buttonByText('Calendar'));
    expect(container.textContent).toContain('Connect this Circle to your calendar app');

    await click(buttonByText('Connect calendar'));
    expect(client.createCalendarToken).toHaveBeenCalledWith('g1');
    const feedInput = inputById('rhythm-feed-url');
    expect(feedInput.value).toBe('https://marge.test/api/calendar/raw-secret-token.ics');
    expect(container.textContent).toContain('Shown once');
    expect(container.textContent).toContain('Token ID: tok-1');
    expect(container.textContent).toContain('private credential');

    await click(buttonByText('Copy feed URL'));
    expect(writeText).toHaveBeenCalledWith('https://marge.test/api/calendar/raw-secret-token.ics');
    expect(buttonByText('Copied')).toBeTruthy();

    await click(buttonByText('Download calendar (.ics)'));
    expect(client.fetchCalendarFeed).toHaveBeenCalledWith('/api/calendar/raw-secret-token.ics');
    expect(downloadTextFile).toHaveBeenCalledWith(
      'marge-circle-calendar.ics',
      expect.stringContaining('BEGIN:VCALENDAR'),
      'text/calendar'
    );

    await click(buttonByText('Disconnect calendar'));
    expect(container.textContent).toContain('revokes your feed links');
    expect(client.revokeCalendarTokens).not.toHaveBeenCalled();
    await click(buttonByText('Yes, disconnect'));
    expect(client.revokeCalendarTokens).toHaveBeenCalledWith('g1');
    expect(container.querySelector('#rhythm-feed-url')).toBeNull();
    expect(buttonByTextOptional('Connect calendar')).toBeTruthy();
    expect(container.textContent).toContain('Calendar feed disconnected.');
  });
});