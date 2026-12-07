import { useCallback, useEffect, useState } from 'react';
import type { CanonicalDocument } from '../core/types';
import type { ChapterHotspot } from '../workers/rpcTypes';
import {
  getGroupProgress,
  type GroupMeta,
  initializePaystack,
  type PlanTier,
  type ProgressSnapshot,
  type SocketStatus,
  type SynthesisResponse,
  synthesizeGroup,
} from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';

interface FacilitatorSheetProps {
  open: boolean;
  onClose: () => void;
  doc: CanonicalDocument | null;
  groupId: string;
  groupMeta: GroupMeta | null;
  connectionStatus: SocketStatus;
  isSyncedGroup: boolean;
  chapterTitle: string;
  chapterStartBlock: number;
  chapterEndBlock: number;
  onZoomForContext: (blockIndex: number, exact?: string) => void;
  onOpenGroupSheet: () => void;
  onPlanUpgraded: () => void;
}

type TabId = 'club' | 'editorial';

export function FacilitatorSheet({
  open,
  onClose,
  doc,
  groupId,
  groupMeta,
  connectionStatus,
  isSyncedGroup,
  chapterTitle,
  chapterStartBlock,
  chapterEndBlock,
  onZoomForContext,
  onOpenGroupSheet,
  onPlanUpgraded,
}: FacilitatorSheetProps) {
  const [tab, setTab] = useState<TabId>('club');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clubSynthesis, setClubSynthesis] = useState<SynthesisResponse | null>(null);
  const [editorialSynthesis, setEditorialSynthesis] = useState<SynthesisResponse | null>(null);
  const [snapshots, setSnapshots] = useState<ProgressSnapshot[]>([]);
  const [hotspots, setHotspots] = useState<ChapterHotspot[]>([]);
  const [nudgedIdx, setNudgedIdx] = useState<Record<number, boolean>>({});

  // Paystack state
  const [email, setEmail] = useState('');
  const [payingTier, setPayingTier] = useState<Exclude<PlanTier, 'free'> | null>(null);
  const [payNotice, setPayNotice] = useState<string | null>(null);

  const loadTabData = useCallback(
    async (targetTab: TabId) => {
      if (!doc || !isSyncedGroup) return;
      setLoading(true);
      setError(null);
      try {
        const spotRows = await storageClient.getChapterHotspots({
          local_doc_hash: doc.cts_hash,
          group_id: groupId,
          start_block: chapterStartBlock,
          end_block: chapterEndBlock,
          limit: 6,
        });
        setHotspots(spotRows);

        const hotspotPayloads = spotRows.map((s) => ({
          ...s,
          sample_text: doc.blocks.find((b) => b.block_index === s.local_block_index)?.text,
        }));

        if (targetTab === 'club') {
          const res = await synthesizeGroup(groupId, {
            mode: 'book_club',
            chapterTitle,
            hotspots: hotspotPayloads,
          });
          setClubSynthesis(res);
        } else {
          const [prog, res] = await Promise.all([
            getGroupProgress(groupId),
            synthesizeGroup(groupId, {
              mode: 'author_editorial',
              chapterTitle,
              hotspots: hotspotPayloads,
            }),
          ]);
          setSnapshots(prog);
          setEditorialSynthesis(res);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load facilitator insights');
      } finally {
        setLoading(false);
      }
    },
    [doc, isSyncedGroup, groupId, chapterTitle, chapterStartBlock, chapterEndBlock]
  );

  useEffect(() => {
    if (open && isSyncedGroup) {
      void loadTabData(tab);
    }
  }, [open, isSyncedGroup, tab, loadTabData]);

  async function handlePaystackCheckout(tier: Exclude<PlanTier, 'free'>) {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setError('Enter a valid email address for your Paystack receipt.');
      return;
    }
    setPayingTier(tier);
    setError(null);
    setPayNotice(null);
    try {
      const res = await initializePaystack({
        tier,
        groupId,
        email: trimmedEmail,
        callbackUrl: window.location.origin,
      });
      if (res.authorization_url) {
        window.location.href = res.authorization_url;
        return;
      }
      if (res.devUpgraded) {
        setPayNotice(
          `Upgraded to ${tier === 'book_club_pro' ? 'Book Club Pro' : 'Author Beta Pass'} (Local Dev Mode).`
        );
        onPlanUpgraded();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Paystack checkout failed');
    } finally {
      setPayingTier(null);
    }
  }

  function handleDownloadReport() {
    if (!editorialSynthesis) return;
    const lines: string[] = [
      `# Editorial Report — ${doc?.title ?? 'Manuscript'}`,
      `Chapter: ${chapterTitle}`,
      `Generated: ${new Date().toISOString()}`,
      '',
      '## Summary',
      editorialSynthesis.editorial_summary ?? 'No summary available.',
      '',
      '## Reader Drop-Off Snapshots',
      ...snapshots.map(
        (s) => `- ${s.reader_label}: Block ${s.high_water_block + 1}/${s.total_blocks} (${s.percent}%)`
      ),
      '',
      '## Editorial Insights',
      ...(editorialSynthesis.insights ?? []).flatMap((ins) => [
        `### ${ins.title} (${ins.category})`,
        ins.detail,
        `> Anchor (Block ${ins.cts_anchor.block_index + 1}): "${ins.cts_anchor.exact}"`,
        '',
      ]),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `editorial-report-${chapterTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="AI Club Facilitator"
      subtitle={
        isSyncedGroup
          ? `${chapterTitle} · ${connectionStatus}`
          : 'Connect a reading circle to unlock live debriefs'
      }
    >
      <div className="space-y-4 pb-3">
        {!isSyncedGroup ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900">
            <p className="text-xs leading-relaxed text-stone-600">
              Start or join a reading circle to synthesize discussion prompts, broadcast{' '}
              <strong>Zoom for Context</strong> to your group, and view beta reader drop-off
              analytics.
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
            <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-stone-200/60 p-1">
              <button
                type="button"
                onClick={() => setTab('club')}
                aria-pressed={tab === 'club'}
                className={`min-h-[40px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  tab === 'club' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600'
                }`}
              >
                Book Club
              </button>
              <button
                type="button"
                onClick={() => setTab('editorial')}
                aria-pressed={tab === 'editorial'}
                className={`min-h-[40px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  tab === 'editorial' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600'
                }`}
              >
                Author Editorial
              </button>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {error}
              </div>
            )}

            {payNotice && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                {payNotice}
              </div>
            )}

            {loading ? (
              <p className="py-6 text-center text-xs opacity-70">
                Synthesizing margin notes &amp; hotspots...
              </p>
            ) : tab === 'club' && clubSynthesis ? (
              <div className="space-y-3">
                {clubSynthesis.prompts.map((prompt, idx) => (
                  <div
                    key={idx}
                    className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/85 p-3.5 text-stone-900"
                  >
                    <h3 className="text-xs font-semibold text-stone-900">{prompt.topic_title}</h3>
                    <p className="text-xs leading-relaxed text-stone-700">
                      {prompt.discussion_question}
                    </p>
                    {nudgedIdx[idx] && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                        <strong>Nudge:</strong> {prompt.hands_on_nudge}
                      </div>
                    )}
                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          setNudgedIdx((prev) => ({ ...prev, [idx]: !prev[idx] }))
                        }
                        className="min-h-[38px] rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-700 active:scale-95 cursor-pointer"
                      >
                        {nudgedIdx[idx] ? 'Hide Nudge' : 'Nudge'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onZoomForContext(prompt.cts_anchor.block_index, prompt.cts_anchor.exact);
                          onClose();
                        }}
                        className="min-h-[38px] flex-1 rounded-xl bg-amber-700 px-3 text-xs font-medium text-white active:scale-95 cursor-pointer"
                      >
                        Zoom for Context
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : tab === 'editorial' ? (
              <div className="space-y-3">
                <div className="space-y-2 rounded-2xl border border-stone-200 bg-white/85 p-3.5 text-stone-900">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-500">
                    Reader Drop-Off ({snapshots.length})
                  </h3>
                  {snapshots.length === 0 ? (
                    <p className="text-xs text-stone-500">No reader progress snapshots yet.</p>
                  ) : (
                    snapshots.map((snap, i) => (
                      <div key={i} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="font-medium">{snap.reader_label}</span>
                          <span className="font-mono text-stone-500">{snap.percent}%</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                          <div
                            style={{ width: `${snap.percent}%` }}
                            className="h-full rounded-full bg-amber-700"
                          />
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {hotspots.length > 0 && (
                  <div className="space-y-1.5 rounded-2xl border border-stone-200 bg-white/85 p-3.5 text-stone-900">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-500">
                      Top Chapter Hotspots
                    </h3>
                    {hotspots.slice(0, 4).map((h) => (
                      <button
                        key={h.local_block_index}
                        type="button"
                        onClick={() => {
                          onZoomForContext(h.local_block_index);
                          onClose();
                        }}
                        className="flex w-full items-center justify-between rounded-xl bg-stone-50 px-3 py-2 text-xs hover:bg-stone-100 cursor-pointer"
                      >
                        <span>Block {h.local_block_index + 1}</span>
                        <span className="text-stone-500">
                          {h.distinct_authors} reader(s) · {h.annotation_count} note(s)
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {editorialSynthesis && (
                  <button
                    type="button"
                    onClick={handleDownloadReport}
                    className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-xs font-semibold text-white active:scale-[0.98] cursor-pointer"
                  >
                    Download Editorial Report (.md)
                  </button>
                )}
              </div>
            ) : null}

            {/* Paystack Upgrade CTA (NGN) */}
            <div className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/85 p-3.5 text-stone-900">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold">Upgrade Circle (Paystack NGN)</span>
                <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-stone-700">
                  Plan: {groupMeta?.plan_tier ?? 'free'}
                </span>
              </div>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com (for Paystack receipt)"
                className="min-h-[40px] w-full rounded-xl border border-stone-200 bg-stone-50 px-3 text-xs text-stone-900"
              />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={payingTier !== null}
                  onClick={() => void handlePaystackCheckout('book_club_pro')}
                  className="min-h-[42px] rounded-xl border border-amber-700 bg-amber-50 px-2.5 text-[11px] font-semibold text-amber-950 active:scale-95 disabled:opacity-50 cursor-pointer"
                >
                  {payingTier === 'book_club_pro' ? 'Starting...' : 'Book Club Pro (₦2,500/mo)'}
                </button>
                <button
                  type="button"
                  disabled={payingTier !== null}
                  onClick={() => void handlePaystackCheckout('author_pass')}
                  className="min-h-[42px] rounded-xl bg-stone-900 px-2.5 text-[11px] font-semibold text-white active:scale-95 disabled:opacity-50 cursor-pointer"
                >
                  {payingTier === 'author_pass' ? 'Starting...' : 'Author Pass (₦15,000)'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </BottomSheet>
  );
}
