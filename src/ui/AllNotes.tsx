import { type CSSProperties, useCallback, useEffect, useMemo, useState } from 'react';
import type {
  NotebookAnnotation,
  StoredDocumentWithProgress,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import {
  fetchGroupMembers,
  getOwnUserIds,
  type Roster,
  rosterFromMembers,
} from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { downloadMarkdown } from './downloadFile';
import { NoteEntry } from './NoteEntry';
import { NoteFilters } from './NoteFilters';
import {
  DEFAULT_NOTE_FILTERS,
  filterNotes,
  groupByBook,
  type NoteFilters as NoteFilterState,
  notesToMarkdown,
  peopleIn,
} from './notesModel';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import { isOwnAnnotation, useAnnotationUndo } from './useAnnotationUndo';
import { publishNoteToCircle, retractNoteFromCircle } from './noteSync';
import { UndoToast } from './UndoToast';

interface AllNotesProps {
  documents: StoredDocumentWithProgress[];
  userId: string;
  onBack: () => void;
  /** Opens the note's book at its block. */
  onOpenInBook: (doc: StoredDocumentWithProgress, blockIndex: number) => void;
}

const NOTEBOOK_VARS = {
  '--reader-surface': '#FFFFFF',
  '--reader-text': '#1C1917',
  '--reader-border': '#E7E5E4',
  '--reader-accent': '#B45309',
} as CSSProperties;

/** Every visible note across the shelf, grouped by book. Each book is shielded by its own place. */
export function AllNotes({ documents, userId, onBack, onOpenInBook }: AllNotesProps) {
  const viewerIds = useMemo(() => [userId, ...getOwnUserIds()], [userId]);

  const [notes, setNotes] = useState<NotebookAnnotation[]>([]);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [debrief, setDebrief] = useState(false);
  const [ready, setReady] = useState(false);
  const [filters, setFilters] = useState<NoteFilterState>(DEFAULT_NOTE_FILTERS);
  const [roster, setRoster] = useState<Roster>({});
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [rows, hiddenPerBook] = await Promise.all([
        storageClient.listAllNotes({ viewer_ids: viewerIds, debrief }),
        Promise.all(
          documents.map((d) =>
            storageClient.countHiddenAnnotations({
              local_doc_hash: d.cts_hash,
              viewer_ids: viewerIds,
            })
          )
        ),
      ]);
      setNotes(rows);
      setHiddenCount(hiddenPerBook.reduce((sum, n) => sum + n, 0));
      setLoadError(null);
    } catch {
      setLoadError('Could not load notes.');
    } finally {
      setReady(true);
    }
  }, [viewerIds, debrief, documents]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Names come from every circle the notes were written in.
  const circleKey = useMemo(
    () => [...new Set(notes.map((n) => n.group_id))].filter((g) => g !== DEFAULT_GROUP_ID).sort().join(','),
    [notes]
  );
  useEffect(() => {
    if (!circleKey) return;
    let cancelled = false;
    void Promise.all(
      circleKey.split(',').map((gid) => fetchGroupMembers(gid).catch(() => []))
    ).then((lists) => {
      if (cancelled) return;
      setRoster(Object.assign({}, ...lists.map((list) => rosterFromMembers(list))));
    });
    return () => {
      cancelled = true;
    };
  }, [circleKey]);

  const { toast, remove, undo, dismiss } = useAnnotationUndo({
    onChanged: () => void refresh(),
    publish: publishNoteToCircle,
    retract: retractNoteFromCircle,
  });

  const visible = useMemo(() => filterNotes(notes, filters, { viewerIds }), [notes, filters, viewerIds]);
  const groups = useMemo(() => groupByBook(visible), [visible]);
  const people = useMemo(() => peopleIn(notes, viewerIds, roster), [notes, viewerIds, roster]);
  const bookChoices = useMemo(() => {
    const seen = new Map<string, string>();
    for (const note of notes) if (!seen.has(note.local_doc_hash)) seen.set(note.local_doc_hash, note.doc_title);
    return [...seen.entries()]
      .map(([hash, title]) => ({ hash, title }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [notes]);

  const filtersActive =
    filters.type !== 'all' ||
    filters.person !== 'everyone' ||
    filters.book !== 'all' ||
    filters.color !== 'all' ||
    filters.query.trim() !== '';

  function openNote(note: VisibleAnnotation) {
    const doc = documents.find((d) => d.cts_hash === note.local_doc_hash);
    if (doc) onOpenInBook(doc, note.local_block_index);
  }

  function exportMarkdown() {
    downloadMarkdown(
      'all-notes.md',
      notesToMarkdown({
        title: 'All books',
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
        <header className="flex items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <button
              type="button"
              onClick={onBack}
              className="min-h-[44px] rounded-xl px-3 text-sm font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
            >
              ← Library
            </button>
            <h1 className="px-3 text-lg font-semibold">All notes</h1>
          </div>
        </header>

        {loadError && <p className="text-sm text-rose-700">{loadError}</p>}

        {(hiddenCount > 0 || debrief) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 px-3.5 py-2.5 text-sm text-amber-900">
            {debrief ? (
              <span>Showing notes ahead of your place in each book.</span>
            ) : (
              <span>
                {hiddenCount} {hiddenCount === 1 ? 'note' : 'notes'} from your circles are ahead of where you are.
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

        <NoteFilters filters={filters} onChange={setFilters} people={people} books={bookChoices} />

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
            No notes yet. Highlights, notes and voice memos you make in any book appear here.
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
              {group.title}
              {group.subtitle ? ` · ${group.subtitle}` : ''} ({group.notes.length})
            </h2>
            {group.notes.map((note) => (
              <NoteEntry
                key={note.id}
                note={note}
                roster={roster}
                now={Date.now()}
                canDelete={isOwnAnnotation(note, userId, getOwnUserIds())}
                onDelete={(n) => void remove([n])}
                onOpen={openNote}
              />
            ))}
          </section>
        ))}
      </div>

      <UndoToast toast={toast} raised={false} onUndo={() => void undo()} onDismiss={dismiss} />
    </main>
  );
}
