import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { nextLocalHlcAbove, tickLocalHlc } from '../core/hlc';
import { countWords, estimateReadingMinutes, toLocalDayKey } from '../core/readingStats';
import {
  type Annotation,
  type CanonicalDocument,
  CTS_SCHEMA_VERSION,
} from '../core/types';
import { migrateAnnotationsToDraft, type RevisionMigrationSummary } from '../core/revisionMigrator';
import { localPassageFields, passageText } from '../core/passage';
import { mediaClient, storageClient } from '../workers/workerClient';
import type {
  Bookmark,
  StorageMode,
  StoredDocumentWithProgress,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import {
  downloadBlob,
  getClientUserId,
  getOwnUserIds,
  getProfile,
  type BetaForm,
  type GroupCheckpoint,
  type LaserHighlightPayload,
  listBetaForms,
  listGroupCheckpoints,
  type MeResponse,
  setSavedGroupForDoc,
  type StageControlPayload,
  type WebRtcSignalPayload,
} from '../workers/syncClient';
import { NextBookOffer } from './NextBook';
import { ActionDock, type DockMode } from './ActionDock';
import { FEATURES } from '../config/features';
import { CheckpointCard } from './CheckpointCard';
import { BookEnding } from './BookEnding';
import { BringMargin } from './BringMargin';
import { keptRoster } from './circleMemory';
import { isLastWords } from './lastWords';
import { publishNoteToCircle, retractNoteFromCircle } from './noteSync';
import { useBookEnding } from './useBookEnding';
import { BetaFormCard, isBetaFormDone } from './BetaFormCard';
import { HostJumpToast } from './HostJumpToast';
import { ImageLightbox } from './ImageLightbox';
import { RosterContext, ThreadActionsContext } from './InlineThread';
import { NoteSheet } from './NoteSheet';
import { CommentaryBar } from './CommentaryBar';
import { ReadAloudBar } from './ReadAloudBar';
import { scrollBehavior } from './motion';
import { isReadableBlock, useReadAloud } from './useReadAloud';
import {
  canHighlightSentences,
  charRect,
  clearReadAloudHighlight,
  clearReadAloudWordHighlight,
  findReadAloudStart,
  firstRangeRect,
  setReadAloudHighlight,
  setReadAloudWordHighlight,
  type ReadAloudStartPoint,
} from './readAloudFollow';
import { wordSpanAt } from './readAloudText';
import { rangeForOffsets } from './domOffsets';
import { PAGE_GAP_PX } from './usePaginatedNavigation';

/** Height of the reader's top bar in the scroll view: text under it does not count as seen. */
const READ_ALOUD_TOP_PX = 80;

const GroupSheet = lazy(() => import('./GroupSheet').then((m) => ({ default: m.GroupSheet })));
const SearchSheet = lazy(() => import('./SearchSheet').then((m) => ({ default: m.SearchSheet })));
const ShareCardSheet = lazy(() =>
  import('./ShareCardSheet').then((m) => ({ default: m.ShareCardSheet }))
);
import type { ShareCardQuotePayload, ShareCardRequest } from './ShareCardSheet';
import { useCommentaryMode } from './useCommentaryMode';
import { useLiveStage } from './useLiveStage';
import { useReadingPace } from './useReadingPace';
import { useReadingTelemetry } from './useReadingTelemetry';
import {
  type ActiveThreadState,
  type ChapterNavTarget,
  type LightboxPayload,
  ReaderCanvas,
} from './ReaderCanvas';
import { ReaderChrome } from './ReaderChrome';
import {
  classifyFrontMatterChapter,
  DEFAULT_GROUP_ID,
  extractCtsAnchor,
  isTitleEchoOfOpening,
} from './readerHelpers';
import { applyDocumentTheme, loadReaderPrefs, type ReaderPrefs, saveReaderPrefs, useShownTheme } from './readerPrefs';
import { ReaderTip } from './ReaderTip';
import { useWakeLock } from './useWakeLock';
import { computeProgressPct } from './readingPosition';
import { ShieldJumpPrompt } from './ShieldJumpPrompt';
import { CircleSheet } from './CircleSheet';
import { useMarginRoom } from './MarginNotes';
import { ThreadPanel } from './ThreadPanel';
import { TocSheet } from './TocSheet';
import { TypographySheet } from './TypographySheet';
import { UndoToast } from './UndoToast';
import { isOwnAnnotation, useAnnotationUndo } from './useAnnotationUndo';
import { useGroupSync } from './useGroupSync';
import {
  clearActiveSwipeHighlight,
  clearNativeSelection,
  highlightPassage,
  type SelectionResult,
  useOneSwipe,
} from './useOneSwipe';
import { useNativeSelection } from './useNativeSelection';
import { usePaginatedNavigation } from './usePaginatedNavigation';
import { indexDocumentText } from './documentIndex';
import { useReaderDocument } from './useReaderDocument';
import { useShieldGuardedFocus } from './useShieldGuardedFocus';

/** A block to scroll to and pulse when the book opens, such as from a notebook entry. */
export interface PendingJump {
  blockIndex: number;
}

interface ReaderViewProps {
  docMeta: StoredDocumentWithProgress;
  storageMode: StorageMode;
  groupId?: string | null;
  onGroupChanged?: (groupId: string) => void;
  /** The reader left or was removed from the Circle, or it was archived. */
  onGroupCleared?: () => void;
  onBack: () => void;
  pendingJump?: PendingJump | null;
  onPendingJumpHandled?: () => void;
  me?: MeResponse | null;
  /** Explicit guest signal; kept separate so component tests without auth stay unlocked. */
  isGuest?: boolean;
  onRequireAuth?: (reason?: string) => void;
  onRequireUpgrade?: (
    reason?: string,
    groupId?: string | null,
    tier?: 'book_club_pro' | 'author_pass'
  ) => void;
}

/** How long the pulse on a jumped-to block lasts. */
const PULSE_MS = 2400;

type ActiveSheet = 'none' | 'toc' | 'typography' | 'group' | 'circle' | 'search';
/** What the page is given while notes are put away. */
const NO_ANNOTATIONS: Map<string, VisibleAnnotation> = new Map();
const NO_BLOCK_ANNOTATIONS: Map<number, VisibleAnnotation[]> = new Map();
const HINT_DISMISSED_KEY = 'marge:reader-hint-dismissed';

export function ReaderView({
  docMeta,
  storageMode: _storageMode,
  groupId,
  onGroupChanged,
  onGroupCleared,
  onBack,
  pendingJump = null,
  onPendingJumpHandled,
  me,
  isGuest = false,
  onRequireAuth,
  onRequireUpgrade,
}: ReaderViewProps) {
  const [userId] = useState(() => getClientUserId());
  const activeGroupId = groupId || DEFAULT_GROUP_ID;

  const [selection, setSelection] = useState<SelectionResult | null>(null);
  const [dockModalOpen, setDockModalOpen] = useState(false);
  const [activeThread, setActiveThread] = useState<ActiveThreadState | null>(null);
  const [askAlong, setAskAlong] = useState(false);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>('none');
  const [shareCard, setShareCard] = useState<ShareCardRequest | null>(null);
  const [chromeVisible, setChromeVisible] = useState(false);
  const [prefs, setPrefs] = useState<ReaderPrefs>(() => loadReaderPrefs());
  const shownTheme = useShownTheme(prefs.theme);
  // Kept stable: the whole chapter renders again when this changes.
  const shownPrefs = useMemo(() => ({ ...prefs, theme: shownTheme }), [prefs, shownTheme]);
  const [lightboxImage, setLightboxImage] = useState<LightboxPayload | null>(null);
  const [noteKey, setNoteKey] = useState<string | null>(null);
  const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);
  const [pulsedBlockIndex, setPulsedBlockIndex] = useState<number | null>(null);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [hintDismissed, setHintDismissed] = useState<boolean>(() => {
    try { return window.localStorage.getItem(HINT_DISMISSED_KEY) === '1'; } catch { return false; }
  });
  const [canvasEl, setCanvasEl] = useState<HTMLElement | null>(null);
  // The article's parent is the untranslated page box, so its right edge is the text's.
  // In Pages view the text itself runs on sideways, so measure the page it is clipped to.
  const marginWidth = useMarginRoom(
    (prefs.readingMode === 'paginated' ? canvasEl?.parentElement : canvasEl) ?? null
  );
  /** The switch is only on screen while notes fit, so it only counts then. */
  const justTheBook = prefs.justTheBook && marginWidth > 0;
  const lastScrollYRef = useRef<number>(0);
  const lastDismissAtRef = useRef<number>(0);
  // Seconds and blocks since the last activity flush, kept outside React state.
  const readActivityRef = useRef({
    seconds: 0,
    blocks: 0,
    lastTick: 0,
    lastBlock: null as number | null,
  });

  const {
    doc,
    loading,
    loadError,
    activeChapterIndex,
    setActiveChapterIndex,
    chapterBlocks,
    prevChapterBlocks,
    nextChapterBlocks,
    chapterList,
    prevChapter,
    nextChapter,
    currentChapter,
    assetUrls,
    annotationsById,
    annotationsByBlock,
    highWaterBlock,
    position,
    positionRef,
    reportPosition,
    progressPctRef,
    currentChapterNumber,
    markChapterRead,
    advanceProgressToBlock,
    bumpAnnotations,
  } = useReaderDocument({
    docMeta,
    canvasEl,
    readingMode: prefs.readingMode,
    groupId: activeGroupId,
    userId,
  });

  // Last words wait on the page after the book, not beside its final line.
  const pageNotesById = useMemo(
    () => new Map([...annotationsById].filter(([, note]) => !isLastWords(note))),
    [annotationsById]
  );
  const pageNotesByBlock = useMemo(
    () =>
      new Map(
        [...annotationsByBlock]
          .map(([block, notes]) => [block, notes.filter((note) => !isLastWords(note))] as const)
          .filter(([, notes]) => notes.length > 0)
      ),
    [annotationsByBlock]
  );

  /** For the Circle sheet, which lists what this circle has said and nothing private. */
  const circleNotesByBlock = useMemo(
    () =>
      new Map(
        [...pageNotesByBlock].map(
          ([block, notes]) => [block, notes.filter((n) => n.group_id === activeGroupId)] as const
        )
      ),
    [pageNotesByBlock, activeGroupId]
  );

  // Word boundaries arrive from the speech engine; the handler needs navigation set up below.
  const readAloudWordRef = useRef<(blockIndex: number, charIndex: number) => void>(() => {});
  const readAloud = useReadAloud({
    doc,
    onWord: useCallback((blockIndex: number, charIndex: number) => {
      readAloudWordRef.current(blockIndex, charIndex);
    }, []),
  });

  useWakeLock(Boolean(doc), readAloud.status === 'playing');

  const updatePrefs = useCallback((patch: Partial<ReaderPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveReaderPrefs(next);
      return next;
    });
  }, []);

  useEffect(() => {
    applyDocumentTheme(shownTheme);
    return () => applyDocumentTheme('paper');
  }, [shownTheme]);

  const { wasRecentSwipe } = useOneSwipe({
    container: canvasEl,
    doc,
    enabled: !loading && !loadError,
    onSelect: setSelection,
  });

  // Long-press and native selection handles produce the same passage menu as a swipe.
  const handleNativeClear = useCallback(() => {
    lastDismissAtRef.current = performance.now();
    setSelection((cur) => (cur?.source === 'native' ? null : cur));
  }, []);

  useNativeSelection({
    container: canvasEl,
    doc,
    enabled: !loading && !loadError && !dockModalOpen,
    onSelect: setSelection,
    onClear: handleNativeClear,
  });

  const wasRecentSelectionGesture = useCallback(
    () => wasRecentSwipe() || performance.now() - lastDismissAtRef.current < 350,
    [wasRecentSwipe]
  );

  useEffect(() => {
    if (prefs.readingMode !== 'scroll') return;
    lastScrollYRef.current = window.scrollY;
    let upward = 0;
    const handleScroll = () => {
      const y = window.scrollY;
      const delta = y - lastScrollYRef.current;
      lastScrollYRef.current = y;
      // Momentum scrolling arrives in small steps, so upward travel is summed.
      upward = delta < 0 ? upward - delta : 0;
      if (activeSheet !== 'none' || selection) return;
      if (y < 40 || upward > 24) setChromeVisible(true);
      else if (delta > 8 && y > 64) setChromeVisible(false);
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [activeSheet, selection, prefs.readingMode]);

  const hideChrome = useCallback(() => {
    setChromeVisible(false);
    setActiveThread(null);
  }, []);

  const hasEnding = Boolean(doc && currentChapter && !nextChapter);
  const nav = usePaginatedNavigation({
    readingMode: prefs.readingMode,
    activeChapterIndex,
    canvasEl,
    prevChapter,
    nextChapter,
    setActiveChapterIndex,
    markChapterRead,
    onTurnHideChrome: hideChrome,
    hasEnding,
    positionRef,
    onBeforeJump: useCallback(() => {
      setActiveSheet('none');
      setNoteKey(null);
      setActiveThread(null);
      clearActiveSwipeHighlight();
      clearNativeSelection();
      setSelection(null);
    }, []),
  });

  /** Scroll to a block and pulse it. */
  const pulseBlock = useCallback(
    (targetChapter: number, blockIndex: number) => {
      nav.jumpToLocation(targetChapter, blockIndex, undefined, true);
      setPulsedBlockIndex(blockIndex);
      window.setTimeout(() => {
        setPulsedBlockIndex((cur) => (cur === blockIndex ? null : cur));
      }, PULSE_MS);
    },
    [nav]
  );

  // A notebook or library-bookmark jump lands after the saved position is restored (a layout
  // effect once loading ends) and after web fonts settle, since a font swap re-counts the
  // pages and would otherwise leave the reader a page short of the mark.
  useEffect(() => {
    if (!pendingJump || loading || !doc) return;
    let cancelled = false;
    let frame = 0;
    const fontsReady: Promise<unknown> =
      typeof document !== 'undefined' && document.fonts?.ready
        ? document.fonts.ready
        : Promise.resolve();
    void fontsReady.then(() => {
      if (cancelled) return;
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          if (cancelled) return;
          const target = doc.blocks.find((b) => b.block_index === pendingJump.blockIndex);
          if (target) pulseBlock(target.chapter_index, target.block_index);
          onPendingJumpHandled?.();
        });
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [pendingJump, loading, doc, pulseBlock, onPendingJumpHandled]);

  // Jumps past the watermark wait for the reader while the shield is on. Others jump at once.
  const shieldGuard = useShieldGuardedFocus({
    doc,
    shieldOn: true,
    highWaterBlock,
    focus: pulseBlock,
  });

  const commentary = useCommentaryMode(pageNotesByBlock);
  const [unsealedToast, setUnsealedToast] = useState<VisibleAnnotation | null>(null);
  const prevHighWaterRef = useRef<number | null>(null);

  useEffect(() => {
    if (!doc) return;
    const prev = prevHighWaterRef.current;
    prevHighWaterRef.current = highWaterBlock;
    if (prev === null || highWaterBlock <= prev) return;
    if (typeof storageClient.getNewlyUnsealedPredictions !== 'function') return;
    void storageClient
      .getNewlyUnsealedPredictions({
        local_doc_hash: doc.cts_hash,
        group_id: activeGroupId,
        prev_high_water: prev,
        next_high_water: highWaterBlock,
        current_user_id: userId,
      })
      .then((list) => {
        if (list.length > 0) setUnsealedToast(list[0]);
      })
      .catch(() => {});
  }, [doc, activeGroupId, highWaterBlock, userId]);

  const laserHandlerRef = useRef<((p: LaserHighlightPayload) => void) | null>(null);
  const webrtcHandlerRef = useRef<((from: string, p: WebRtcSignalPayload) => void) | null>(null);
  const stageControlHandlerRef = useRef<
    ((from: string, p: StageControlPayload) => void) | null
  >(null);

  const {
    groupMeta,
    connectionStatus,
    roster,
    isSyncedGroup,
    hasE2eeKey,
    syncOutgoingAnnotation,
    syncOutgoingDeletion,
    syncNow,
    sendWs,
  } = useGroupSync({
    doc,
    live: FEATURES.liveStage || FEATURES.chapterLounge,
    groupId: activeGroupId,
    userId,
    highWaterBlock,
    currentBlock: position?.blockIndex,
    onAnnotationsUpdated: bumpAnnotations,
    onHostFocus: shieldGuard.receiveHostFocus,
    onLaserHighlight: (p) => laserHandlerRef.current?.(p),
    onWebRtcSignal: (from, p) => webrtcHandlerRef.current?.(from, p),
    onStageControl: (from, p) => stageControlHandlerRef.current?.(from, p),
    onUpgradeRequired: () =>
      onRequireUpgrade?.(
        'Live Stage is included with Book Club Pro. Upgrade to unlock Laser and Live Voice.',
        activeGroupId,
        'book_club_pro'
      ),
    onMemberRemoved: () => onGroupCleared?.(),
    onRequireAuth,
    progressPctRef,
  });

  // Friends from an archived circle keep their names beside the notes they left.
  const namedRoster = useMemo(
    () => ({ ...keptRoster(docMeta.cts_hash), ...roster }),
    [docMeta.cts_hash, roster, activeGroupId]
  );
  const groupEntitlements = groupMeta?.entitlements ?? null;
  const liveStageAllowed = groupEntitlements?.liveStageAllowed ?? false;

  // Live Stage is parked (Simplicity audit): with the flag off the hook stays inert.
  const liveStage = useLiveStage({
    doc,
    userId,
    isSyncedGroup: isSyncedGroup && FEATURES.liveStage,
    sendWs,
    onPulseBlock: pulseBlock,
  });
  laserHandlerRef.current = liveStage.handleLaserInbound;
  webrtcHandlerRef.current = (from, p) => void liveStage.handleWebRtcSignal(from, p);
  stageControlHandlerRef.current = liveStage.handleStageControl;

  // Reading-time collection belongs to Chapter Pulse analytics, so it stays off until that flag is on.
  // The Circle page shows what everyone said, so it is worth a visit to the server.
  const circleOpen = activeSheet === 'circle';
  useEffect(() => {
    if (circleOpen) void syncNow();
  }, [circleOpen, syncNow]);

  useReadingTelemetry({
    ctsHash: doc?.cts_hash,
    groupId: activeGroupId,
    groupMode: FEATURES.pulseAnalytics ? groupMeta?.mode : undefined,
    activeBlockIndex: position?.blockIndex ?? highWaterBlock,
    blockMeta: (blockIndex) => {
      const blk = doc?.blocks.find((b) => b.block_index === blockIndex);
      if (!blk) return undefined;
      return {
        chapter_index: blk.chapter_index,
        word_count: blk.text.trim() ? blk.text.trim().split(/\s+/).length : 0,
      };
    },
  });

  const [checkpoints, setCheckpoints] = useState<GroupCheckpoint[]>([]);
  const [dismissedCheckpoints, setDismissedCheckpoints] = useState<Set<string>>(() => new Set());
  const [betaForms, setBetaForms] = useState<BetaForm[]>([]);
  const [dismissedForms, setDismissedForms] = useState<Set<string>>(() => new Set());
  // Draft-2 update flow (author_beta): staged download -> preview -> switch.
  const [draftStage, setDraftStage] = useState<'idle' | 'staging' | 'preview'>('idle');
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftPreview, setDraftPreview] = useState<{
    newDoc: CanonicalDocument;
    ingested: Awaited<ReturnType<typeof mediaClient.ingestDocument>>;
    summary: RevisionMigrationSummary;
  } | null>(null);
  const [dismissedDraftRevision, setDismissedDraftRevision] = useState<number | null>(null);

  const pendingDraftRevision =
    FEATURES.authorBeta &&
    isSyncedGroup &&
    groupMeta?.mode === 'author_beta' &&
    groupMeta.current_revision &&
    doc &&
    groupMeta.current_revision.cts_hash !== doc.cts_hash &&
    dismissedDraftRevision !== groupMeta.current_revision.revision_number
      ? groupMeta.current_revision
      : null;

  async function stageDraftUpdate() {
    if (!doc || !groupMeta?.current_revision || !groupMeta.author_epub_key) return;
    setDraftStage('staging');
    setDraftError(null);
    try {
      const buf = await downloadBlob(groupMeta.author_epub_key, activeGroupId);
      const filename = groupMeta.author_epub_key.split('/').pop() || 'manuscript.epub';
      const ingested = await mediaClient.ingestDocument(new Uint8Array(buf), filename);
      if (ingested.cts_hash !== groupMeta.current_revision.cts_hash) {
        throw new Error('Downloaded manuscript does not match the current draft.');
      }
      const newDoc = await mediaClient.readCanonicalDocument(ingested.opfs_cts_path);
      const prior = await storageClient.getVisibleAnnotations({
        local_doc_hash: doc.cts_hash,
        group_id: activeGroupId,
        current_user_id: userId,
        start_block: 0,
        end_block: doc.total_blocks,
        debrief_mode: true,
      });
      const summary = migrateAnnotationsToDraft(prior, newDoc);
      setDraftPreview({ newDoc, ingested, summary });
      setDraftStage('preview');
    } catch (err) {
      setDraftError(
        err instanceof Error ? err.message : 'Could not download the new draft — your current draft is untouched.'
      );
      setDraftStage('idle');
    }
  }

  async function applyDraftUpdate() {
    if (!doc || !draftPreview || !groupMeta) return;
    setDraftError(null);
    try {
      const { ingested, summary, newDoc } = draftPreview;
      await storageClient.upsertDocument({
        cts_hash: ingested.cts_hash,
        title: ingested.title,
        opfs_cts_path: ingested.opfs_cts_path,
        total_blocks: ingested.total_blocks,
        shingle_signature: ingested.shingle_signature,
        from_circle: true,
      });
      await storageClient.upsertDocumentMeta({
        cts_hash: ingested.cts_hash,
        author: ingested.author ?? null,
        language: ingested.language ?? null,
        cover_asset_id: ingested.cover_asset_id ?? null,
      });
      await indexDocumentText(storageClient, ingested.cts_hash, newDoc);
      // Carry own notes onto the new draft where their anchor still resolves.
      for (const item of summary.items) {
        if (item.classification === 'resolved_or_removed') continue;
        await storageClient.saveAnnotation({
          ...item.annotation,
          local_doc_hash: ingested.cts_hash,
          ...localPassageFields(item.resolved),
          sync_status: 'local',
        });
      }
      setSavedGroupForDoc(ingested.cts_hash, activeGroupId);
      window.location.hash = `#read/${encodeURIComponent(ingested.cts_hash)}`;
    } catch (err) {
      setDraftError(
        err instanceof Error ? err.message : 'Could not switch drafts — your current draft is untouched.'
      );
    }
  }
  const [showFinalForm, setShowFinalForm] = useState(false);
  useEffect(() => {
    if (!isSyncedGroup) {
      setCheckpoints([]);
      setBetaForms([]);
      return;
    }
    let active = true;
    // Parked features (Simplicity audit): skip each fetch while its flag is off.
    if (FEATURES.checkpoints) {
      void listGroupCheckpoints(activeGroupId)
        .then((list) => {
          if (active) setCheckpoints(list);
        })
        .catch(() => {});
    }
    if (FEATURES.authorBeta) {
      void listBetaForms(activeGroupId)
        .then((list) => {
          if (active) setBetaForms(list);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [isSyncedGroup, activeGroupId]);

  // Every synced Circle can host chapter polls, not only author_beta Circles.
  const activeCheckpoint =
    isSyncedGroup && FEATURES.checkpoints
      ? checkpoints.find(
          (cp) => cp.chapter_index === activeChapterIndex && !dismissedCheckpoints.has(cp.id)
        ) ?? null
      : null;
  // Card queue: forms take precedence over polls at the same chapter end.
  const activeForm =
    isSyncedGroup && FEATURES.authorBeta
      ? betaForms.find(
          (f) =>
            f.kind === 'chapter' &&
            f.chapter_index === activeChapterIndex &&
            !dismissedForms.has(f.id) &&
            !isBetaFormDone(f.id, userId)
        ) ?? null
      : null;
  const finalForm =
    FEATURES.authorBeta && isSyncedGroup && groupMeta?.mode === 'author_beta'
      ? betaForms.find(
          (f) => f.kind === 'final' && !dismissedForms.has(f.id) && !isBetaFormDone(f.id, userId)
        ) ?? null
      : null;
  const isHost =
    groupMeta?.host_user_id != null &&
    (groupMeta.host_user_id === userId || groupMeta.host_user_id === me?.user?.id);

  const bookTitle = doc?.title ?? docMeta.title;
  const isPaginated = prefs.readingMode === 'paginated';
  const chapterStartBlock = chapterBlocks[0]?.block_index ?? 0;
  const chapterEndBlock = chapterBlocks[chapterBlocks.length - 1]?.block_index ?? 0;
  const paginatedThread =
    isPaginated && activeThread
      ? activeThread.annotationIds.flatMap((id) => annotationsById.get(id) ?? [])
      : [];
  const closeThread = useCallback(() => setActiveThread(null), []);
  const handleDockModeChange = useCallback((mode: DockMode) => {
    setDockModalOpen(mode !== 'menu');
  }, []);

  const cancelSelection = useCallback(() => {
    lastDismissAtRef.current = performance.now();
    setDockModalOpen(false);
    clearActiveSwipeHighlight();
    clearNativeSelection();
    setSelection(null);
  }, []);

  const endingOpen = hasEnding && nav.ending !== 'closed';

  // How far through this chapter, 0 at the start and 1 at the end in both reading modes.
  // Before the open chapter's pages are counted, the saved spot stands in, so a placeholder
  // page count never reads as the end of the book and never sets off the finished message.
  const savedChapterRatio =
    position?.chapterIndex === activeChapterIndex ? position.chapterRatio : 0;
  const chapterFraction = endingOpen
    ? 1
    : isPaginated
    ? !nav.pagesMeasured
      ? savedChapterRatio
      : nav.totalPages > 1
        ? nav.currentPage / (nav.totalPages - 1)
        : 1
    : position?.chapterIndex === activeChapterIndex
      ? position.chapterRatio
      : 0;
  const currentProgressPct = doc
    ? computeProgressPct(doc.blocks, activeChapterIndex, chapterFraction)
    : 0;

  // Lets the position flush record the percent shown here, including the paginated last page.
  useEffect(() => {
    if (!doc) return;
    // An unmeasured page count is a guess; the save falls back to the saved spot instead.
    progressPctRef.current = isPaginated && !nav.pagesMeasured ? null : currentProgressPct;
  }, [doc, currentProgressPct, progressPctRef, isPaginated, nav.pagesMeasured]);

  // The finished card celebrates what this reader actually left in the book.
  const bookHighlights = useMemo(() => {
    let count = 0;
    for (const ann of annotationsById.values()) {
      if (ann.type === 'highlight') count += 1;
    }
    return count;
  }, [annotationsById]);

  const favoriteHighlight = useMemo(() => {
    let best: VisibleAnnotation | null = null;
    for (const ann of annotationsById.values()) {
      if (ann.type !== 'highlight' || !isOwnAnnotation(ann, userId, getOwnUserIds())) continue;
      if (!best || ann.created_at > best.created_at) best = ann;
    }
    return (best && passageText(best).trim()) || null;
  }, [annotationsById, userId]);

  // Count each block's words once per book; page turns then only add numbers.
  const blockWordCounts = useMemo(
    () => (doc ? doc.blocks.map((block) => countWords(block.text)) : []),
    [doc]
  );

  // For the share card, at the usual speed: how fast someone reads is not ours to publish.
  const bookReadingMinutes = useMemo(() => {
    if (!doc) return 0;
    const words = blockWordCounts.reduce((total, count) => total + count, 0);
    return estimateReadingMinutes(words);
  }, [doc, blockWordCounts]);

  const refreshBookmarks = useCallback(async () => {
    if (!doc || typeof storageClient.listBookmarks !== 'function') return;
    try {
      const list = await storageClient.listBookmarks({ cts_hash: doc.cts_hash });
      setBookmarks(list);
    } catch {
      // Bookmarks stay as they are when storage is unavailable.
    }
  }, [doc]);

  useEffect(() => {
    void refreshBookmarks();
  }, [refreshBookmarks]);

  const currentBlockIndex = position?.blockIndex ?? highWaterBlock;
  const currentBlock = useMemo(
    () => doc?.blocks.find((b) => b.block_index === currentBlockIndex) ?? null,
    [doc, currentBlockIndex]
  );
  const isCurrentBookmarked = bookmarks.some((b) => b.block_index === currentBlockIndex);

  // Count time and progress toward the daily streak while the tab is visible, flushing
  // every 30 seconds and again when the book closes.
  useEffect(() => {
    if (!doc) return;
    if (typeof storageClient.recordReadingActivity !== 'function') return;
    const tracker = readActivityRef.current;
    tracker.seconds = 0;
    tracker.blocks = 0;
    tracker.lastBlock = null;
    tracker.lastTick = Date.now();

    const flush = () => {
      if (tracker.seconds <= 0 && tracker.blocks <= 0) return;
      const seconds = tracker.seconds;
      const blocks = tracker.blocks;
      tracker.seconds = 0;
      tracker.blocks = 0;
      void storageClient
        .recordReadingActivity({
          day_key: toLocalDayKey(),
          seconds_delta: seconds,
          blocks_delta: blocks,
        })
        .catch(() => {
          // A failed flush is dropped; the next one starts clean.
        });
    };
    const accumulate = (visible: boolean) => {
      const now = Date.now();
      if (visible) tracker.seconds += Math.max(0, Math.floor((now - tracker.lastTick) / 1000));
      tracker.lastTick = now;
    };
    const tick = () => {
      accumulate(document.visibilityState === 'visible');
      flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        tracker.lastTick = Date.now();
        return;
      }
      accumulate(true);
      flush();
    };

    const onPageHide = () => {
      accumulate(document.visibilityState === 'visible');
      flush();
    };
    const timer = window.setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      accumulate(document.visibilityState === 'visible');
      flush();
    };
  }, [doc]);

  useEffect(() => {
    if (!doc) return;
    const tracker = readActivityRef.current;
    if (tracker.lastBlock === null) {
      tracker.lastBlock = currentBlockIndex;
      return;
    }
    if (currentBlockIndex > tracker.lastBlock) {
      tracker.blocks += currentBlockIndex - tracker.lastBlock;
    }
    tracker.lastBlock = currentBlockIndex;
  }, [doc, currentBlockIndex]);

  // Read-aloud follows the page and the page follows read-aloud. `followedPageRef` is the
  // page read-aloud last showed (page -1: any page of that chapter, while a chapter change
  // it asked for lands). Any other page change while playing is the reader's own turn.
  const followedPageRef = useRef<{ chapter: number; page: number } | null>(null);
  const lastFollowRef = useRef<string | null>(null);
  const readingModeRef = useRef(prefs.readingMode);
  readingModeRef.current = prefs.readingMode;
  const showPageAtRef = useRef(nav.showPageAt);
  showPageAtRef.current = nav.showPageAt;
  const activeChapterRef = useRef(activeChapterIndex);
  activeChapterRef.current = activeChapterIndex;

  /** Turn to (or scroll to) where `rect` is, so the words being spoken are on screen. */
  const bringReadAloudIntoView = useCallback((rect: { left: number; top: number; bottom: number }) => {
    if (readingModeRef.current === 'paginated') {
      const page = showPageAtRef.current(rect.left);
      if (page !== null) followedPageRef.current = { chapter: activeChapterRef.current, page };
      return;
    }
    // The spoken line stays clear of the read-aloud bar as well as the bottom of the screen.
    const bar = document.querySelector('[aria-label="Read aloud controls"]');
    const barTop = bar ? bar.getBoundingClientRect().top - 16 : window.innerHeight;
    const bottomLimit = Math.min(window.innerHeight - READ_ALOUD_TOP_PX, barTop);
    if (rect.top < READ_ALOUD_TOP_PX || rect.bottom > bottomLimit) {
      window.scrollBy({ top: rect.top - READ_ALOUD_TOP_PX - 16, behavior: scrollBehavior() });
    }
  }, []);

  // A sentence that runs onto the next page turns it at the word that crosses over, and
  // the active word highlight glides across the sentence as audio plays.
  readAloudWordRef.current = (blockIndex, charIndex) => {
    const el = canvasEl?.querySelector(`[data-block-index="${blockIndex}"]`);
    if (!el) return;
    const block = doc?.blocks.find((candidate) => candidate.block_index === blockIndex);
    const wordSpan = block ? wordSpanAt(block.text, charIndex) : null;
    if (wordSpan) {
      const wordRange = rangeForOffsets(el, wordSpan.start, wordSpan.end);
      if (wordRange) setReadAloudWordHighlight(wordRange);
    }
    const rect = charRect(el, charIndex);
    if (rect) bringReadAloudIntoView(rect);
  };

  // Highlight exactly the sentence being spoken and keep it on screen.
  useEffect(() => {
    const active = readAloud.activeRange;
    if (!active) {
      lastFollowRef.current = null;
      followedPageRef.current = null;
      clearReadAloudHighlight();
      return;
    }
    if (!doc || loading) return;
    if (active.chapterIndex !== activeChapterIndex) {
      const key = `chapter:${active.chapterIndex}:${active.blockIndex}`;
      if (lastFollowRef.current === key) return;
      lastFollowRef.current = key;
      followedPageRef.current = { chapter: active.chapterIndex, page: -1 };
      nav.jumpToLocation(active.chapterIndex, active.blockIndex);
      return;
    }
    // Reflow (such as the bar opening) can move the sentence to another page: follow it again.
    const key = `${active.blockIndex}:${active.start}:${nav.layoutVersion}`;
    if (lastFollowRef.current === key) return;
    // A tick later, so a page resolved for a new chapter has been applied first (a timer, not
    // a frame, so it still runs while the tab is in the background). The key is recorded only
    // once it runs: a re-render that cancels it schedules it again.
    const timer = window.setTimeout(() => {
      const el = canvasEl?.querySelector(`[data-block-index="${active.blockIndex}"]`);
      const range = el ? rangeForOffsets(el, active.start, active.end) : null;
      if (!range) return;
      lastFollowRef.current = key;
      clearReadAloudWordHighlight();
      setReadAloudHighlight(range);
      const rect = firstRangeRect(range);
      if (rect) bringReadAloudIntoView(rect);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    readAloud.activeRange,
    doc,
    loading,
    activeChapterIndex,
    canvasEl,
    nav.jumpToLocation,
    nav.layoutVersion,
    bringReadAloudIntoView,
  ]);

  useEffect(() => clearReadAloudHighlight, []);

  /** The first word on screen, where reading starts. */
  const findReadAloudStartPoint = useCallback((): ReadAloudStartPoint | null => {
    if (!doc || !canvasEl) return null;
    const readable = new Set(
      chapterBlocks.filter(isReadableBlock).map((block) => block.block_index)
    );
    const viewport =
      prefs.readingMode === 'paginated'
        ? {
            mode: 'paginated' as const,
            currentPage: nav.currentPage,
            stride: (canvasEl.parentElement?.clientWidth ?? 0) + PAGE_GAP_PX,
          }
        : { mode: 'scroll' as const, topOffset: READ_ALOUD_TOP_PX };
    return findReadAloudStart(canvasEl, viewport, (index) => readable.has(index));
  }, [doc, canvasEl, chapterBlocks, prefs.readingMode, nav.currentPage]);

  const threadCoversText = paginatedThread.length > 0 && marginWidth === 0;
  const readingPace = useReadingPace({
    ready: Boolean(doc && canvasEl) && !loading && (!isPaginated || nav.pagesMeasured),
    paused:
      activeSheet !== 'none' ||
      Boolean(selection || noteKey || lightboxImage || shareCard) ||
      threadCoversText ||
      endingOpen,
    unsure: readAloud.status !== 'idle' || (Boolean(activeThread) && !threadCoversText),
    mode: prefs.readingMode,
    layout: [
      nav.layoutVersion,
      prefs.fontFamily,
      prefs.fontSize,
      prefs.lineHeight,
      prefs.margins,
      prefs.bookIndent,
    ].join(),
    chapter: currentChapterNumber,
    page: nav.currentPage,
    pages: nav.totalPages,
    ending: endingOpen,
    findWords: () => {
      if (!doc || !canvasEl) return null;
      const point = endingOpen ? null : findReadAloudStartPoint();
      let words = 0;
      for (let i = 0; i < doc.blocks.length; i++) {
        const block = doc.blocks[i];
        // Nothing more to read on this page: the reader is at the chapter's end.
        if (!point && block.chapter_index > activeChapterIndex) break;
        if (point && block.block_index >= point.blockIndex) {
          return words + countWords(block.text.slice(0, point.charOffset));
        }
        words += blockWordCounts[i];
      }
      return words;
    },
  });

  // Time left covers the first word on screen to the end of the chapter and of the book.
  // Until the page has come to rest, the start of its first passage stands in.
  const remainingWords = useMemo(() => {
    if (!doc) return { chapter: 0, book: 0 };
    let before = 0;
    let toChapterEnd = 0;
    let total = 0;
    doc.blocks.forEach((block, i) => {
      total += blockWordCounts[i];
      if (block.block_index < currentBlockIndex) before += blockWordCounts[i];
      if (block.chapter_index <= activeChapterIndex) toChapterEnd += blockWordCounts[i];
    });
    const { place } = readingPace;
    const here = place?.chapter === currentChapterNumber ? place.words : before;
    return { chapter: Math.max(0, toChapterEnd - here), book: Math.max(0, total - here) };
  }, [
    doc,
    blockWordCounts,
    activeChapterIndex,
    currentBlockIndex,
    currentChapterNumber,
    readingPace.place,
  ]);

  const startReadAloudHere = useCallback(() => {
    const point = findReadAloudStartPoint();
    followedPageRef.current = { chapter: activeChapterIndex, page: nav.currentPage };
    if (point) readAloud.start(point.blockIndex, point.charOffset);
    else readAloud.start(chapterStartBlock);
  }, [findReadAloudStartPoint, readAloud, activeChapterIndex, nav.currentPage, chapterStartBlock]);

  // Turning the page by hand while listening moves the reading to the top of the new page.
  const readAloudPlaying = readAloud.status === 'playing';
  const seenLayoutVersionRef = useRef(nav.layoutVersion);
  useEffect(() => {
    const reflowed = seenLayoutVersionRef.current !== nav.layoutVersion;
    seenLayoutVersionRef.current = nav.layoutVersion;
    if (!readAloudPlaying || prefs.readingMode !== 'paginated' || loading) return;
    const followed = followedPageRef.current;
    if (!followed) return;
    if (followed.chapter === activeChapterIndex) {
      if (followed.page === nav.currentPage) return;
      // The chapter read-aloud asked for is still settling; its follow records the page.
      if (followed.page === -1) return;
      // The page moved because the text reflowed, not because the reader turned it; the
      // follow effect brings the spoken sentence back into view.
      if (reflowed) return;
    }
    // A tick later, once the turned page is laid out.
    const timer = window.setTimeout(() => startReadAloudHere(), 0);
    return () => window.clearTimeout(timer);
    // Only page and chapter changes matter here; startReadAloudHere reads the latest layout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav.currentPage, nav.layoutVersion, activeChapterIndex, readAloudPlaying, prefs.readingMode, loading]);

  const toggleReadAloud = useCallback(() => {
    nav.setEnding('closed');
    if (readAloud.status === 'idle') startReadAloudHere();
    else readAloud.stop();
  }, [nav.setEnding, readAloud, startReadAloudHere]);

  const toggleCurrentBookmark = useCallback(async () => {
    if (!doc || !currentBlock || typeof storageClient.toggleBookmark !== 'function') return;
    const snippet = currentBlock.text.replace(/\s+/g, ' ').trim().slice(0, 160);
    try {
      const result = await storageClient.toggleBookmark({
        cts_hash: doc.cts_hash,
        block_index: currentBlock.block_index,
        chapter_index: currentBlock.chapter_index,
        chapter_title: currentChapter?.title ?? currentBlock.chapter_title ?? null,
        snippet,
      });
      setBookmarks((prev) => {
        const rest = prev.filter((b) => b.block_index !== currentBlock.block_index);
        if (!result.bookmarked || !result.bookmark) return rest;
        return [...rest, result.bookmark].sort((a, b) => a.block_index - b.block_index);
      });
    } catch {
      // A failed toggle leaves the list untouched.
    }
  }, [doc, currentBlock, currentChapter?.title]);

  const {
    toast,
    created: offerCreated,
    remove: removeAnnotations,
    undo: undoLast,
    dismiss: dismissToast,
  } = useAnnotationUndo({
    onChanged: bumpAnnotations,
    // A note from outside this circle goes back where it came from, never into this one.
    publish: (ann) =>
      ann.group_id === activeGroupId ? void syncOutgoingAnnotation(ann) : publishNoteToCircle(ann),
    retract: (ann) =>
      ann.group_id === activeGroupId ? void syncOutgoingDeletion(ann) : retractNoteFromCircle(ann),
  });

  const bookEnding = useBookEnding({
    open: endingOpen,
    doc,
    docMeta,
    chapters: chapterList,
    groupId: activeGroupId,
    userId,
    accountId: me?.user?.id,
    isSyncedGroup,
    mustSignIn: isGuest && isSyncedGroup,
    onRequireAuth,
    annotationsById,
    syncNow,
    onChanged: bumpAnnotations,
    publish: syncOutgoingAnnotation,
    remove: removeAnnotations,
  });
  // The book is over, and reading on would turn the page back.
  const stopReadAloud = readAloud.stop;
  useEffect(() => {
    if (endingOpen) stopReadAloud();
  }, [endingOpen, stopReadAloud]);

  const canDelete = useCallback(
    (ann: VisibleAnnotation) => isOwnAnnotation(ann, userId, getOwnUserIds()),
    [userId]
  );

  const canAnswer = useCallback(
    (ann: VisibleAnnotation) => ann.group_id === activeGroupId,
    [activeGroupId]
  );
  const outsideCircle = useCallback(
    (ann: VisibleAnnotation) => {
      if (!isSyncedGroup || canAnswer(ann) || !canDelete(ann)) return null;
      return ann.group_id === DEFAULT_GROUP_ID ? 'private' : 'other-circle';
    },
    [isSyncedGroup, canAnswer, canDelete]
  );

  const handleReply = useCallback(
    async (parent: VisibleAnnotation, bodyText: string) => {
      if (!doc || !canAnswer(parent)) return false;
      if (isGuest) {
        onRequireAuth?.('Sign in free to reply in a Circle.');
        return false;
      }
      const now = Date.now();
      const hlc = tickLocalHlc(now);
      const reply: Annotation = {
        id: globalThis.crypto.randomUUID(),
        doc_hash: doc.cts_hash,
        group_id: activeGroupId,
        author_id: userId,
        type: 'comment',
        anchor: parent.anchor,
        // A reply is about the same passage; it is signed for itself when sent.
        ...(parent.continuation ? { continuation: parent.continuation } : {}),
        body_text: bodyText,
        created_at: now,
        updated_at: now,
        hlc,
        parent_id: parent.id,
      };
      await storageClient.saveAnnotation({
        ...reply,
        sync_status: 'local',
        local_doc_hash: doc.cts_hash,
        local_block_index: parent.local_block_index,
        local_start_offset: parent.local_start_offset,
        local_end_offset: parent.local_end_offset,
        local_continuation: parent.local_continuation,
        resolution_status: parent.resolution_status,
      });
      setActiveThread((prev) =>
        prev ? { ...prev, annotationIds: [...prev.annotationIds, reply.id] } : prev
      );
      bumpAnnotations();
      void syncOutgoingAnnotation(reply);
      return true;
    },
    [doc, activeGroupId, userId, bumpAnnotations, syncOutgoingAnnotation, isGuest, onRequireAuth, canAnswer]
  );

  const handleToggleReaction = useCallback(
    async (ann: VisibleAnnotation, emoji: string) => {
      if (!canAnswer(ann)) return;
      if (isGuest) {
        onRequireAuth?.('Sign in free to react to notes in a Circle.');
        return;
      }
      const now = Date.now();
      // A reaction update must win LWW over the annotation's previous version.
      const hlc = nextLocalHlcAbove(ann.hlc, now);
      const updated = await storageClient.toggleReaction({
        annotation_id: ann.id,
        user_id: userId,
        emoji,
        hlc,
        updated_at: now,
      });
      bumpAnnotations();
      if (updated) {
        void syncOutgoingAnnotation(updated);
      }
    },
    [userId, bumpAnnotations, syncOutgoingAnnotation, isGuest, onRequireAuth, canAnswer]
  );

  const isSealed = useCallback(
    (ann: VisibleAnnotation) => {
      if (ann.unlock_at_block == null) return false;
      if (isOwnAnnotation(ann, userId, getOwnUserIds())) return false;
      return highWaterBlock < ann.unlock_at_block;
    },
    [userId, highWaterBlock]
  );

  const openShareCard = useCallback((payload: ShareCardQuotePayload) => {
    setShareCard({ mode: 'quote', ...payload });
  }, []);

  const threadActions = useMemo(
    () => ({
      canDelete,
      canAnswer,
      outsideCircle,
      onDelete: (ann: VisibleAnnotation) => {
        // The sheet traps focus, so close it to leave Undo reachable.
        if (isPaginated && marginWidth === 0) setActiveThread(null);
        void removeAnnotations([ann]);
      },
      onReply: handleReply,
      onToggleReaction: handleToggleReaction,
      onShareCard: openShareCard,
      currentUserId: userId,
      isSealed,
    }),
    [
      canDelete,
      canAnswer,
      outsideCircle,
      isPaginated,
      marginWidth,
      removeAnnotations,
      handleReply,
      handleToggleReaction,
      openShareCard,
      userId,
      isSealed,
    ]
  );

  /** A tap on the reader's own plain highlight offers a small menu, not an empty thread. */
  const toggleThread = (next: ActiveThreadState | null, from?: HTMLElement) => {
    const anns = next?.annotationIds.flatMap((id) => annotationsById.get(id) ?? []) ?? [];
    const fromMark = from?.tagName === 'MARK';
    const plain =
      anns.length > 0 &&
      anns.every((a) => a.type === 'highlight' && canDelete(a)) &&
      // The keyboard trigger covers a whole block, where several highlights need a list.
      (fromMark || anns.length === 1);
    const note = plain ? anns[0] : undefined;
    const anchor =
      note && doc
        ? extractCtsAnchor(
            doc,
            note.local_block_index,
            note.local_start_offset,
            note.local_end_offset
          )
        : null;
    // The rest of the passage, so Copy and a new note keep the whole of it.
    const continuation = (note?.local_continuation ?? []).flatMap(
      (piece) =>
        (doc &&
          extractCtsAnchor(doc, piece.block_index, piece.start_offset, piece.end_offset)) ??
        []
    );
    if (!anchor || !from) {
      setActiveThread(next);
      return;
    }
    const { top, bottom, left, right, width, height } = from.getBoundingClientRect();
    clearActiveSwipeHighlight();
    clearNativeSelection();
    setActiveThread(null);
    setSelection({
      anchor,
      ...(continuation.length > 0 ? { continuation } : {}),
      source: 'highlight',
      rect: { top, bottom, left, right, width, height },
      viaKeyboard: !fromMark,
      highlights: anns,
    });
  };

  const selectBlock = (blockIndex: number, element: HTMLElement) => {
    const block = doc?.blocks.find((b) => b.block_index === blockIndex);
    const anchor = doc && block && extractCtsAnchor(doc, blockIndex, 0, block.text.length);
    if (!anchor) return;
    // Focus moves to the menu, so mark the passage the menu is about.
    highlightPassage(element);
    const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
    setSelection({
      anchor,
      source: 'keyboard',
      rect: { top, bottom, left, right, width, height },
      viaKeyboard: true,
    });
  };

  const goToChapter = (chapter: ChapterNavTarget, finishedCurrent: boolean) => {
    if (finishedCurrent) void markChapterRead();
    nav.jumpToLocation(chapter.chapter_index);
  };

  const leaveForShelf = () => {
    clearActiveSwipeHighlight();
    clearNativeSelection();
    onBack();
  };

  const ending = hasEnding && (
    <BookEnding
      view={nav.ending}
      prefs={shownPrefs}
      bookTitle={bookTitle}
      finished={bookEnding.finished}
      mine={bookEnding.mine}
      friends={bookEnding.friends}
      elsewhere={bookEnding.elsewhere}
      shared={isSyncedGroup}
      draft={bookEnding.draft}
      onDraft={bookEnding.setDraft}
      onLeave={bookEnding.leave}
      marks={bookEnding.marks}
      chapters={chapterList}
      isOwn={bookEnding.isOwn}
      isSealed={isSealed}
      onOpenMark={(mark) => {
        const target = doc?.blocks.find((b) => b.block_index === mark.blockIndex);
        if (target) pulseBlock(target.chapter_index, target.block_index);
      }}
      onView={nav.setEnding}
      onShare={() =>
        setShareCard({
          mode: 'finished',
          highlightCount: bookHighlights,
          readingMinutes: bookReadingMinutes,
          favoriteQuote: favoriteHighlight,
        })
      }
      onShelf={leaveForShelf}
      extra={
        finalForm && (
          <button type="button" onClick={() => setShowFinalForm(true)}>
            Beta feedback
          </button>
        )
      }
    />
  );

  return (
    <RosterContext.Provider value={namedRoster}>
    <ThreadActionsContext.Provider value={threadActions}>
    <div
      style={{ backgroundColor: 'var(--reader-bg)', color: 'var(--reader-text)' }}
      className={`${isPaginated ? 'h-dvh overflow-hidden' : 'min-h-dvh'} transition-colors duration-200 marge-theme-${shownTheme}`}
    >
      <ReaderChrome
        visible={chromeVisible || activeSheet !== 'none'}
        bare={endingOpen}
        selectionActive={Boolean(selection)}
        readingMode={prefs.readingMode}
        bookTitle={bookTitle}
        chapterTitle={currentChapter?.title}
        hideRunningTitle={
          classifyFrontMatterChapter(currentChapter?.title, chapterBlocks) === 'epigraph' &&
          isTitleEchoOfOpening(currentChapter?.title, chapterBlocks)
        }
        currentPage={nav.currentPage}
        totalPages={nav.totalPages}
        progressPct={currentProgressPct}
        chapterNumber={currentChapterNumber}
        chapterFraction={chapterFraction}
        hasChapters={chapterList.length > 1}
        hasReturnLocation={nav.hasReturnLocation}
        quietReturn={nav.turnedSinceJump}
        syncStatus={connectionStatus}
        hasActiveGroup={isSyncedGroup}
        isBookmarked={isCurrentBookmarked}
        onToggleBookmark={() => void toggleCurrentBookmark()}
        listening={readAloud.status !== 'idle'}
        readAloudSupported={readAloud.supported}
        onToggleListen={toggleReadAloud}
        remainingChapterWords={remainingWords.chapter}
        remainingBookWords={remainingWords.book}
        readingWpm={readingPace.wpm}
        onBack={leaveForShelf}
        onOpenToc={() => setActiveSheet('toc')}
        onOpenTypography={() => setActiveSheet('typography')}
        onOpenGroup={() => setActiveSheet('group')}
        onOpenCircle={() => setActiveSheet('circle')}
        onOpenSearch={() => setActiveSheet('search')}
        commentaryEnabled={commentary.enabled}
        onToggleCommentary={() => commentary.setEnabled((v) => !v)}
        onScrubPage={nav.handleScrubPage}
        onReturnToPreviousSpot={nav.returnToPreviousSpot}
        onDismissReturnLocation={nav.dismissReturnLocation}
      />

      <ReaderCanvas
        loading={loading}
        loadError={loadError}
        hasDoc={Boolean(doc)}
        chapterTitle={currentChapter?.title}
        language={doc?.language}
        activeChapterIndex={activeChapterIndex}
        chapterBlocks={chapterBlocks}
        prefs={shownPrefs}
        assetUrls={assetUrls}
        annotationsById={justTheBook ? NO_ANNOTATIONS : pageNotesById}
        annotationsByBlock={justTheBook ? NO_BLOCK_ANNOTATIONS : pageNotesByBlock}
        marginWidth={marginWidth}
        ending={ending}
        endingView={nav.ending}
        onOpenEnding={nav.openEnding}
        activeThread={activeThread}
        hasSelection={Boolean(selection)}
        isLegacyDoc={Boolean(doc && (doc.cts_version ?? 1) < CTS_SCHEMA_VERSION)}
        legacyBannerDismissed={legacyBannerDismissed}
        currentPage={nav.currentPage}
        animateTurn={nav.animateTurn}
        keyboardEnabled={
          activeSheet === 'none' &&
          !selection &&
          !lightboxImage &&
          !noteKey &&
          (paginatedThread.length === 0 || marginWidth > 0)
        }
        pendingPageTargetRef={nav.pendingPageTargetRef}
        wasRecentSwipe={wasRecentSelectionGesture}
        pulsedBlockIndex={pulsedBlockIndex}
        activeReadBlockIndex={canHighlightSentences() ? null : readAloud.activeBlockIndex}
        reserveBottomBar={readAloud.status !== 'idle' || !hintDismissed}
        onCanvasRef={setCanvasEl}
        onCenterTap={() => setChromeVisible((prev) => !prev)}
        onTurnStart={hideChrome}
        onTurnPage={(delta) => nav.handleTurnPage(delta, false)}
        onPageMetricsChange={nav.handlePageMetricsChange}
        onAdvanceProgress={advanceProgressToBlock}
        onToggleThread={toggleThread}
        onJumpToLocation={nav.jumpToLocation}
        onOpenLightbox={setLightboxImage}
        onOpenNote={setNoteKey}
        positionRef={positionRef}
        onPositionChange={reportPosition}
        prevChapter={prevChapter}
        nextChapter={nextChapter}
        prevChapterBlocks={prevChapterBlocks}
        nextChapterBlocks={nextChapterBlocks}
        onGoToChapter={goToChapter}
        onSelectBlock={selectBlock}
        onDismissLegacyBanner={() => setLegacyBannerDismissed(true)}
      />

      {marginWidth > 0 &&
        !chromeVisible &&
        activeSheet === 'none' &&
        !selection &&
        !endingOpen &&
        (justTheBook || pageNotesById.size > 0) && (
          <button
            type="button"
            onClick={() => {
              setActiveThread(null);
              updatePrefs({ justTheBook: !justTheBook });
            }}
            style={{ top: 'env(safe-area-inset-top, 0px)', color: 'var(--reader-muted)' }}
            className="marge-hover fixed right-4 z-20 min-h-[44px] rounded-xl px-2.5 text-[13px] font-medium cursor-pointer"
          >
            {justTheBook ? 'Show friends’ notes' : 'Just the book'}
          </button>
        )}

      {/* Everything else that opens at the bottom of the screen comes before the tip. */}
      {!hintDismissed &&
        doc &&
        !chromeVisible &&
        activeSheet === 'none' &&
        !selection &&
        !toast &&
        !endingOpen &&
        !unsealedToast &&
        readAloud.status === 'idle' &&
        (!nav.hasReturnLocation || nav.turnedSinceJump) && (
          <ReaderTip
            mode={prefs.readingMode}
            onDismiss={() => {
              setHintDismissed(true);
              try { window.localStorage.setItem(HINT_DISMISSED_KEY, '1'); } catch { /* ignore */ }
            }}
          />
        )}

      <TocSheet
        open={activeSheet === 'toc'}
        bookTitle={bookTitle}
        toc={doc?.toc}
        chapters={chapterList}
        activeChapterIndex={activeChapterIndex}
        highWaterBlock={highWaterBlock}
        progressPct={currentProgressPct}
        bookmarks={bookmarks}
        onClose={() => setActiveSheet('none')}
        onSelectEntry={(ch, blk, anchor) => {
          // An entry without a block goes to its chapter's first block, which is what the guard checks.
          const guardBlock = blk ?? chapterList.find((c) => c.chapter_index === ch)?.start_block ?? 0;
          shieldGuard.requestJump(guardBlock, isSyncedGroup, () =>
            nav.jumpToLocation(ch, blk, anchor, true)
          );
        }}
        onSelectBookmark={(bookmark) => {
          setActiveSheet('none');
          shieldGuard.requestJump(bookmark.block_index, isSyncedGroup, () =>
            nav.jumpToLocation(bookmark.chapter_index, bookmark.block_index, undefined, true)
          );
        }}
        onDeleteBookmark={(bookmark) => {
          if (typeof storageClient.deleteBookmark !== 'function') return;
          void storageClient
            .deleteBookmark({ id: bookmark.id })
            .then(() => refreshBookmarks())
            .catch(() => {});
        }}
      />

      <TypographySheet
        open={activeSheet === 'typography'}
        prefs={prefs}
        onClose={() => setActiveSheet('none')}
        onUpdatePrefs={updatePrefs}
      />

      {!isGuest && activeSheet === 'none' && !docMeta.sample_id && (
        <NextBookOffer
          key={docMeta.cts_hash}
          ctsHash={docMeta.cts_hash}
          userId={userId}
          addedAt={docMeta.created_at}
          begun={docMeta.high_water_block > 0}
          onChoose={() => {
            setAskAlong(true);
            setActiveSheet('group');
          }}
        />
      )}

      {activeSheet === 'group' && (
        <Suspense fallback={null}>
          <GroupSheet
            open
            askAlong={askAlong}
            onClose={() => {
              setAskAlong(false);
              setActiveSheet('none');
            }}
            userId={userId}
            documents={[docMeta]}
            targetDoc={docMeta}
            activeGroupId={activeGroupId}
            onGroupCreated={(group) => onGroupChanged?.(group.id)}
            onGroupCleared={() => onGroupCleared?.()}
            onNotesBrought={bumpAnnotations}
            me={me}
            onRequireAuth={onRequireAuth}
            onRequireUpgrade={onRequireUpgrade}
          />
        </Suspense>
      )}

      {activeSheet === 'circle' && (
        <CircleSheet
          open
          onClose={() => setActiveSheet('none')}
          doc={doc}
          groupId={activeGroupId}
          isSyncedGroup={isSyncedGroup}
          connectionStatus={connectionStatus}
          chapterTitle={currentChapter?.title ?? bookTitle}
          chapterStartBlock={chapterStartBlock}
          chapterEndBlock={chapterEndBlock}
          highWaterBlock={highWaterBlock}
          annotationsByBlock={circleNotesByBlock}
          isSealed={isSealed}
          roster={roster}
          earlierNotes={
            isSyncedGroup && (
              <BringMargin
                ctsHash={docMeta.cts_hash}
                groupId={activeGroupId}
                userId={userId}
                onRequireAuth={
                  isGuest
                    ? () => onRequireAuth?.('Sign in free to leave your notes in a Circle.')
                    : undefined
                }
                onBrought={bumpAnnotations}
              />
            )
          }
          onInvite={() => setActiveSheet('group')}
          onOpenNote={(blockIndex) => {
            setActiveSheet('none');
            shieldGuard.requestLocalFocus(blockIndex, undefined, () => {});
          }}
        />
      )}

      {selection && (
        <ActionDock
          // Keep the dock mounted across native handle adjustments; only remount when toggling mode target.
          key={selection.highlights ? 'existing' : 'new'}
          selection={selection}
          groupId={activeGroupId}
          authorId={userId}
          hasE2eeKey={hasE2eeKey}
          onModeChange={handleDockModeChange}
          onSaved={(saved) => {
            setDockModalOpen(false);
            clearActiveSwipeHighlight();
            clearNativeSelection();
            setSelection(null);
            offerCreated(saved);
            // Never let what the reader just made vanish as they save it.
            if (justTheBook) updatePrefs({ justTheBook: false });
          }}
          onCancel={cancelSelection}
          onRemoveHighlight={
            selection.highlights &&
            (() => {
              const { highlights = [] } = selection;
              cancelSelection();
              void removeAnnotations(highlights);
            })
          }
          onLaser={
            isSyncedGroup && FEATURES.liveStage
              ? () => {
                  if (isGuest) {
                    cancelSelection();
                    onRequireAuth?.('Sign in free to use Live Stage.');
                    return;
                  }
                  if (!liveStageAllowed) {
                    cancelSelection();
                    onRequireUpgrade?.(
                      'Live Stage is included with Book Club Pro. Upgrade to unlock Laser and Live Voice.',
                      activeGroupId,
                      'book_club_pro'
                    );
                    return;
                  }
                  const name = getProfile()?.display_name;
                  liveStage.sendLaser(selection.anchor, name);
                  cancelSelection();
                }
              : undefined
          }
          isGuest={isGuest}
          isSyncedGroup={isSyncedGroup}
          onShareCard={openShareCard}
          onRequireAuth={onRequireAuth}
        />
      )}

      <ThreadPanel
        // Waits while another sheet (e.g. Display, resizing the text) is open.
        annotations={marginWidth === 0 && activeSheet === 'none' ? paginatedThread : []}
        onClose={closeThread}
      />

      <NoteSheet
        note={(noteKey && doc?.notes?.[noteKey]) || null}
        language={doc?.language}
        prefs={prefs}
        onClose={() => setNoteKey(null)}
        onJumpToLocation={nav.jumpToLocation}
      />

      <ImageLightbox
        src={lightboxImage?.src ?? null}
        alt={lightboxImage?.alt ?? ''}
        caption={lightboxImage?.caption}
        onClose={() => setLightboxImage(null)}
      />

      <UndoToast
        toast={toast}
        raised={chromeVisible && !selection}
        onUndo={() => void undoLast()}
        onDismiss={dismissToast}
      />

      {/* Host page-sync belongs to the parked live stage, so the notice waits with it. */}
      {FEATURES.liveStage && (
        <HostJumpToast
          pending={shieldGuard.hostPrompt}
          raised={chromeVisible && !selection}
          onJump={shieldGuard.jumpHostAhead}
          onDismiss={shieldGuard.dismissHostPrompt}
        />
      )}

      <ShieldJumpPrompt
        open={shieldGuard.localPrompt !== null}
        onJump={() => shieldGuard.confirmLocalJump(() => {})}
        onStay={shieldGuard.stayLocal}
      />

      {pendingDraftRevision && !showFinalForm && (
        <div className="fixed bottom-16 left-1/2 z-30 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2">
          <section
            data-interactive="true"
            aria-label="New beta draft available"
            style={{
              backgroundColor: 'var(--reader-surface, #FFFFFF)',
              borderColor: 'var(--reader-border, #E7E5E4)',
              color: 'var(--reader-text, #1C1917)',
            }}
            className="rounded-2xl border p-4 shadow-xs space-y-3"
          >
            <p className="text-sm font-medium">
              Draft {pendingDraftRevision.revision_number} is ready
              {pendingDraftRevision.label ? ` — ${pendingDraftRevision.label}` : ''}
            </p>
            <p className="text-xs leading-relaxed opacity-80">
              Nobody is switched automatically. Switching downloads the new draft and carries
              your notes over where they still match the text.
            </p>
            {draftStage === 'preview' && draftPreview && (
              <p role="status" className="text-xs">
                Your notes in the new draft: {draftPreview.summary.unchanged} unchanged,{' '}
                {draftPreview.summary.edited} on revised passages,{' '}
                {draftPreview.summary.resolved_or_removed} couldn’t be placed (they stay on this draft).
              </p>
            )}
            {draftError && (
              <p role="alert" className="text-xs text-rose-700">
                {draftError}
              </p>
            )}
            <div className="flex gap-2">
              {draftStage === 'preview' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void applyDraftUpdate()}
                    className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-3 text-sm font-medium text-white cursor-pointer"
                  >
                    Switch to Draft {pendingDraftRevision.revision_number}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDraftStage('idle');
                      setDraftPreview(null);
                    }}
                    className="min-h-[44px] rounded-xl border px-3 text-xs font-medium cursor-pointer"
                  >
                    Keep reading this draft
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={draftStage === 'staging'}
                    onClick={() => void stageDraftUpdate()}
                    className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-3 text-sm font-medium text-white cursor-pointer disabled:opacity-50"
                  >
                    {draftStage === 'staging' ? 'Preparing…' : draftError ? 'Retry download' : 'Review the new draft'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDismissedDraftRevision(pendingDraftRevision.revision_number)}
                    className="min-h-[44px] rounded-xl border px-3 text-xs font-medium cursor-pointer"
                  >
                    Later
                  </button>
                </>
              )}
            </div>
          </section>
        </div>
      )}

      {activeForm && !showFinalForm && !pendingDraftRevision && chapterFraction >= 0.8 && (
        <div className="fixed bottom-16 left-1/2 z-30 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2">
          <BetaFormCard
            key={activeForm.id}
            groupId={activeGroupId}
            userId={userId}
            form={activeForm}
            onResponded={() =>
              setDismissedForms((prev) => new Set(prev).add(activeForm.id))
            }
            onDismiss={() =>
              setDismissedForms((prev) => new Set(prev).add(activeForm.id))
            }
          />
        </div>
      )}

      {!activeForm && !pendingDraftRevision && activeCheckpoint && !showFinalForm && (
        <div className="fixed bottom-16 left-1/2 z-30 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2">
          <CheckpointCard
            groupId={activeGroupId}
            userId={userId}
            checkpoint={activeCheckpoint}
            onResponded={() =>
              setDismissedCheckpoints((prev) => new Set(prev).add(activeCheckpoint.id))
            }
          />
        </div>
      )}

      {showFinalForm && finalForm && (
        <div className="fixed bottom-16 left-1/2 z-40 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2">
          <BetaFormCard
            key={finalForm.id}
            groupId={activeGroupId}
            userId={userId}
            form={finalForm}
            onResponded={() => {
              setDismissedForms((prev) => new Set(prev).add(finalForm.id));
              setShowFinalForm(false);
            }}
            onDismiss={() => {
              setDismissedForms((prev) => new Set(prev).add(finalForm.id));
              setShowFinalForm(false);
            }}
          />
        </div>
      )}

      {FEATURES.liveStage && (
      <CommentaryBar
        enabled={commentary.enabled}
        playing={commentary.playing}
        speed={commentary.speed}
        currentIndex={commentary.currentIndex}
        totalCount={commentary.queue.length}
        currentItem={commentary.currentItem}
        roster={roster}
        onTogglePlay={commentary.togglePlay}
        onNext={commentary.nextTrack}
        onCycleSpeed={commentary.cycleSpeed}
        onJumpToPassage={(blockIdx) => {
          const target = doc?.blocks.find((b) => b.block_index === blockIdx);
          if (target) pulseBlock(target.chapter_index, blockIdx);
        }}
        onClose={() => commentary.setEnabled(false)}
        voiceActive={liveStage.voiceActive}
        voicePeerCount={liveStage.voicePeerCount}
        voiceError={liveStage.voiceError}
        liveStageAllowed={liveStageAllowed}
        onRequireLiveStage={() => {
          if (isGuest) {
            onRequireAuth?.('Sign in free to use Live Stage.');
            return;
          }
          onRequireUpgrade?.(
            'Live Stage is included with Book Club Pro. Upgrade to unlock Laser and Live Voice.',
            activeGroupId,
            'book_club_pro'
          );
        }}
        onToggleLiveVoice={isSyncedGroup ? () => void liveStage.toggleLiveVoice() : undefined}
        muted={liveStage.muted}
        onToggleMute={liveStage.toggleMute}
        handRaised={liveStage.handRaised}
        raisedHands={liveStage.raisedHands}
        onToggleRaiseHand={() =>
          liveStage.toggleRaiseHand(getProfile()?.display_name ?? 'You')
        }
        isHost={isHost}
        onSyncPage={
          isHost
            ? () =>
                liveStage.broadcastSyncPage(
                  activeChapterIndex,
                  currentBlockIndex,
                  getProfile()?.display_name ?? 'Host'
                )
            : undefined
        }
        onMuteAll={
          isHost
            ? () => liveStage.broadcastMuteAll(getProfile()?.display_name ?? 'Host')
            : undefined
        }
      />
      )}

      <ReadAloudBar
        raised={chromeVisible || activeSheet !== 'none'}
        status={readAloud.status}
        rate={readAloud.rate}
        pitch={readAloud.pitch}
        voices={readAloud.voices}
        voiceURI={readAloud.voiceURI}
        activeBlockIndex={readAloud.activeBlockIndex}
        previewing={readAloud.previewing}
        onTogglePlay={
          readAloud.status === 'playing' ? readAloud.pause : readAloud.resume
        }
        onPrev={readAloud.prevBlock}
        onNext={readAloud.nextBlock}
        onCycleSpeed={readAloud.cycleRate}
        onSelectRate={readAloud.setRate}
        onPitchChange={readAloud.setPitch}
        onPreviewVoice={readAloud.previewVoice}
        onSelectVoice={readAloud.setVoice}
        onClose={readAloud.stop}
      />

      {(liveStage.pendingSync || liveStage.notice || liveStage.activeLaser) && (
        <div className="fixed top-16 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 flex-col gap-2">
          {liveStage.pendingSync && (
            <div
              style={{
                backgroundColor: 'var(--reader-surface, #FFFFFF)',
                borderColor: '#0369A1',
                color: 'var(--reader-text, #1C1917)',
              }}
              className="flex items-center gap-2 rounded-2xl border px-3.5 py-2 text-xs shadow-lg"
            >
              <span className="min-w-0 flex-1">
                <span className="font-semibold">{liveStage.pendingSync.hostName}</span> jumped to
                Ch. {liveStage.pendingSync.chapterIndex + 1} — Follow
              </span>
              <button
                type="button"
                onClick={liveStage.acceptSyncPage}
                style={{ backgroundColor: '#0369A1', color: '#FFFFFF' }}
                className="min-h-[32px] shrink-0 rounded-xl px-3 text-xs font-medium cursor-pointer"
              >
                Follow
              </button>
              <button
                type="button"
                onClick={liveStage.dismissSyncPage}
                aria-label="Dismiss page sync"
                className="min-h-[32px] min-w-[32px] shrink-0 rounded-xl text-xs opacity-70 cursor-pointer"
              >
                ✕
              </button>
            </div>
          )}

          {liveStage.notice && (
            <div
              role="status"
              aria-live="polite"
              style={{
                backgroundColor: 'var(--reader-surface, #FFFFFF)',
                borderColor: 'var(--reader-border, #E7E5E4)',
                color: 'var(--reader-text, #1C1917)',
              }}
              className="rounded-2xl border px-3.5 py-2 text-xs shadow-lg"
            >
              {liveStage.notice}
            </div>
          )}

          {liveStage.activeLaser && (
            <div
              style={{
                backgroundColor: 'var(--reader-surface, #FFFFFF)',
                borderColor: '#be123c',
                color: 'var(--reader-text, #1C1917)',
              }}
              className="rounded-2xl border px-3.5 py-2 text-xs shadow-lg"
            >
              <span className="font-semibold text-rose-700">
                {liveStage.activeLaser.authorName || 'Circle reader'} pointed:
              </span>{' '}
              <span className="italic">&ldquo;{liveStage.activeLaser.exact}&rdquo;</span>
            </div>
          )}
        </div>
      )}

      {unsealedToast && (
        <div
          style={{
            backgroundColor: 'var(--reader-surface, #FFFFFF)',
            borderColor: 'var(--reader-accent, #B45309)',
            color: 'var(--reader-text, #1C1917)',
          }}
          className="fixed bottom-20 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5 shadow-lg"
        >
          <div className="min-w-0 flex-1 text-xs">
            <p className="font-semibold">A held-back note is now visible</p>
            <p className="truncate opacity-80">{unsealedToast.body_text ?? passageText(unsealedToast)}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              const target = doc?.blocks.find((b) => b.block_index === unsealedToast.local_block_index);
              if (target) pulseBlock(target.chapter_index, target.block_index);
              setUnsealedToast(null);
            }}
            style={{ backgroundColor: 'var(--reader-accent, #B45309)', color: '#FFFFFF' }}
            className="min-h-[34px] shrink-0 rounded-xl px-3 text-xs font-medium cursor-pointer"
          >
            Read
          </button>
          <button
            type="button"
            onClick={() => setUnsealedToast(null)}
            aria-label="Dismiss revealed note"
            className="min-h-[34px] min-w-[34px] shrink-0 rounded-xl text-xs opacity-70 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {shareCard && (
        <Suspense fallback={null}>
          <ShareCardSheet
            open
            request={shareCard}
            bookTitle={bookTitle}
            bookAuthor={docMeta.author}
            onClose={() => setShareCard(null)}
          />
        </Suspense>
      )}

      {activeSheet === 'search' && (
        <Suspense fallback={null}>
          <SearchSheet
            open
            onClose={() => setActiveSheet('none')}
            ctsHash={doc?.cts_hash}
            title={`Search “${bookTitle}”`}
            onJumpToBlock={(_hash, blockIndex) => {
              const targetBlock = doc?.blocks.find((b) => b.block_index === blockIndex);
              if (!targetBlock) return;
              shieldGuard.requestJump(blockIndex, isSyncedGroup, () => {
                nav.jumpToLocation(targetBlock.chapter_index, blockIndex, undefined, true);
                setPulsedBlockIndex(blockIndex);
              });
            }}
          />
        </Suspense>
      )}
    </div>
    </ThreadActionsContext.Provider>
    </RosterContext.Provider>
  );
}
