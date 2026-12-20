import { useEffect, useMemo, useRef, useState } from 'react';
import { computeMilestoneStatus } from '../core/pacing';
import { migrateAnnotationsToDraft, type RevisionMigrationSummary } from '../core/revisionMigrator';
import { signPayload } from '../core/signing';
import { computeBetaImpact, diffWords } from '../core/wordDiff';
import type { CanonicalDocument } from '../core/types';
import type { ChapterHotspot } from '../workers/rpcTypes';
import {
  createGroupCheckpoint,
  createGroupMilestone,
  createGroupRevision,
  deleteGroupMilestone,
  getGroupProgress,
  getGroupTelemetry,
  type GroupCheckpoint,
  type GroupEntitlements,
  type GroupMessage,
  type GroupMilestone,
  type GroupMode,
  listGroupCheckpoints,
  listGroupMilestones,
  listGroupRevisions,
  saveRevisionMigration,
  getBetaDossier,
  listBetaForms,
  createBetaForm,
  listBetaFormResponses,
  listAnnotationTriage,
  patchAnnotationTriage,
  deleteMyTelemetry,
  saveRevisionBlocks,
  listCheckpointResponses,
  nudgeMember,
  setCircleSettings,
  listRetestItems,
  submitRetestVerdict,
  BETA_CHAPTER_FORM_QUESTIONS,
  BETA_FINAL_FORM_QUESTIONS,
  type BetaDossier,
  type BetaForm,
  type TriageItem,
  type GroupRevision,
  type ProgressSnapshot,
  type Roster,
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
import { ChapterLoungeSheet } from './ChapterLoungeSheet';
import { CircleRhythmSheet } from './CircleRhythmSheet';
import { FEATURES } from '../config/features';
import { BetaFormCard, isBetaFormDone } from './BetaFormCard';
import { downloadMarkdown } from './downloadFile';
import { isTelemetryConsented, setTelemetryConsent } from './useReadingTelemetry';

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
  /** True only for the Circle host, who can set goals and chapter polls. */
  isHost?: boolean;
  /** The signed-in/ local reader, used to mark Lounge messages as deletable. */
  viewerUserId?: string;
  /** Display names and colours for the Circle, for Lounge avatars and mention pills. */
  roster?: Roster;
  /** The latest LOUNGE_MESSAGE frame from useGroupSync. */
  lastLoungeMessage?: GroupMessage | null;
  onRequireAuth?: (reason?: string) => void;
  onRequireUpgrade?: (
    reason?: string,
    groupId?: string | null,
    tier?: 'book_club_pro' | 'author_pass'
  ) => void;
}

type TabId = 'club' | 'lounge' | 'editorial';

const HOTSPOT_LIMIT = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Sensible first poll for a chapter nobody has discussed yet. */
const DEFAULT_POLL_OPTIONS = ['Loved it', 'Shocked', 'Need to discuss'];

function defaultGoalDate(): string {
  const date = new Date(Date.now() + 7 * DAY_MS);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** A `<input type="date">` value is a local calendar day; the goal is due at its end. */
function dueAtFromDateInput(value: string): number | null {
  if (!value) return null;
  const ms = new Date(`${value}T23:59:59`).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function formatDueDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

const STATE_TONE: Record<string, string> = {
  completed: 'text-emerald-700',
  on_pace: 'text-amber-800',
  behind: 'text-rose-700',
  overdue: 'text-rose-800',
};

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
  isHost = false,
  viewerUserId,
  roster = {},
  lastLoungeMessage = null,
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
  const [dossier, setDossier] = useState<BetaDossier | null>(null);
  const [betaForms, setBetaForms] = useState<BetaForm[]>([]);
  const [triageItems, setTriageItems] = useState<TriageItem[]>([]);
  const [openFormResponses, setOpenFormResponses] = useState<Record<string, string>>({});
  const [retestItems, setRetestItems] = useState<TriageItem[]>([]);
  const [editorialError, setEditorialError] = useState<string | null>(null);
  const [openYourBetaFormId, setOpenYourBetaFormId] = useState<string | null>(null);
  const [checkpointResponses, setCheckpointResponses] = useState<
    Record<string, Array<{ user_id: string; choice: string; note_text: string | null }>>
  >({});
  const [telemetryOptOut, setTelemetryOptOutState] = useState(() => !isTelemetryConsented());
  const [checkpoints, setCheckpoints] = useState<GroupCheckpoint[]>([]);
  const [cpPrompt, setCpPrompt] = useState('');
  const [cpOptions, setCpOptions] = useState('');
  const [milestones, setMilestones] = useState<GroupMilestone[]>([]);
  const [milestoneError, setMilestoneError] = useState<string | null>(null);
  const [goalTitle, setGoalTitle] = useState('');
  const [goalChapter, setGoalChapter] = useState(chapterIndex);
  const [goalDue, setGoalDue] = useState(defaultGoalDate);
  const [goalSaving, setGoalSaving] = useState(false);
  const [migrationSummary, setMigrationSummary] = useState<RevisionMigrationSummary | null>(null);
  const [revisions, setRevisions] = useState<GroupRevision[]>([]);
  const [draft2Doc, setDraft2Doc] = useState<CanonicalDocument | null>(null);
  const [rhythmOpen, setRhythmOpen] = useState(false);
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

  // Goals and chapter polls belong to every synced Circle, not just author_beta.
  useEffect(() => {
    if (!open || !isSyncedGroup) return;
    let active = true;
    setMilestoneError(null);
    void listGroupMilestones(groupId)
      .then((rows) => {
        if (active) setMilestones(rows);
      })
      .catch((err: unknown) => {
        if (active) {
          setMilestoneError(
            err instanceof Error ? err.message : 'Reading goals are unavailable'
          );
        }
      });
    void listGroupCheckpoints(groupId)
      .then((rows) => {
        if (active) setCheckpoints(rows);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, isSyncedGroup, groupId]);

  // The chapter selector follows the chapter the reader opened the sheet from.
  useEffect(() => {
    if (open) setGoalChapter(chapterIndex);
  }, [open, chapterIndex]);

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
      void listGroupRevisions(groupId)
        .then((rows) => {
          if (active) setRevisions(rows);
        })
        .catch(() => {});
      void getBetaDossier(groupId)
        .then((rows) => {
          if (active) setDossier(rows);
        })
        .catch(() => {});
      void listBetaForms(groupId)
        .then((rows) => {
          if (active) setBetaForms(rows);
        })
        .catch(() => {});
      void listAnnotationTriage(groupId)
        .then((rows) => {
          if (active) setTriageItems(rows);
        })
        .catch(() => {});
      void listRetestItems(groupId)
        .then((rows) => {
          if (active) setRetestItems(rows);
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
    const options = cpOptions
      .split(',')
      .map((option) => option.trim())
      .filter(Boolean);
    const payload = {
      chapter_index: chapterIndex,
      prompt_text: prompt,
      options: options.length > 0 ? options : DEFAULT_POLL_OPTIONS,
    };
    const sig = await signHostBody(payload);
    const created = await createGroupCheckpoint(groupId, payload, sig);
    setCheckpoints((prev) => [...prev, created]);
    setCpPrompt('');
    setCpOptions('');
  }

  async function handleCreateMilestone(e: React.FormEvent) {
    e.preventDefault();
    const title = goalTitle.trim();
    const dueAt = dueAtFromDateInput(goalDue);
    if (!title || dueAt == null || goalSaving) return;
    setGoalSaving(true);
    setMilestoneError(null);
    try {
      const created = await createGroupMilestone(groupId, {
        title,
        target_chapter_index: goalChapter,
        due_at: dueAt,
      });
      setMilestones((prev) =>
        [...prev, created].sort((a, b) => a.due_at - b.due_at || a.created_at - b.created_at)
      );
      setGoalTitle('');
    } catch (err) {
      setMilestoneError(
        err instanceof Error ? err.message : 'Could not add this reading goal'
      );
    } finally {
      setGoalSaving(false);
    }
  }

  async function handleDeleteMilestone(milestoneId: string) {
    setMilestoneError(null);
    try {
      await deleteGroupMilestone(groupId, milestoneId);
      setMilestones((prev) => prev.filter((milestone) => milestone.id !== milestoneId));
    } catch (err) {
      setMilestoneError(
        err instanceof Error ? err.message : 'Could not remove this reading goal'
      );
    }
  }

  async function handleDraftUpload(file: File) {
    if (!doc) return;
    setEditorialError(null);
    try {
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    // Format parity with Draft 1: EPUB/PDF/DOCX/Markdown/TXT all ingest here.
    const ingested = await mediaClient.ingestDocument(rawBytes.slice(), file.name);
    const newDoc = await mediaClient.readCanonicalDocument(ingested.opfs_cts_path);
    const ext = file.name.split('.').pop()?.toLowerCase() || 'epub';
    const epubKey = `rev_${groupId}_${globalThis.crypto.randomUUID()}.${ext}`;
    const mimeByExt: Record<string, string> = {
      epub: 'application/epub+zip',
      pdf: 'application/pdf',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      md: 'text/markdown',
      markdown: 'text/markdown',
      txt: 'text/plain',
    };
    await uploadBlob(epubKey, rawBytes, mimeByExt[ext] ?? 'application/octet-stream', groupId);
    // Block map lands BEFORE the live pointer flips: if this fails, readers
    // stay on the current draft instead of a half-published revision.
    const blocks = newDoc.blocks.map((b) => {
      let hash = 5381;
      for (let i = 0; i < b.text.length; i++) hash = ((hash << 5) + hash + b.text.charCodeAt(i)) >>> 0;
      return {
        block_index: b.block_index,
        chapter_index: b.chapter_index,
        word_count: b.text.trim() ? b.text.trim().split(/\s+/).length : 0,
        block_hash: hash.toString(16),
      };
    });
    const blocksPayload = { cts_hash: ingested.cts_hash, blocks };
    const blocksSig = await signHostBody(blocksPayload);
    await saveRevisionBlocks(groupId, ingested.cts_hash, blocks, blocksSig);
    const revPayload = {
      cts_hash: ingested.cts_hash,
      shingle_signature: ingested.shingle_signature,
      author_epub_key: epubKey,
      label: file.name,
    };
    const sig = await signHostBody(revPayload);
    const revision = await createGroupRevision(groupId, revPayload, sig);
    const prior = await storageClient.getVisibleAnnotations({
      local_doc_hash: doc.cts_hash,
      group_id: groupId,
      current_user_id: 'author',
      start_block: 0,
      end_block: doc.total_blocks,
      debrief_mode: true,
    });
    const summary = migrateAnnotationsToDraft(prior, newDoc);
    setDraft2Doc(newDoc);
    setMigrationSummary(summary);
    setRevisions((prev) =>
      prev.some((r) => r.id === revision.id) ? prev : [...prev, revision]
    );
    // Persist classification server-side (sidecars only; never auto-addressed).
    try {
      const migPayload = {
        summary: {
          total: summary.total,
          unchanged: summary.unchanged,
          edited: summary.edited,
          orphaned: summary.resolved_or_removed,
          resolved_or_removed: summary.resolved_or_removed,
        },
        items: summary.items.map((item) => ({
          annotation_id: item.annotation.id,
          status:
            (item.classification === 'resolved_or_removed'
              ? 'orphaned'
              : item.classification) as 'unchanged' | 'edited' | 'orphaned',
          resolved_block_index: item.resolved.block_index,
          resolved_start_offset: item.resolved.start_offset,
          resolved_end_offset: item.resolved.end_offset,
        })),
      };
      const migSig = await signHostBody(migPayload);
      await saveRevisionMigration(groupId, revision.id, migPayload, migSig);
    } catch (err) {
      setEditorialError(
        `Draft ${revision.revision_number} is live, but saving its migration record failed (${err instanceof Error ? err.message : 'unknown error'}). The summary below is from this device only.`
      );
    }
    } catch (err) {
      setEditorialError(err instanceof Error ? err.message : 'Draft upload failed');
    }
  }

  async function handleCreateBetaForm(kind: 'chapter' | 'final') {
    setEditorialError(null);
    const questions = kind === 'chapter' ? BETA_CHAPTER_FORM_QUESTIONS : BETA_FINAL_FORM_QUESTIONS;
    const payload = {
      kind,
      chapter_index: kind === 'chapter' ? chapterIndex : null,
      title: kind === 'chapter' ? `Chapter ${chapterIndex + 1} feedback` : 'Final feedback',
      questions,
    };
    try {
      const sig = await signHostBody(payload);
      const created = await createBetaForm(groupId, payload, sig);
      setBetaForms((prev) => [...prev, created]);
    } catch (err) {
      setEditorialError(err instanceof Error ? err.message : 'Could not create the form');
    }
  }

  async function handleFormResponses(form: BetaForm) {
    if (openFormResponses[form.id]) {
      setOpenFormResponses((prev) => ({ ...prev, [form.id]: '' }));
      return;
    }
    const rows = await listBetaFormResponses(groupId, form.id).catch(() => []);
    const text = rows
      .map((r) => {
        const parts = Object.entries(r.answers)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v ?? '')}`)
          .filter((line) => !line.endsWith(': '));
        return parts.length > 0 ? parts.join(' · ') : '(empty)';
      })
      .join('\n');
    setOpenFormResponses((prev) => ({ ...prev, [form.id]: text || 'No responses yet.' }));
  }

  async function handleTriage(item: TriageItem, status: string) {
    let note: string | null = null;
    if (status === 'intentional') {
      note = window.prompt('Why is this intentional? (shown to the reader)')?.trim() || null;
      if (!note) return;
    }
    const payload = { status, note };
    setEditorialError(null);
    try {
      const sig = await signHostBody(payload);
      await patchAnnotationTriage(groupId, item.annotation_id, payload, sig);
    } catch (err) {
      setEditorialError(err instanceof Error ? err.message : 'Could not update triage');
      return;
    }
    setTriageItems((prev) =>
      prev.map((t) =>
        t.annotation_id === item.annotation_id ? { ...t, triage_status: status, triage_note: note } : t
      )
    );
  }

  async function handleRetest(item: TriageItem, verdict: 'fixed' | 'still_broken') {
    if (!viewerUserId) return;
    setEditorialError(null);
    try {
      await submitRetestVerdict(groupId, item.annotation_id, viewerUserId, verdict);
    } catch (err) {
      setEditorialError(err instanceof Error ? err.message : 'Could not save your verdict');
      return;
    }
    setRetestItems((prev) => prev.filter((t) => t.annotation_id !== item.annotation_id));
  }

  async function handleToggleAccessWindow() {
    setEditorialError(null);
    const currentlyClosed =
      dossier?.access_until != null && dossier.access_until > Date.now();
    const payload = {
      access_until: currentlyClosed ? null : Date.now() + 7 * 24 * 60 * 60 * 1000,
    };
    try {
      const sig = await signHostBody(payload);
      await setCircleSettings(groupId, payload, sig);
      const fresh = await getBetaDossier(groupId).catch(() => null);
      if (fresh) setDossier(fresh);
    } catch (err) {
      setEditorialError(err instanceof Error ? err.message : 'Could not update cohort access');
    }
  }

  function handleDownloadDossier() {
    if (!dossier) return;
    const lines: string[] = [
      `# Beta Dossier — ${dossier.title}`,
      '',
      `Revision: ${dossier.current_revision ? dossier.current_revision.revision_number : 'original'} · Generated: ${new Date().toISOString()}`,
      '',
      '## Completion funnel',
      `- Joined: ${dossier.funnel.joined}`,
      `- Started: ${dossier.funnel.started}`,
      `- Reached 50%: ${dossier.funnel.reached_50}`,
      `- Reached end: ${dossier.funnel.reached_end}`,
      '',
      '## Chapter friction (median seconds per 100 words)',
      ...(dossier.chapters.length === 0
        ? ['- No telemetry v2 data yet.']
        : dossier.chapters.map(
            (c) =>
              `- Chapter ${c.chapter_index + 1}: ${
                c.suppressed || c.median_sec_per_100w == null
                  ? `suppressed (${c.readers} reader(s))`
                  : `${c.median_sec_per_100w.toFixed(1)}s/100w (${c.readers} readers)`
              }`
          )),
      '',
      '## Flagged passages',
      ...(dossier.blocks.filter((b) => b.flag).length === 0
        ? ['- None flagged.']
        : dossier.blocks
            .filter((b) => b.flag)
            .map((b) => {
              const blk = doc?.blocks.find((x) => x.block_index === b.block_index);
              const excerpt = blk ? blk.text.slice(0, 160) : '';
              return `- Block ${b.block_index + 1} (${b.flag}, ${b.readers} readers): “${excerpt}”`;
            })),
      '',
      '## Checkpoints',
      ...(dossier.checkpoints.length === 0
        ? ['- None.']
        : dossier.checkpoints.map(
            (cp) =>
              `- Ch ${cp.chapter_index + 1} “${cp.prompt_text}” — ${cp.total_responses} response(s): ${Object.entries(cp.tallies)
                .map(([k, v]) => `${k} ×${v}`)
                .join(', ')}`
          )),
      '',
      '## Testimonials (permission granted)',
      ...(dossier.testimonials.length === 0
        ? ['- None yet.']
        : dossier.testimonials.map((t) => `- “${t.quote}”`)),
    ];
    downloadMarkdown(`beta-dossier-${dossier.group_id}.md`, lines.join('\n'));
  }

  const passages = useMemo(() => buildPulsePassages(doc, hotspots), [doc, hotspots]);
  const progressRows = useMemo(
    () => buildProgressRows(snapshots, anonymize),
    [snapshots, anonymize]
  );
  const chapterOptions = useMemo(() => {
    if (doc?.chapters && doc.chapters.length > 0) {
      return doc.chapters.map((chapter) => ({
        index: chapter.chapter_index,
        title: chapter.title || `Chapter ${chapter.chapter_index + 1}`,
      }));
    }
    const maxIndex = doc?.blocks.reduce(
      (max, block) => Math.max(max, block.chapter_index),
      chapterIndex
    ) ?? chapterIndex;
    return Array.from({ length: maxIndex + 1 }, (_, index) => ({
      index,
      title: `Chapter ${index + 1}`,
    }));
  }, [doc, chapterIndex]);
  const goalDueAt = dueAtFromDateInput(goalDue);
  const rhythmReaderFraction = (() => {
    const own = snapshots.find((s) => s.user_id === viewerUserId);
    return own && Number.isFinite(own.percent) ? Math.min(1, Math.max(0, own.percent / 100)) : null;
  })();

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

  // Member-facing Editorial state: own progress, pending forms, own retests,
  // and the reading-time consent toggle. Host-only sections never render here.
  const yourBetaPanel = (
    <div className="space-y-3">
      {editorialError && (
        <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {editorialError}
        </p>
      )}
      <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
        <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
          Your beta
        </h3>
        {(() => {
          const own = snapshots.find((s) => s.user_id === viewerUserId);
          return (
            <p className="text-xs" style={MUTED_STYLE}>
              {own
                ? `Your progress: ${Math.round(own.percent)}% through the book.`
                : 'Your progress will appear here once reading syncs.'}
            </p>
          );
        })()}
        <label className="flex min-h-[44px] items-center gap-2 text-xs cursor-pointer" style={MUTED_STYLE}>
          <input
            type="checkbox"
            checked={!telemetryOptOut}
            onChange={(e) => {
              const nextOptOut = !e.target.checked;
              setTelemetryConsent(!nextOptOut);
              setTelemetryOptOutState(nextOptOut);
              if (nextOptOut) void deleteMyTelemetry(groupId).catch(() => {});
            }}
            className="h-4 w-4 accent-amber-700"
          />
          Share reading time (counts time per passage and re-reads, aggregated for the author)
        </label>
      </section>

      <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
        <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
          Feedback waiting for you
        </h3>
        {betaForms.filter(
          (f) => !f.responded && !(viewerUserId && isBetaFormDone(f.id, viewerUserId))
        ).length === 0 ? (
          <p className="text-xs" style={MUTED_STYLE}>
            Nothing waiting — new chapter and final forms will appear here.
          </p>
        ) : (
          betaForms
            .filter((f) => !f.responded && !(viewerUserId && isBetaFormDone(f.id, viewerUserId)))
            .map((form) => (
              <div key={form.id} className="space-y-2">
                {openYourBetaFormId === form.id && viewerUserId ? (
                  <BetaFormCard
                    key={form.id}
                    groupId={groupId}
                    userId={viewerUserId}
                    form={form}
                    onResponded={() => {
                      setOpenYourBetaFormId(null);
                      void listBetaForms(groupId)
                        .then(setBetaForms)
                        .catch(() => {});
                    }}
                    onDismiss={() => setOpenYourBetaFormId(null)}
                  />
                ) : (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium">
                      {form.title ?? (form.kind === 'final' ? 'Final feedback' : 'Chapter feedback')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setOpenYourBetaFormId(form.id)}
                      className="min-h-[44px] rounded-xl bg-stone-900 px-3 font-medium text-white cursor-pointer"
                    >
                      Answer
                    </button>
                  </div>
                )}
              </div>
            ))
        )}
      </section>

      {retestItems.some((i) => i.author_id === viewerUserId) && (
        <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
          <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
            Re-check your revised passages
          </h3>
          {retestItems
            .filter((i) => i.author_id === viewerUserId)
            .slice(0, 10)
            .map((item) => {
              const blk =
                item.resolved_block_index != null
                  ? doc?.blocks.find((b) => b.block_index === item.resolved_block_index)
                  : undefined;
              return (
                <div key={item.annotation_id} className="space-y-1.5 text-xs">
                  <p className="leading-relaxed">“{blk?.text.slice(0, 140) ?? 'Revised passage'}”</p>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleRetest(item, 'fixed')}
                      className="min-h-[44px] flex-1 rounded-xl bg-emerald-700 px-3 font-medium text-white cursor-pointer"
                    >
                      Fixed ✓
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRetest(item, 'still_broken')}
                      className="min-h-[44px] flex-1 rounded-xl border px-3 font-medium cursor-pointer"
                      style={{ borderColor: 'var(--reader-border)' }}
                    >
                      Still broken
                    </button>
                  </div>
                </div>
              );
            })}
        </section>
      )}
    </div>
  );

  return (
    <>
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Chapter Pulse"
      subtitle={
        isSyncedGroup
          ? `${chapterTitle} · ${connectionStatus}`
          : 'See how your reading circle is moving through the book'
      }
    >
      <div className="space-y-4 pb-3">
        {!isSyncedGroup ? (
          <div className="space-y-3 rounded-2xl border p-4" style={CARD_STYLE}>
            <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
              Read with friends to see which passages they mark most, bring everyone to the same
              page in one tap, and see how far each person has read.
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
              Start or join a reading circle
            </button>
          </div>
        ) : (
          <>
            <div
              className={`grid gap-1.5 rounded-xl p-1 ${FEATURES.chapterLounge ? 'grid-cols-3' : 'grid-cols-2'}`}
              style={{ backgroundColor: 'var(--reader-border)' }}
            >
              {(FEATURES.chapterLounge
                ? (['club', 'lounge', 'editorial'] as const)
                : (['club', 'editorial'] as const)
              ).map((id) => (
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
                  {id === 'club' ? 'Club' : id === 'lounge' ? 'Lounge' : 'Editorial'}
                </button>
              ))}
            </div>

            {hotspotError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {hotspotError}
              </div>
            )}

            {tab === 'club' ? (
              <div className="space-y-3">
                <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE}>
                  <div className="flex items-center justify-between gap-2">
                    <h3
                      className="text-xs font-semibold uppercase tracking-wider"
                      style={MUTED_STYLE}
                    >
                      Reading goal &amp; pacing
                    </h3>
                    {milestones.length > 0 && (
                      <span className="text-[11px]" style={MUTED_STYLE}>
                        {milestones.length} goal{milestones.length === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>

                  {milestoneError && <p className="text-xs text-rose-800">{milestoneError}</p>}

                  {milestones.length === 0 ? (
                    <p className="text-xs" style={MUTED_STYLE}>
                      {isHost
                        ? 'No reading goal yet. Set one to keep the Circle on pace.'
                        : 'The host has not set a reading goal yet.'}
                    </p>
                  ) : (
                    <ul className="space-y-2">
                      {milestones.map((milestone) => {
                        const status = computeMilestoneStatus(
                          milestone,
                          chapterIndex,
                          Date.now()
                        );
                        return (
                          <li
                            key={milestone.id}
                            className="space-y-1.5 rounded-xl border p-2.5"
                            style={{ borderColor: 'var(--reader-border)' }}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium">{milestone.title}</p>
                                <p className="text-[11px]" style={MUTED_STYLE}>
                                  Chapters 1–{milestone.target_chapter_index + 1}
                                </p>
                              </div>
                              {isHost && (
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteMilestone(milestone.id)}
                                  aria-label={`Delete ${milestone.title}`}
                                  className="min-h-[26px] rounded-lg border px-2 text-[11px] font-medium text-rose-700 cursor-pointer"
                                  style={{ borderColor: 'var(--reader-border)' }}
                                >
                                  Delete
                                </button>
                              )}
                            </div>
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className={`text-[11px] font-medium ${
                                  STATE_TONE[status.state] ?? ''
                                }`}
                              >
                                {status.dueLabel}
                              </span>
                              <span className="text-[11px]" style={MUTED_STYLE}>
                                Due {formatDueDate(milestone.due_at)}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {isHost && (
                    <form
                      onSubmit={(e) => void handleCreateMilestone(e)}
                      className="space-y-1.5 border-t pt-2.5"
                      style={{ borderColor: 'var(--reader-border)' }}
                    >
                      <p
                        className="text-[11px] font-semibold uppercase tracking-wider"
                        style={MUTED_STYLE}
                      >
                        Add reading goal
                      </p>
                      <input
                        type="text"
                        value={goalTitle}
                        onChange={(e) => setGoalTitle(e.target.value)}
                        placeholder="Week 1: Chapters 1–4"
                        maxLength={120}
                        className="min-h-[38px] w-full rounded-xl border px-3 text-xs"
                        style={{ borderColor: 'var(--reader-border)' }}
                      />
                      <div className="flex gap-1.5">
                        <select
                          value={goalChapter}
                          onChange={(e) => setGoalChapter(Number(e.target.value))}
                          aria-label="Goal chapter"
                          className="min-h-[38px] flex-1 rounded-xl border px-2 text-xs"
                          style={{ borderColor: 'var(--reader-border)' }}
                        >
                          {chapterOptions.map((chapter) => (
                            <option key={chapter.index} value={chapter.index}>
                              Through Ch. {chapter.index + 1}
                            </option>
                          ))}
                        </select>
                        <input
                          type="date"
                          value={goalDue}
                          onChange={(e) => setGoalDue(e.target.value)}
                          aria-label="Goal due date"
                          className="min-h-[38px] flex-1 rounded-xl border px-2 text-xs"
                          style={{ borderColor: 'var(--reader-border)' }}
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={!goalTitle.trim() || goalDueAt == null || goalSaving}
                        className="min-h-[38px] w-full rounded-xl bg-amber-700 px-3 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
                      >
                        {goalSaving ? 'Adding…' : 'Add Reading Goal'}
                      </button>
                    </form>
                  )}
                </section>

                {FEATURES.circleRhythmSchedule && (
                  <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Circle Rhythm">
                    <div className="flex items-center justify-between gap-2">
                      <h3
                        className="text-xs font-semibold uppercase tracking-wider"
                        style={MUTED_STYLE}
                      >
                        Circle Rhythm
                      </h3>
                      <span className="text-[11px]" style={MUTED_STYLE}>
                        Plan · Sessions · Calendar
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                      Shared reading plan, live session times and a calendar feed for this Circle.
                    </p>
                    <button
                      type="button"
                      onClick={() => setRhythmOpen(true)}
                      className="min-h-[44px] w-full rounded-xl bg-stone-900 px-3 text-xs font-semibold text-white active:scale-[0.98] cursor-pointer"
                    >
                      Open Circle Rhythm
                    </button>
                  </section>
                )}

                <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                  <h3
                    className="text-xs font-semibold uppercase tracking-wider"
                    style={MUTED_STYLE}
                  >
                    Chapter Polls
                  </h3>
                  {isHost && (
                    <form
                      onSubmit={(e) => void handleCreateCheckpoint(e)}
                      className="space-y-1.5"
                    >
                      <input
                        type="text"
                        value={cpPrompt}
                        onChange={(e) => setCpPrompt(e.target.value)}
                        placeholder={`Ask readers about Chapter ${chapterIndex + 1}…`}
                        className="min-h-[38px] w-full rounded-xl border px-3 text-xs"
                        style={{ borderColor: 'var(--reader-border)' }}
                      />
                      <input
                        type="text"
                        value={cpOptions}
                        onChange={(e) => setCpOptions(e.target.value)}
                        placeholder="Options, comma separated (Loved it, Shocked, Need to discuss)"
                        className="min-h-[38px] w-full rounded-xl border px-3 text-xs"
                        style={{ borderColor: 'var(--reader-border)' }}
                      />
                      <button
                        type="submit"
                        disabled={!cpPrompt.trim()}
                        className="min-h-[38px] w-full rounded-xl bg-stone-900 px-3 text-xs font-medium text-white disabled:opacity-40 cursor-pointer"
                      >
                        Add poll at end of Chapter {chapterIndex + 1}
                      </button>
                    </form>
                  )}
                  {checkpoints.length === 0 ? (
                    <p className="text-xs" style={MUTED_STYLE}>
                      No chapter polls yet.
                    </p>
                  ) : (
                    checkpoints.map((cp) => {
                      const total = Math.max(1, cp.total_responses);
                      return (
                        <div
                          key={cp.id}
                          className="space-y-1.5 rounded-xl border p-2.5 text-xs"
                          style={{ borderColor: 'var(--reader-border)' }}
                        >
                          <p className="font-medium">
                            Ch. {cp.chapter_index + 1}: {cp.prompt_text}
                          </p>
                          <div className="space-y-1">
                            {cp.options.map((option) => {
                              const count = cp.tallies[option] ?? 0;
                              const pct = Math.round((count / total) * 100);
                              return (
                                <div key={option} className="space-y-0.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <span>{option}</span>
                                    <span className="font-mono text-[11px]" style={MUTED_STYLE}>
                                      {count} · {pct}%
                                    </span>
                                  </div>
                                  <div
                                    className="h-1.5 w-full overflow-hidden rounded-full"
                                    style={{ backgroundColor: 'var(--reader-border)' }}
                                  >
                                    <div
                                      className="h-full rounded-full bg-amber-700"
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                          <p className="text-[11px]" style={MUTED_STYLE}>
                            {cp.total_responses} response{cp.total_responses === 1 ? '' : 's'}
                          </p>
                          {isHost && (
                            <button
                              type="button"
                              onClick={() => {
                                if (checkpointResponses[cp.id]) {
                                  setCheckpointResponses((prev) => ({ ...prev, [cp.id]: undefined as never }));
                                  return;
                                }
                                void listCheckpointResponses(groupId, cp.id)
                                  .then((rows) =>
                                    setCheckpointResponses((prev) => ({ ...prev, [cp.id]: rows }))
                                  )
                                  .catch(() => {});
                              }}
                              className="min-h-[40px] rounded-lg border px-2.5 font-medium cursor-pointer"
                              style={{ borderColor: 'var(--reader-border)' }}
                            >
                              {checkpointResponses[cp.id] ? 'Hide responses' : 'Read responses'}
                            </button>
                          )}
                          {checkpointResponses[cp.id] && (
                            <ul className="space-y-1.5">
                              {checkpointResponses[cp.id].length === 0 ? (
                                <li style={MUTED_STYLE}>No responses yet.</li>
                              ) : (
                                checkpointResponses[cp.id].map((r) => (
                                  <li key={r.user_id} className="leading-relaxed">
                                    <span className="font-medium">
                                      {roster?.[r.user_id]?.display_name ?? 'Reader'}
                                    </span>{' '}
                                    — {r.choice}
                                    {r.note_text ? (
                                      <span style={MUTED_STYLE}> · “{r.note_text}”</span>
                                    ) : null}
                                  </li>
                                ))
                              )}
                            </ul>
                          )}
                        </div>
                      );
                    })
                  )}
                </section>

                <h3
                  className="px-1 text-xs font-semibold uppercase tracking-wider"
                  style={MUTED_STYLE}
                >
                  Most-annotated passages
                </h3>
                {passageList}
              </div>
            ) : tab === 'lounge' && FEATURES.chapterLounge ? (
              <ChapterLoungeSheet
                groupId={groupId}
                chapterIndex={chapterIndex}
                chapters={chapterOptions}
                viewerUserId={viewerUserId}
                isHost={isHost}
                isGuest={isGuest}
                roster={roster}
                lastLoungeMessage={lastLoungeMessage}
                connectionStatus={connectionStatus}
                onRequireAuth={onRequireAuth}
              />
            ) : editorialLocked && isHost ? (
              <div className="space-y-3 rounded-2xl border p-4" style={CARD_STYLE}>
                <h3 className="marge-serif text-base font-semibold">
                  {entitlements?.isExpired
                    ? 'The Author Pass for this Circle has ended'
                    : 'Editorial Beta Studio is part of Author Pass'}
                </h3>
                <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                  {entitlements?.isExpired
                    ? 'Existing members can still read and discuss this Circle. Renew the Author Pass to open the Editorial tab again.'
                    : 'Author Pass unlocks the Editorial Beta Studio for this Circle: cohort progress, reading-friction analytics, structured feedback forms, draft migration, and the beta dossier.'}
                </p>
                {isHost ? (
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
                ) : (
                  <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
                    Editorial tools belong to the Circle host. Your reading and notes stay open.
                  </p>
                )}
              </div>
            ) : !isHost ? (
              yourBetaPanel
            ) : (
              <div className="space-y-3">
                {editorialError && (
                  <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                    {editorialError}
                  </p>
                )}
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
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium">{row.label}</span>
                          <span className="flex items-center gap-2">
                            {snapshots[i]?.updated_at ? (
                              <span style={MUTED_STYLE}>
                                active {new Date(snapshots[i].updated_at).toLocaleDateString()}
                              </span>
                            ) : null}
                            <span className="font-mono" style={MUTED_STYLE}>{row.percent}%</span>
                            {isHost && snapshots[i]?.user_id && (
                              <button
                                type="button"
                                onClick={() =>
                                  void nudgeMember(groupId, snapshots[i].user_id!).catch(() => {})
                                }
                                className="min-h-[40px] rounded-lg border px-2.5 font-medium cursor-pointer"
                                style={{ borderColor: 'var(--reader-border)' }}
                              >
                                Nudge
                              </button>
                            )}
                          </span>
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
                              setTelemetryConsent(!nextOptOut);
                              setTelemetryOptOutState(nextOptOut);
                              if (nextOptOut) void deleteMyTelemetry(groupId).catch(() => {});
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

                    {dossier && (
                      <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                            Beta dossier
                          </h3>
                          <button
                            type="button"
                            onClick={handleDownloadDossier}
                            className="min-h-[40px] rounded-xl bg-stone-900 px-3 text-xs font-medium text-white cursor-pointer"
                          >
                            Download (.md)
                          </button>
                        </div>
                        <p className="text-xs" style={MUTED_STYLE}>
                          Joined {dossier.funnel.joined} · started {dossier.funnel.started} · reached end{' '}
                          {dossier.funnel.reached_end}
                          {dossier.baseline_sec_per_100w != null
                            ? ` · book baseline ${dossier.baseline_sec_per_100w.toFixed(1)}s/100w`
                            : ''}
                        </p>
                        {dossier.chapters.map((c) => (
                          <div key={c.chapter_index} className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium">Chapter {c.chapter_index + 1}</span>
                            <span className="font-mono text-[11px]" style={MUTED_STYLE}>
                              {c.suppressed || c.median_sec_per_100w == null
                                ? `suppressed (${c.readers})`
                                : `${c.median_sec_per_100w.toFixed(1)}s/100w · ${c.readers} readers`}
                            </span>
                          </div>
                        ))}
                        {dossier.blocks
                          .filter((b) => b.flag)
                          .slice(0, 5)
                          .map((b) => {
                            const blk = doc?.blocks.find((x) => x.block_index === b.block_index);
                            return (
                              <button
                                key={b.block_index}
                                type="button"
                                onClick={() => onZoomForContext(b.block_index, blk?.text)}
                                className="w-full rounded-xl border p-2.5 text-left cursor-pointer"
                                style={{ borderColor: 'var(--reader-border)' }}
                              >
                                <span className="block truncate text-xs">
                                  {b.flag === 'lengthened' ? 'Readers spent longer' : b.flag === 'quick' ? 'Passed quickly' : 'Many jumped back'} — “{blk?.text.slice(0, 90) ?? `Block ${b.block_index + 1}`}”
                                </span>
                                <span className="text-[11px]" style={MUTED_STYLE}>
                                  {b.median_sec_per_100w?.toFixed(1) ?? '—'}s/100w · {b.readers} readers
                                </span>
                              </button>
                            );
                          })}
                      </section>
                    )}

                    <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                      <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                        Beta feedback forms
                      </h3>
                      {isHost && (
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCreateBetaForm('chapter')}
                            className="min-h-[40px] rounded-xl border px-3 text-xs font-medium cursor-pointer"
                            style={{ borderColor: 'var(--reader-border)' }}
                          >
                            Add chapter-{chapterIndex + 1} form
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCreateBetaForm('final')}
                            className="min-h-[40px] rounded-xl border px-3 text-xs font-medium cursor-pointer"
                            style={{ borderColor: 'var(--reader-border)' }}
                          >
                            Add final survey
                          </button>
                        </div>
                      )}
                      {betaForms.length === 0 ? (
                        <p className="text-xs" style={MUTED_STYLE}>
                          No forms yet in this Circle.
                        </p>
                      ) : (
                        betaForms.map((form) => (
                          <div key={form.id} className="space-y-1.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium">
                                {form.title ?? form.kind} · {form.response_count} response(s)
                              </span>
                              {isHost && (
                                <button
                                  type="button"
                                  onClick={() => void handleFormResponses(form)}
                                  className="min-h-[40px] rounded-lg border px-2.5 font-medium cursor-pointer"
                                  style={{ borderColor: 'var(--reader-border)' }}
                                >
                                  {openFormResponses[form.id] ? 'Hide' : 'Responses'}
                                </button>
                              )}
                            </div>
                            {openFormResponses[form.id] && (
                              <pre className="whitespace-pre-wrap rounded-xl bg-stone-50 p-2.5 text-[11px] leading-relaxed">
                                {openFormResponses[form.id]}
                              </pre>
                            )}
                          </div>
                        ))
                      )}
                    </section>

                    {isHost && triageItems.length > 0 && (
                      <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                        <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                          Note triage
                        </h3>
                        {triageItems.slice(0, 10).map((item) => {
                          const blk =
                            item.resolved_block_index != null
                              ? doc?.blocks.find((b) => b.block_index === item.resolved_block_index)
                              : undefined;
                          return (
                          <div key={item.annotation_id} className="space-y-1.5 text-xs">
                            {blk && (
                              <button
                                type="button"
                                onClick={() => {
                                  onZoomForContext(blk.block_index, blk.text);
                                  onClose();
                                }}
                                className="block w-full max-w-full truncate text-left leading-relaxed cursor-pointer hover:underline"
                              >
                                “{blk.text.slice(0, 120)}”
                              </button>
                            )}
                            <p style={MUTED_STYLE}>
                              Migration: {item.migration_status ?? '—'} · Triage: {item.triage_status ?? 'open'}
                              {item.triage_note ? ` · “${item.triage_note}”` : ''}
                            </p>
                            <div className="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleTriage(item, 'addressed')}
                                className="min-h-[40px] rounded-lg border px-2.5 font-medium cursor-pointer"
                                style={{ borderColor: 'var(--reader-border)' }}
                              >
                                Addressed
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleTriage(item, 'intentional')}
                                className="min-h-[40px] rounded-lg border px-2.5 font-medium cursor-pointer"
                                style={{ borderColor: 'var(--reader-border)' }}
                              >
                                Intentional
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleTriage(item, 'open')}
                                className="min-h-[40px] rounded-lg border px-2.5 font-medium cursor-pointer"
                                style={{ borderColor: 'var(--reader-border)' }}
                              >
                                Reopen
                              </button>
                            </div>
                          </div>
                          );
                        })}
                      </section>
                    )}

                    {retestItems.length > 0 && (
                      <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                        <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                          Re-check revised passages
                        </h3>
                        <p className="text-xs" style={MUTED_STYLE}>
                          The author marked these notes addressed in the new draft. Did the fix land?
                        </p>
                        {retestItems.slice(0, 10).map((item) => {
                          const blk =
                            item.resolved_block_index != null
                              ? doc?.blocks.find((b) => b.block_index === item.resolved_block_index)
                              : undefined;
                          return (
                            <div key={item.annotation_id} className="space-y-1.5 text-xs">
                              <p className="leading-relaxed">“{blk?.text.slice(0, 140) ?? 'Revised passage'}”</p>
                              {!isHost && (
                                <div className="flex gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => void handleRetest(item, 'fixed')}
                                    className="min-h-[44px] flex-1 rounded-xl bg-emerald-700 px-3 font-medium text-white cursor-pointer"
                                  >
                                    Fixed ✓
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleRetest(item, 'still_broken')}
                                    className="min-h-[44px] flex-1 rounded-xl border px-3 font-medium cursor-pointer"
                                    style={{ borderColor: 'var(--reader-border)' }}
                                  >
                                    Still broken
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </section>
                    )}

                    {isHost && (
                      <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                        <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                          Cohort access window
                        </h3>
                        <p className="text-xs" style={MUTED_STYLE}>
                          {dossier?.access_until != null && dossier.access_until > Date.now()
                            ? `Access closes ${new Date(dossier.access_until).toLocaleDateString()}. `
                            : 'Access is open-ended. '}
                          Closing stops new downloads and joins for readers. Copies already on
                          their devices stay readable offline.
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleToggleAccessWindow()}
                          className="min-h-[44px] w-full rounded-xl border px-3 text-xs font-medium cursor-pointer"
                          style={{ borderColor: 'var(--reader-border)' }}
                        >
                          {dossier?.access_until != null && dossier.access_until > Date.now()
                            ? 'Reopen access'
                            : 'Close access in 7 days'}
                        </button>
                      </section>
                    )}

                    <section className="space-y-2 rounded-2xl border p-3.5" style={CARD_STYLE}>
                      <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                        Draft revision migration
                      </h3>
                      <input
                        ref={draftInputRef}
                        type="file"
                        accept=".epub,.pdf,.docx,.md,.txt,application/epub+zip,application/pdf,application/octet-stream"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void handleDraftUpload(file);
                          e.target.value = '';
                        }}
                      />
                      {isHost && (
                        <button
                          type="button"
                          onClick={() => draftInputRef.current?.click()}
                          className="min-h-[44px] w-full rounded-xl border px-3 text-xs font-medium cursor-pointer"
                          style={{ borderColor: 'var(--reader-border)' }}
                        >
                          Upload Draft 2 & migrate notes
                        </button>
                      )}
                      {revisions.length > 0 && (
                        <ul className="space-y-1 text-xs" style={MUTED_STYLE}>
                          {revisions.map((rev, idx) => (
                            <li key={rev.id} className="flex items-center justify-between gap-2">
                              <span>
                                Revision {rev.revision_number}
                                {rev.label ? ` — ${rev.label}` : ''}
                                {idx === revisions.length - 1 ? ' · live' : ''}
                              </span>
                              <span>{new Date(rev.created_at).toLocaleDateString()}</span>
                            </li>
                          ))}
                        </ul>
                      )}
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
    {FEATURES.circleRhythmSchedule && (
      <CircleRhythmSheet
        open={open && rhythmOpen}
        onClose={() => setRhythmOpen(false)}
        groupId={groupId}
        isHost={isHost}
        doc={doc}
        readerFraction={rhythmReaderFraction}
      />
    )}
    </>
  );
}
