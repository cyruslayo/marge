/**
 * "From your margins": opt-in, quiet in-app resurfacing of the reader's
 * own saved passages. Selection, slot due-ness and quiet hours all come
 * from the core resurface helpers; this sheet only renders, persists
 * local prefs/history, and records seen/dismissed/snoozed outcomes.
 *
 * Opening the sheet manually always works ("Show me passages now")
 * regardless of schedule — it marks the current slot as run so nothing
 * is double-notified, and each action updates history so re-selection
 * respects cooldowns. No background push is wired or claimed.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Check, Clock3, Feather } from 'lucide-react';
import {
  currentSlotId,
  isResurfaceSlotDue,
  isWithinQuietHours,
  nextSlotId,
  resolveResurfacePreferences,
  selectResurfaceItems,
  type ResurfaceHistoryEntry,
} from '../core/recall/resurface';
import type { RecallItem } from '../core/recall/types';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import {
  loadRecallCorpusEntries,
  recallItemsFromCorpus,
  type RecallCorpusEntry,
} from './recallCorpus';
import {
  RESURFACE_WEEKDAYS,
  applyResurfaceAction,
  defaultStorage,
  loadResurfaceState,
  minutesToTimeInput,
  saveResurfaceState,
  timeInputToMinutes,
  utcOffsetMinutesOf,
  type KeyValueStorageLike,
  type ResurfaceAction,
  type ResurfaceUiState,
} from './recallPrefs';

export interface FromYourMarginsSheetProps {
  open: boolean;
  onClose: () => void;
  documents: StoredDocumentWithProgress[];
  userId: string;
  viewerIds?: readonly string[];
  onOpenItem?: (entry: RecallCorpusEntry) => void;
  loadCorpus?: () => Promise<RecallCorpusEntry[]>;
  storage?: KeyValueStorageLike;
  now?: () => number;
}

function formatSlotLabel(slotId: string): string {
  const match = /:(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(slotId);
  return match ? `${match[1]} at ${match[2]}` : slotId;
}

export function FromYourMarginsSheet({
  open,
  onClose,
  documents,
  userId,
  viewerIds,
  onOpenItem,
  loadCorpus,
  storage,
  now,
}: FromYourMarginsSheetProps) {
  const storageRef = useRef<KeyValueStorageLike>(storage ?? defaultStorage());
  const nowRef = useRef<() => number>(now ?? (() => Date.now()));

  const [entries, setEntries] = useState<RecallCorpusEntry[]>([]);
  const [corpusReady, setCorpusReady] = useState(false);
  const [state, setState] = useState<ResurfaceUiState>(() => loadResurfaceState(storageRef.current));
  const [actedIds, setActedIds] = useState<ReadonlySet<string>>(new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quietEnabled, setQuietEnabled] = useState(false);

  // (Re)load local state + corpus each time the sheet opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCorpusReady(false);
    setActedIds(new Set());
    const loaded = loadResurfaceState(storageRef.current);
    setState(loaded);
    setQuietEnabled(loaded.prefs.quietHours != null);
    void (async () => {
      let corpus: RecallCorpusEntry[] = [];
      try {
        corpus = loadCorpus
          ? await loadCorpus()
          : await loadRecallCorpusEntries({
              client: storageClient,
              documents,
              viewerIds: viewerIds ?? [userId],
            });
      } catch {
        corpus = [];
      }
      if (!cancelled) {
        setEntries(corpus);
        setCorpusReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId]);

  const persist = useCallback((next: ResurfaceUiState) => {
    setState(next);
    saveResurfaceState(next, storageRef.current);
  }, []);

  const items = useMemo(() => recallItemsFromCorpus(entries), [entries]);
  const entryById = useMemo(() => {
    const map = new Map<string, RecallCorpusEntry>();
    for (const entry of entries) map.set(entry.item.id, entry);
    return map;
  }, [entries]);

  const nowMs = nowRef.current();
  const offset = utcOffsetMinutesOf(new Date(nowMs));
  const prefs = state.prefs;
  const resolved = resolveResurfacePreferences(prefs);

  const slotId = useMemo(() => {
    try {
      return currentSlotId(nowMs, prefs, offset);
    } catch {
      return `daily:manual`;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nowMs, prefs.enabled, prefs.cadence, prefs.slotTimeMinutes, prefs.weekday, offset]);

  const due = isResurfaceSlotDue(prefs, state.lastRun, nowMs, offset);
  const quiet = isWithinQuietHours(nowMs, prefs, offset);
  const nextSlot = useMemo(() => {
    try {
      return nextSlotId(nowMs, prefs, offset);
    } catch {
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nowMs, prefs.cadence, prefs.slotTimeMinutes, prefs.weekday, offset]);

  // Manual opening always selects (with resurfacing temporarily enabled
  // for selection), for the current slot and the persisted seed.
  const selected = useMemo<RecallItem[]>(() => {
    if (!corpusReady) return [];
    const chosen = selectResurfaceItems(items, {
      prefs: { ...prefs, enabled: true },
      history: state.history,
      now: nowMs,
      slotId,
      seed: state.seed,
      limit: 3,
    });
    return chosen.filter((item) => !actedIds.has(item.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [corpusReady, items, prefs, state.history, state.seed, slotId, actedIds]);

  const markSlotRun = useCallback(
    (base: ResurfaceUiState, atMs: number) => {
      let id = slotId;
      try {
        id = currentSlotId(atMs, base.prefs, utcOffsetMinutesOf(new Date(atMs)));
      } catch {
        // Keep the sheet's slot id.
      }
      if (base.lastRun?.slotId === id) return base;
      return { ...base, lastRun: { slotId: id, runAtMs: atMs } };
    },
    [slotId]
  );

  // Opening the sheet counts as running the current slot (once): later
  // slot-due checks will not re-present the same slot as fresh.
  useEffect(() => {
    if (!open || !corpusReady) return;
    if (state.lastRun?.slotId !== slotId) {
      persist(markSlotRun(state, nowRef.current()));
    }
    // Only on open / slot change — actions persist their own updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, corpusReady, slotId]);

  const act = useCallback(
    (itemId: string, action: ResurfaceAction) => {
      const at = nowRef.current();
      const withAction: ResurfaceHistoryEntry[] = applyResurfaceAction(
        state.history,
        itemId,
        action,
        at
      );
      persist(markSlotRun({ ...state, history: withAction }, at));
      setActedIds((prev) => new Set([...prev, itemId]));
    },
    [state, persist, markSlotRun]
  );

  const updatePrefs = useCallback(
    (patch: Partial<typeof prefs>) => {
      const next = { ...state, prefs: { ...state.prefs, ...patch } };
      persist(next);
    },
    [state, persist]
  );

  const handleOpenItem = useCallback(
    (entry: RecallCorpusEntry) => {
      act(entry.item.id, 'seen');
      if (onOpenItem) {
        onOpenItem(entry);
        onClose();
      }
    },
    [act, onOpenItem, onClose]
  );

  const present = selected;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="From your margins"
      subtitle="A quiet moment with passages you saved"
      maxHeightClass="max-h-[86dvh]"
    >
      <div className="space-y-3 pb-2">
        <p className="text-xs leading-relaxed text-stone-500">
          {prefs.enabled
            ? quiet
              ? 'Quiet hours are on right now — showing these because you opened them.'
              : due
                ? 'A moment from your reading is ready when you are.'
                : `Next quiet moment: ${nextSlot ? formatSlotLabel(nextSlot) : 'soon'}. You can also look now.`
            : 'Timed moments are off. Open this shelf any time for a quiet revisit — nothing is pushed to you in the background.'}
        </p>

        {!corpusReady && (
          <p className="py-6 text-center text-sm text-stone-500">Gathering passages from this device…</p>
        )}

        {corpusReady && present.length === 0 && (
          <div className="rounded-2xl border border-dashed border-stone-300 px-4 py-5 text-center">
            <Feather className="mx-auto h-5 w-5 text-amber-800" aria-hidden="true" />
            <p className="mt-2 text-sm font-medium text-stone-800">Nothing to revisit just yet</p>
            <p className="mt-1 text-xs leading-relaxed text-stone-600">
              {items.length === 0
                ? 'Save a highlight, note, or capture and it may resurface here later.'
                : 'Everything saved is resting, dismissed, or snoozed right now. New highlights will join the rotation.'}
            </p>
          </div>
        )}

        <ul className="space-y-2.5" aria-label="Passages to revisit">
          {present.map((item) => {
            const entry = entryById.get(item.id);
            return (
              <li key={item.id}>
                <article className="rounded-2xl border border-stone-200 bg-white p-4">
                  <blockquote className="marge-serif whitespace-pre-wrap text-[15px] leading-relaxed text-stone-900">
                    {item.text}
                  </blockquote>
                  {item.note && (
                    <p className="mt-2 whitespace-pre-wrap rounded-xl bg-stone-50 px-3 py-2 text-sm leading-relaxed text-stone-700">
                      <span className="font-medium text-stone-500">Your note: </span>
                      {item.note}
                    </p>
                  )}
                  <p className="mt-2.5 truncate text-xs text-stone-500">
                    {item.bookTitle || 'Your reading'}
                    {item.chapter ? ` · ${item.chapter}` : ''}
                    {item.location ? ` · ${item.location}` : ''}
                    {item.companion ? ' · Companion book' : ''}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {entry && onOpenItem && (
                      <button
                        type="button"
                        onClick={() => handleOpenItem(entry)}
                        className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-stone-900 px-3.5 text-xs font-semibold text-white hover:bg-stone-800 cursor-pointer"
                      >
                        <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        Open passage
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => act(item.id, 'seen')}
                      className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-stone-300 bg-white px-3.5 text-xs font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      Seen
                    </button>
                    <button
                      type="button"
                      onClick={() => act(item.id, 'snooze')}
                      aria-label={`Snooze for 7 days: ${item.bookTitle ?? 'passage'}`}
                      className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-3.5 text-xs font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
                    >
                      Snooze 7 days
                    </button>
                    <button
                      type="button"
                      onClick={() => act(item.id, 'dismiss')}
                      aria-label={`Dismiss forever: ${item.bookTitle ?? 'passage'}`}
                      className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-3.5 text-xs font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                </article>
              </li>
            );
          })}
        </ul>

        {corpusReady && actedIds.size > 0 && present.length === 0 && (
          <p className="px-1 text-center text-xs text-stone-500" role="status">
            <Check className="mr-1 inline h-3.5 w-3.5 text-amber-800" aria-hidden="true" />
            Saved to your margins history. Revisit anytime.
          </p>
        )}

        <section aria-label="Resurfacing settings" className="rounded-2xl border border-stone-200 bg-white px-4 py-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-medium text-stone-900">
                <Clock3 className="h-4 w-4 text-amber-800" aria-hidden="true" />
                Quiet timed moments
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-stone-500">
                {resolved.enabled
                  ? 'When Marge is open, a due moment waits here. No background notifications.'
                  : 'Off by default. This shelf still works whenever you open it.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={resolved.enabled}
              aria-label="Enable quiet timed moments"
              onClick={() => updatePrefs({ enabled: !resolved.enabled })}
              className={`relative h-8 w-12 shrink-0 rounded-full transition-colors cursor-pointer ${
                resolved.enabled ? 'bg-amber-700' : 'bg-stone-300'
              }`}
            >
              <span
                className={`absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all ${
                  resolved.enabled ? 'left-6' : 'left-1'
                }`}
              />
            </button>
          </div>

          <button
            type="button"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
            className="mt-2 min-h-[36px] text-xs font-medium text-amber-800 underline decoration-amber-300 underline-offset-4 hover:text-amber-900 cursor-pointer"
          >
            {settingsOpen ? 'Hide schedule settings' : 'Schedule settings'}
          </button>

          {settingsOpen && (
            <div className="mt-2 space-y-3 border-t border-stone-100 pt-3">
              <div>
                <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">How often</span>
                <div className="mt-1.5 flex gap-1.5" role="group" aria-label="Resurfacing cadence">
                  {(['daily', 'weekly'] as const).map((cadence) => (
                    <button
                      key={cadence}
                      type="button"
                      aria-pressed={resolved.cadence === cadence}
                      onClick={() => updatePrefs({ cadence })}
                      className={`min-h-[40px] flex-1 rounded-xl border px-3 text-sm font-medium capitalize cursor-pointer ${
                        resolved.cadence === cadence
                          ? 'border-stone-900 bg-stone-900 text-white'
                          : 'border-stone-300 bg-white text-stone-800 hover:bg-stone-50'
                      }`}
                    >
                      {cadence}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Moment at</span>
                  <input
                    type="time"
                    aria-label="Resurfacing time"
                    value={minutesToTimeInput(resolved.slotTimeMinutes)}
                    onChange={(e) => {
                      const minutes = timeInputToMinutes(e.target.value);
                      if (minutes !== undefined) updatePrefs({ slotTimeMinutes: minutes });
                    }}
                    className="mt-1 min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                  />
                </label>
                {resolved.cadence === 'weekly' && (
                  <label className="block">
                    <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Weekday</span>
                    <select
                      aria-label="Resurfacing weekday"
                      value={resolved.weekday}
                      onChange={(e) => updatePrefs({ weekday: Number(e.target.value) })}
                      className="mt-1 min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                    >
                      {RESURFACE_WEEKDAYS.map((day) => (
                        <option key={day.value} value={day.value}>
                          {day.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <label className="flex min-h-[44px] items-center justify-between gap-3">
                <span>
                  <span className="block text-sm font-medium text-stone-800">Quiet hours</span>
                  <span className="block text-xs text-stone-500">A due moment waits until quiet hours end.</span>
                </span>
                <input
                  type="checkbox"
                  aria-label="Use quiet hours"
                  checked={quietEnabled}
                  onChange={(e) => {
                    setQuietEnabled(e.target.checked);
                    updatePrefs({
                      quietHours: e.target.checked
                        ? resolved.quietHours ?? { startMinute: 22 * 60, endMinute: 7 * 60 }
                        : null,
                    });
                  }}
                  className="h-5 w-5 shrink-0 accent-amber-700"
                />
              </label>
              {quietEnabled && resolved.quietHours && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Quiet from</span>
                    <input
                      type="time"
                      aria-label="Quiet hours start"
                      value={minutesToTimeInput(resolved.quietHours.startMinute)}
                      onChange={(e) => {
                        const startMinute = timeInputToMinutes(e.target.value);
                        if (startMinute !== undefined && resolved.quietHours) {
                          updatePrefs({
                            quietHours: { ...resolved.quietHours, startMinute },
                          });
                        }
                      }}
                      className="mt-1 min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                    />
                  </label>
                  <label className="block">
                    <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Quiet until</span>
                    <input
                      type="time"
                      aria-label="Quiet hours end"
                      value={minutesToTimeInput(resolved.quietHours.endMinute)}
                      onChange={(e) => {
                        const endMinute = timeInputToMinutes(e.target.value);
                        if (endMinute !== undefined && resolved.quietHours) {
                          updatePrefs({
                            quietHours: { ...resolved.quietHours, endMinute },
                          });
                        }
                      }}
                      className="mt-1 min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                    />
                  </label>
                </div>
              )}

              <label className="flex min-h-[44px] items-center justify-between gap-3">
                <span>
                  <span className="block text-sm font-medium text-stone-800">Include companion books</span>
                  <span className="block text-xs text-stone-500">
                    Also resurface passages from books not yet in Marge.
                  </span>
                </span>
                <input
                  type="checkbox"
                  aria-label="Include companion items"
                  checked={resolved.includeCompanion}
                  onChange={(e) => updatePrefs({ includeCompanion: e.target.checked })}
                  className="h-5 w-5 shrink-0 accent-amber-700"
                />
              </label>
            </div>
          )}
        </section>
      </div>
    </BottomSheet>
  );
}