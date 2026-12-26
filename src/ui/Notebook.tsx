import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localPassageFields, passageText, resolvePassage } from '../core/passage';
import { exportMargeArchive, importMargeArchive } from '../core/margeArchive';
import { generateSigningKeyPair, signPayload } from '../core/signing';
import { jaccardSimilarity } from '../core/textNormalize';
import type { CanonicalDocument } from '../core/types';
import type {
  StoredDocumentWithProgress,
  StoredImportedHighlight,
  StoredReadingRecord,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import {
  fetchGroupMembers,
  getOwnUserIds,
  getProfile,
  getSavedGroupForDoc,
  type GroupMember,
  publishEdition,
  rosterFromMembers,
  type Roster,
  setLastViewedNotesAt,
  uploadBlob,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BookCover } from './BookCover';
import { keptRoster, readVisit } from './circleMemory';
import { downloadBinaryFile, downloadCsv, downloadHtml, downloadMarkdown } from './downloadFile';
import { NoteEntry } from './NoteEntry';
import { NoteFilters } from './NoteFilters';
import {
  DEFAULT_NOTE_FILTERS,
  filterNotes,
  groupByChapter,
  type NoteFilters as NoteFilterState,
  peopleIn,
} from './notesModel';
import {
  exportNotebookCsv,
  exportNotebookMarkdown,
  exportStudyGuideHtml,
  type NotebookExportNote,
} from '../core/notebookExport';
import { progressOf } from './libraryProgress';
import { DEFAULT_GROUP_ID, getAuthorMeta } from './readerHelpers';
import { isOwnAnnotation, useAnnotationUndo } from './useAnnotationUndo';
import { circleOpening, pullGroupAnnotations } from './useGroupSync';
import { publishNoteToCircle, retractNoteFromCircle } from './noteSync';
import { UndoToast } from './UndoToast';
import { sourceKindOfRecord } from './CompanionBooks';
import {
  IMPORTED_SYNTHETIC_PREFIX,
  importedHighlightToSyntheticAnnotation,
  isImportedSyntheticId,
  sourceBadgeForKind,
  unrepresentedImportedHighlights,
} from './readingImportFlow';

interface NotebookProps {
  doc: StoredDocumentWithProgress;
  userId: string;
  onBack: () => void;
  /** Opens the book at the block the note is on. */
  onOpenInBook: (blockIndex: number) => void;
  isGuest?: boolean;
  onRequireAuth?: (reason?: string) => void;
}

/** The reader's own colours, so the undo toast matches the reader when it is shown here. */
const NOTEBOOK_VARS = {
  '--reader-surface': '#FFFFFF',
  '--reader-text': '#1C1917',
  '--reader-border': '#E7E5E4',
  '--reader-accent': '#B45309',
} as CSSProperties;

/** One book's notes: who wrote them, grouped by chapter, shielded by the reader's place. */
export function Notebook({
  doc,
  userId,
  onBack,
  onOpenInBook,
  isGuest = false,
  onRequireAuth,
}: NotebookProps) {
  const viewerIds = useMemo(() => [userId, ...getOwnUserIds()], [userId]);
  const groupId = getSavedGroupForDoc(doc.cts_hash) ?? DEFAULT_GROUP_ID;
  const isSynced = groupId !== DEFAULT_GROUP_ID;

  const [canon, setCanon] = useState<CanonicalDocument | null>(null);
  const [ready, setReady] = useState(false);
  const [notes, setNotes] = useState<VisibleAnnotation[]>([]);
  const [importedHighlights, setImportedHighlights] = useState<StoredImportedHighlight[]>([]);
  const [importedRecord, setImportedRecord] = useState<StoredReadingRecord | null>(null);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [debrief, setDebrief] = useState(false);
  const [filters, setFilters] = useState<NoteFilterState>(DEFAULT_NOTE_FILTERS);
  const [members, setMembers] = useState<GroupMember[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const margeInputRef = useRef<HTMLInputElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const exportButtonRef = useRef<HTMLButtonElement | null>(null);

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
      // Imported highlights with no annotation on the page (quote-only,
      // needs-review, note-only, bookmarks) still belong in this notebook.
      // They join as read-only synthetic entries; materialized ones are
      // already represented by their annotations above and never duplicate.
      let imported: StoredImportedHighlight[] = [];
      let record: StoredReadingRecord | null = null;
      try {
        if (
          typeof storageClient.getReadingRecordByDocumentHash === 'function' &&
          typeof storageClient.listImportedHighlights === 'function'
        ) {
          record = await storageClient.getReadingRecordByDocumentHash(doc.cts_hash);
          if (record && typeof record.id === 'string') {
            const rows2 = await storageClient.listImportedHighlights(record.id);
            if (Array.isArray(rows2)) imported = rows2;
          } else {
            record = null;
          }
        }
      } catch {
        imported = [];
        record = null;
      }
      const unrepresented = unrepresentedImportedHighlights(
        imported,
        new Set(rows.map((r) => r.id))
      );
      setImportedHighlights(unrepresented);
      setImportedRecord(record);
      setNotes([
        ...rows,
        ...unrepresented.map((h) =>
          importedHighlightToSyntheticAnnotation(h, doc.cts_hash, userId)
        ),
      ]);
      setHiddenCount(hidden);
      setLoadError(null);
    } catch {
      setLoadError('Could not load notes.');
    }
  }, [doc.cts_hash, viewerIds, debrief, userId]);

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
            await pullGroupAnnotations(
              groupId,
              loaded,
              viewerIds,
              storageClient,
              () => cancelled,
              await circleOpening(groupId)
            );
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

  const roster: Roster = useMemo(
    () => ({
      ...keptRoster(doc.cts_hash),
      ...(members ? rosterFromMembers(members) : readVisit(groupId).roster),
    }),
    [doc.cts_hash, groupId, members]
  );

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
  // A file can be passed on to anyone, so it only ever holds the reader's own notes. What friends
  // wrote stays in the circle.
  const isOwn = useCallback(
    (note: VisibleAnnotation) => isOwnAnnotation(note, userId, viewerIds),
    [userId, viewerIds]
  );
  const friendsLeftOut = useMemo(() => visible.filter((n) => !isOwn(n)).length, [visible, isOwn]);
  // Synthetic imported entries have no page anchor, so they must never be
  // published or exported as margin annotations in a .marge archive.
  const placedVisible = useMemo(
    () => visible.filter((n) => isOwn(n) && !isImportedSyntheticId(n.id)),
    [visible, isOwn]
  );
  const importedBySyntheticId = useMemo(() => {
    const map = new Map<string, StoredImportedHighlight>();
    for (const h of importedHighlights) map.set(IMPORTED_SYNTHETIC_PREFIX + h.id, h);
    return map;
  }, [importedHighlights]);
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

  // The exporters work on a plain shape, so chapter labels come from the current grouping.
  const exportNotes = useMemo<NotebookExportNote[]>(
    () =>
      groups.flatMap((group) =>
        group.notes.filter(isOwn).map((note) => ({
          chapter: group.title,
          type: note.type,
          color: note.highlight_color ?? null,
          quote: passageText(note, '\n\n'),
          note:
            note.type === 'comment' || note.type === 'highlight'
              ? (note.body_text ?? null)
              : null,
          transcript: note.type === 'voice' ? (note.transcript_text ?? null) : null,
          created_at: note.created_at,
        }))
      ),
    [groups]
  );

  useEffect(() => {
    if (!exportOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!exportMenuRef.current?.contains(event.target as Node)) setExportOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setExportOpen(false);
      exportButtonRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [exportOpen]);

  const pct = Math.round(progressOf(doc));
  const filtersActive =
    filters.type !== 'all' ||
    filters.person !== 'everyone' ||
    filters.chapter !== 'all' ||
    filters.color !== 'all' ||
    filters.query.trim() !== '';

  const leftOut =
    friendsLeftOut > 0 ? ' Your friends’ notes stay in the circle, so they are not in the file.' : '';

  function exportSlug(): string {
    return doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'book';
  }

  /** Says so, rather than making an empty file, when every note here is a friend's. */
  function hasOwnNotes(): boolean {
    if (exportNotes.length > 0) return true;
    setArchiveNotice('These notes are all your friends’, so they stay in the circle. Your own will go here.');
    return false;
  }

  function exportMarkdown() {
    const slug = exportSlug();
    downloadMarkdown(
      `notes-${slug}.md`,
      exportNotebookMarkdown(doc.title, doc.author, exportNotes)
    );
    setArchiveNotice(`Exported ${exportNotes.length} note(s) to notes-${slug}.md.${leftOut}`);
  }

  function handleExportCsv() {
    const slug = exportSlug();
    downloadCsv(`notes-${slug}.csv`, exportNotebookCsv(doc.title, exportNotes));
    setArchiveNotice(`Exported ${exportNotes.length} note(s) to notes-${slug}.csv.${leftOut}`);
  }

  function handleExportStudyGuide() {
    const slug = exportSlug();
    downloadHtml(
      `study-guide-${slug}.html`,
      exportStudyGuideHtml(doc.title, doc.author, exportNotes)
    );
    setArchiveNotice(
      `Study guide saved. Open study-guide-${slug}.html and choose “Print / Save as PDF”.${leftOut}`
    );
  }

  async function handlePublishTrack() {
    try {
      const audioBlobs: Record<string, Uint8Array> = {};
      for (const note of placedVisible) {
        if (note.type === 'voice' && note.audio_opfs_path) {
          try {
            const { buffer } = await mediaClient.readAudioBlob(note.audio_opfs_path);
            audioBlobs[note.id] = new Uint8Array(buffer);
          } catch {
            // Skip missing local audio blob
          }
        }
      }
      const profile = getProfile();
      const creatorName = profile?.display_name || 'Marge Reader';
      const editionTitle = `${doc.title} — ${creatorName}'s Commentary`;
      let signature: string | undefined;
      let publicJwk: JsonWebKey | undefined;
      if (typeof storageClient.getDeviceIdentity === 'function') {
        try {
          let identity = await storageClient.getDeviceIdentity();
          if (!identity) {
            const pair = await generateSigningKeyPair();
            identity = {
              id: 'primary',
              public_jwk: pair.publicJwk,
              private_jwk: pair.privateJwk,
              fingerprint: pair.fingerprint,
              created_at: Date.now(),
            };
            await storageClient.saveDeviceIdentity(identity);
          }
          publicJwk = identity.public_jwk;
          signature = await signPayload(identity.private_jwk, {
            cts_hash: doc.cts_hash,
            edition_title: editionTitle,
            count: placedVisible.length,
          });
        } catch {
          // Proceed unsigned
        }
      }

      const zipBytes = exportMargeArchive({
        doc: {
          cts_hash: doc.cts_hash,
          title: doc.title,
          author: doc.author ?? undefined,
          shingle_signature: doc.shingle_signature,
        },
        annotations: placedVisible,
        audioBlobs,
        editionMeta: {
          creator_name: creatorName,
          edition_title: editionTitle,
          track_kind: 'commentary',
          signature,
          public_jwk: publicJwk,
        },
      });
      const blobKey = `edition_${doc.cts_hash.slice(0, 10)}_${Date.now()}.marge`;
      await uploadBlob(blobKey, zipBytes, 'application/zip');
      await publishEdition({
        cts_hash: doc.cts_hash,
        title: doc.title,
        shingle_signature: doc.shingle_signature,
        creator_name: creatorName,
        edition_title: editionTitle,
        track_kind: 'commentary',
        blob_key: blobKey,
        annotation_count: placedVisible.length,
      });
      setArchiveNotice(`Published “${editionTitle}” to Commentary Tracks.`);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to publish commentary track');
    }
  }

  async function handleExportMarge() {
    const audioBlobs: Record<string, Uint8Array> = {};
    for (const note of placedVisible) {
      if (note.type === 'voice' && note.audio_opfs_path) {
        try {
          const { buffer } = await mediaClient.readAudioBlob(note.audio_opfs_path);
          audioBlobs[note.id] = new Uint8Array(buffer);
        } catch {
          // Skip missing local audio blob
        }
      }
    }
    const zipBytes = exportMargeArchive({
      doc: {
        cts_hash: doc.cts_hash,
        title: doc.title,
        author: doc.author ?? undefined,
        shingle_signature: doc.shingle_signature,
      },
      annotations: placedVisible,
      audioBlobs,
    });
    const slug = doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'book';
    downloadBinaryFile(`${slug}.marge`, zipBytes, 'application/zip');
    setArchiveNotice(`Exported ${placedVisible.length} note(s) to ${slug}.marge.${leftOut}`);
  }

  async function handleImportMarge(file: File) {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const archive = importMargeArchive(buf);
      const matches =
        archive.manifest.cts_hash === doc.cts_hash ||
        jaccardSimilarity(archive.manifest.shingle_signature, doc.shingle_signature) >= 0.85;
      if (!matches) {
        setLoadError(`“${archive.manifest.title}” does not match this book.`);
        return;
      }
      const targetDoc =
        canon ?? (await mediaClient.readCanonicalDocument(doc.opfs_cts_path));
      let importedCount = 0;
      for (const raw of archive.annotations) {
        const resolved = resolvePassage(raw.anchor, raw.continuation, targetDoc);
        let audioOpfsPath = raw.audio_opfs_path;
        const safeId = raw.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const audioBytes = archive.audioBlobs[raw.id] ?? archive.audioBlobs[safeId];
        if (raw.type === 'voice' && audioBytes) {
          const copy = new Uint8Array(audioBytes.byteLength);
          copy.set(audioBytes);
          const written = await mediaClient.writeAudioBlob(raw.id, copy.buffer);
          audioOpfsPath = written.audio_opfs_path;
        }
        await storageClient.saveAnnotation({
          ...raw,
          waveform_peaks: raw.waveform_peaks ? new Uint8Array(raw.waveform_peaks) : undefined,
          audio_opfs_path: audioOpfsPath,
          local_doc_hash: doc.cts_hash,
          ...localPassageFields(resolved),
          sync_status: 'local',
        });
        importedCount++;
      }
      await refresh();
      setArchiveNotice(`Imported ${importedCount} note(s) from ${file.name}`);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to import .marge archive');
    }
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

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-stone-500" aria-live="polite">
            {ready ? `${visible.length} of ${notes.length} notes` : 'Loading notes…'}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              ref={margeInputRef}
              type="file"
              accept=".marge,application/zip"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportMarge(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => margeInputRef.current?.click()}
              className="min-h-[40px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-semibold text-stone-700 hover:bg-stone-100 cursor-pointer"
            >
              Import .marge
            </button>
            <button
              type="button"
              onClick={() => {
                if (isGuest) {
                  onRequireAuth?.('Sign in free to publish .marge commentary tracks.');
                  return;
                }
                if (hasOwnNotes()) void handlePublishTrack();
              }}
              disabled={visible.length === 0}
              className="min-h-[40px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-50 cursor-pointer"
            >
              Publish Track
            </button>
            <div ref={exportMenuRef} className="relative">
              <button
                ref={exportButtonRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={exportOpen}
                onClick={() => {
                  if (hasOwnNotes()) setExportOpen((v) => !v);
                }}
                disabled={visible.length === 0}
                className="flex min-h-[40px] items-center gap-1 rounded-xl border border-stone-200 bg-white px-3 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-50 cursor-pointer"
              >
                <span>Export</span>
                <span aria-hidden="true" className="text-stone-500">▾</span>
              </button>
              {exportOpen && (
                <div
                  role="menu"
                  aria-label="Export notes"
                  className="absolute right-0 z-30 mt-1 min-w-[14rem] rounded-xl border border-stone-200 bg-white p-1 shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportOpen(false);
                      exportMarkdown();
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
                  >
                    <span>Markdown</span>
                    <span className="text-xs text-stone-400">.md</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportOpen(false);
                      handleExportCsv();
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
                  >
                    <span>Spreadsheet</span>
                    <span className="text-xs text-stone-400">.csv</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportOpen(false);
                      handleExportStudyGuide();
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
                  >
                    <span>Study Guide</span>
                    <span className="text-xs text-stone-400">Print / PDF</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportOpen(false);
                      void handleExportMarge();
                    }}
                    className="flex min-h-[40px] w-full items-center justify-between rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
                  >
                    <span>Archive</span>
                    <span className="text-xs text-stone-400">.marge</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
        {archiveNotice && (
          <p className="text-xs text-emerald-800 bg-emerald-50 rounded-xl px-3 py-2">{archiveNotice}</p>
        )}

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
            {group.notes.map((note) => {
              const imported = importedBySyntheticId.get(note.id);
              const entry = (
                <NoteEntry
                  note={note}
                  roster={roster}
                  now={Date.now()}
                  canDelete={!imported && isOwnAnnotation(note, userId, getOwnUserIds())}
                  onDelete={(n) => void remove([n])}
                  onOpen={imported ? undefined : () => onOpenInBook(note.local_block_index)}
                />
              );
              if (!imported) return <div key={note.id}>{entry}</div>;
              const statusLabel =
                imported.kind === 'note'
                  ? 'Imported note'
                  : imported.alignment?.status === 'needs_review'
                    ? 'Needs review'
                    : imported.quote?.trim()
                      ? 'Quote only'
                      : 'Imported bookmark';
              const sourceKind =
                imported.import_source_id?.replace(/^import-source:/, '') ??
                (importedRecord ? sourceKindOfRecord(importedRecord) : null);
              const badge = sourceBadgeForKind(sourceKind);
              const sourceLabel = sourceKind?.startsWith('capture-') ? badge : badge + ' import';
              return (
                <div key={note.id} className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5 px-0.5">
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                      {statusLabel}
                    </span>
                    <span className="rounded-full border border-stone-200 bg-stone-50 px-2 py-0.5 text-[11px] font-medium text-stone-700">
                      {sourceLabel}
                    </span>
                    {imported.source_removed_at != null && (
                      <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
                        Removed from source · kept here
                      </span>
                    )}
                  </div>
                  {entry}
                </div>
              );
            })}
          </section>
        ))}
      </div>

      <UndoToast toast={toast} raised={false} onUndo={() => void undo()} onDismiss={dismiss} />
    </main>
  );
}
