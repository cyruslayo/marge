import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BLOCKED_USERS_CHANGED,
  SYNC_CURSORS_RESET,
  blockUser,
  getBlockedUsers,
  getCachedBlockedUserIds,
  submitReport,
  unblockUser,
  type ReportTargetKind,
} from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';

/** The concise reasons offered by every Report picker. */
export const REPORT_REASONS = [
  'Spam',
  'Harassment',
  'Spoilers',
  'Copyright / Illegal',
  'Other',
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];

export interface ReportTarget {
  kind: ReportTargetKind;
  id: string;
  groupId?: string | null;
  /** A short human label shown in the sheet, such as the quoted note or club title. */
  label?: string;
}

export interface SafetyMenuItem {
  label: string;
  onSelect: () => void;
  tone?: 'default' | 'danger';
}

/** Local block list shared by the reader thread, Lounge, Discover and Settings. */
export function useBlockedUsers() {
  const [blockedIds, setBlockedIds] = useState<string[]>(() =>
    typeof window === 'undefined' ? [] : getCachedBlockedUserIds()
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;
    const sync = () => setBlockedIds(getCachedBlockedUserIds());
    window.addEventListener(BLOCKED_USERS_CHANGED, sync);
    // Refresh once from the server; a guest simply keeps the cached list.
    getBlockedUsers()
      .then((ids) => {
        if (active) setBlockedIds(ids);
      })
      .catch(() => {
        // Offline or signed out: the cached list still filters local notes.
      });
    return () => {
      active = false;
      window.removeEventListener(BLOCKED_USERS_CHANGED, sync);
    };
  }, []);

  const blockedSet = useMemo(() => new Set(blockedIds), [blockedIds]);
  return { blockedIds, blockedSet };
}

interface SafetyMenuProps {
  items: SafetyMenuItem[];
  label?: string;
  className?: string;
}

/** A compact ⋯ menu that closes on outside click and after choosing an action. */
export function SafetyMenu({ items, label = 'More actions', className = '' }: SafetyMenuProps) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);

  useEffect(() => {
    const onDocumentClick = (event: MouseEvent) => {
      const el = detailsRef.current;
      if (el && !el.contains(event.target as Node)) el.open = false;
    };
    document.addEventListener('click', onDocumentClick);
    return () => document.removeEventListener('click', onDocumentClick);
  }, []);

  if (items.length === 0) return null;

  return (
    <details ref={detailsRef} className={`relative shrink-0 ${className}`}>
      <summary
        aria-label={label}
        title={label}
        className="flex min-h-[32px] min-w-[32px] cursor-pointer list-none items-center justify-center rounded-lg text-base leading-none transition-transform duration-100 ease-out hover:opacity-70 active:scale-95 [&::-webkit-details-marker]:hidden"
        style={{ color: 'var(--reader-muted, #78716C)' }}
      >
        ⋯
      </summary>
      <div
        role="menu"
        className="absolute right-0 z-30 mt-1 w-44 overflow-hidden rounded-xl border border-stone-200 bg-white py-1 shadow-lg"
      >
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            onClick={() => {
              if (detailsRef.current) detailsRef.current.open = false;
              item.onSelect();
            }}
            className={`block w-full px-3 py-2 text-left text-xs font-medium transition-colors hover:bg-stone-50 cursor-pointer ${
              item.tone === 'danger' ? 'text-rose-700' : 'text-stone-700'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
    </details>
  );
}

interface ReportSheetProps {
  open: boolean;
  target: ReportTarget | null;
  onClose: () => void;
  /** Called when the reader is signed out; the host can open the auth sheet. */
  onNeedSignIn?: (reason?: string) => void;
  /** Optional host callback after a successful report. */
  onReported?: () => void;
}

/** A concise reason picker that files one abuse report. */
export function ReportSheet({
  open,
  target,
  onClose,
  onNeedSignIn,
  onReported,
}: ReportSheetProps) {
  const [reason, setReason] = useState<ReportReason>(REPORT_REASONS[0]);
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!open) return;
    setReason(REPORT_REASONS[0]);
    setDetails('');
    setBusy(false);
    setError(null);
    setDone(false);
  }, [open, target?.kind, target?.id]);

  async function handleSubmit() {
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    try {
      await submitReport({
        target_kind: target.kind,
        target_id: target.id,
        group_id: target.groupId ?? undefined,
        reason,
        details: details.trim() || undefined,
      });
      setDone(true);
      onReported?.();
    } catch (err) {
      if (err instanceof Error && /sign in/i.test(err.message)) {
        onNeedSignIn?.('Sign in free to report content.');
        onClose();
        return;
      }
      setError(err instanceof Error ? err.message : 'Could not send this report');
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={done ? 'Report received' : 'Report content'}
      subtitle={
        done
          ? 'Thank you. Our moderation queue will review it.'
          : target?.label ?? 'Tell us what is wrong with this post.'
      }
    >
      {done ? (
        <div className="space-y-4 pb-3">
          <p className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            Your report is open and private. You can block this reader too if you do not want to
            see their notes again.
          </p>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white hover:bg-stone-800 cursor-pointer"
          >
            Done
          </button>
        </div>
      ) : (
        <div className="space-y-4 pb-3">
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-stone-500">
              Reason
            </p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Report reason">
              {REPORT_REASONS.map((option) => {
                const selected = reason === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setReason(option)}
                    className={`min-h-[38px] rounded-full border px-3 text-xs font-medium transition-colors cursor-pointer ${
                      selected
                        ? 'border-amber-700 bg-amber-50 text-amber-900'
                        : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                    }`}
                  >
                    {option}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block space-y-1.5 text-xs font-semibold uppercase tracking-wider text-stone-500">
            Details <span className="font-normal normal-case">(optional)</span>
            <textarea
              value={details}
              onChange={(event) => setDetails(event.target.value.slice(0, 1000))}
              rows={3}
              maxLength={1000}
              placeholder="Anything that helps a moderator understand the problem…"
              className="w-full resize-none rounded-xl border border-stone-300 bg-white px-3 py-2 text-sm font-normal normal-case tracking-normal text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
            />
            <span className="block text-right text-[11px] font-normal normal-case tracking-normal text-stone-400">
              {details.length}/1000
            </span>
          </label>

          {error && (
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {error}
            </p>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] flex-1 rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-700 hover:bg-stone-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSubmit()}
              className="min-h-[44px] flex-1 rounded-xl bg-amber-700 px-4 text-sm font-semibold text-white hover:bg-amber-800 disabled:opacity-40 cursor-pointer"
            >
              {busy ? 'Sending…' : 'Send report'}
            </button>
          </div>
        </div>
      )}
    </BottomSheet>
  );
}

/**
 * Small helper for the Settings sheet: remove a block and refresh the cache.
 *
 * A successful unblock is an explicit request to see that reader again, so
 * also reset this device's durable sync cursors to zero and announce it:
 * notes written while the author was blocked were filtered out of delta
 * responses whose global `latest_seq` already advanced the cursor past
 * them, and only a full pull from zero can recover them. The reset is
 * best-effort (guarded for test/worker availability); if it fails the
 * unblock still stands and a later successful reset/pull can recover.
 */
export async function removeBlockedUser(userId: string): Promise<void> {
  await unblockUser(userId);
  try {
    if (typeof storageClient.resetSyncCursors === 'function') {
      await storageClient.resetSyncCursors();
    }
  } catch {
    // Storage worker unavailable: keep the unblock, skip the cursor reset.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SYNC_CURSORS_RESET));
  }
}

/** Small helper used by the three safety menus. */
export async function blockReader(userId: string): Promise<void> {
  await blockUser(userId);
}
