import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Annotation, CanonicalDocument } from '../core/types';
import type { StoredDocumentWithProgress, VisibleAnnotation } from '../workers/rpcTypes';
import { getGroupProgress, getOwnUserIds, type ProgressSnapshot } from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import {
  type BookMark,
  composeLastWords,
  finishedLine,
  friendsElsewhere,
  gatherMarks,
  isLastWords,
  loadDraft,
  readLastWords,
  saveDraft,
} from './lastWords';
import { useBlockedUsers } from './SafetyActions';
import { isOwnAnnotation } from './useAnnotationUndo';

interface UseBookEndingOptions {
  open: boolean;
  doc: CanonicalDocument | null;
  docMeta: StoredDocumentWithProgress;
  chapters: Array<{ start_block: number; title: string }>;
  groupId: string;
  userId: string;
  accountId?: string;
  isSyncedGroup: boolean;
  /** Signed out, so nothing can be left for a Circle. */
  mustSignIn: boolean;
  onRequireAuth?: (reason?: string) => void;
  annotationsById: Map<string, VisibleAnnotation>;
  syncNow: () => unknown;
  onChanged: () => void;
  publish: (note: Annotation) => unknown;
  remove: (notes: Annotation[]) => Promise<void>;
}

/** What the page after a book's last one shows, and what happens to the words left there. */
export function useBookEnding({
  open,
  doc,
  docMeta,
  chapters,
  groupId,
  userId,
  accountId,
  isSyncedGroup,
  mustSignIn,
  onRequireAuth,
  annotationsById,
  syncNow,
  onChanged,
  publish,
  remove,
}: UseBookEndingOptions) {
  const hash = docMeta.cts_hash;
  const { blockedSet } = useBlockedUsers();
  const isOwn = useCallback(
    (note: VisibleAnnotation) => isOwnAnnotation(note, userId, getOwnUserIds()),
    [userId]
  );
  const { mine: stored, friends } = useMemo(
    () =>
      readLastWords(
        // In a circle, only words left there: changing private ones would share them.
        [...annotationsById.values()].filter((n) => !isSyncedGroup || n.group_id === groupId),
        isOwn
      ),
    [annotationsById, isOwn, isSyncedGroup, groupId]
  );
  // Shown from the moment they are saved, until the notes have been read again.
  const [justLeft, setJustLeft] = useState<VisibleAnnotation | null>(null);
  useEffect(() => setJustLeft(null), [hash, groupId]);
  useEffect(() => {
    if (justLeft && stored?.id === justLeft.id && stored.hlc === justLeft.hlc) setJustLeft(null);
  }, [justLeft, stored]);
  const mine = justLeft ?? stored;

  // Kept outside the page, so turning back, a failed save or signing in cannot lose the words.
  const [draft, setDraftState] = useState<string | null>(() => loadDraft(hash, groupId));
  useEffect(() => setDraftState(loadDraft(hash, groupId)), [hash, groupId]);
  const setDraft = useCallback(
    (text: string | null) => {
      setDraftState(text);
      saveDraft(hash, groupId, text || null);
    },
    [hash, groupId]
  );

  const finishedAtRef = useRef<number | null>(docMeta.finished_at);
  if (open) finishedAtRef.current ??= Date.now();
  const finished = finishedLine(finishedAtRef.current ?? Date.now(), docMeta.created_at);

  // One look at the server as the page opens: friends' newest words, and how far they are.
  const [snapshots, setSnapshots] = useState<ProgressSnapshot[]>([]);
  const syncRef = useRef(syncNow);
  syncRef.current = syncNow;
  useEffect(() => {
    if (!open || !isSyncedGroup) return;
    let active = true;
    void syncRef.current();
    getGroupProgress(groupId)
      .then((rows) => {
        if (active) setSnapshots(rows);
      })
      .catch(() => {
        // Offline: the page says nothing about where friends are.
      });
    return () => {
      active = false;
      setSnapshots([]);
    };
  }, [open, isSyncedGroup, groupId]);

  const elsewhere = useMemo(() => {
    if (!doc || snapshots.length === 0) return { lines: [], waiting: 0 };
    const leaveOut = new Set([userId, ...getOwnUserIds(), ...blockedSet, ...friends.map((n) => n.author_id)]);
    if (accountId) leaveOut.add(accountId);
    return friendsElsewhere({ doc, chapters, snapshots, leaveOut });
  }, [doc, chapters, snapshots, userId, accountId, blockedSet, friends]);

  // The whole book's marks, including any made on the reader's own before joining a Circle.
  const [marks, setMarks] = useState<BookMark[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const gather = (rows: Iterable<VisibleAnnotation>) =>
      gatherMarks(
        [...rows],
        isOwn,
        (note) => blockedSet.has(note.author_id) || (isLastWords(note) && (!isSyncedGroup || note.group_id === groupId))
      );
    storageClient
      .getBookNotebook({ local_doc_hash: hash, viewer_ids: [userId, ...getOwnUserIds()] })
      .then((rows) => {
        if (active) setMarks(gather(rows));
      })
      .catch(() => {
        if (active) setMarks(gather(annotationsById.values()));
      });
    return () => {
      active = false;
    };
  }, [open, hash, groupId, isSyncedGroup, userId, annotationsById, blockedSet, isOwn]);

  const leave = async (text: string): Promise<'saved' | 'failed' | 'later'> => {
    if (!doc) return 'failed';
    if (mustSignIn) {
      onRequireAuth?.('Sign in free to leave your last words for your Circle.');
      return 'later';
    }
    if (!text) {
      if (!mine) return 'later';
      setJustLeft(null);
      await remove([mine]);
      setDraft(null);
      return 'saved';
    }
    const made = composeLastWords({ doc, groupId, authorId: userId, text, previous: mine });
    if (!made) return 'failed';
    try {
      await storageClient.saveAnnotation(made.saved);
    } catch {
      return 'failed';
    }
    setJustLeft(made.saved as VisibleAnnotation);
    setDraft(null);
    onChanged();
    void Promise.resolve(publish(made.note)).catch(() => {});
    return 'saved';
  };

  return { mine, friends, elsewhere, finished, draft, setDraft, leave, marks, isOwn };
}
