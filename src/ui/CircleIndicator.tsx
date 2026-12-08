import { useEffect, useId, useRef, useState } from 'react';
import {
  defaultProfileColor,
  fetchGroupMembers,
  getClientUserId,
  getOwnUserIds,
  type GroupMember,
} from '../workers/syncClient';
import { formatRelativeTime } from './libraryProgress';
import { type CircleMember, type CircleSummary, SAMPLE_CIRCLE_GROUP_ID } from './useLibraryCircles';

const MAX_AVATARS = 3;

interface CircleIndicatorProps {
  circle: CircleSummary | undefined;
}

interface PopoverRow {
  userId: string;
  name: string;
  color: string;
  progressPct: number | null;
  online: boolean;
  lastSeenAt: number | null;
}

function initials(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function rowFromSummary(member: CircleMember): PopoverRow {
  return {
    userId: member.userId,
    name: member.name,
    color: member.color,
    progressPct: member.progressPct,
    online: member.online,
    lastSeenAt: null,
  };
}

function rowFromMember(member: GroupMember): PopoverRow {
  return {
    userId: member.user_id,
    name: member.display_name?.trim() || 'Reader',
    color: member.color ?? defaultProfileColor(member.user_id),
    progressPct: member.progress_pct,
    online: member.online,
    lastSeenAt: member.last_seen_at,
  };
}

/** Everyone else first, this device last. */
function sortSelfLast(rows: PopoverRow[], ownIds: Set<string>): PopoverRow[] {
  return [...rows].sort(
    (a, b) => Number(ownIds.has(a.userId)) - Number(ownIds.has(b.userId))
  );
}

/**
 * Compact circle status for a book: avatar stack, a live dot when others are reading,
 * and a pill for new notes. Opens a popover listing every member.
 */
export function CircleIndicator({ circle }: CircleIndicatorProps) {
  const [open, setOpen] = useState(false);
  const [fullMembers, setFullMembers] = useState<GroupMember[] | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();
  const groupId = circle?.groupId;

  useEffect(() => {
    if (!open || !groupId || groupId === SAMPLE_CIRCLE_GROUP_ID) return;
    let cancelled = false;
    fetchGroupMembers(groupId)
      .then((members) => {
        if (!cancelled) setFullMembers(members);
      })
      .catch(() => {
        // Offline: the popover keeps listing the summary members
      });
    return () => {
      cancelled = true;
    };
  }, [open, groupId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  if (!circle) return null;

  const ownIds = new Set([getClientUserId(), ...getOwnUserIds()]);
  const avatars = sortSelfLast(circle.members.map(rowFromSummary), ownIds).slice(0, MAX_AVATARS);
  const overflow = Math.max(0, circle.memberCount - avatars.length);
  const { othersOnline, newNotes } = circle;

  const parts = [`Circle: ${plural(circle.memberCount, 'reader')}`];
  if (othersOnline > 0) parts.push(`${othersOnline} reading now`);
  if (newNotes > 0) parts.push(`${newNotes} new ${newNotes === 1 ? 'note' : 'notes'}`);
  const label = parts.join(', ');

  const rows = sortSelfLast(
    fullMembers ? fullMembers.map(rowFromMember) : circle.members.map(rowFromSummary),
    ownIds
  );
  const now = Date.now();

  return (
    <div ref={wrapRef} className="relative flex shrink-0 items-center">
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-[34px] items-center gap-1.5 rounded-full px-1 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700 active:scale-95"
      >
        <span className="flex items-center -space-x-1.5" aria-hidden="true">
          {avatars.map((row) => (
            <span
              key={row.userId}
              style={{ backgroundColor: row.color }}
              className="flex h-7 w-7 items-center justify-center rounded-full text-[10px] font-semibold text-white ring-2 ring-white"
            >
              {ownIds.has(row.userId) ? 'Y' : initials(row.name)}
            </span>
          ))}
          {overflow > 0 && (
            <span className="flex h-7 min-w-7 items-center justify-center rounded-full bg-stone-200 px-1 text-[10px] font-semibold text-stone-700 ring-2 ring-white">
              +{overflow}
            </span>
          )}
        </span>
        {othersOnline > 0 && (
          <span
            role="img"
            aria-label={`${othersOnline} reading now`}
            className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500 ring-2 ring-white"
          />
        )}
        {newNotes > 0 && (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
            {newNotes} new {newNotes === 1 ? 'note' : 'notes'}
          </span>
        )}
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="Circle members"
          className="absolute right-0 top-full z-20 mt-2 w-64 space-y-3 rounded-2xl border border-stone-200 bg-white p-3.5 text-left shadow-lg"
        >
          <p className="text-xs font-semibold uppercase tracking-wider text-stone-500">
            {plural(circle.memberCount, 'reader')}
          </p>
          <ul className="space-y-2.5">
            {rows.map((row) => {
              const isSelf = ownIds.has(row.userId);
              const pct = row.progressPct == null ? null : Math.min(100, Math.max(0, row.progressPct));
              const status = row.online
                ? 'Reading now'
                : row.lastSeenAt != null
                  ? `Last read ${formatRelativeTime(row.lastSeenAt, now)}`
                  : null;
              return (
                <li key={row.userId} className="flex items-start gap-2.5">
                  <span
                    aria-hidden="true"
                    style={{ backgroundColor: row.color }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                  >
                    {isSelf ? 'Y' : initials(row.name)}
                  </span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="truncate font-medium text-stone-900">
                        {isSelf ? 'You' : row.name}
                      </span>
                      <span className="marge-tabular shrink-0 font-mono text-xs text-stone-500">
                        {pct == null ? '' : `${pct}%`}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                      <div
                        style={{ width: `${pct ?? 0}%` }}
                        className="h-full rounded-full bg-amber-700"
                      />
                    </div>
                    {status && (
                      <p className={`text-[11px] ${row.online ? 'text-emerald-700' : 'text-stone-500'}`}>
                        {status}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
