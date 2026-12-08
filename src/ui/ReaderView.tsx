import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CTS_SCHEMA_VERSION } from '../core/types';
import type {
  StorageMode,
  StoredDocumentWithProgress,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import { getClientUserId, getOwnUserIds } from '../workers/syncClient';
import { ActionDock } from './ActionDock';
import { ChapterPulseSheet } from './ChapterPulseSheet';
import { GroupSheet } from './GroupSheet';
import { HostJumpToast } from './HostJumpToast';
import { ImageLightbox } from './ImageLightbox';
import { RosterContext, ThreadActionsContext } from './InlineThread';
import { NoteSheet } from './NoteSheet';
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
import { applyDocumentTheme, loadReaderPrefs, type ReaderPrefs, saveReaderPrefs } from './readerPrefs';
import { computeProgressPct } from './readingPosition';
import { ShieldJumpPrompt } from './ShieldJumpPrompt';
import { ThreadPanel, useSidePanelFits } from './ThreadPanel';
import { TocSheet } from './TocSheet';
import { TypographySheet } from './TypographySheet';
import { UndoToast } from './UndoToast';
import { isOwnAnnotation, useAnnotationUndo } from './useAnnotationUndo';
import { useGroupSync } from './useGroupSync';
import {
  clearActiveSwipeHighlight,
  highlightPassage,
  type SelectionResult,
  useOneSwipe,
} from './useOneSwipe';
import { usePaginatedNavigation } from './usePaginatedNavigation';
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
  onBack: () => void;
  pendingJump?: PendingJump | null;
  onPendingJumpHandled?: () => void;
}

/** How long the pulse on a jumped-to block lasts. */
const PULSE_MS = 2400;

type ActiveSheet = 'none' | 'toc' | 'typography' | 'group' | 'pulse';
const HINT_DISMISSED_KEY = 'marge:reader-hint-dismissed';

export function ReaderView({
  docMeta,
  storageMode: _storageMode,
  groupId,
  onGroupChanged,
  onBack,
  pendingJump = null,
  onPendingJumpHandled,
}: ReaderViewProps) {
  const [userId] = useState(() => getClientUserId());
  const activeGroupId = groupId || DEFAULT_GROUP_ID;

  const [debriefMode, setDebriefMode] = useState(false);
  const [selection, setSelection] = useState<SelectionResult | null>(null);
  const [activeThread, setActiveThread] = useState<ActiveThreadState | null>(null);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>('none');
  const [chromeVisible, setChromeVisible] = useState(false);
  const [prefs, setPrefs] = useState<ReaderPrefs>(() => loadReaderPrefs());
  const [lightboxImage, setLightboxImage] = useState<LightboxPayload | null>(null);
  const [noteKey, setNoteKey] = useState<string | null>(null);
  const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);
  const [pulsedBlockIndex, setPulsedBlockIndex] = useState<number | null>(null);
  const [hintDismissed, setHintDismissed] = useState<boolean>(() => {
    try { return window.localStorage.getItem(HINT_DISMISSED_KEY) === '1'; } catch { return false; }
  });
  const [canvasEl, setCanvasEl] = useState<HTMLElement | null>(null);
  // The article's parent is the untranslated page box, so its right edge is the text's.
  const hasSidePanelRoom = useSidePanelFits(canvasEl?.parentElement ?? null);
  const lastScrollYRef = useRef<number>(0);

  const {
    doc,
    loading,
    loadError,
    activeChapterIndex,
    setActiveChapterIndex,
    chapterBlocks,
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
    debriefMode,
    canvasEl,
    readingMode: prefs.readingMode,
    groupId: activeGroupId,
    userId,
  });

  const updatePrefs = useCallback((patch: Partial<ReaderPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveReaderPrefs(next);
      return next;
    });
  }, []);

  useEffect(() => {
    applyDocumentTheme(prefs.theme);
    return () => applyDocumentTheme('paper');
  }, [prefs.theme]);

  const { wasRecentSwipe } = useOneSwipe({
    container: canvasEl,
    doc,
    enabled: !loading && !loadError,
    onSelect: setSelection,
  });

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

  const nav = usePaginatedNavigation({
    readingMode: prefs.readingMode,
    activeChapterIndex,
    canvasEl,
    prevChapter,
    nextChapter,
    setActiveChapterIndex,
    markChapterRead,
    onTurnHideChrome: useCallback(() => {
      setChromeVisible(false);
      setActiveThread(null);
    }, []),
    onBeforeJump: useCallback(() => {
      setActiveSheet('none');
      setNoteKey(null);
      setActiveThread(null);
      clearActiveSwipeHighlight();
      setSelection(null);
    }, []),
  });

  /** Scroll to a block and pulse it. Leaves debrief mode as it is. */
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

  const focusAndPulseBlock = useCallback(
    (targetChapter: number, blockIndex: number) => {
      setDebriefMode(true);
      pulseBlock(targetChapter, blockIndex);
    },
    [pulseBlock]
  );

  // A notebook jump lands after the saved position is restored (that happens in a layout
  // effect once loading ends), so it waits one frame. Debrief mode is not turned on.
  useEffect(() => {
    if (!pendingJump || loading || !doc) return;
    const frame = window.requestAnimationFrame(() => {
      const target = doc.blocks.find((b) => b.block_index === pendingJump.blockIndex);
      if (target) pulseBlock(target.chapter_index, target.block_index);
      onPendingJumpHandled?.();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pendingJump, loading, doc, pulseBlock, onPendingJumpHandled]);

  // Jumps past the watermark wait for the reader while the shield is on. Others jump at once.
  const shieldGuard = useShieldGuardedFocus({
    doc,
    shieldOn: !debriefMode,
    highWaterBlock,
    focus: focusAndPulseBlock,
  });

  const {
    connectionStatus,
    roster,
    isSyncedGroup,
    syncOutgoingAnnotation,
    syncOutgoingDeletion,
    broadcastHostFocus,
  } = useGroupSync({
    doc,
    groupId: activeGroupId,
    userId,
    highWaterBlock,
    onAnnotationsUpdated: bumpAnnotations,
    onHostFocus: shieldGuard.receiveHostFocus,
    progressPctRef,
  });

  const bookTitle = doc?.title ?? docMeta.title;
  const isPaginated = prefs.readingMode === 'paginated';
  const chapterStartBlock = chapterBlocks[0]?.block_index ?? 0;
  const chapterEndBlock = chapterBlocks[chapterBlocks.length - 1]?.block_index ?? 0;
  const paginatedThread =
    isPaginated && activeThread
      ? activeThread.annotationIds.flatMap((id) => annotationsById.get(id) ?? [])
      : [];
  const closeThread = useCallback(() => setActiveThread(null), []);
  const cancelSelection = useCallback(() => {
    clearActiveSwipeHighlight();
    setSelection(null);
  }, []);

  // How far through this chapter, 0 at the start and 1 at the end in both reading modes.
  const chapterFraction = isPaginated
    ? nav.totalPages > 1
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
    if (doc) progressPctRef.current = currentProgressPct;
  }, [doc, currentProgressPct, progressPctRef]);

  const {
    toast,
    created: offerCreated,
    remove: removeAnnotations,
    undo: undoLast,
    dismiss: dismissToast,
  } = useAnnotationUndo({
    onChanged: bumpAnnotations,
    publish: (ann) => void syncOutgoingAnnotation(ann),
    retract: (ann) => void syncOutgoingDeletion(ann),
  });

  const canDelete = useCallback(
    (ann: VisibleAnnotation) => isOwnAnnotation(ann, userId, getOwnUserIds()),
    [userId]
  );

  const threadActions = useMemo(
    () => ({
      canDelete,
      onDelete: (ann: VisibleAnnotation) => {
        // The sheet traps focus, so close it to leave Undo reachable.
        if (isPaginated && !hasSidePanelRoom) setActiveThread(null);
        void removeAnnotations([ann]);
      },
    }),
    [canDelete, isPaginated, hasSidePanelRoom, removeAnnotations]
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
    const anchor =
      plain && doc
        ? extractCtsAnchor(
            doc,
            anns[0].local_block_index,
            anns[0].local_start_offset,
            anns[0].local_end_offset
          )
        : null;
    if (!anchor || !from) {
      setActiveThread(next);
      return;
    }
    const { top, bottom, left, right, width, height } = from.getBoundingClientRect();
    clearActiveSwipeHighlight();
    setActiveThread(null);
    setSelection({
      anchor,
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
    setSelection({ anchor, rect: { top, bottom, left, right, width, height }, viaKeyboard: true });
  };

  const goToChapter = (chapter: ChapterNavTarget, finishedCurrent: boolean) => {
    if (finishedCurrent) void markChapterRead();
    nav.jumpToLocation(chapter.chapter_index);
  };

  return (
    <RosterContext.Provider value={roster}>
    <ThreadActionsContext.Provider value={threadActions}>
    <div
      style={{ backgroundColor: 'var(--reader-bg)', color: 'var(--reader-text)' }}
      className={`${isPaginated ? 'h-dvh overflow-hidden' : 'min-h-dvh'} transition-colors duration-200 marge-theme-${prefs.theme}`}
    >
      <ReaderChrome
        visible={chromeVisible || activeSheet !== 'none'}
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
        debriefMode={debriefMode}
        hasChapters={chapterList.length > 1}
        hasReturnLocation={nav.hasReturnLocation}
        syncStatus={connectionStatus}
        hasActiveGroup={isSyncedGroup}
        onBack={() => {
          clearActiveSwipeHighlight();
          onBack();
        }}
        onOpenToc={() => setActiveSheet('toc')}
        onOpenTypography={() => setActiveSheet('typography')}
        onOpenGroup={() => setActiveSheet('group')}
        onOpenPulse={() => setActiveSheet('pulse')}
        onToggleSpoilerShield={() => setDebriefMode((prev) => !prev)}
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
        prefs={prefs}
        assetUrls={assetUrls}
        annotationsById={annotationsById}
        annotationsByBlock={annotationsByBlock}
        activeThread={activeThread}
        hasSelection={Boolean(selection)}
        isLegacyDoc={Boolean(doc && (doc.cts_version ?? 1) < CTS_SCHEMA_VERSION)}
        legacyBannerDismissed={legacyBannerDismissed}
        hintDismissed={hintDismissed}
        currentPage={nav.currentPage}
        animateTurn={nav.animateTurn}
        keyboardEnabled={
          activeSheet === 'none' &&
          !selection &&
          !lightboxImage &&
          !noteKey &&
          (paginatedThread.length === 0 || hasSidePanelRoom)
        }
        pendingPageTargetRef={nav.pendingPageTargetRef}
        wasRecentSwipe={wasRecentSwipe}
        pulsedBlockIndex={pulsedBlockIndex}
        onCanvasRef={setCanvasEl}
        onCenterTap={() => setChromeVisible((prev) => !prev)}
        onTurnPage={nav.handleTurnPage}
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
        onGoToChapter={goToChapter}
        onSelectBlock={selectBlock}
        onDismissLegacyBanner={() => setLegacyBannerDismissed(true)}
        onDismissHint={() => {
          setHintDismissed(true);
          try { window.localStorage.setItem(HINT_DISMISSED_KEY, '1'); } catch { /* ignore */ }
        }}
      />

      <TocSheet
        open={activeSheet === 'toc'}
        bookTitle={bookTitle}
        toc={doc?.toc}
        chapters={chapterList}
        activeChapterIndex={activeChapterIndex}
        highWaterBlock={highWaterBlock}
        progressPct={currentProgressPct}
        onClose={() => setActiveSheet('none')}
        onSelectEntry={(ch, blk, anchor) => nav.jumpToLocation(ch, blk, anchor, false)}
      />

      <TypographySheet
        open={activeSheet === 'typography'}
        prefs={prefs}
        onClose={() => setActiveSheet('none')}
        onUpdatePrefs={updatePrefs}
      />

      <GroupSheet
        open={activeSheet === 'group'}
        onClose={() => setActiveSheet('none')}
        userId={userId}
        documents={[docMeta]}
        targetDoc={docMeta}
        activeGroupId={activeGroupId}
        onGroupCreated={(group) => onGroupChanged?.(group.id)}
      />

      <ChapterPulseSheet
        open={activeSheet === 'pulse'}
        onClose={() => setActiveSheet('none')}
        doc={doc}
        groupId={activeGroupId}
        connectionStatus={connectionStatus}
        isSyncedGroup={isSyncedGroup}
        chapterTitle={currentChapter?.title ?? bookTitle}
        chapterStartBlock={chapterStartBlock}
        chapterEndBlock={chapterEndBlock}
        onZoomForContext={(blockIndex, exact) => {
          shieldGuard.requestLocalFocus(blockIndex, exact, broadcastHostFocus);
        }}
        onOpenGroupSheet={() => setActiveSheet('group')}
      />

      {selection && (
        <ActionDock
          // A new selection starts again at the menu.
          key={`${selection.anchor.block_index}:${selection.anchor.start_offset}:${selection.anchor.end_offset}`}
          selection={selection}
          groupId={activeGroupId}
          authorId={userId}
          onSaved={(saved) => {
            clearActiveSwipeHighlight();
            setSelection(null);
            offerCreated(saved);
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
        />
      )}

      <ThreadPanel
        // The sheet form waits while another sheet (e.g. Display, resizing the text) is open.
        annotations={hasSidePanelRoom || activeSheet === 'none' ? paginatedThread : []}
        sidePanel={hasSidePanelRoom}
        onClose={closeThread}
      />

      <NoteSheet
        note={(noteKey && doc?.notes?.[noteKey]) || null}
        language={doc?.language}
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

      <HostJumpToast
        pending={shieldGuard.hostPrompt}
        raised={chromeVisible && !selection}
        onJump={shieldGuard.jumpHostAhead}
        onDismiss={shieldGuard.dismissHostPrompt}
      />

      <ShieldJumpPrompt
        open={shieldGuard.localPrompt !== null}
        onJump={() => shieldGuard.confirmLocalJump(broadcastHostFocus)}
        onStay={shieldGuard.stayLocal}
      />
    </div>
    </ThreadActionsContext.Provider>
    </RosterContext.Provider>
  );
}
