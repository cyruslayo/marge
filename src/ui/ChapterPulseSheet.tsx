import { useEffect, useMemo, useState } from 'react';
import type { CanonicalDocument } from '../core/types';
import type { ChapterHotspot } from '../workers/rpcTypes';
import { getGroupProgress, type ProgressSnapshot, type SocketStatus } from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import {
  buildProgressRows,
  buildPulsePassages,
  buildPulseReport,
  reportFilename,
} from './chapterPulse';
import { downloadMarkdown } from './downloadFile';

interface ChapterPulseSheetProps {
  open: boolean;
  onClose: () => void;
  doc: CanonicalDocument | null;
  groupId: string;
  connectionStatus: SocketStatus;
  isSyncedGroup: boolean;
  chapterTitle: string;
  chapterStartBlock: number;
  chapterEndBlock: number;
  onZoomForContext: (blockIndex: number, exact?: string) => void;
  onOpenGroupSheet: () => void;
}

type TabId = 'club' | 'editorial';

const HOTSPOT_LIMIT = 6;

// Theme-aware surfaces, the same variables TocSheet and TypographySheet use, so cards read in Night too.
const CARD_STYLE = {
  backgroundColor: 'var(--reader-surface)',
  borderColor: 'var(--reader-border)',
  color: 'var(--reader-text)',
} as const;
const MUTED_STYLE = { color: 'var(--reader-muted)' } as const;

/** Chapter Pulse: the passages the circle annotated most, and how far each reader has got. */
export function ChapterPulseSheet({
  open,
  onClose,
  doc,
  groupId,
  connectionStatus,
  isSyncedGroup,
  chapterTitle,
  chapterStartBlock,
  chapterEndBlock,
  onZoomForContext,
  onOpenGroupSheet,
}: ChapterPulseSheetProps) {
  const [tab, setTab] = useState<TabId>('club');
  const [hotspots, setHotspots] = useState<ChapterHotspot[]>([]);
  const [hotspotsLoaded, setHotspotsLoaded] = useState(false);
  const [hotspotError, setHotspotError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<ProgressSnapshot[]>([]);
  const [progressError, setProgressError] = useState<string | null>(null);
  const [anonymize, setAnonymize] = useState(false);

  const docHash = doc?.cts_hash;

  // Hotspots come from the local database only, so they load instantly and work offline.
  useEffect(() => {
    if (!open || !isSyncedGroup || !docHash) return;
    let active = true;
    setHotspots([]);
    setHotspotsLoaded(false);
    setHotspotError(null);
    storageClient
      .getChapterHotspots({
        local_doc_hash: docHash,
        group_id: groupId,
        start_block: chapterStartBlock,
        end_block: chapterEndBlock,
        limit: HOTSPOT_LIMIT,
      })
      .then((rows) => {
        if (active) setHotspots(rows);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setHotspots([]);
        setHotspotError(err instanceof Error ? err.message : 'Could not read this chapter’s notes');
      })
      .finally(() => {
        if (active) setHotspotsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [open, isSyncedGroup, docHash, groupId, chapterStartBlock, chapterEndBlock]);

  // Progress is the only part that needs the server.
  useEffect(() => {
    if (!open || !isSyncedGroup || tab !== 'editorial') return;
    let active = true;
    setSnapshots([]);
    setProgressError(null);
    getGroupProgress(groupId)
      .then((rows) => {
        if (active) setSnapshots(rows);
      })
      .catch((err: unknown) => {
        if (active) {
          setProgressError(err instanceof Error ? err.message : 'Reader progress is unavailable');
        }
      });
    return () => {
      active = false;
    };
  }, [open, isSyncedGroup, tab, groupId]);

  const passages = useMemo(() => buildPulsePassages(doc, hotspots), [doc, hotspots]);
  const progressRows = useMemo(
    () => buildProgressRows(snapshots, anonymize),
    [snapshots, anonymize]
  );

  function handleDownloadReport() {
    const report = buildPulseReport({
      bookTitle: doc?.title ?? 'Untitled book',
      chapterTitle,
      passages,
      progress: progressRows,
      generatedAt: new Date(),
    });
    downloadMarkdown(reportFilename(chapterTitle), report);
  }

  const passageList = !hotspotsLoaded ? null : passages.length === 0 ? (
    <p className="rounded-2xl border p-4 text-center text-xs" style={{ ...CARD_STYLE, ...MUTED_STYLE }}>
      No highlighted passages in this chapter yet.
    </p>
  ) : (
    <ol className="space-y-3" aria-label="Most-annotated passages">
      {passages.map((p) => (
        <li
          key={p.blockIndex}
          className="space-y-2.5 rounded-2xl border p-3.5"
          style={CARD_STYLE}
        >
          <p className="font-serif text-sm leading-relaxed">“{p.excerpt}”</p>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs" style={MUTED_STYLE}>
              {p.readers} {p.readers === 1 ? 'reader' : 'readers'} · {p.notes}{' '}
              {p.notes === 1 ? 'note' : 'notes'}
            </span>
            <button
              type="button"
              onClick={() => {
                onZoomForContext(p.blockIndex, p.text);
                onClose();
              }}
              className="min-h-[38px] rounded-xl bg-amber-700 px-3 text-xs font-medium text-white active:scale-95 cursor-pointer"
            >
              Zoom for Context
            </button>
          </div>
        </li>
      ))}
    </ol>
  );

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Chapter Pulse"
      subtitle={
        isSyncedGroup
          ? `${chapterTitle} · ${connectionStatus}`
          : 'Connect a reading circle to see where it gathers'
      }
    >
      <div className="space-y-4 pb-3">
        {!isSyncedGroup ? (
          <div className="space-y-3 rounded-2xl border p-4" style={CARD_STYLE}>
            <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
              Start or join a reading circle to see the passages your circle annotated most, take
              everyone there with <strong>Zoom for Context</strong>, and follow each reader’s
              progress through the book.
            </p>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenGroupSheet();
              }}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Start or Share Reading Circle
            </button>
          </div>
        ) : (
          <>
            <div
              className="grid grid-cols-2 gap-1.5 rounded-xl p-1"
              style={{ backgroundColor: 'var(--reader-border)' }}
            >
              {(['club', 'editorial'] as const).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  aria-pressed={tab === id}
                  className={`min-h-[40px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                    tab === id ? 'shadow-xs' : ''
                  }`}
                  style={{
                    backgroundColor: tab === id ? 'var(--reader-surface)' : 'transparent',
                    color: 'var(--reader-text)',
                  }}
                >
                  {id === 'club' ? 'Club' : 'Editorial'}
                </button>
              ))}
            </div>

            {hotspotError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {hotspotError}
              </div>
            )}

            {tab === 'club' ? (
              passageList
            ) : (
              <div className="space-y-3">
                <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                      Whole-Book Progress ({progressRows.length})
                    </h3>
                    <label
                      className="flex min-h-[32px] items-center gap-1.5 text-xs cursor-pointer"
                      style={MUTED_STYLE}
                    >
                      <input
                        type="checkbox"
                        checked={anonymize}
                        onChange={(e) => setAnonymize(e.target.checked)}
                        className="h-3.5 w-3.5 accent-amber-700"
                      />
                      Anonymize names
                    </label>
                  </div>
                  {progressError ? (
                    <p className="text-xs text-rose-800">{progressError}</p>
                  ) : progressRows.length === 0 ? (
                    <p className="text-xs" style={MUTED_STYLE}>No reader progress yet.</p>
                  ) : (
                    progressRows.map((row, i) => (
                      <div key={i} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="font-medium">{row.label}</span>
                          <span className="font-mono" style={MUTED_STYLE}>{row.percent}%</span>
                        </div>
                        <div
                          role="progressbar"
                          aria-label={`${row.label}: whole-book progress`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={row.percent}
                          className="h-1.5 w-full overflow-hidden rounded-full"
                          style={{ backgroundColor: 'var(--reader-border)' }}
                        >
                          <div
                            style={{ width: `${row.percent}%` }}
                            className="h-full rounded-full bg-amber-700"
                          />
                        </div>
                      </div>
                    ))
                  )}
                </section>

                <h3 className="px-1 text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                  Most-annotated passages
                </h3>
                {passageList}

                <button
                  type="button"
                  onClick={handleDownloadReport}
                  disabled={!hotspotsLoaded}
                  className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-xs font-semibold text-white active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                >
                  Download Report (.md)
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </BottomSheet>
  );
}
