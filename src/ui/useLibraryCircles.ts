import { useEffect, useMemo, useState } from 'react';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  type BlockedJoinRequest,
  defaultProfileColor,
  fetchGroupSummaries,
  getClientUserId,
  getLastViewedNotesAt,
  getOwnUserIds,
  getSavedGroupForDoc,
  type GroupSummary,
  setLastViewedNotesAt,
} from '../workers/syncClient';
import { DEFAULT_GROUP_ID, getAuthorMeta } from './readerHelpers';
import { FULL_VISIT_MS, isRecent, readMarkers, sameMarkers } from './circleMemory';
import { isFresh, readSavedAnswer, saveAnswer } from './savedAnswer';

/** Pseudo group id for the sample book's static circle; it never touches the network. */
export const SAMPLE_CIRCLE_GROUP_ID = 'sample';

const SAMPLE_MEMBER_IDS = ['friend-clara', 'friend-marcus'];
/** Opaque colours for the sample authors, matching their preset underline hues. */
const SAMPLE_MEMBER_COLORS: Record<string, string> = {
  'friend-clara': '#047857',
  'friend-marcus': '#0369a1',
};

const SUMMARIES_KEY = 'marge:circle-summaries';

interface SavedSummaries {
  /** Which circles it covers: a new one is asked about at once. */
  groupsKey: string;
  summaries: Record<string, GroupSummary>;
  /** Each circle's news marker just before the server was asked, and when it was. */
  markers?: Record<string, string> | null;
  askedAt?: number;
}

export interface CircleMember {
  userId: string;
  name: string;
  color: string;
  progressPct: number | null;
  online: boolean;
}

export interface CircleSummary {
  groupId: string;
  memberCount: number;
  members: CircleMember[];
  /** Online readers other than this device. */
  othersOnline: number;
  newNotes: number;
  /** Epoch ms when the host archived the Circle; null while it is active. */
  archivedAt?: number | null;
  /** Readers the host's seat cap turned away, so the shelf can show the upgrade nudge. */
  blockedJoinRequests?: BlockedJoinRequest[];
}

export type CircleMap = Map<string, CircleSummary>;

function sampleCircle(): CircleSummary {
  const members = SAMPLE_MEMBER_IDS.map((userId) => ({
    userId,
    name: getAuthorMeta(userId).name,
    color: SAMPLE_MEMBER_COLORS[userId],
    progressPct: null,
    online: false,
  }));
  return {
    groupId: SAMPLE_CIRCLE_GROUP_ID,
    memberCount: members.length,
    members,
    othersOnline: 0,
    newNotes: 0,
    blockedJoinRequests: [],
  };
}

/** The real circle a book is shared with, or null for none and for the local placeholder. */
function savedCircleId(doc: StoredDocumentWithProgress): string | null {
  const groupId = getSavedGroupForDoc(doc.cts_hash);
  return groupId && groupId !== DEFAULT_GROUP_ID ? groupId : null;
}

/**
 * Circle activity for every book on the shelf, keyed by cts_hash.
 *
 * The last summaries are kept on this device. The server is asked again when the reader comes to
 * the shelf and they are over 15 minutes old, never on a timer: each question wakes it. Presence comes from the summary's online list. The library deliberately does not
 * open a WebSocket: the server registers every socket as a member and bumps its last_seen_at,
 * so a watcher would make this device look like it is reading, and two library tabs could keep
 * each other's "reading now" lit indefinitely.
 *
 * The circle list is read on every render, not memoised on `documents`, so a circle created from
 * the share sheet shows up once the sheet closes and re-renders the shelf.
 */
export function useLibraryCircles(documents: StoredDocumentWithProgress[]): CircleMap {
  const [summaries, setSummaries] = useState<Record<string, GroupSummary>>({});

  const readerId = useMemo(() => getClientUserId(), []);
  const ownIds = useMemo(() => new Set([readerId, ...getOwnUserIds()]), [readerId]);

  const groupIds = [
    ...new Set(
      documents
        .map((doc) => (doc.sample_id ? null : savedCircleId(doc)))
        .filter((id): id is string => id !== null)
    ),
  ].sort();
  const groupsKey = JSON.stringify(groupIds);

  useEffect(() => {
    const ids = JSON.parse(groupsKey) as string[];
    if (ids.length === 0) return;
    let cancelled = false;

    const refresh = async () => {
      // Read first, so a note saved in between still counts as news next time.
      const markers = await readMarkers(ids);
      if (cancelled) return;
      const last = readSavedAnswer<SavedSummaries>(SUMMARIES_KEY)?.value;
      if (
        last?.groupsKey === groupsKey &&
        isRecent(last.askedAt ?? 0, FULL_VISIT_MS) &&
        sameMarkers(markers, last.markers)
      ) {
        // Nothing new in any circle: the last answer still holds, and the server sleeps on.
        saveAnswer<SavedSummaries>(SUMMARIES_KEY, last);
        return;
      }
      const since: Record<string, number> = {};
      for (const id of ids) {
        const seenAt = getLastViewedNotesAt(id);
        if (seenAt !== null) since[id] = seenAt;
      }
      void fetchGroupSummaries(ids, since).then((result) => {
        if (cancelled) return;
        // A circle seen for the first time is baselined at now: its existing history is not "new".
        const baselined: Record<string, GroupSummary> = {};
        for (const [id, summary] of Object.entries(result)) {
          if (getLastViewedNotesAt(id) === null) {
            setLastViewedNotesAt(id, Date.now());
            baselined[id] = { ...summary, new_annotation_count: 0 };
          } else {
            baselined[id] = summary;
          }
        }
        if (Object.keys(baselined).length > 0) {
          saveAnswer<SavedSummaries>(SUMMARIES_KEY, {
            groupsKey,
            summaries: baselined,
            markers,
            askedAt: Date.now(),
          });
        }
        setSummaries((prev) => ({ ...prev, ...baselined }));
      });
    };

    const saved = readSavedAnswer<SavedSummaries>(SUMMARIES_KEY);
    if (saved) {
      const shown: Record<string, GroupSummary> = {};
      for (const id of ids) {
        const summary = saved.value.summaries[id];
        if (!summary) continue;
        const readSince = (getLastViewedNotesAt(id) ?? 0) >= (saved.value.askedAt ?? saved.at);
        shown[id] = {
          ...summary,
          // Nobody can say who is reading right now from an old answer.
          online_user_ids: [],
          new_annotation_count: readSince ? 0 : summary.new_annotation_count,
        };
      }
      setSummaries((prev) => ({ ...shown, ...prev }));
    }

    const refreshIfOld = () => {
      if (document.visibilityState === 'hidden') return;
      const last = readSavedAnswer<SavedSummaries>(SUMMARIES_KEY);
      if (!isFresh(last) || last?.value.groupsKey !== groupsKey) void refresh();
    };
    refreshIfOld();
    document.addEventListener('visibilitychange', refreshIfOld);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', refreshIfOld);
    };
  }, [groupsKey]);

  const circles: CircleMap = new Map();
  for (const doc of documents) {
    if (doc.sample_id) {
      circles.set(doc.cts_hash, sampleCircle());
      continue;
    }
    const groupId = savedCircleId(doc);
    if (!groupId) continue;
    const summary = summaries[groupId];
    if (!summary) continue;
    // More seats would not let anyone into a circle that has finished or set its book down.
    const closed = summary.archived_at != null || summary.set_down_at != null;

    const onlineIds = new Set(summary.online_user_ids);
    circles.set(doc.cts_hash, {
      groupId,
      memberCount: summary.member_count,
      members: summary.members.map((member) => ({
        userId: member.user_id,
        name: member.display_name?.trim() || 'Reader',
        color: member.color ?? defaultProfileColor(member.user_id),
        progressPct: member.progress_pct,
        online: onlineIds.has(member.user_id),
      })),
      othersOnline: [...onlineIds].filter((userId) => !ownIds.has(userId)).length,
      newNotes: summary.new_annotation_count,
      archivedAt: summary.archived_at ?? null,
      blockedJoinRequests: closed ? [] : (summary.blocked_join_requests ?? []),
    });
  }
  return circles;
}
