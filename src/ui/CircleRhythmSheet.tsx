import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  generateReadingPlan,
  milestoneStatusForProgress,
  validatePlanInput,
  type ReadingPlan,
  type ReadingUnit,
} from '../core/circles';
import type { CanonicalDocument } from '../core/types';
import { BottomSheet } from './BottomSheet';
import {
  circleRhythmClient,
  CircleRhythmHttpError,
  type CalendarTokenCreated,
  type CircleRhythmClient,
  type CircleSession,
  type ReadingPlanResponse,
  type SessionInput,
} from './circleRhythmClient';
import { downloadTextFile } from './downloadFile';

const CARD_STYLE = {
  backgroundColor: 'var(--reader-surface)',
  borderColor: 'var(--reader-border)',
  color: 'var(--reader-text)',
} as const;
const MUTED_STYLE = { color: 'var(--reader-muted)' } as const;
const INPUT_STYLE = { borderColor: 'var(--reader-border)' } as const;
const INPUT_CLASS = 'min-h-[38px] w-full rounded-xl border px-3 text-xs';
const LABEL_CLASS = 'block text-[11px] font-semibold uppercase tracking-wider';
const WEEKDAY_ORDER: Array<{ value: number; short: string; long: string }> = [
  { value: 1, short: 'Mon', long: 'Monday' },
  { value: 2, short: 'Tue', long: 'Tuesday' },
  { value: 3, short: 'Wed', long: 'Wednesday' },
  { value: 4, short: 'Thu', long: 'Thursday' },
  { value: 5, short: 'Fri', long: 'Friday' },
  { value: 6, short: 'Sat', long: 'Saturday' },
  { value: 0, short: 'Sun', long: 'Sunday' },
];

type RhythmTab = 'plan' | 'sessions' | 'calendar';

export interface CircleRhythmSheetProps {
  open: boolean;
  onClose: () => void;
  groupId: string;
  /** True only for the Circle host, who can set the plan and schedule sessions. */
  isHost?: boolean;
  /** Loaded book, used to derive plan units from its chapters when available. */
  doc?: CanonicalDocument | null;
  /** This reader's fraction through their own edition (0-1), when known. */
  readerFraction?: number | null;
  /** Injectable API client for tests; defaults to the same-origin client. */
  client?: CircleRhythmClient;
}

/** Local calendar day as YYYY-MM-DD (for date inputs and plan "today"). */
export function localCivilDateString(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function normalizeLocalSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.min(59, Math.max(0, Math.trunc(value)));
}

interface LocalDateTimeOptions {
  /** Hidden seconds preserved from an edited session (default 0). */
  seconds?: number;
  /** Timezone offset of the original session, used to pick the same DST fold. */
  preferOffsetMinutes?: number;
}

/**
 * Combines native date + time inputs (reader-local) into a UTC epoch ms.
 * For repeated wall times (DST fall-back), `preferOffsetMinutes` picks the
 * matching occurrence; otherwise the earlier occurrence wins.
 */
export function localDateTimeToEpoch(
  dateValue: string,
  timeValue: string,
  options?: LocalDateTimeOptions
): number | null {
  if (!dateValue || !timeValue) return null;
  const seconds = normalizeLocalSeconds(options?.seconds);
  const dateParts = dateValue.split('-').map(Number);
  const timeParts = timeValue.split(':').map(Number);
  if (
    dateParts.length === 3 &&
    timeParts.length >= 2 &&
    [...dateParts, ...timeParts.slice(0, 2)].every(Number.isFinite)
  ) {
    const [y, mo, d] = dateParts;
    const [h, mi] = timeParts;
    const naiveUtc = Date.UTC(y, mo - 1, d, h, mi, seconds);
    if (Number.isFinite(naiveUtc)) {
      const probes = [naiveUtc, naiveUtc - 86_400_000, naiveUtc + 86_400_000];
      const offsets = new Set(probes.map((ms) => new Date(ms).getTimezoneOffset()));
      const candidates: number[] = [];
      for (const offset of offsets) {
        const epoch = naiveUtc + offset * 60_000;
        const local = new Date(epoch);
        if (
          local.getFullYear() === y &&
          local.getMonth() === mo - 1 &&
          local.getDate() === d &&
          local.getHours() === h &&
          local.getMinutes() === mi &&
          local.getSeconds() === seconds &&
          !candidates.includes(epoch)
        ) {
          candidates.push(epoch);
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => a - b);
        if (options?.preferOffsetMinutes !== undefined) {
          const preferred = candidates.find(
            (epoch) => new Date(epoch).getTimezoneOffset() === options.preferOffsetMinutes
          );
          if (preferred !== undefined) return preferred;
        }
        return candidates[0];
      }
      // Nonexistent wall time (spring-forward gap): keep the runtime's
      // normal forward shift rather than rejecting the form.
      const fallback = new Date(y, mo - 1, d, h, mi, seconds).getTime();
      return Number.isFinite(fallback) ? fallback : null;
    }
  }
  const ms = new Date(dateValue + 'T' + timeValue + ':' + pad2(seconds)).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Splits an epoch ms into local date/time input values for the edit form. */
export function epochToLocalDateTimeInput(ms: number): { date: string; time: string } {
  const d = new Date(ms);
  return {
    date: localCivilDateString(d),
    time: pad2(d.getHours()) + ':' + pad2(d.getMinutes()),
  };
}

export function formatPercent(fraction: number): string {
  const pct = fraction * 100;
  const rounded = Math.round(pct * 10) / 10;
  return (Number.isInteger(rounded) ? String(Math.round(rounded)) : String(rounded)) + '%';
}

/** Session instant in the reader's local timezone, with its zone named. */
export function formatSessionDateTime(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(ms));
}

export function localTimeZoneLabel(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'your local time';
  } catch {
    return 'your local time';
  }
}

/** Friendly label for a civil date (YYYY-MM-DD), independent of timezone shifts. */
export function formatCivilDateDisplay(value: string): string {
  const parts = value.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return value;
  const [y, m, d] = parts;
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

export interface DerivedUnits {
  units: ReadingUnit[];
  /** Where the units came from, shown honestly in the editor. */
  source: 'chapters' | 'toc' | 'blocks' | 'fallback';
  sourceLabel: string;
}

function capUnits(units: ReadingUnit[], max = 100): ReadingUnit[] {
  if (units.length <= max) return units;
  // Very long books: group consecutive units into 50 weighted parts so the
  // stored plan stays within server bounds while keeping relative weights.
  const buckets = 50;
  const per = Math.ceil(units.length / buckets);
  const grouped: ReadingUnit[] = [];
  for (let i = 0; i < units.length; i += per) {
    const slice = units.slice(i, i + per);
    grouped.push({
      title: slice[0].title + ' – ' + slice[slice.length - 1].title,
      weight: slice.reduce((sum, u) => sum + u.weight, 0),
    });
  }
  return grouped;
}

/**
 * Derives ordered reading units from the host's loaded book: chapter block
 * counts when chapters exist, then TOC chapter groups, then block chapter
 * indexes, and finally 10 equal parts as a sensible fallback. Weights are
 * block counts (only ratios matter, so fractions stay edition-independent).
 */
export function deriveReadingUnits(doc: CanonicalDocument | null | undefined): DerivedUnits {
  if (doc?.chapters && doc.chapters.length > 0) {
    const counts = new Map<number, number>();
    for (const block of doc.blocks ?? []) {
      counts.set(block.chapter_index, (counts.get(block.chapter_index) ?? 0) + 1);
    }
    const units = doc.chapters.map((chapter, i) => ({
      title: chapter.title?.trim() || 'Chapter ' + (chapter.chapter_index + 1),
      weight: Math.max(1, counts.get(chapter.chapter_index) ?? 0),
      id: 'chapter-' + chapter.chapter_index,
      _i: i,
    }));
    const clean = units.map(({ title, weight, id }) => ({ title, weight, id }));
    return { units: capUnits(clean), source: 'chapters', sourceLabel: 'chapters from your loaded book' };
  }
  if (doc?.toc && doc.toc.length > 0) {
    const byChapter = new Map<number, string>();
    for (const entry of doc.toc) {
      if (!byChapter.has(entry.chapter_index)) {
        byChapter.set(entry.chapter_index, entry.label?.trim() || 'Chapter ' + (entry.chapter_index + 1));
      }
    }
    const units = [...byChapter.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, title]) => ({ title, weight: 1, id: 'chapter-' + index }));
    if (units.length > 0) {
      return { units: capUnits(units), source: 'toc', sourceLabel: 'table of contents from your loaded book' };
    }
  }
  if (doc?.blocks && doc.blocks.length > 0) {
    const counts = new Map<number, number>();
    for (const block of doc.blocks) {
      counts.set(block.chapter_index, (counts.get(block.chapter_index) ?? 0) + 1);
    }
    const units = [...counts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, count]) => ({ title: 'Chapter ' + (index + 1), weight: Math.max(1, count), id: 'chapter-' + index }));
    return { units: capUnits(units), source: 'blocks', sourceLabel: 'chapters counted from your loaded book' };
  }
  return {
    units: Array.from({ length: 10 }, (_, i) => ({ title: 'Part ' + (i + 1), weight: 1 })),
    source: 'fallback',
    sourceLabel: '10 equal parts (no book structure available here)',
  };
}

export interface SessionFormValues {
  title: string;
  date: string;
  time: string;
  durationMinutes: string;
  scopeLabel: string;
  scopeFraction: string;
  /** Hidden seconds carried while editing so the minute input does not drop them. */
  seconds?: number;
  /** Original session instant when editing; reused when date/time inputs are unchanged. */
  originalStartsAt?: number | null;
}

/** Validates the session form exactly as the server will (title/duration/scope bounds). */
export function validateSessionForm(values: SessionFormValues): { errors: string[]; input?: SessionInput } {
  const errors: string[] = [];
  const title = values.title.trim();
  if (!title) errors.push('Title is needed.');
  else if (title.length > 120) errors.push('Title must be 120 characters or fewer.');
  const originalStartsAt =
    typeof values.originalStartsAt === 'number' && Number.isFinite(values.originalStartsAt)
      ? values.originalStartsAt
      : null;
  let startsAt: number | null;
  if (originalStartsAt !== null) {
    const originalLocal = epochToLocalDateTimeInput(originalStartsAt);
    startsAt =
      values.date === originalLocal.date && values.time === originalLocal.time
        ? originalStartsAt
        : localDateTimeToEpoch(values.date, values.time, {
            seconds: values.seconds,
            preferOffsetMinutes: new Date(originalStartsAt).getTimezoneOffset(),
          });
  } else {
    startsAt = localDateTimeToEpoch(values.date, values.time, { seconds: values.seconds });
  }
  if (startsAt === null) errors.push('Choose a date and time.');
  const duration = Number(values.durationMinutes);
  if (!Number.isInteger(duration) || duration < 1 || duration > 1440) {
    errors.push('Duration must be a whole number of minutes between 1 and 1440.');
  }
  const scopeLabel = values.scopeLabel.trim();
  if (scopeLabel.length > 120) errors.push('Scope label must be 120 characters or fewer.');
  let fraction: number | null = null;
  const fractionText = values.scopeFraction.trim();
  if (fractionText !== '') {
    const parsed = Number(fractionText);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      errors.push('Spoiler scope fraction must be between 0 and 1 (for example 0.5 for halfway).');
    } else {
      fraction = parsed;
    }
  }
  if (startsAt !== null && Number.isInteger(duration) && startsAt + duration * 60_000 > Date.UTC(2100, 0, 1)) {
    errors.push('Session must end by 2100.');
  }
  if (errors.length > 0 || startsAt === null) return { errors };
  return {
    errors,
    input: {
      title,
      starts_at: startsAt,
      duration_minutes: duration,
      spoiler_scope_fraction: fraction,
      scope_label: scopeLabel || null,
    },
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof CircleRhythmHttpError && err.errors.length > 0) return err.errors.join(' ');
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Please try again.';
}

function scopeTextForSession(session: CircleSession): string {
  if (session.scope_label) return session.scope_label;
  if (session.spoiler_scope_fraction !== null) {
    return 'Through ' + formatPercent(session.spoiler_scope_fraction) + ' of the book';
  }
  return 'No spoiler scope set';
}

export function CircleRhythmSheet({
  open,
  onClose,
  groupId,
  isHost = false,
  doc = null,
  readerFraction = null,
  client: clientProp,
}: CircleRhythmSheetProps) {
  const client = useMemo(() => clientProp ?? circleRhythmClient, [clientProp]);
  const [tab, setTab] = useState<RhythmTab>('plan');

  const [planResponse, setPlanResponse] = useState<ReadingPlanResponse | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planNotice, setPlanNotice] = useState<string | null>(null);
  const [planSaving, setPlanSaving] = useState(false);
  const [confirmDeletePlan, setConfirmDeletePlan] = useState(false);
  const [deletingPlan, setDeletingPlan] = useState(false);
  const seededRef = useRef(false);

  const [startDate, setStartDate] = useState(() => localCivilDateString());
  const [useTargetDate, setUseTargetDate] = useState(true);
  const [targetDate, setTargetDate] = useState(() => localCivilDateString(new Date(Date.now() + 28 * 86400000)));
  const [allowedWeekdays, setAllowedWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [cadenceDays, setCadenceDays] = useState('7');

  const [sessions, setSessions] = useState<CircleSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionsNotice, setSessionsNotice] = useState<string | null>(null);

  const [sessionTitle, setSessionTitle] = useState('');
  const [sessionDate, setSessionDate] = useState(() => localCivilDateString());
  const [sessionTime, setSessionTime] = useState('18:00');
  const [sessionDuration, setSessionDuration] = useState('60');
  const [sessionScopeLabel, setSessionScopeLabel] = useState('');
  const [sessionScopeFraction, setSessionScopeFraction] = useState('');
  const [sessionFormErrors, setSessionFormErrors] = useState<string[]>([]);
  const [sessionSeconds, setSessionSeconds] = useState(0);
  const [sessionOriginalStartsAt, setSessionOriginalStartsAt] = useState<number | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [sessionSaving, setSessionSaving] = useState(false);
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const [feedInfo, setFeedInfo] = useState<CalendarTokenCreated | null>(null);
  const [feedBusy, setFeedBusy] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [feedNotice, setFeedNotice] = useState<string | null>(null);
  const [feedCopied, setFeedCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [feedDownloading, setFeedDownloading] = useState(false);

  const loadPlan = useCallback(async (signal?: AbortSignal) => {
    setPlanLoading(true);
    try {
      const res = await client.getReadingPlan(groupId, signal ? { signal } : undefined);
      setPlanResponse(res);
      return res;
    } catch (err) {
      if (!signal?.aborted) setPlanError(errorMessage(err));
      return null;
    } finally {
      if (!signal?.aborted) setPlanLoading(false);
    }
  }, [client, groupId]);

  const loadSessions = useCallback(async (signal?: AbortSignal) => {
    setSessionsLoading(true);
    try {
      const rows = await client.listSessions(groupId, signal ? { signal } : undefined);
      setSessions(rows);
      return rows;
    } catch (err) {
      if (!signal?.aborted) setSessionsError(errorMessage(err));
      return null;
    } finally {
      if (!signal?.aborted) setSessionsLoading(false);
    }
  }, [client, groupId]);

  useEffect(() => {
    if (!open) return;
    seededRef.current = false;
    setTab('plan');
    setPlanError(null);
    setPlanNotice(null);
    setSessionsError(null);
    setSessionsNotice(null);
    setFeedError(null);
    setConfirmDeletePlan(false);
    setConfirmRevoke(false);
    const controller = new AbortController();
    void loadPlan(controller.signal);
    void loadSessions(controller.signal);
    return () => controller.abort();
  }, [open, loadPlan, loadSessions]);

  // Seed the editor from the stored plan the first time it loads.
  useEffect(() => {
    if (!open || !planResponse || seededRef.current) return;
    seededRef.current = true;
    const plan = planResponse.plan;
    if (plan) {
      setStartDate(plan.startDate);
      setUseTargetDate(plan.targetDate !== null);
      if (plan.targetDate) setTargetDate(plan.targetDate);
      setAllowedWeekdays(plan.allowedWeekdays.length > 0 ? [...plan.allowedWeekdays] : [0, 1, 2, 3, 4, 5, 6]);
    }
  }, [open, planResponse]);

  const unitsInfo = useMemo(() => deriveReadingUnits(doc), [doc]);

  const preview = useMemo((): { plan?: ReadingPlan; error?: string } => {
    if (!isHost) return {};
    if (!startDate) return { error: 'Start date is needed.' };
    if (useTargetDate && !targetDate) return { error: 'Target finish date is needed, or turn it off for an undated plan.' };
    const cadence = Number(cadenceDays);
    if (!Number.isInteger(cadence) || cadence <= 0) return { error: 'Milestone spacing must be a whole number of days.' };
    if (allowedWeekdays.length === 0) return { error: 'Pick at least one reading weekday.' };
    const input = {
      units: unitsInfo.units,
      startDate,
      targetDate: useTargetDate ? targetDate : null,
      allowedWeekdays: [...allowedWeekdays].sort((a, b) => a - b),
      blackoutDates: [] as string[],
      cadenceDays: cadence,
    };
    const validation = validatePlanInput(input);
    if (!validation.ok) return { error: validation.errors.join(' ') };
    try {
      return { plan: generateReadingPlan(input) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'This plan cannot be generated. Check the dates and weekdays.' };
    }
  }, [allowedWeekdays, cadenceDays, isHost, startDate, targetDate, unitsInfo.units, useTargetDate]);

  function toggleWeekday(day: number) {
    setAllowedWeekdays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)));
  }

  async function handleSavePlan() {
    if (!preview.plan || planSaving) return;
    setPlanSaving(true);
    setPlanError(null);
    setPlanNotice(null);
    try {
      const saved = await client.putReadingPlan(groupId, preview.plan);
      setPlanResponse(saved);
      setPlanNotice('Reading plan saved. Milestones are shared with the Circle.');
      await loadPlan();
    } catch (err) {
      setPlanError(errorMessage(err));
    } finally {
      setPlanSaving(false);
    }
  }

  async function handleDeletePlan() {
    if (deletingPlan) return;
    setDeletingPlan(true);
    setPlanError(null);
    setPlanNotice(null);
    try {
      await client.deleteReadingPlan(groupId);
      setConfirmDeletePlan(false);
      setPlanNotice('Reading plan deleted.');
      await loadPlan();
    } catch (err) {
      if (err instanceof CircleRhythmHttpError && err.status === 404) {
        setConfirmDeletePlan(false);
        setPlanNotice('Reading plan was already gone.');
        await loadPlan();
      } else {
        setPlanError(errorMessage(err));
      }
    } finally {
      setDeletingPlan(false);
    }
  }

  function resetSessionForm() {
    setSessionTitle('');
    setSessionDate(localCivilDateString());
    setSessionTime('18:00');
    setSessionDuration('60');
    setSessionScopeLabel('');
    setSessionScopeFraction('');
    setSessionFormErrors([]);
    setSessionSeconds(0);
    setSessionOriginalStartsAt(null);
    setEditingSessionId(null);
  }

  function startEditSession(session: CircleSession) {
    const local = epochToLocalDateTimeInput(session.starts_at);
    setEditingSessionId(session.id);
    setSessionTitle(session.title);
    setSessionDate(local.date);
    setSessionTime(local.time);
    setSessionSeconds(new Date(session.starts_at).getSeconds());
    setSessionOriginalStartsAt(session.starts_at);
    setSessionDuration(String(session.duration_minutes));
    setSessionScopeLabel(session.scope_label ?? '');
    setSessionScopeFraction(session.spoiler_scope_fraction !== null ? String(session.spoiler_scope_fraction) : '');
    setSessionFormErrors([]);
    setSessionsError(null);
    setSessionsNotice(null);
  }

  async function handleSubmitSession(e: React.FormEvent) {
    e.preventDefault();
    if (sessionSaving) return;
    const { errors, input } = validateSessionForm({
      title: sessionTitle,
      date: sessionDate,
      time: sessionTime,
      durationMinutes: sessionDuration,
      scopeLabel: sessionScopeLabel,
      scopeFraction: sessionScopeFraction,
      seconds: sessionSeconds,
      originalStartsAt: sessionOriginalStartsAt,
    });
    if (!input) {
      setSessionFormErrors(errors);
      return;
    }
    setSessionFormErrors([]);
    setSessionsError(null);
    setSessionsNotice(null);
    setSessionSaving(true);
    try {
      if (editingSessionId) {
        await client.patchSession(groupId, editingSessionId, input);
        setSessionsNotice('Session updated.');
      } else {
        await client.createSession(groupId, input);
        setSessionsNotice('Session scheduled.');
      }
      resetSessionForm();
      await loadSessions();
    } catch (err) {
      setSessionsError(errorMessage(err));
    } finally {
      setSessionSaving(false);
    }
  }

  async function handleCancelSession(session: CircleSession) {
    if (cancellingId || session.cancelled_at !== null) return;
    setCancellingId(session.id);
    setSessionsError(null);
    setSessionsNotice(null);
    try {
      await client.cancelSession(groupId, session.id);
      setCancelTargetId(null);
      setSessionsNotice('Session cancelled. The calendar feed will show it as cancelled.');
      await loadSessions();
    } catch (err) {
      setSessionsError(errorMessage(err));
    } finally {
      setCancellingId(null);
    }
  }

  async function handleConnectCalendar() {
    if (feedBusy) return;
    setFeedBusy(true);
    setFeedError(null);
    setFeedNotice(null);
    setFeedCopied(false);
    try {
      const created = await client.createCalendarToken(groupId);
      setFeedInfo(created);
      setFeedNotice('Calendar feed created. This link is shown once — copy or download it now, then add it to your calendar app.');
    } catch (err) {
      setFeedError(errorMessage(err));
    } finally {
      setFeedBusy(false);
    }
  }

  async function handleCopyFeed() {
    if (!feedInfo) return;
    const url = client.buildCalendarFeedUrl(feedInfo.feed_path);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(url);
      setFeedCopied(true);
      setFeedError(null);
    } catch {
      setFeedCopied(false);
      setFeedError('Copy did not work here — select the feed link and copy it manually.');
    }
  }

  async function handleDownloadFeed() {
    if (!feedInfo || feedDownloading) return;
    setFeedDownloading(true);
    setFeedError(null);
    try {
      const text = await client.fetchCalendarFeed(feedInfo.feed_path);
      downloadTextFile('marge-circle-calendar.ics', text, 'text/calendar');
      setFeedNotice('Calendar file downloaded.');
    } catch (err) {
      setFeedError(errorMessage(err));
    } finally {
      setFeedDownloading(false);
    }
  }

  async function handleRevokeFeed() {
    if (feedBusy) return;
    setFeedBusy(true);
    setFeedError(null);
    setFeedNotice(null);
    try {
      await client.revokeCalendarTokens(groupId);
      setFeedInfo(null);
      setFeedCopied(false);
      setConfirmRevoke(false);
      setFeedNotice('Calendar feed disconnected. Your calendar links for this Circle no longer update.');
    } catch (err) {
      setFeedError(errorMessage(err));
    } finally {
      setFeedBusy(false);
    }
  }

  const currentPlan = planResponse?.plan ?? null;
  const todayCivil = localCivilDateString();
  const planStatus = useMemo(() => {
    if (!currentPlan) return null;
    try {
      return milestoneStatusForProgress(readerFraction ?? 0, currentPlan.milestones, todayCivil);
    } catch {
      return null;
    }
  }, [currentPlan, readerFraction, todayCivil]);

  const sortedSessions = useMemo(
    () => [...sessions].sort((a, b) => a.starts_at - b.starts_at),
    [sessions]
  );
  const upcomingSessions = sortedSessions.filter((s) => s.cancelled_at === null && s.starts_at + s.duration_minutes * 60000 >= Date.now());
  const pastSessions = sortedSessions.filter((s) => !(s.cancelled_at === null && s.starts_at + s.duration_minutes * 60000 >= Date.now()));

  const feedUrl = feedInfo ? client.buildCalendarFeedUrl(feedInfo.feed_path) : '';

  function renderMilestoneList(plan: ReadingPlan) {
    return (
      <ul className="space-y-1.5">
        {plan.milestones.map((m) => (
          <li key={m.id} className="flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2" style={INPUT_STYLE}>
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium">{m.label}</span>
              <span className="block text-[11px]" style={MUTED_STYLE}>
                {m.dueDate ? 'Due ' + formatCivilDateDisplay(m.dueDate) : 'No due date'}
              </span>
            </span>
            <span className="shrink-0 text-[11px] font-medium" style={MUTED_STYLE}>
              {formatPercent(m.targetFraction)} through
            </span>
          </li>
        ))}
      </ul>
    );
  }

  function renderSessionItem(session: CircleSession) {
    const cancelled = session.cancelled_at !== null;
    return (
      <li
        key={session.id}
        className={'space-y-1.5 rounded-xl border p-2.5 ' + (cancelled ? 'opacity-60' : '')}
        style={INPUT_STYLE}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className={'truncate text-sm font-medium ' + (cancelled ? 'line-through' : '')}>{session.title}</p>
            <p className="text-[11px]" style={MUTED_STYLE}>
              {formatSessionDateTime(session.starts_at)} · {session.duration_minutes} min
            </p>
            <p className="text-[11px]" style={MUTED_STYLE}>
              Scope: {scopeTextForSession(session)}
              {cancelled ? ' · Cancelled' : ''}
            </p>
          </div>
          {cancelled && (
            <span className="shrink-0 rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
              Cancelled
            </span>
          )}
        </div>
        {isHost && !cancelled && cancelTargetId !== session.id && (
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => startEditSession(session)}
              className="min-h-[36px] rounded-lg border px-2.5 text-[11px] font-medium cursor-pointer"
              style={INPUT_STYLE}
            >
              Edit
            </button>
            <button
              type="button"
              onClick={() => setCancelTargetId(session.id)}
              className="min-h-[36px] rounded-lg border border-rose-200 px-2.5 text-[11px] font-medium text-rose-700 cursor-pointer"
            >
              Cancel session
            </button>
          </div>
        )}
        {isHost && cancelTargetId === session.id && (
          <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-900">
            <p>Cancel “{session.title}”? Calendar subscribers will see it as cancelled.</p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={cancellingId !== null}
                onClick={() => void handleCancelSession(session)}
                className="min-h-[36px] rounded-lg bg-rose-700 px-3 font-medium text-white disabled:opacity-50 cursor-pointer"
              >
                {cancellingId === session.id ? 'Cancelling…' : 'Yes, cancel'}
              </button>
              <button
                type="button"
                onClick={() => setCancelTargetId(null)}
                className="min-h-[36px] rounded-lg px-3 font-medium text-stone-600 cursor-pointer"
              >
                Keep it
              </button>
            </div>
          </div>
        )}
      </li>
    );
  }

  return (
    <BottomSheet open={open} onClose={onClose} title="Circle Rhythm" subtitle="Reading plan, live sessions and calendar">
      <div className="space-y-3 pb-3">
        <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
          One shared rhythm for this Circle: the host sets a reading plan and live session times, and
          everyone can follow the same milestones. Times below use your device’s timezone ({localTimeZoneLabel()}).
        </p>

        <div className="grid grid-cols-3 gap-1.5 rounded-xl p-1" style={{ backgroundColor: 'var(--reader-border)' }} role="tablist" aria-label="Circle Rhythm">
          {(['plan', 'sessions', 'calendar'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={'min-h-[40px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ' + (tab === id ? 'shadow-xs' : '')}
              style={{
                backgroundColor: tab === id ? 'var(--reader-surface)' : 'transparent',
                color: 'var(--reader-text)',
              }}
            >
              {id === 'plan' ? 'Reading plan' : id === 'sessions' ? 'Sessions' : 'Calendar'}
            </button>
          ))}
        </div>

        {tab === 'plan' && (
          <div className="space-y-3" role="tabpanel">
            {planNotice && (
              <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                {planNotice}
              </p>
            )}
            {planError && (
              <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {planError}
              </p>
            )}

            {planLoading && !planResponse ? (
              <p className="text-xs" style={MUTED_STYLE}>Loading the reading plan…</p>
            ) : currentPlan ? (
              <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Current reading plan">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                    Current plan
                  </h3>
                  <span className="text-[11px]" style={MUTED_STYLE}>
                    {currentPlan.milestones.length} milestone{currentPlan.milestones.length === 1 ? '' : 's'}
                  </span>
                </div>
                <p className="text-xs leading-relaxed">
                  {formatCivilDateDisplay(currentPlan.startDate)} –{' '}
                  {currentPlan.targetDate ? formatCivilDateDisplay(currentPlan.targetDate) : 'no target date'}
                </p>
                {planStatus?.nextMilestone ? (
                  <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                    Next: <span className="font-medium text-current">{planStatus.nextMilestone.label}</span>
                    {planStatus.nextMilestone.dueDate ? ' · due ' + formatCivilDateDisplay(planStatus.nextMilestone.dueDate) : ' · no due date'}
                    {readerFraction !== null ? ' · ' + planStatus.dueLabel : ''}
                  </p>
                ) : planStatus ? (
                  <p className="text-xs" style={MUTED_STYLE}>{planStatus.dueLabel}</p>
                ) : null}
                {!isHost && (
                  <p className="text-[11px] leading-relaxed" style={MUTED_STYLE}>
                    Labels and percentages come from the host’s plan. Your edition shows its own progress as a
                    percentage, and chapter names may differ between editions — the percentages are the shared part.
                  </p>
                )}
                {renderMilestoneList(currentPlan)}
                {isHost &&
                  (confirmDeletePlan ? (
                    <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-900">
                      <p>Delete this reading plan for everyone in the Circle?</p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={deletingPlan}
                          onClick={() => void handleDeletePlan()}
                          className="min-h-[36px] rounded-lg bg-rose-700 px-3 font-medium text-white disabled:opacity-50 cursor-pointer"
                        >
                          {deletingPlan ? 'Deleting…' : 'Yes, delete plan'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePlan(false)}
                          className="min-h-[36px] rounded-lg px-3 font-medium text-stone-600 cursor-pointer"
                        >
                          Keep plan
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeletePlan(true)}
                      className="min-h-[38px] w-full rounded-xl border border-rose-200 px-3 text-xs font-medium text-rose-700 cursor-pointer"
                    >
                      Delete reading plan
                    </button>
                  ))}
              </section>
            ) : (
              <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                  Reading plan
                </h3>
                <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                  {isHost
                    ? 'No reading plan yet. Set one below to give the Circle shared milestones and dates.'
                    : 'The host has not set a reading plan yet. When they do, its milestones will appear here.'}
                </p>
              </section>
            )}

            {isHost && (
              <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Host plan editor">
                <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                  {currentPlan ? 'Replace the plan' : 'Set a reading plan'}
                </h3>
                <p className="text-[11px] leading-relaxed" style={MUTED_STYLE}>
                  Units come from {unitsInfo.sourceLabel}. Saving again replaces the current plan for everyone.
                </p>
                <div className="space-y-1.5">
                  <label htmlFor="rhythm-start-date" className={LABEL_CLASS} style={MUTED_STYLE}>
                    Start date
                  </label>
                  <input
                    id="rhythm-start-date"
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className={INPUT_CLASS}
                    style={INPUT_STYLE}
                  />
                </div>
                <label className="flex min-h-[44px] items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useTargetDate}
                    onChange={(e) => setUseTargetDate(e.target.checked)}
                    className="h-4 w-4 accent-amber-700"
                  />
                  Set a target finish date
                </label>
                {useTargetDate && (
                  <div className="space-y-1.5">
                    <label htmlFor="rhythm-target-date" className={LABEL_CLASS} style={MUTED_STYLE}>
                      Target finish date
                    </label>
                    <input
                      id="rhythm-target-date"
                      type="date"
                      value={targetDate}
                      min={startDate || undefined}
                      onChange={(e) => setTargetDate(e.target.value)}
                      className={INPUT_CLASS}
                      style={INPUT_STYLE}
                    />
                  </div>
                )}
                <div className="space-y-1.5">
                  <span className={LABEL_CLASS} style={MUTED_STYLE} id="rhythm-weekdays-label">
                    Reading weekdays
                  </span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="rhythm-weekdays-label">
                    {WEEKDAY_ORDER.map((day) => {
                      const selected = allowedWeekdays.includes(day.value);
                      return (
                        <button
                          key={day.value}
                          type="button"
                          aria-pressed={selected}
                          aria-label={day.long}
                          onClick={() => toggleWeekday(day.value)}
                          className="min-h-[36px] rounded-full border px-3 text-xs font-medium cursor-pointer"
                          style={
                            selected
                              ? { backgroundColor: 'var(--reader-text)', color: 'var(--reader-bg)', borderColor: 'var(--reader-border)' }
                              : { ...INPUT_STYLE, color: 'var(--reader-text)' }
                          }
                        >
                          {day.short}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="rhythm-cadence" className={LABEL_CLASS} style={MUTED_STYLE}>
                    Milestone every (days)
                  </label>
                  <input
                    id="rhythm-cadence"
                    type="number"
                    min={1}
                    step={1}
                    value={cadenceDays}
                    onChange={(e) => setCadenceDays(e.target.value)}
                    className={INPUT_CLASS}
                    style={INPUT_STYLE}
                  />
                </div>

                {preview.error && (
                  <p role="alert" className="text-xs text-rose-800">
                    {preview.error}
                  </p>
                )}
                {preview.plan && (
                  <div className="space-y-2">
                    <p className="text-[11px]" style={MUTED_STYLE}>
                      Preview: {preview.plan.milestones.length} milestone{preview.plan.milestones.length === 1 ? '' : 's'} from{' '}
                      {unitsInfo.units.length} unit{unitsInfo.units.length === 1 ? '' : 's'}
                      {preview.plan.targetDate ? ' · finishing ' + formatCivilDateDisplay(preview.plan.targetDate) : ' · no target date'}
                    </p>
                    {renderMilestoneList(preview.plan)}
                  </div>
                )}
                <button
                  type="button"
                  disabled={!preview.plan || planSaving}
                  onClick={() => void handleSavePlan()}
                  className="min-h-[44px] w-full rounded-xl bg-amber-700 px-3 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
                >
                  {planSaving ? 'Saving…' : 'Save reading plan'}
                </button>
              </section>
            )}
          </div>
        )}

        {tab === 'sessions' && (
          <div className="space-y-3" role="tabpanel">
            {sessionsNotice && (
              <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                {sessionsNotice}
              </p>
            )}
            {sessionsError && (
              <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {sessionsError}
              </p>
            )}

            {sessionsLoading && sessions.length === 0 ? (
              <p className="text-xs" style={MUTED_STYLE}>Loading sessions…</p>
            ) : sortedSessions.length === 0 ? (
              <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                  Live sessions
                </h3>
                <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                  {isHost
                    ? 'No sessions scheduled yet. Schedule the first live discussion below.'
                    : 'No live sessions are scheduled yet. The host’s session times will appear here in your timezone.'}
                </p>
              </section>
            ) : (
              <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Scheduled sessions">
                <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                  Sessions ({localTimeZoneLabel()})
                </h3>
                {upcomingSessions.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold" style={MUTED_STYLE}>Upcoming</p>
                    <ul className="space-y-1.5">{upcomingSessions.map(renderSessionItem)}</ul>
                  </div>
                )}
                {pastSessions.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold" style={MUTED_STYLE}>Past &amp; cancelled</p>
                    <ul className="space-y-1.5">{pastSessions.map(renderSessionItem)}</ul>
                  </div>
                )}
              </section>
            )}

            {isHost && (
              <form noValidate onSubmit={(e) => void handleSubmitSession(e)} className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label={editingSessionId ? 'Edit session' : 'Schedule a session'}>
                <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                  {editingSessionId ? 'Edit session' : 'Schedule a session'}
                </h3>
                {sessionFormErrors.length > 0 && (
                  <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                    <ul className="list-disc pl-4">
                      {sessionFormErrors.map((err) => (
                        <li key={err}>{err}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="space-y-1.5">
                  <label htmlFor="rhythm-session-title" className={LABEL_CLASS} style={MUTED_STYLE}>
                    Title
                  </label>
                  <input
                    id="rhythm-session-title"
                    type="text"
                    value={sessionTitle}
                    maxLength={120}
                    onChange={(e) => setSessionTitle(e.target.value)}
                    placeholder="Saturday discussion"
                    className={INPUT_CLASS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div className="flex gap-1.5">
                  <div className="flex-1 space-y-1.5">
                    <label htmlFor="rhythm-session-date" className={LABEL_CLASS} style={MUTED_STYLE}>
                      Date
                    </label>
                    <input
                      id="rhythm-session-date"
                      type="date"
                      value={sessionDate}
                      onChange={(e) => setSessionDate(e.target.value)}
                      className={INPUT_CLASS}
                      style={INPUT_STYLE}
                    />
                  </div>
                  <div className="flex-1 space-y-1.5">
                    <label htmlFor="rhythm-session-time" className={LABEL_CLASS} style={MUTED_STYLE}>
                      Time
                    </label>
                    <input
                      id="rhythm-session-time"
                      type="time"
                      value={sessionTime}
                      onChange={(e) => setSessionTime(e.target.value)}
                      className={INPUT_CLASS}
                      style={INPUT_STYLE}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="rhythm-session-duration" className={LABEL_CLASS} style={MUTED_STYLE}>
                    Duration (minutes)
                  </label>
                  <input
                    id="rhythm-session-duration"
                    type="number"
                    min={1}
                    max={1440}
                    step={1}
                    value={sessionDuration}
                    onChange={(e) => setSessionDuration(e.target.value)}
                    className={INPUT_CLASS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="rhythm-session-scope-label" className={LABEL_CLASS} style={MUTED_STYLE}>
                    Spoiler scope label (optional)
                  </label>
                  <input
                    id="rhythm-session-scope-label"
                    type="text"
                    value={sessionScopeLabel}
                    maxLength={120}
                    onChange={(e) => setSessionScopeLabel(e.target.value)}
                    placeholder="Chapters 4–6"
                    className={INPUT_CLASS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="rhythm-session-scope-fraction" className={LABEL_CLASS} style={MUTED_STYLE}>
                    Or fraction through the book (0–1, optional)
                  </label>
                  <input
                    id="rhythm-session-scope-fraction"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={sessionScopeFraction}
                    onChange={(e) => setSessionScopeFraction(e.target.value)}
                    placeholder="0.5"
                    className={INPUT_CLASS}
                    style={INPUT_STYLE}
                  />
                  <p className="text-[11px] leading-relaxed" style={MUTED_STYLE}>
                    Scope is guidance for what the session may discuss. Readers should not go past what they have
                    actually read in their own edition.
                  </p>
                </div>
                <div className="flex gap-1.5">
                  <button
                    type="submit"
                    disabled={sessionSaving}
                    className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-3 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
                  >
                    {sessionSaving ? 'Saving…' : editingSessionId ? 'Save session changes' : 'Schedule session'}
                  </button>
                  {editingSessionId && (
                    <button
                      type="button"
                      onClick={resetSessionForm}
                      className="min-h-[44px] rounded-xl border px-3 text-xs font-medium cursor-pointer"
                      style={INPUT_STYLE}
                    >
                      Stop editing
                    </button>
                  )}
                </div>
              </form>
            )}
          </div>
        )}

        {tab === 'calendar' && (
          <div className="space-y-3" role="tabpanel">
            {feedNotice && (
              <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                {feedNotice}
              </p>
            )}
            {feedError && (
              <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {feedError}
              </p>
            )}
            <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Calendar feed">
              <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                Calendar feed
              </h3>
              <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                Connect this Circle to your calendar app to see reading-plan milestones and live session times.
                The feed carries only titles, scope and times — never your notes or reading pace. The link is a
                private credential: anyone who has it can see this Circle’s schedule.
              </p>
              {!feedInfo ? (
                <button
                  type="button"
                  disabled={feedBusy}
                  onClick={() => void handleConnectCalendar()}
                  className="min-h-[44px] w-full rounded-xl bg-stone-900 px-3 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
                >
                  {feedBusy ? 'Connecting…' : 'Connect calendar'}
                </button>
              ) : (
                <div className="space-y-2.5">
                  <div className="space-y-1.5">
                    <label htmlFor="rhythm-feed-url" className={LABEL_CLASS} style={MUTED_STYLE}>
                      Calendar feed URL
                    </label>
                    <input
                      id="rhythm-feed-url"
                      type="text"
                      readOnly
                      value={feedUrl}
                      onFocus={(e) => e.currentTarget.select()}
                      aria-describedby="rhythm-feed-once"
                      className="min-h-[44px] w-full rounded-xl border px-3 font-mono text-xs"
                      style={INPUT_STYLE}
                    />
                    <p id="rhythm-feed-once" className="text-[11px] leading-relaxed" style={MUTED_STYLE}>
                      Shown once. Token ID: {feedInfo.token_id}. Copy or download it now — if you lose it, disconnect
                      and connect again for a new link.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCopyFeed()}
                      className="min-h-[40px] flex-1 rounded-xl bg-stone-900 px-3 text-xs font-medium text-white cursor-pointer"
                    >
                      {feedCopied ? 'Copied' : 'Copy feed URL'}
                    </button>
                    <button
                      type="button"
                      disabled={feedDownloading}
                      onClick={() => void handleDownloadFeed()}
                      className="min-h-[40px] flex-1 rounded-xl bg-amber-700 px-3 text-xs font-medium text-white disabled:opacity-40 cursor-pointer"
                    >
                      {feedDownloading ? 'Downloading…' : 'Download calendar (.ics)'}
                    </button>
                  </div>
                  {confirmRevoke ? (
                    <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-900">
                      <p>Disconnect this calendar feed? This revokes your feed links for this Circle, and calendar apps will stop updating.</p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={feedBusy}
                          onClick={() => void handleRevokeFeed()}
                          className="min-h-[36px] rounded-lg bg-rose-700 px-3 font-medium text-white disabled:opacity-50 cursor-pointer"
                        >
                          {feedBusy ? 'Disconnecting…' : 'Yes, disconnect'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRevoke(false)}
                          className="min-h-[36px] rounded-lg px-3 font-medium text-stone-600 cursor-pointer"
                        >
                          Keep feed
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRevoke(true)}
                      className="min-h-[40px] w-full rounded-xl border border-rose-200 px-3 text-xs font-medium text-rose-700 cursor-pointer"
                    >
                      Disconnect calendar
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </BottomSheet>
  );
}