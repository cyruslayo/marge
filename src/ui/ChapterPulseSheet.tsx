import { useEffect, useMemo, useRef, useState } from 'react';
import { migrateAnnotationsToDraft, type RevisionMigrationSummary } from '../core/revisionMigrator';
import { signPayload } from '../core/signing';
import { computeBetaImpact, diffWords } from '../core/wordDiff';
import type { CanonicalDocument } from '../core/types';
import type { ChapterHotspot } from '../workers/rpcTypes';
import {
  createGroupCheckpoint,
  createGroupRevision,
  getGroupProgress,
  getGroupTelemetry,
  type GroupCheckpoint,
  type GroupEntitlements,
  type GroupMode,
  listGroupCheckpoints,
  type ProgressSnapshot,
  type SocketStatus,
  type TelemetryAggBlock,
  uploadBlob,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import {
  buildProgressRows,
  buildPulsePassages,
  buildPulseReport,
  reportFilename,
} from './chapterPulse';
import { downloadMarkdown } from './downloadFile';
import { isTelemetryOptedOut, setTelemetryOptOut } from './useReadingTelemetry';

interface ChapterPulseSheetProps {
  open: boolean;
  onClose: () => void;
  doc: CanonicalDocument | null;
  groupId: string;
  groupMode?: GroupMode;
  chapterIndex?: number;
  connectionStatus: SocketStatus;
  isSyncedGroup: boolean;
  chapterTitle: string;
  chapterStartBlock: number;
  chapterEndBlock: number;
  onZoomForContext: (blockIndex: number, exact?: string) => void;
  onOpenGroupSheet: () => void;
  entitlements?: GroupEntitlements | null;
  isGuest?: boolean;
  onRequireAuth?: (reason?: string) => void;
  onRequireUpgrade?: (
    reason?: string,
    groupId?: string | null,
    tier?: 'book_club_pro' | 'author_pass'
  ) => void;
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
  groupMode,
  chapterIndex = 0,
  connectionStatus,
  isSyncedGroup,
  chapterTitle,
  chapterStartBlock,
  chapterEndBlock,
  onZoomForContext,
  onOpenGroupSheet,
  entitlements = null,
  isGuest = false,
  onRequireAuth,
  onRequireUpgrade,
}: ChapterPulseSheetProps) {
  const [tab, setTab] = useState<TabId>('club');
  const [hotspots, setHotspots] = useState<ChapterHotspot[]>([]);
  const [hotspotsLoaded, setHotspotsLoaded] = useState(false);
  const [hotspotError, setHotspotError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<ProgressSnapshot[]>([]);
  const [progressError, setProgressError] = useState<string | null>(null);
  const [anonymize, setAnonymize] = useState(false);
  const [telemetryBlocks, setTelemetryBlocks] = useState<TelemetryAggBlock[]>([]);
  const [telemetryOptOut, setTelemetryOptOutState] = useState(() => isTelemetryOptedOut());
  const [checkpoints, setCheckpoints] = useState<GroupCheckpoint[]>([]);
  const [cpPrompt, setCpPrompt] = useState('');
  const [migrationSummary, setMigrationSummary] = useState<RevisionMigrationSummary | null>(null);
  const [draft2Doc, setDraft2Doc] = useState<CanonicalDocument | null>(null);
  const draftInputRef = useRef<HTMLInputElement | null>(null);

  const docHash = doc?.cts_hash;
  const editorialLocked = Boolean(entitlements && !entitlements.editorialAllowed);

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

    if (groupMode === 'author_beta') {
      void getGroupTelemetry(groupId)
        .then((rows) => {
          if (active) setTelemetryBlocks(rows.slice(0, 5));
        })
        .catch(() => {});
      void listGroupCheckpoints(groupId)
        .then((rows) => {
          if (active) setCheckpoints(rows);
        })
        .catch(() => {});
    }

    return () => {
      active = false;
    };
  }, [open, isSyncedGroup, tab, groupId, groupMode]);

  async function signHostBody(payload: unknown): Promise<string | null> {
    if (typeof storageClient.getDeviceIdentity !== 'function') return null;
    try {
      const identity = await storageClient.getDeviceIdentity();
      if (!identity) return null;
      return await signPayload(identity.private_jwk, payload);
    } catch {
      return null;
    }
  }

  async function handleCreateCheckpoint(e: React.FormEvent) {
    e.preventDefault();
    const prompt = cpPrompt.trim();
    if (!prompt) return;
    const payload = { chapter_index: chapterIndex, prompt_text: prompt };
    const sig = await signHostBody(payload);
    const created = await createGroupCheckpoint(groupId, payload, sig);
    setCheckpoints((prev) => [...prev, created]);
    setCpPrompt('');
  }

  async function handleDraftUpload(file: File) {
    if (!doc) return;
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    const ingested = await mediaClient.ingestEpub(rawBytes.slice());
    const newDoc = await mediaClient.readCanonicalDocument(ingested.opfs_cts_path);
    const epubKey = `rev_${groupId}_${Date.now()}.epub`;
    await uploadBlob(epubKey, rawBytes, 'application/epub+zip');
    const revPayload = {
      cts_hash: ingested.cts_hash,
      shingle_signature: ingested.shingle_signature,
      author_epub_key: epubKey,
      label: file.name,
    };
    const sig = await signHostBody(revPayload);
    await createGroupRevision(groupId, revPayload, sig);
    const prior = await storageClient.getVisibleAnnotations({
      local_doc_hash: doc.cts_hash,
      group_id: groupId,
      current_user_id: 'author',
      start_block: 0,
      end_block: doc.total_blocks,
      debrief_mode: true,
    });
    setDraft2Doc(newDoc);
    setMigrationSummary(migrateAnnotationsToDraft(prior, newDoc));
  }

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
                if (isGuest && onRequireAuth) {
                  onRequireAuth('Sign in free to start or join a Reading Circle.');
                  return;
                }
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
            ) : editorialLocked ? (
              <div className="space-y-3 rounded-2xl border p-4" style={CARD_STYLE}>
                <h3 className="marge-serif text-base font-semibold">
                  {entitlements?.isExpired
                    ? 'The Author Pass for this Circle has ended'
                    : 'Editorial Beta Studio is part of Author Pass'}
                </h3>
                <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                  {entitlements?.isExpired
                    ? 'Existing members can still read and discuss this Circle. Renew the Author Pass to open the Editorial tab again.'
                    : 'Author Pass unlocks Author-hosted EPUB for up to 50 beta readers, reader progress, checkpoints, draft migration, and Author Commentary publishing.'}
                </p>
                <button
                  type="button"
                  onClick={() =>
                    onRequireUpgrade?.(
                      entitlements?.isExpired
                        ? 'Renew Author Pass to reopen the Editorial Beta Studio.'
                        : 'Author Pass unlocks the Editorial Beta Studio for this Circle.',
                      groupId,
                      'author_pass'
                    )
                  }
                  className="min-h-[44px] w-full rounded-xl bg-amber-700 px-4 text-sm font-medium text-white hover:bg-amber-800 cursor-pointer"
                >
                  {entitlements?.isExpired ? 'Renew Author Pass' : 'See Author Pass'}
                </button>
              </div>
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

                {groupMode === 'author_beta' && (
                  <>
                    <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                          Reading friction heatmap
                        </h3>
                        <label className="flex items-center gap-1.5 text-[11px] cursor-pointer" style={MUTED_STYLE}>
                          <input
                            type="checkbox"
                            checked={!telemetryOptOut}
                            onChange={(e) => {
                              const nextOptOut = !e.target.checked;
                              setTelemetryOptOut(nextOptOut);
                              setTelemetryOptOutState(nextOptOut);
                            }}
                            className="h-3.5 w-3.5 accent-amber-700"
                          />
                          Share reading time
                        </label>
                      </div>
                      {telemetryBlocks.length === 0 ? (
                        <p className="text-xs" style={MUTED_STYLE}>No dwell-time or re-read data yet.</p>
                      ) : (
                        <div className="space-y-1.5">
                          {telemetryBlocks.map((tb) => {
                            const blk = doc?.blocks.find((b) => b.block_index === tb.block_index);
                            const words = blk ? Math.max(1, blk.text.trim().split(/\s+/).length) : 20;
                            const secPer100w = ((tb.total_dwell_ms / 1000) / words) * 100;
                            return (
                              <div key={tb.block_index} className="flex items-center justify-between gap-2 text-xs">
                                <button
                                  type="button"
                                  onClick={() => onZoomForContext(tb.block_index)}
                                  className="truncate text-left font-medium hover:underline cursor-pointer"
                                >
                                  Block {tb.block_index + 1}
                                </button>
                                <span className="font-mono text-[11px]" style={MUTED_STYLE}>
                                  {secPer100w.toFixed(1)}s/100w · {tb.total_rereads} re-reads
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>

                    <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                      <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                        Author checkpoints
                      </h3>
                      <form onSubmit={(e) => void handleCreateCheckpoint(e)} className="flex gap-1.5">
                        <input
                          type="text"
                          value={cpPrompt}
                          onChange={(e) => setCpPrompt(e.target.value)}
                          placeholder="Ask beta readers at end of chapter…"
                          className="min-h-[38px] flex-1 rounded-xl border px-3 text-xs"
                          style={{ borderColor: 'var(--reader-border)' }}
                        />
                        <button
                          type="submit"
                          disabled={!cpPrompt.trim()}
                          className="min-h-[38px] rounded-xl bg-stone-900 px-3 text-xs font-medium text-white disabled:opacity-40 cursor-pointer"
                        >
                          Add
                        </button>
                      </form>
                      {checkpoints.map((cp) => (
                        <div key={cp.id} className="rounded-xl border p-2.5 text-xs space-y-1" style={{ borderColor: 'var(--reader-border)' }}>
                          <p className="font-medium">Ch. {cp.chapter_index + 1}: {cp.prompt_text}</p>
                          <p className="text-[11px]" style={MUTED_STYLE}>
                            {cp.total_responses} response(s)
                            {Object.entries(cp.tallies).map(([k, v]) => ` · ${k}: ${v}`).join('')}
                          </p>
                        </div>
                      ))}
                    </section>

                    <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                      <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                        Draft revision migration
                      </h3>
                      <input
                        ref={draftInputRef}
                        type="file"
                        accept=".epub,application/epub+zip"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void handleDraftUpload(file);
                          e.target.value = '';
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => draftInputRef.current?.click()}
                        className="min-h-[40px] w-full rounded-xl border px-3 text-xs font-medium cursor-pointer"
                        style={{ borderColor: 'var(--reader-border)' }}
                      >
                        Upload Draft 2 EPUB & migrate notes
                      </button>
                      {migrationSummary && (
                        <div className="space-y-2">
                          <p className="text-xs" style={MUTED_STYLE}>
                            Migrated {migrationSummary.total} note(s): {migrationSummary.unchanged} unchanged,{' '}
                            {migrationSummary.edited} edited, {migrationSummary.resolved_or_removed} addressed/removed.
                          </p>
                          {(() => {
                            const impact = computeBetaImpact(migrationSummary);
                            return impact.revisedCount > 0 ? (
                              <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
                                Reader impact: {impact.revisedCount} annotated passage(s) were revised in Draft 2.
                              </p>
                            ) : null;
                          })()}
                          {draft2Doc &&
                            migrationSummary.items
                              .filter((item) => item.classification === 'edited')
                              .slice(0, 3)
                              .map((item) => {
                                const oldBlk = doc?.blocks.find(
                                  (b) => b.block_index === item.annotation.anchor.block_index
                                );
                                const newBlk = draft2Doc.blocks.find(
                                  (b) => b.block_index === item.resolved.block_index
                                );
                                if (!oldBlk || !newBlk) return null;
                                const tokens = diffWords(oldBlk.text, newBlk.text);
                                return (
                                  <div
                                    key={item.annotation.id}
                                    className="rounded-xl border p-2.5 text-xs leading-relaxed"
                                    style={{ borderColor: 'var(--reader-border)' }}
                                  >
                                    {tokens.map((tok, i) =>
                                      tok.kind === 'delete' ? (
                                        <del key={i} className="bg-rose-100 text-rose-800 px-0.5 mr-1">
                                          {tok.text}
                                        </del>
                                      ) : tok.kind === 'insert' ? (
                                        <ins key={i} className="bg-emerald-100 text-emerald-800 px-0.5 mr-1 no-underline">
                                          {tok.text}
                                        </ins>
                                      ) : (
                                        <span key={i} className="mr-1">
                                          {tok.text}
                                        </span>
                                      )
                                    )}
                                  </div>
                                );
                              })}
                        </div>
                      )}
                    </section>
                  </>
                )}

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
