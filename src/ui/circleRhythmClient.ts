
/**
 * Circle Rhythm API client: reading plans, scheduled live sessions, and
 * revocable calendar-feed tokens for a reading Circle.
 *
 * Follows the syncClient patterns (session cookie via credentials:'include',
 * capability header for guest members, {error, code} envelopes) but is
 * self-contained so the sheet can be tested with an injected fetch. The raw
 * calendar token is returned once by the server; this module never logs it
 * and never persists it.
 */
import {
  generateReadingPlan,
  isValidCivilDateString,
  type Milestone,
  type ReadingPlan,
  type ReadingUnit,
} from '../core/circles';
import { capabilityHeadersFor } from '../workers/syncClient';

export type { Milestone, ReadingPlan, ReadingUnit };

export interface CircleSession {
  id: string;
  group_id: string;
  title: string;
  starts_at: number;
  duration_minutes: number;
  spoiler_scope_fraction: number | null;
  scope_label: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  cancelled_at: number | null;
  sequence: number;
}

export interface SessionInput {
  title: string;
  /** Epoch ms (UTC instant). */
  starts_at: number;
  duration_minutes: number;
  spoiler_scope_fraction?: number | null;
  scope_label?: string | null;
}

export type SessionPatch = Partial<SessionInput>;

export interface ReadingPlanResponse {
  group_id: string;
  plan: ReadingPlan | null;
  version: number;
  updated_by: string | null;
  updated_at: number | null;
}

export interface CalendarTokenCreated {
  token_id: string;
  /** Raw feed credential, shown once by the server. Treat like a password. */
  token: string;
  feed_path: string;
  group_id: string;
  user_id: string;
  created_at: number;
}

export interface CancelSessionResponse {
  ok: boolean;
  cancelled: boolean;
  session: CircleSession;
}

export interface RevokeAllResponse {
  ok: boolean;
  revoked: number;
}

export interface RevokeOneResponse {
  ok: boolean;
  revoked: boolean;
  token_id?: string;
  already_revoked?: boolean;
}

export interface CircleRhythmRequestOptions {
  signal?: AbortSignal;
}

export interface CircleRhythmClientOptions {
  /** Injectable fetch for tests; defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** Prefix prepended to /api paths (e.g. a dev origin). Defaults to same-origin. */
  baseUrl?: string;
  /** Origin used to build absolute calendar feed URLs. Defaults to window.location.origin. */
  origin?: string;
}

export interface CircleRhythmClient {
  getReadingPlan(groupId: string, opts?: CircleRhythmRequestOptions): Promise<ReadingPlanResponse>;
  putReadingPlan(
    groupId: string,
    plan: ReadingPlan,
    opts?: CircleRhythmRequestOptions
  ): Promise<ReadingPlanResponse>;
  deleteReadingPlan(
    groupId: string,
    opts?: CircleRhythmRequestOptions
  ): Promise<{ ok: boolean; deleted: boolean }>;
  listSessions(groupId: string, opts?: CircleRhythmRequestOptions): Promise<CircleSession[]>;
  createSession(
    groupId: string,
    input: SessionInput,
    opts?: CircleRhythmRequestOptions
  ): Promise<CircleSession>;
  patchSession(
    groupId: string,
    sessionId: string,
    patch: SessionPatch,
    opts?: CircleRhythmRequestOptions
  ): Promise<CircleSession>;
  cancelSession(
    groupId: string,
    sessionId: string,
    opts?: CircleRhythmRequestOptions
  ): Promise<CancelSessionResponse>;
  createCalendarToken(
    groupId: string,
    opts?: CircleRhythmRequestOptions
  ): Promise<CalendarTokenCreated>;
  revokeCalendarTokens(
    groupId: string,
    opts?: CircleRhythmRequestOptions
  ): Promise<RevokeAllResponse>;
  revokeCalendarToken(
    groupId: string,
    tokenId: string,
    opts?: CircleRhythmRequestOptions
  ): Promise<RevokeOneResponse>;
  /** Fetches the .ics feed text for a feed_path (or absolute feed URL). */
  fetchCalendarFeed(
    feedPathOrUrl: string,
    opts?: CircleRhythmRequestOptions
  ): Promise<string>;
  buildCalendarFeedUrl(feedPath: string): string;
}

/** Error mirroring the server {error, code, errors} envelope. */
export class CircleRhythmHttpError extends Error {
  status: number;
  code?: string;
  /** Server validation messages (INVALID_READING_PLAN / INVALID_SESSION). */
  errors: string[];
  body: unknown;

  constructor(message: string, status: number, code?: string, errors: string[] = [], body?: unknown) {
    super(message);
    this.name = 'CircleRhythmHttpError';
    this.status = status;
    this.code = code;
    this.errors = errors;
    this.body = body;
  }
}

/** Alias matching the generic HttpError naming used elsewhere. */
export { CircleRhythmHttpError as CircleRhythmError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponse(what: string): CircleRhythmHttpError {
  return new CircleRhythmHttpError(
    'Unexpected response from the server (' + what + ').',
    0,
    'INVALID_RESPONSE'
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function isReadingUnit(value: unknown): value is ReadingUnit {
  return (
    isRecord(value) &&
    isNonEmptyString(value.title) &&
    typeof value.weight === 'number' &&
    Number.isFinite(value.weight) &&
    value.weight > 0 &&
    (value.id === undefined || typeof value.id === 'string')
  );
}

export function isMilestone(value: unknown): value is Milestone {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    typeof value.targetFraction === 'number' &&
    Number.isFinite(value.targetFraction) &&
    value.targetFraction > 0 &&
    value.targetFraction <= 1 &&
    (value.dueDate === null || isValidCivilDateString(value.dueDate)) &&
    Number.isInteger(value.unitIndex) &&
    (value.unitIndex as number) >= 0 &&
    isNonEmptyString(value.unitTitle)
  );
}

/** Defensive shape guard for a stored reading plan (server may normalize it). */
export function isReadingPlan(value: unknown): value is ReadingPlan {
  return (
    isRecord(value) &&
    isValidCivilDateString(value.startDate) &&
    (value.targetDate === null || isValidCivilDateString(value.targetDate)) &&
    Array.isArray(value.milestones) &&
    value.milestones.length > 0 &&
    value.milestones.every(isMilestone) &&
    typeof value.totalWeight === 'number' &&
    Number.isFinite(value.totalWeight) &&
    value.totalWeight > 0 &&
    Array.isArray(value.units) &&
    value.units.length > 0 &&
    value.units.every(isReadingUnit) &&
    Array.isArray(value.allowedWeekdays) &&
    value.allowedWeekdays.every(
      (d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6
    ) &&
    Array.isArray(value.blackoutDates) &&
    value.blackoutDates.every(isValidCivilDateString)
  );
}

export function isCircleSession(value: unknown): value is CircleSession {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.group_id) &&
    isNonEmptyString(value.title) &&
    typeof value.starts_at === 'number' &&
    Number.isFinite(value.starts_at) &&
    typeof value.duration_minutes === 'number' &&
    Number.isFinite(value.duration_minutes) &&
    (value.spoiler_scope_fraction === null ||
      (typeof value.spoiler_scope_fraction === 'number' &&
        Number.isFinite(value.spoiler_scope_fraction) &&
        value.spoiler_scope_fraction >= 0 &&
        value.spoiler_scope_fraction <= 1)) &&
    (value.scope_label === null || typeof value.scope_label === 'string') &&
    isNonEmptyString(value.created_by) &&
    typeof value.created_at === 'number' &&
    Number.isFinite(value.created_at) &&
    typeof value.updated_at === 'number' &&
    Number.isFinite(value.updated_at) &&
    (value.cancelled_at === null ||
      (typeof value.cancelled_at === 'number' && Number.isFinite(value.cancelled_at))) &&
    Number.isInteger(value.sequence)
  );
}

export function parseReadingPlanResponse(value: unknown): ReadingPlanResponse {
  if (!isRecord(value) || !isNonEmptyString(value.group_id)) throw invalidResponse('reading plan');
  if (value.plan !== null && !isReadingPlan(value.plan)) throw invalidResponse('reading plan');
  if (typeof value.version !== 'number' || !Number.isFinite(value.version)) {
    throw invalidResponse('reading plan version');
  }
  return {
    group_id: value.group_id,
    plan: value.plan as ReadingPlan | null,
    version: value.version,
    updated_by: typeof value.updated_by === 'string' ? value.updated_by : null,
    updated_at:
      typeof value.updated_at === 'number' && Number.isFinite(value.updated_at)
        ? value.updated_at
        : null,
  };
}

export function parseCircleSession(value: unknown): CircleSession {
  if (!isCircleSession(value)) throw invalidResponse('session');
  return value;
}

export function parseSessionsResponse(value: unknown): CircleSession[] {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw invalidResponse('sessions');
  return value.sessions.map(parseCircleSession);
}

export function parseCalendarTokenCreated(value: unknown): CalendarTokenCreated {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.token_id) ||
    !isNonEmptyString(value.token) ||
    !isNonEmptyString(value.feed_path) ||
    !isNonEmptyString(value.group_id) ||
    !isNonEmptyString(value.user_id) ||
    typeof value.created_at !== 'number' ||
    !Number.isFinite(value.created_at)
  ) {
    throw invalidResponse('calendar token');
  }
  return value as unknown as CalendarTokenCreated;
}

/**
 * Builds the downloadable/subscribable feed URL from the server-returned
 * feed_path. Absolute URLs pass through; relative paths are joined to the
 * given origin (default: the current page origin, so the link works when
 * copied into a calendar app).
 */
export function buildCalendarFeedUrl(feedPath: string, origin?: string): string {
  if (!feedPath) return '';
  if (/^https?:\/\//i.test(feedPath)) return feedPath;
  const base =
    origin ??
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  const path = feedPath.startsWith('/') ? feedPath : '/' + feedPath;
  return base.replace(/\/$/, '') + path;
}

function validateSessionInput(input: SessionInput): void {
  const errors: string[] = [];
  if (!isNonEmptyString(input.title) || input.title.trim().length > 120) {
    errors.push('Title must be 1–120 characters.');
  }
  if (
    typeof input.starts_at !== 'number' ||
    !Number.isFinite(input.starts_at) ||
    input.starts_at <= 0
  ) {
    errors.push('Choose a valid date and time.');
  }
  if (
    !Number.isInteger(input.duration_minutes) ||
    input.duration_minutes < 1 ||
    input.duration_minutes > 1440
  ) {
    errors.push('Duration must be a whole number of minutes between 1 and 1440.');
  }
  if (
    input.spoiler_scope_fraction !== undefined &&
    input.spoiler_scope_fraction !== null &&
    (typeof input.spoiler_scope_fraction !== 'number' ||
      !Number.isFinite(input.spoiler_scope_fraction) ||
      input.spoiler_scope_fraction < 0 ||
      input.spoiler_scope_fraction > 1)
  ) {
    errors.push('Spoiler scope fraction must be between 0 and 1.');
  }
  if (
    input.scope_label !== undefined &&
    input.scope_label !== null &&
    (typeof input.scope_label !== 'string' || input.scope_label.length > 120)
  ) {
    errors.push('Scope label must be 120 characters or fewer.');
  }
  if (errors.length > 0) {
    throw new CircleRhythmHttpError(errors.join(' '), 0, 'INVALID_SESSION_INPUT', errors);
  }
}

/** Today's date on the local calendar, `YYYY-MM-DD`. */
export function localTodayCivilDate(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The "Finish by" date is the plan's targetDate. The server stores whole plans,
 * so setting or clearing the date regenerates the plan from its existing units
 * and schedule and saves it back through PUT /reading-plan.
 *
 * With no plan yet, `fallback` supplies the single unit (the whole book) and the
 * start date. Throws ReadingPlanError when the date cannot be planned (for
 * example a finish date before the start date).
 */
export function planWithFinishBy(
  current: ReadingPlan | null,
  targetDate: string | null,
  fallback: { title: string; weight: number; startDate: string }
): ReadingPlan {
  const units: ReadingUnit[] = current
    ? current.units
    : [{ title: fallback.title, weight: fallback.weight }];
  return generateReadingPlan({
    units,
    startDate: current ? current.startDate : fallback.startDate,
    targetDate,
    allowedWeekdays: current ? current.allowedWeekdays : undefined,
    blackoutDates: current ? current.blackoutDates : undefined,
  });
}

/**
 * "Finish by 14 Feb" (adds the year when it is not the current one). Returns
 * null for a missing or malformed date so callers can skip the line.
 */
export function formatFinishByLabel(targetDate: string | null | undefined, now: Date = new Date()): string | null {
  if (!targetDate || !isValidCivilDateString(targetDate)) return null;
  const [y, m, d] = targetDate.split('-').map(Number);
  const sameYear = y === now.getFullYear();
  const day = new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
  return `Finish by ${day}`;
}

export function createCircleRhythmClient(options: CircleRhythmClientOptions = {}): CircleRhythmClient {
  const fetchFn: typeof fetch = options.fetchFn ?? ((...args) => fetch(...args));
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
  const origin = options.origin;

  async function requestJson(path: string, init: RequestInit): Promise<unknown> {
    const headers = capabilityHeadersFor(path, init.headers);
    const res = await fetchFn(baseUrl + path, {
      ...init,
      credentials: 'include',
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    const data: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      const record = isRecord(data) ? data : {};
      const message =
        typeof record.error === 'string' && record.error
          ? record.error
          : 'Request failed (' + res.status + ')';
      const errors = Array.isArray(record.errors)
        ? record.errors.filter((e): e is string => typeof e === 'string')
        : [];
      throw new CircleRhythmHttpError(
        message,
        res.status,
        typeof record.code === 'string' ? record.code : undefined,
        errors,
        data
      );
    }
    return data;
  }

  function jsonInit(method: string, body: unknown, opts?: CircleRhythmRequestOptions): RequestInit {
    return {
      method,
      ...(body !== undefined
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    };
  }

  const groupPath = (groupId: string) =>
    '/api/groups/' + encodeURIComponent(groupId);

  return {
    buildCalendarFeedUrl(feedPath: string) {
      return buildCalendarFeedUrl(feedPath, origin);
    },

    async getReadingPlan(groupId, opts) {
      const data = await requestJson(groupPath(groupId) + '/reading-plan', jsonInit('GET', undefined, opts));
      return parseReadingPlanResponse(data);
    },

    async putReadingPlan(groupId, plan, opts) {
      if (!isReadingPlan(plan)) {
        throw new CircleRhythmHttpError(
          'This reading plan is not complete enough to save.',
          0,
          'INVALID_READING_PLAN',
          ['Reading plan shape is invalid.']
        );
      }
      const data = await requestJson(
        groupPath(groupId) + '/reading-plan',
        jsonInit('PUT', plan, opts)
      );
      return parseReadingPlanResponse(data);
    },

    async deleteReadingPlan(groupId, opts) {
      const data = await requestJson(
        groupPath(groupId) + '/reading-plan',
        jsonInit('DELETE', undefined, opts)
      );
      if (!isRecord(data)) throw invalidResponse('delete reading plan');
      return { ok: data.ok === true, deleted: data.deleted === true };
    },

    async listSessions(groupId, opts) {
      const data = await requestJson(groupPath(groupId) + '/sessions', jsonInit('GET', undefined, opts));
      return parseSessionsResponse(data);
    },

    async createSession(groupId, input, opts) {
      validateSessionInput(input);
      const data = await requestJson(groupPath(groupId) + '/sessions', jsonInit('POST', input, opts));
      return parseCircleSession(data);
    },

    async patchSession(groupId, sessionId, patch, opts) {
      if (patch.title !== undefined && (!isNonEmptyString(patch.title) || patch.title.trim().length > 120)) {
        throw new CircleRhythmHttpError('Title must be 1–120 characters.', 0, 'INVALID_SESSION_INPUT', [
          'Title must be 1–120 characters.',
        ]);
      }
      if (
        patch.duration_minutes !== undefined &&
        (!Number.isInteger(patch.duration_minutes) ||
          patch.duration_minutes < 1 ||
          patch.duration_minutes > 1440)
      ) {
        throw new CircleRhythmHttpError(
          'Duration must be a whole number of minutes between 1 and 1440.',
          0,
          'INVALID_SESSION_INPUT',
          ['Duration must be a whole number of minutes between 1 and 1440.']
        );
      }
      const data = await requestJson(
        groupPath(groupId) + '/sessions/' + encodeURIComponent(sessionId),
        jsonInit('PATCH', patch, opts)
      );
      return parseCircleSession(data);
    },

    async cancelSession(groupId, sessionId, opts) {
      const data = await requestJson(
        groupPath(groupId) + '/sessions/' + encodeURIComponent(sessionId),
        jsonInit('DELETE', undefined, opts)
      );
      if (!isRecord(data) || !isCircleSession(data.session)) throw invalidResponse('cancel session');
      return { ok: data.ok === true, cancelled: data.cancelled === true, session: data.session };
    },

    async createCalendarToken(groupId, opts) {
      const data = await requestJson(
        groupPath(groupId) + '/calendar-token',
        jsonInit('POST', {}, opts)
      );
      return parseCalendarTokenCreated(data);
    },

    async revokeCalendarTokens(groupId, opts) {
      const data = await requestJson(
        groupPath(groupId) + '/calendar-token',
        jsonInit('DELETE', undefined, opts)
      );
      if (!isRecord(data)) throw invalidResponse('revoke calendar tokens');
      return {
        ok: data.ok === true,
        revoked: typeof data.revoked === 'number' && Number.isFinite(data.revoked) ? data.revoked : 0,
      };
    },

    async revokeCalendarToken(groupId, tokenId, opts) {
      const data = await requestJson(
        groupPath(groupId) + '/calendar-token/' + encodeURIComponent(tokenId),
        jsonInit('DELETE', undefined, opts)
      );
      if (!isRecord(data)) throw invalidResponse('revoke calendar token');
      return {
        ok: data.ok === true,
        revoked: data.revoked === true,
        ...(typeof data.token_id === 'string' ? { token_id: data.token_id } : {}),
        ...(data.already_revoked === true ? { already_revoked: true } : {}),
      };
    },

    async fetchCalendarFeed(feedPathOrUrl, opts) {
      const url = /^https?:\/\//i.test(feedPathOrUrl)
        ? feedPathOrUrl
        : buildCalendarFeedUrl(feedPathOrUrl, origin);
      const res = await fetchFn(url, {
        credentials: 'include',
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let code: string | undefined;
        let message = 'Calendar feed unavailable (' + res.status + ')';
        try {
          const parsed: unknown = JSON.parse(text);
          if (isRecord(parsed)) {
            if (typeof parsed.error === 'string' && parsed.error) message = parsed.error;
            if (typeof parsed.code === 'string') code = parsed.code;
          }
        } catch {
          // Plain-text error body: keep the generic message.
        }
        throw new CircleRhythmHttpError(message, res.status, code);
      }
      return res.text();
    },
  };
}

/** Default same-origin client used by the sheet in production. */
export const circleRhythmClient: CircleRhythmClient = createCircleRhythmClient();
