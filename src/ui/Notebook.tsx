import { type CSSProperties, useCallback, useEffect, useMemo, useState } from 'react';
import type { CanonicalDocument } from '../core/types';
import type { StoredDocumentWithProgress, VisibleAnnotation } from '../workers/rpcTypes';
import {
  fetchGroupMembers,
  getOwnUserIds,
  getSavedGroupForDoc,
  type GroupMember,
  rosterFromMembers,
  type Roster,
  setLastViewedNotesAt,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BookCover } from './BookCover';
import { downloadMarkdown } from './downloadFile';
import { NoteEntry } from './NoteEntry';
import { NoteFilters } from './NoteFilters';
import {
  DEFAULT_NOTE_FILTERS,
  filterNotes,
  groupByChapter,
  type NoteFilters as NoteFilterState,
  notesToMarkdown,
  peopleIn,
} from './notesModel';
import { progressOf } from './libraryProgress';
import { DEFAULT_GROUP_ID, getAuthorMeta } from './readerHelpers';
import { isOwnAnnotation, useAnnotationUndo } from './useAnnotationUndo';
import { pullGroupAnnotations } from './useGroupSync';
import { publishNoteToCircle, retractNoteFromCircle } from './noteSync';
import { UndoToast } from './UndoToast';

interface NotebookProps {
  doc: StoredDocumentWithProgress;
  userId: string;
  onBack: () => void;
  /** Opens the book at the block the note is on. */
  onOpenInBook: (blockIndex: number) => void;
}

/** The reader's own colours, so the undo toast matches the reader when it is shown here. */
const NOTEBOOK_VARS = {
  '--reader-surface': '#FFFFFF',
  '--reader-text': '#1C1917',
  '--reader-border': '#E7E5E4',
  '--reader-accent': '#B45309',
} as CSSProperties;

/** One book's notes: who wrote them, grouped by chapter, shielded by the reader's place. */
export function Notebook({ doc, userId, onBack, onOpenInBook }: NotebookProps) {
  const viewerIds = useMemo(() => [userId, ...getOwnUserIds()], [userId]);
  const groupId = getSavedGroupForDoc(doc.cts_hash) ?? DEFAULT_GROUP_ID;
  const isSynced = groupId !== DEFAULT_GROUP_ID;

  const [canon, setCanon] = useState<CanonicalDocument | null>(null);
  const [ready, setReady] = useState(false);
  const [notes, setNotes] = useState<VisibleAnnotation[]>([]);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [debrief, setDebrief] = useState(false);
  const [filters, setFilters] = useState<NoteFilterState>(DEFAULT_NOTE_FILTERS);
  const [members, setMembers] = useState<GroupMember[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [rows, hidden] = await Promise.all([
        storageClient.getBookNotebook({
          local_doc_hash: doc.cts_hash,
          viewer_ids: viewerIds,
          debrief,
        }),
        storageClient.countHiddenAnnotations({
          local_doc_hash: doc.cts_hash,
          viewer_ids: viewerIds,
        }),
      ]);
      setNotes(rows);
      setHiddenCount(hidden);
      setLoadError(null);
    } catch {
      setLoadError('Could not load notes.');
    }
  }, [doc.cts_hash, viewerIds, debrief]);

  // Pull the circle's notes first (when reachable), then read the local copy.
  useEffect(() => {
    let cancelled = false;
    setReady(false);
    void (async () => {
      let loaded: CanonicalDocument | null = null;
      try {
        loaded = await mediaClient.readCanonicalDocument(doc.opfs_cts_path);
      } catch {
        loaded = null;
      }
      if (cancelled) return;
      setCanon(loaded);
      if (isSynced) {
        // Seeing the notebook counts as having seen the circle's notes.
        setLastViewedNotesAt(groupId, Date.now());
        if (loaded) {
          try {
            await pullGroupAnnotations(groupId, loaded, viewerIds, storageClient, () => cancelled);
          } catch {
            // Offline: the local copy is what there is.
          }
        }
      }
      if (!cancelled) setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [doc.cts_hash, doc.opfs_cts_path, groupId, isSynced, viewerIds]);

  useEffect(() => {
    if (!isSynced) return;
    let cancelled = false;
    fetchGroupMembers(groupId)
      .then((list) => {
        if (!cancelled) setMembers(list);
      })
      .catch(() => {
        // Offline: the member list is hidden.
        if (!cancelled) setMembers(null);
      });
    return () => {
      cancelled = true;
    };
  }, [groupId, isSynced]);

  useEffect(() => {
    if (ready) void refresh();
  }, [ready, refresh]);

  const { toast, remove, undo, dismiss } = useAnnotationUndo({
    onChanged: () => void refresh(),
    publish: publishNoteToCircle,
    retract: retractNoteFromCircle,
  });

  const roster: Roster = useMemo(() => (members ? rosterFromMembers(members) : {}), [members]);

  const blockChapter = useMemo(() => {
    const map = new Map<number, number>();
    for (const block of canon?.blocks ?? []) map.set(block.block_index, block.chapter_index);
    return map;
  }, [canon]);
  const chapterOf = useCallback((blockIndex: number) => blockChapter.get(blockIndex), [blockChapter]);
  const chapterTitle = useCallback(
    (index: number) =>
      canon?.chapters?.find((c) => c.chapter_index === index)?.title ?? `Chapter ${index + 1}`,
    [canon]
  );

  const visible = useMemo(
    () => filterNotes(notes, filters, { viewerIds, chapterOf }),
    [notes, filters, viewerIds, chapterOf]
  );
  const groups = useMemo(
    () => groupByChapter(visible, chapterOf, chapterTitle),
    [visible, chapterOf, chapterTitle]
  );
  const chapterChoices = useMemo(() => {
    const seen = new Map<number, string>();
    for (const note of notes) {
      const index = chapterOf(note.local_block_index);
      if (index !== undefined && !seen.has(index)) seen.set(index, chapterTitle(index));
    }
    return [...seen.entries()].sort(([a], [b]) => a - b).map(([index, title]) => ({ index, title }));
  }, [notes, chapterOf, chapterTitle]);
  const people = useMemo(() => peopleIn(notes, viewerIds, roster), [notes, viewerIds, roster]);

  const pct = Math.round(progressOf(doc));
  const filtersActive =
    filters.type !== 'all' || filters.person !== 'everyone' || filters.chapter !== 'all' || filters.query.trim() !== '';

  function exportMarkdown() {
    const slug = doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'book';
    downloadMarkdown(
      `notes-${slug}.md`,
      notesToMarkdown({
        title: doc.title,
        groups,
        roster,
        now: Date.now(),
        scopeLabel: `${visible.length} of ${notes.length} notes`,
      })
    );
  }

  return (
    <main style={NOTEBOOK_VARS} className="min-h-dvh bg-[#FAF8F4] text-stone-900 safe-top safe-bottom">
      <div className="mx-auto max-w-2xl space-y-5 px-4 pb-24 pt-4">
        <header className="space-y-4">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] rounded-xl px-3 text-sm font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
          >
            ← Library
          </button>

          <div className="flex gap-4">
            <BookCover
              ctsHash={doc.cts_hash}
              title={doc.title}
              author={doc.author}
              coverAssetId={doc.cover_asset_id}
              className="h-24 w-16 shrink-0 rounded-lg shadow-sm"
            />
            <div className="min-w-0 space-y-1">
              <h1 className="text-lg font-semibold leading-snug">{doc.title}</h1>
              {doc.author && <p className="text-sm text-stone-600">{doc.author}</p>}
              <p className="text-xs text-stone-500">You are {pct}% through this book</p>
            </div>
          </div>

          {isSynced && members && members.length > 0 && (
            <section aria-label="Circle progress" className="space-y-2 rounded-2xl border border-stone-200 bg-white p-3.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-500">Circle</h2>
              <ul className="space-y-2">
                {members.map((m) => {
                  const name = getAuthorMeta(m.user_id, roster).name;
                  const memberPct = Math.round(m.progress_pct ?? 0);
                  return (
                    <li key={m.user_id} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-stone-800">{name}</span>
                        <span className="text-stone-500">{m.progress_pct == null ? 'Not started' : `${memberPct}%`}</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-stone-200">
                        <div
                          className="h-full rounded-full bg-amber-700"
                          style={{ width: `${Math.min(100, memberPct)}%` }}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </header>

        {loadError && <p className="text-sm text-rose-700">{loadError}</p>}

        {(hiddenCount > 0 || debrief) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 px-3.5 py-2.5 text-sm text-amber-900">
            {debrief ? (
              <span>Showing notes ahead of your place.</span>
            ) : (
              <span>
                {hiddenCount} {hiddenCount === 1 ? 'note' : 'notes'} from your circle are ahead of where you are.
              </span>
            )}
            <button
              type="button"
              onClick={() => setDebrief((v) => !v)}
              className="min-h-[40px] rounded-lg px-3 font-semibold text-amber-900 hover:bg-amber-100 cursor-pointer"
            >
              {debrief ? 'Hide them' : 'Show anyway'}
            </button>
          </div>
        )}

        <NoteFilters
          filters={filters}
          onChange={setFilters}
          people={people}
          chapters={chapterChoices}
        />

        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-stone-500" aria-live="polite">
            {ready ? `${visible.length} of ${notes.length} notes` : 'Loading notes…'}
          </p>
          <button
            type="button"
            onClick={exportMarkdown}
            disabled={visible.length === 0}
            className="min-h-[40px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-50 cursor-pointer"
          >
            Export Markdown
          </button>
        </div>

        {ready && notes.length === 0 && (
          <div className="rounded-2xl border border-dashed border-stone-300 p-6 text-center text-sm text-stone-600">
            No notes in this book yet. Highlight a passage while reading to start one.
          </div>
        )}

        {notes.length > 0 && visible.length === 0 && (
          <div className="rounded-2xl border border-dashed border-stone-300 p-6 text-center text-sm text-stone-600">
            <p>No notes match these filters.</p>
            {filtersActive && (
              <button
                type="button"
                onClick={() => setFilters(DEFAULT_NOTE_FILTERS)}
                className="mt-2 min-h-[40px] rounded-lg px-3 font-semibold text-amber-800 cursor-pointer"
              >
                Clear filters
              </button>
            )}
          </div>
        )}

        {groups.map((group) => (
          <section key={group.key} aria-label={group.title} className="space-y-3">
            <h2 className="sticky top-0 z-10 bg-[#FAF8F4]/95 py-1 text-xs font-semibold uppercase tracking-wider text-stone-500">
              {group.title} ({group.notes.length})
            </h2>
            {group.notes.map((note) => (
              <NoteEntry
                key={note.id}
                note={note}
                roster={roster}
                now={Date.now()}
                canDelete={isOwnAnnotation(note, userId, getOwnUserIds())}
                onDelete={(n) => void remove([n])}
                onOpen={() => onOpenInBook(note.local_block_index)}
              />
            ))}
          </section>
        ))}
      </div>

      <UndoToast toast={toast} raised={false} onUndo={() => void undo()} onDismiss={dismiss} />
    </main>
  );
}
