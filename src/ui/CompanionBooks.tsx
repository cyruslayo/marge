/**
 * Companion books on the shelf + their notebook.
 *
 * A companion is a reading record whose linked document is absent or
 * unavailable: the reader's imported highlights/notes for a book Marge
 * does not hold yet. It renders as a first-class shelf item with a
 * typographic cover, and clicking it opens a plain notebook listing the
 * imported highlights in source order, grouped by chapter when the
 * source supplied chapters.
 */

import { useEffect, useState } from 'react';
import type {
  StoredDocumentWithProgress,
  StoredImportedHighlight,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import { getClientUserId } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import {
  coverStyleForRecordId,
  formatSourceProgressLabel,
  mapImportColor,
  newImportBatchId,
  prepareLinkAlignment,
  sourceBadgeForKind,
  sourceLabelForKind,
} from './readingImportFlow';
import { normalizeSearch, type LibraryFilter, type LibrarySort } from './libraryQuery';
import { isUnsortedRecord } from './captureFlow';

export function sourceKindOfRecord(record: StoredReadingRecord): string | null {
  const fromId = record.import_source_id?.replace(/^import-source:/, '');
  return fromId && fromId !== record.import_source_id ? fromId : null;
}

/** Records that should appear as shelf companions (no available linked doc card). */
export function visibleCompanionRecords(
  records: readonly StoredReadingRecord[],
  documents: readonly StoredDocumentWithProgress[]
): StoredReadingRecord[] {
  const docHashes = new Set(documents.map((d) => d.cts_hash));
  return records.filter(
    (r) =>
      // Unsorted captures live in All Notes, never as a shelf companion card.
      !isUnsortedRecord(r) &&
      (!r.linked_doc_hash ||
        !r.linked_document_available ||
        !docHashes.has(r.linked_doc_hash))
  );
}

function sourceProgressOf(record: StoredReadingRecord): number | null {
  const p = record.source_progress?.progress;
  return typeof p === 'number' && Number.isFinite(p) ? p : null;
}

/**
 * Keep companions in step with the shelf search/filters without
 * disturbing document querying: text search matches title/author, the
 * progress filters follow source progress/status, in-circle and custom
 * shelves never include companions.
 */
export function filterCompanionRecords(
  companions: readonly StoredReadingRecord[],
  opts: { search: string; filter: LibraryFilter; sort: LibrarySort; activeShelf: string | null }
): StoredReadingRecord[] {
  if (opts.activeShelf) return [];
  const tokens = normalizeSearch(opts.search).split(' ').filter(Boolean);
  const searched = companions.filter((r) => {
    if (isUnsortedRecord(r)) return false;
    if (tokens.length === 0) return true;
    const haystack = normalizeSearch(r.title + " " + (r.author ?? ''));
    return tokens.every((t) => haystack.includes(t));
  });
  const filtered = searched.filter((r) => {
    switch (opts.filter) {
      case 'all':
        return true;
      case 'in_circle':
        return false;
      case 'finished': {
        const p = sourceProgressOf(r);
        return r.status === 'finished' || (p !== null && p >= 1);
      }
      case 'not_started': {
        const p = sourceProgressOf(r);
        return r.status === 'not_started' || p === 0;
      }
      case 'reading': {
        const p = sourceProgressOf(r);
        if (r.status === 'finished' || (p !== null && p >= 1)) return false;
        if (r.status === 'not_started' || p === 0) return false;
        return true;
      }
    }
  });
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  return filtered.sort((a, b) => {
    switch (opts.sort) {
      case 'title':
        return collator.compare(a.title, b.title) || a.id.localeCompare(b.id);
      case 'author':
        return (
          collator.compare(a.author ?? '', b.author ?? '') ||
          collator.compare(a.title, b.title) ||
          a.id.localeCompare(b.id)
        );
      case 'added':
        return b.created_at - a.created_at || a.id.localeCompare(b.id);
      case 'progress':
        return (
          (sourceProgressOf(b) ?? -1) - (sourceProgressOf(a) ?? -1) ||
          b.updated_at - a.updated_at ||
          a.id.localeCompare(b.id)
        );
      case 'recent':
      default:
        return b.updated_at - a.updated_at || a.id.localeCompare(b.id);
    }
  });
}

/**
 * Source order for imported highlights: numeric source location first,
 * then source timestamp, then import order. Export order alone is never
 * trusted over locations.
 */
export function sortImportedHighlights(
  highlights: readonly StoredImportedHighlight[]
): StoredImportedHighlight[] {
  const stamp = (h: StoredImportedHighlight) =>
    Date.parse(h.source_created_at ?? '') || 0;
  return [...highlights].sort((a, b) => {
    const la = a.location_start ?? Number.POSITIVE_INFINITY;
    const lb = b.location_start ?? Number.POSITIVE_INFINITY;
    if (la !== lb) return la - lb;
    const sa = stamp(a);
    const sb = stamp(b);
    if (sa !== sb) return sa - sb;
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    return a.id.localeCompare(b.id);
  });
}

export interface ImportedHighlightGroup {
  key: string;
  title: string;
  highlights: StoredImportedHighlight[];
}

/** Group sorted highlights by their source chapter, preserving order. */
export function groupImportedHighlights(
  highlights: readonly StoredImportedHighlight[]
): ImportedHighlightGroup[] {
  const sorted = sortImportedHighlights(highlights);
  const groups: ImportedHighlightGroup[] = [];
  const byKey = new Map<string, ImportedHighlightGroup>();
  for (const h of sorted) {
    const title = h.chapter?.trim() ? h.chapter.trim() : 'Highlights & notes';
    const existing = byKey.get(title);
    if (existing) {
      existing.highlights.push(h);
    } else {
      const group: ImportedHighlightGroup = { key: title, title, highlights: [h] };
      byKey.set(title, group);
      groups.push(group);
    }
  }
  return groups;
}

export function formatHighlightDate(highlight: StoredImportedHighlight): string | null {
  const raw = highlight.source_created_at ?? highlight.source_updated_at;
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) {
    return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  return raw;
}

interface CompanionCoverProps {
  record: StoredReadingRecord;
  className?: string;
}

/** Typographic cover for a companion record, deterministic from its id. */
export function CompanionCover({ record, className = '' }: CompanionCoverProps) {
  const style = coverStyleForRecordId(record.id);
  const background =
    record.cover_style && typeof record.cover_style.color === 'string'
      ? record.cover_style.color
      : style.color;
  return (
    <div
      role="img"
      aria-label={"Cover of " + record.title}
      style={{ backgroundColor: background }}
      className={"aspect-[2/3] shrink-0 overflow-hidden rounded-lg shadow-xs [container-type:inline-size] " + className}
    >
      <div className="flex h-full w-full flex-col justify-between p-[9cqw] text-white">
        <p
          lang="en"
          className="marge-serif line-clamp-5 text-[12cqw] font-semibold leading-[1.1] [overflow-wrap:anywhere] [hyphens:auto]"
        >
          {record.title}
        </p>
        {record.author && (
          <p className="line-clamp-2 text-[9cqw] leading-snug text-white/80 [overflow-wrap:anywhere]">
            {record.author}
          </p>
        )}
      </div>
    </div>
  );
}

function sourceBadge(record: StoredReadingRecord): string {
  return sourceBadgeForKind(sourceKindOfRecord(record));
}

function companionMetaLine(record: StoredReadingRecord): string {
  const parts: string[] = [];
  parts.push(
    record.highlight_count === 1
      ? "1 highlight"
      : record.highlight_count + " highlights"
  );
  const progressLabel = formatSourceProgressLabel(record.source_progress);
  if (progressLabel) parts.push(progressLabel + " on " + sourceBadge(record).toLowerCase());
  return parts.join(' · ');
}

interface CompanionBookCardProps {
  record: StoredReadingRecord;
  onOpen: (record: StoredReadingRecord) => void;
  view?: 'grid' | 'list';
}

export function CompanionBookCard({ record, onOpen, view = 'grid' }: CompanionBookCardProps) {
  // Unsorted captures are not companion books; they live in All Notes.
  if (isUnsortedRecord(record)) return null;
  if (view === 'list') {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-stone-200 bg-white p-3 shadow-xs transition-all duration-100 ease-out hover:border-stone-300 hover:shadow-md">
        <CompanionCover record={record} className="w-12 shrink-0" />
        <button
          type="button"
          onClick={() => onOpen(record)}
          className="min-w-0 flex-1 space-y-1 rounded-xl text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
        >
          <h3 className="marge-serif truncate text-base font-semibold leading-snug text-stone-900">
            {record.title}
          </h3>
          {record.author && <p className="truncate text-xs text-stone-600">{record.author}</p>}
          <p className="truncate text-xs text-stone-500">{companionMetaLine(record)}</p>
        </button>
        <span className="shrink-0 rounded-full border border-stone-200 bg-stone-50 px-2.5 py-1 text-[11px] font-medium text-stone-700">
          {sourceBadge(record)}
        </span>
      </div>
    );
  }
  return (
    <div className="group flex items-start gap-3 rounded-2xl border border-stone-200 bg-white p-5 text-left shadow-xs transition-all duration-100 ease-out hover:border-stone-300 hover:shadow-md">
      <CompanionCover record={record} className="w-16" />
      <div className="min-w-0 flex-1 space-y-1.5">
        <button
          type="button"
          onClick={() => onOpen(record)}
          className="block w-full space-y-1.5 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
        >
          <h3 className="marge-serif text-lg font-semibold leading-snug text-stone-900 group-hover:text-amber-900">
            {record.title}
          </h3>
          {record.author && <p className="truncate text-xs text-stone-600">{record.author}</p>}
          <p className="text-xs text-stone-500">{companionMetaLine(record)}</p>
        </button>
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span className="rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-[11px] font-medium text-stone-700">
            {sourceBadge(record)} companion
          </span>
          {record.placed_highlight_count > 0 && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
              {record.placed_highlight_count} placed in Marge
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

const KIND_LABEL: Record<string, string> = {
  highlight: 'Highlight',
  note: 'Note',
  bookmark: 'Bookmark',
};

export function alignmentBadgeLabel(highlight: StoredImportedHighlight): string | null {
  const status = highlight.alignment?.status;
  if (status === 'placed') return 'Placed in Marge';
  if (status === 'needs_review') return 'Needs review';
  if (status === 'quote_only') return 'Quote only';
  return highlight.quote?.trim() ? 'Quote only' : null;
}

const HIGHLIGHT_INK: Record<string, string> = {
  amber: '#d97706',
  sage: '#65a30d',
  sky: '#0284c7',
  rose: '#e11d48',
  lavender: '#7c3aed',
};

interface CompanionNotebookSheetProps {
  open: boolean;
  record: StoredReadingRecord;
  /** Every record, so the link picker can avoid documents already linked. */
  records?: readonly StoredReadingRecord[];
  documents: readonly StoredDocumentWithProgress[];
  onClose: () => void;
  /** Called after a successful link so the shelf can refresh its records. */
  onLinked?: () => void;
  /** Opens the normal EPUB/book picker so the reader can add the book first. */
  onAddEpub?: () => void;
}

export function CompanionNotebookSheet({
  open,
  record,
  records = [],
  documents,
  onClose,
  onLinked,
  onAddEpub,
}: CompanionNotebookSheetProps) {
  const [highlights, setHighlights] = useState<StoredImportedHighlight[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [linkBusyHash, setLinkBusyHash] = useState<string | null>(null);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [placementRetry, setPlacementRetry] = useState<{ docHash: string; title: string } | null>(
    null
  );

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setLinkNotice(null);
    setLinkError(null);
    setPlacementRetry(null);
    void (async () => {
      if (typeof storageClient.listImportedHighlights !== 'function') {
        if (!cancelled) {
          setHighlights([]);
          setLoading(false);
        }
        return;
      }
      try {
        const rows = await storageClient.listImportedHighlights(record.id);
        if (!cancelled) setHighlights(Array.isArray(rows) ? rows : []);
      } catch {
        if (!cancelled) setLoadError('Could not load these highlights.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, record.id]);

  const groups = groupImportedHighlights(highlights);
  const noteCount = highlights.filter((h) => h.note?.trim()).length;
  const unsorted = isUnsortedRecord(record);
  const linkableDocs = unsorted
    ? []
    : documents.filter(
        (d) => !records.some((r) => r.id !== record.id && r.linked_doc_hash === d.cts_hash)
      );
  const needsLink = !unsorted && (!record.linked_doc_hash || !record.linked_document_available);
  const progressLabel = formatSourceProgressLabel(record.source_progress);
  const kind = sourceKindOfRecord(record);

  async function handleLink(docHash: string, title: string) {
    if (isUnsortedRecord(record)) {
      setLinkBusyHash(null);
      setLinkError('Unsorted captures cannot be linked to a book.');
      return;
    }
    if (linkBusyHash) return;
    const docMeta = documents.find((d) => d.cts_hash === docHash);
    setLinkBusyHash(docHash);
    setLinkError(null);
    setLinkNotice(null);
    let linked = record.linked_doc_hash === docHash;
    try {
      if (!docMeta) throw new Error('That book is no longer on your shelf.');
      const result = await linkRecordAndPlaceQuotes({
        record,
        doc: docMeta,
        authorId: getClientUserId(),
        onLinkedStep: () => {
          linked = true;
        },
      });
      setHighlights(result.highlights);
      setPlacementRetry(null);
      setLinkNotice(
        result.placed > 0
          ? "Linked to " +
              title +
              " — " +
              result.placed +
              (result.placed === 1 ? ' highlight placed' : ' highlights placed') +
              ' on the page.'
          : "Linked to " +
              title +
              '. No quotes could be placed automatically — they stay in this notebook below.'
      );
      onLinked?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Something went wrong.';
      if (linked) {
        setPlacementRetry({ docHash, title });
        setLinkError(
          "Linked to " + title + ", but placing quotes failed (" + message + '). Your link is saved — try again.'
        );
      } else {
        setLinkError(message);
      }
    } finally {
      setLinkBusyHash(null);
    }
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={record.title}
      subtitle={
        record.author
          ? record.author + " · " + sourceLabelForKind(kind)
          : sourceLabelForKind(kind) + " companion"
      }
      maxHeightClass="max-h-[88dvh]"
    >
      <div className="space-y-5 pb-2">
        <div className="space-y-1.5">
          <p className="text-xs text-stone-500" aria-live="polite">
            {highlights.length} imported {highlights.length === 1 ? 'highlight' : 'highlights'}
            {noteCount > 0 ? " · " + noteCount + (noteCount === 1 ? ' with your note' : ' with your notes') : ''}
            {record.placed_highlight_count > 0
              ? " · " + record.placed_highlight_count + " placed in Marge"
              : ''}
          </p>
          {progressLabel && (
            <p className="text-xs text-stone-500">
              {sourceBadge(record)} progress: {progressLabel} — kept separate from your place in
              Marge (nothing was moved automatically).
            </p>
          )}
          <span className="inline-flex rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-[11px] font-medium text-stone-700">
            {sourceBadge(record)} companion
          </span>
        </div>

        {needsLink && (
          <section
            aria-label="Link this book in Marge"
            className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50/70 p-4"
          >
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-amber-950">Bring this book into Marge</h3>
              <p className="text-xs leading-relaxed text-amber-900">
                Add the EPUB to your shelf, then link it here — matching quotes are placed on the
                page automatically. Anything that cannot be placed stays in this notebook.
              </p>
            </div>
            {onAddEpub && (
              <button
                type="button"
                onClick={onAddEpub}
                className="min-h-[40px] rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] cursor-pointer"
              >
                Add an EPUB
              </button>
            )}
            {linkableDocs.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-900">
                  Already on your shelf? Link it
                </p>
                <ul className="space-y-1.5">
                  {linkableDocs.map((doc) => (
                    <li key={doc.cts_hash} className="flex items-center justify-between gap-2 rounded-xl bg-white px-3 py-2">
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-stone-800">{doc.title}</span>
                        {doc.author && (
                          <span className="block truncate text-[11px] text-stone-500">{doc.author}</span>
                        )}
                      </span>
                      <button
                        type="button"
                        disabled={linkBusyHash !== null}
                        onClick={() => void handleLink(doc.cts_hash, doc.title)}
                        className="min-h-[36px] shrink-0 rounded-lg border border-stone-300 bg-white px-3 text-xs font-semibold text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
                      >
                        {linkBusyHash === doc.cts_hash ? 'Linking…' : 'Link'}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-xs text-stone-600">
                No unlinked books on your shelf yet — add the EPUB above and it will appear here.
              </p>
            )}
            {linkError && (
              <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {linkError}
              </p>
            )}
            {placementRetry && (
              <button
                type="button"
                disabled={linkBusyHash !== null}
                onClick={() => void handleLink(placementRetry.docHash, placementRetry.title)}
                className="min-h-[40px] rounded-xl border border-amber-700 bg-white px-4 text-sm font-medium text-amber-900 transition-transform duration-100 ease-out hover:bg-amber-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                Retry placing quotes
              </button>
            )}
          </section>
        )}

        {linkNotice && (
          <p role="status" className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
            {linkNotice}
          </p>
        )}

        {loading && <p className="text-sm text-stone-500">Loading highlights…</p>}
        {loadError && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
            {loadError}
          </p>
        )}
        {!loading && !loadError && highlights.length === 0 && (
          <p className="rounded-2xl border border-dashed border-stone-300 p-6 text-center text-sm text-stone-600">
            No highlights kept for this book yet.
          </p>
        )}

        {groups.map((group) => (
          <section key={group.key} aria-label={group.title} className="space-y-3">
            <h3 className="sticky top-0 z-10 bg-[#FAF8F5]/95 py-1 text-xs font-semibold uppercase tracking-wider text-stone-500">
              {group.title} ({group.highlights.length})
            </h3>
            {group.highlights.map((highlight) => {
              const badge = alignmentBadgeLabel(highlight);
              const date = formatHighlightDate(highlight);
              const ink = HIGHLIGHT_INK[mapImportColor(highlight.color)] ?? '#d97706';
              return (
                <article
                  key={highlight.id}
                  aria-label={(KIND_LABEL[highlight.kind] ?? 'Highlight') + " from " + record.title}
                  className="space-y-2 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: ink }}
                    />
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                      {KIND_LABEL[highlight.kind] ?? highlight.kind}
                    </span>
                    {badge && (
                      <span
                        className={
                          "rounded-full px-2 py-0.5 text-[11px] font-semibold " +
                          (highlight.alignment?.status === 'placed'
                            ? 'bg-emerald-50 text-emerald-900'
                            : highlight.alignment?.status === 'needs_review'
                              ? 'bg-amber-100 text-amber-900'
                              : 'bg-stone-100 text-stone-700')
                        }
                      >
                        {badge}
                      </span>
                    )}
                    {highlight.source_removed_at != null && (
                      <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
                        Removed from source · kept here
                      </span>
                    )}
                  </div>
                  {highlight.quote?.trim() ? (
                    <p className="border-l-2 border-stone-200 pl-2.5 text-sm italic leading-relaxed text-stone-800 select-text">
                      &ldquo;{highlight.quote}&rdquo;
                    </p>
                  ) : highlight.kind === 'bookmark' ? (
                    <p className="text-sm text-stone-600">Bookmark{highlight.location ? " · " + highlight.location : ''}</p>
                  ) : null}
                  {highlight.note?.trim() && (
                    <div className="rounded-xl bg-amber-50 px-3 py-2.5">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-800">
                        Your note
                      </p>
                      <p className="mt-0.5 whitespace-pre-wrap text-sm leading-relaxed text-stone-900 select-text">
                        {highlight.note}
                      </p>
                    </div>
                  )}
                  {(highlight.location || highlight.page || date) && (
                    <p className="text-[11px] text-stone-400">
                      {[highlight.location, highlight.page ? "page " + highlight.page : null, date]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                </article>
              );
            })}
          </section>
        ))}
      </div>
    </BottomSheet>
  );
}
export interface LinkAndPlaceResult {
  /** Highlights whose stored alignment is placed after this run. */
  placed: number;
  needsReview: number;
  quoteOnly: number;
  /** Highlights newly materialized by this run. */
  newlyPlaced: number;
  projections: number;
  highlightsUpdated: number;
  alignmentBatchId: string | null;
  highlights: StoredImportedHighlight[];
}

/**
 * Link a companion record to a shelf document and immediately place its
 * quotes: load the canonical document, re-align the stored highlights
 * (preserving edited/pinned fields), and commit placements in one fresh
 * batch. The link itself is never undone by that batch — undoing the
 * alignment batch only restores the pre-placement highlights and
 * annotations. `onLinkedStep` fires as soon as the link is saved, so a
 * placement failure can be reported (and retried) with the link intact.
 */
export async function linkRecordAndPlaceQuotes(args: {
  record: StoredReadingRecord;
  doc: StoredDocumentWithProgress;
  authorId: string;
  now?: number;
  batchId?: string;
  onLinkedStep?: () => void;
}): Promise<LinkAndPlaceResult> {
  const { record, doc, authorId, onLinkedStep } = args;
  if (isUnsortedRecord(record)) {
    throw new Error('Unsorted captures cannot be linked to a book.');
  }
  if (typeof storageClient.linkReadingRecordToDocument !== 'function') {
    throw new Error('Linking is unavailable right now.');
  }
  if (record.linked_doc_hash !== doc.cts_hash) {
    await storageClient.linkReadingRecordToDocument(record.id, doc.cts_hash);
  }
  onLinkedStep?.();

  const canonicalDoc = await mediaClient.readCanonicalDocument(doc.opfs_cts_path);
  let current: StoredImportedHighlight[] = [];
  if (typeof storageClient.listImportedHighlights === 'function') {
    const rows = await storageClient.listImportedHighlights(record.id);
    if (Array.isArray(rows)) current = rows;
  }
  const batchId = args.batchId ?? newImportBatchId(args.now);
  const prepared = prepareLinkAlignment({
    record: { ...record, linked_doc_hash: doc.cts_hash, linked_document_available: true },
    canonicalDoc,
    highlights: current,
    authorId,
    batchId,
    now: args.now,
  });

  let alignmentBatchId: string | null = null;
  if (prepared.summary.highlightsUpdated > 0) {
    if (typeof storageClient.commitReadingImport !== 'function') {
      throw new Error('Placing quotes is unavailable right now.');
    }
    await storageClient.commitReadingImport(prepared.input);
    alignmentBatchId = batchId;
  }

  let refreshed = current;
  if (typeof storageClient.listImportedHighlights === 'function') {
    const rows = await storageClient.listImportedHighlights(record.id);
    if (Array.isArray(rows)) refreshed = rows;
  }
  return {
    placed: refreshed.filter((h) => h.alignment?.status === 'placed').length,
    needsReview: refreshed.filter((h) => h.alignment?.status === 'needs_review').length,
    quoteOnly: refreshed.filter((h) => h.alignment?.status !== 'placed' && h.alignment?.status !== 'needs_review').length,
    newlyPlaced: prepared.summary.newlyPlaced,
    projections: prepared.summary.projections,
    highlightsUpdated: prepared.summary.highlightsUpdated,
    alignmentBatchId,
    highlights: refreshed,
  };
}