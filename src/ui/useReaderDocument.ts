import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SETTLE_BLOCKS } from '../core/librarySync/records';
import { type CanonicalBlock, type CanonicalDocument } from '../core/types';
import {
  BEFORE_STORAGE_RELEASE,
  type StoredDocumentWithProgress,
  type VisibleAnnotation,
} from '../workers/rpcTypes';
import { mediaClient, storageClient } from '../workers/workerClient';
import {
  BLOCKED_USERS_CHANGED,
  getCachedBlockedUserIds,
  getOwnUserIds,
} from '../workers/syncClient';
import { keptCircles } from './circleMemory';
import type { ChapterNavTarget } from './ReaderCanvas';
import { CURRENT_USER_ID, DEFAULT_GROUP_ID, sanitizeChapterTitle } from './readerHelpers';
import { computeProgressPct, type ReadingPosition } from './readingPosition';
import type { ReaderReadingMode } from './readerPrefs';

interface UseReaderDocumentOptions {
  docMeta: StoredDocumentWithProgress;
  canvasEl: HTMLElement | null;
  readingMode: ReaderReadingMode;
  groupId?: string;
  userId?: string;
}

export function useReaderDocument({
  docMeta,
  canvasEl,
  readingMode,
  groupId = DEFAULT_GROUP_ID,
  userId = CURRENT_USER_ID,
}: UseReaderDocumentOptions) {
  const [doc, setDoc] = useState<CanonicalDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<VisibleAnnotation[]>([]);
  const [highWaterBlock, setHighWaterBlock] = useState(docMeta.high_water_block);
  const [annotationVersion, setAnnotationVersion] = useState(0);
  const [activeChapterIndex, setActiveChapterIndex] = useState(0);
  const [assetUrls, setAssetUrls] = useState<Record<string, string>>({});

  // -1 until any of the first block has been read.
  const pendingMaxBlockRef = useRef<number>(
    docMeta.high_water_block > 0 || docMeta.high_water_offset > 0 ? docMeta.high_water_block : -1
  );
  const progressTimerRef = useRef<number | null>(null);
  const hasUserScrolledRef = useRef<boolean>(false);

  const [position, setPosition] = useState<ReadingPosition | null>(null);
  const positionRef = useRef<ReadingPosition | null>(null);
  const positionTimerRef = useRef<number | null>(null);
  const flushPositionRef = useRef<() => void>(() => {});
  // Opening a book is not reading it. Until the reader touches it, where it happens to land must
  // not be saved as their place: it could then replace the page they reached on another device.
  const touchedRef = useRef(false);
  // Where the reader was when they came back to this page. Turning the phone or a new layout
  // reports the same spot again, and must not make it look newer than another device's.
  const returnedAtRef = useRef<ReadingPosition | null>(null);
  const lastReportRef = useRef<ReadingPosition | null>(null);
  // The percent the reader shows right now, written by ReaderView. Null until it reports.
  const progressPctRef = useRef<number | null>(null);
  const docRef = useRef<CanonicalDocument | null>(null);

  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

  useEffect(() => {
    void storageClient
      .touchOpened({ cts_hash: docMeta.cts_hash })
      .catch((err) => console.warn('Failed to record book opened:', err));
  }, [docMeta.cts_hash]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    Promise.all([
      mediaClient.readCanonicalDocument(docMeta.opfs_cts_path),
      storageClient.getPosition({ cts_hash: docMeta.cts_hash }).catch(() => null),
    ])
      .then(([loaded, saved]) => {
        if (cancelled) return;
        setDoc(loaded);
        const savedBlock = saved && loaded.blocks.find((b) => b.block_index === saved.block_index);
        const restored = savedBlock
          ? {
              chapterIndex: savedBlock.chapter_index,
              blockIndex: savedBlock.block_index,
              chapterRatio: saved.chapter_ratio,
            }
          : null;
        positionRef.current = restored;
        setPosition(restored);
        // Books last opened before positions were saved resume at the high-water mark.
        const initialBlock =
          savedBlock ??
          loaded.blocks.find((b) => b.block_index === docMeta.high_water_block) ??
          loaded.blocks[0];
        if (initialBlock) setActiveChapterIndex(initialBlock.chapter_index);
        setLoading(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load book');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [docMeta.cts_hash, docMeta.opfs_cts_path, docMeta.high_water_block]);

  const reportPosition = useCallback(
    (next: ReadingPosition) => {
      positionRef.current = next;
      setPosition(next);
      lastReportRef.current = next;
      if (!touchedRef.current) return;
      const returnedAt = returnedAtRef.current;
      if (
        returnedAt?.chapterIndex === next.chapterIndex &&
        Math.abs(returnedAt.blockIndex - next.blockIndex) <= SETTLE_BLOCKS
      ) {
        return;
      }
      if (positionTimerRef.current !== null) window.clearTimeout(positionTimerRef.current);
      flushPositionRef.current = () => {
        if (positionTimerRef.current === null) return;
        window.clearTimeout(positionTimerRef.current);
        positionTimerRef.current = null;
        void storageClient
          .savePosition({
            cts_hash: docMeta.cts_hash,
            chapter_index: next.chapterIndex,
            block_index: next.blockIndex,
            chapter_ratio: next.chapterRatio,
          })
          .catch((err) => console.warn('Failed to persist reading position:', err));

        // Same percent as the reader's progress bar. Fall back to the saved spot if the
        // view has not reported yet.
        const blocks = docRef.current?.blocks;
        const pct =
          progressPctRef.current ??
          (blocks ? computeProgressPct(blocks, next.chapterIndex, next.chapterRatio) : null);
        if (pct !== null) {
          void storageClient
            .updateReadingStats({ cts_hash: docMeta.cts_hash, progress_pct: pct })
            .catch((err) => console.warn('Failed to persist reading stats:', err));
        }
      };
      positionTimerRef.current = window.setTimeout(() => flushPositionRef.current(), 300);
    },
    [docMeta.cts_hash]
  );

  useEffect(() => {
    touchedRef.current = false;
    returnedAtRef.current = null;
    lastReportRef.current = null;
    const events = ['pointerdown', 'touchstart', 'wheel', 'keydown'] as const;
    const touched = () => {
      touchedRef.current = true;
      returnedAtRef.current = null;
    };
    const returned = () => {
      if (document.visibilityState === 'visible') returnedAtRef.current = lastReportRef.current;
    };
    document.addEventListener('visibilitychange', returned);
    for (const name of events) {
      window.addEventListener(name, touched, { capture: true, passive: true });
    }
    return () => {
      for (const name of events) window.removeEventListener(name, touched, { capture: true });
      document.removeEventListener('visibilitychange', returned);
    };
  }, [docMeta.cts_hash]);

  // Do not lose the last move when the book is closed or the tab is backgrounded.
  useEffect(() => {
    const flush = () => flushPositionRef.current();
    window.addEventListener('pagehide', flush);
    window.addEventListener(BEFORE_STORAGE_RELEASE, flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener(BEFORE_STORAGE_RELEASE, flush);
      document.removeEventListener('visibilitychange', flush);
      flush();
    };
  }, []);

  const refreshAnnotations = useCallback(async () => {
    if (!doc) return;
    const rows = await storageClient.getVisibleAnnotations({
      local_doc_hash: doc.cts_hash,
      group_id: groupId,
      current_user_id: userId,
      start_block: 0,
      end_block: Math.max(0, doc.total_blocks - 1),
      debrief_mode: false,
      // Joining or leaving a circle must never take the reader's own notes off the page.
      whole_margin: { own_ids: getOwnUserIds(), kept_group_ids: keptCircles(doc.cts_hash) },
    });
    const blocked = new Set(getCachedBlockedUserIds());
    setAnnotations(blocked.size === 0 ? rows : rows.filter((row) => !blocked.has(row.author_id)));
  }, [doc, groupId, userId]);

  // Blocking someone hides their notes immediately, without waiting for a sync pass.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const refresh = () => setAnnotationVersion((version) => version + 1);
    window.addEventListener(BLOCKED_USERS_CHANGED, refresh);
    return () => window.removeEventListener(BLOCKED_USERS_CHANGED, refresh);
  }, []);

  useEffect(() => {
    void refreshAnnotations();
  }, [refreshAnnotations, highWaterBlock, annotationVersion]);

  const chapterBlocks = useMemo(
    () => (doc ? doc.blocks.filter((b) => b.chapter_index === activeChapterIndex) : []),
    [doc, activeChapterIndex]
  );

  useEffect(() => {
    if (!doc || !doc.assets) {
      setAssetUrls({});
      return;
    }
    const imageBlocks = chapterBlocks.filter(
      (b): b is CanonicalBlock & { image: NonNullable<CanonicalBlock['image']> } =>
        b.kind === 'image' && Boolean(b.image?.asset_id)
    );
    if (imageBlocks.length === 0) {
      setAssetUrls({});
      return;
    }

    let cancelled = false;
    const createdUrls: string[] = [];
    (async () => {
      const nextUrls: Record<string, string> = {};
      for (const blk of imageBlocks) {
        const assetId = blk.image.asset_id;
        if (nextUrls[assetId]) continue;
        const meta = doc.assets?.[assetId];
        if (!meta) continue;
        try {
          const { buffer, mime_type } = await mediaClient.readAssetBlob(meta.opfs_path, meta.mime_type);
          if (cancelled) return;
          const url = URL.createObjectURL(new Blob([buffer], { type: mime_type }));
          createdUrls.push(url);
          nextUrls[assetId] = url;
        } catch {
          // Skip unreadable asset
        }
      }
      if (!cancelled) setAssetUrls(nextUrls);
      else createdUrls.forEach((u) => URL.revokeObjectURL(u));
    })();

    return () => {
      cancelled = true;
      createdUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [doc, chapterBlocks]);

  useEffect(() => {
    if (!doc || !canvasEl || readingMode !== 'scroll') return;
    const markScrolled = () => {
      hasUserScrolledRef.current = true;
    };
    window.addEventListener('scroll', markScrolled, { passive: true });
    window.addEventListener('wheel', markScrolled, { passive: true });
    window.addEventListener('touchmove', markScrolled, { passive: true });

    const flushProgress = () => {
      progressTimerRef.current = null;
      const targetIdx = pendingMaxBlockRef.current;
      const targetBlock = doc.blocks.find((b) => b.block_index === targetIdx);
      void storageClient
        .updateProgress({
          cts_hash: doc.cts_hash,
          high_water_block: targetIdx,
          high_water_offset: targetBlock ? targetBlock.text.length : 0,
        })
        .then((res) => setHighWaterBlock((prev) => Math.max(prev, res.high_water_block)))
        .catch((err) => console.warn('Failed to persist reading progress:', err));
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (!hasUserScrolledRef.current) return;
        let advanced = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idx = Number((entry.target as HTMLElement).dataset.blockIndex);
          if (Number.isFinite(idx) && idx > pendingMaxBlockRef.current) {
            pendingMaxBlockRef.current = idx;
            advanced = true;
          }
        }
        if (advanced) {
          if (progressTimerRef.current !== null) window.clearTimeout(progressTimerRef.current);
          progressTimerRef.current = window.setTimeout(flushProgress, 300);
        }
      },
      { rootMargin: '0px 0px -30% 0px', threshold: 0.5 }
    );
    canvasEl.querySelectorAll<HTMLElement>('[data-block-index]').forEach((n) => observer.observe(n));

    return () => {
      window.removeEventListener('scroll', markScrolled);
      window.removeEventListener('wheel', markScrolled);
      window.removeEventListener('touchmove', markScrolled);
      observer.disconnect();
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
    };
  }, [doc, canvasEl, activeChapterIndex, readingMode]);

  const advanceProgressToBlock = useCallback(
    (blockIndex: number, openingFrom?: number) => {
      if (!doc || !Number.isFinite(blockIndex)) return;
      if (blockIndex <= pendingMaxBlockRef.current) return;
      if (openingFrom !== undefined && pendingMaxBlockRef.current < openingFrom - 1) return;
      pendingMaxBlockRef.current = blockIndex;
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
      }
      progressTimerRef.current = window.setTimeout(() => {
        progressTimerRef.current = null;
        const targetIdx = pendingMaxBlockRef.current;
        const targetBlock = doc.blocks.find((b) => b.block_index === targetIdx);
        void storageClient
          .updateProgress({
            cts_hash: doc.cts_hash,
            high_water_block: targetIdx,
            high_water_offset: targetBlock ? targetBlock.text.length : 0,
          })
          .then((res) => {
            setHighWaterBlock((prev) => Math.max(prev, res.high_water_block));
            // Reading block 0 leaves the number at 0, so ask for its notes directly.
            if (targetIdx === 0) setAnnotationVersion((version) => version + 1);
          })
          .catch((err) => console.warn('Failed to persist reading progress:', err));
        // Seeing the first page is not progress. Without a percent of its own, the shelf would
        // work one out from the block just reached.
        if (openingFrom !== undefined && docMeta.progress_pct == null && !touchedRef.current) {
          void storageClient
            .updateReadingStats({ cts_hash: doc.cts_hash, progress_pct: 0 })
            .catch((err) => console.warn('Failed to persist reading stats:', err));
        }
      }, 250);
    },
    [doc, docMeta.progress_pct]
  );

  const annotationsById = useMemo(
    () => new Map(annotations.map((ann) => [ann.id, ann])),
    [annotations]
  );

  const annotationsByBlock = useMemo(() => {
    const map = new Map<number, VisibleAnnotation[]>();
    for (const ann of annotations) {
      const list = map.get(ann.local_block_index) ?? [];
      list.push(ann);
      map.set(ann.local_block_index, list);
    }
    return map;
  }, [annotations]);

  const chapterList = useMemo<ChapterNavTarget[]>(() => {
    if (!doc) return [];
    const blocksByChapter = new Map<number, CanonicalBlock[]>();
    for (const b of doc.blocks) {
      const list = blocksByChapter.get(b.chapter_index) ?? [];
      list.push(b);
      blocksByChapter.set(b.chapter_index, list);
    }

    if (doc.chapters && doc.chapters.length > 0) {
      return doc.chapters.map((ch) => ({
        ...ch,
        title: sanitizeChapterTitle(
          ch.title,
          ch.chapter_index,
          blocksByChapter.get(ch.chapter_index)
        ),
      }));
    }

    const derived: ChapterNavTarget[] = [];
    let lastCh = -1;
    for (const b of doc.blocks) {
      if (b.chapter_index !== lastCh) {
        lastCh = b.chapter_index;
        derived.push({
          chapter_index: b.chapter_index,
          title: sanitizeChapterTitle(
            b.chapter_title,
            b.chapter_index,
            blocksByChapter.get(b.chapter_index)
          ),
          start_block: b.block_index,
        });
      }
    }
    return derived;
  }, [doc]);

  const currentChapterPos = useMemo(() => {
    if (chapterList.length === 0) return -1;
    const idx = chapterList.findIndex((c) => c.chapter_index === activeChapterIndex);
    return idx >= 0 ? idx : 0;
  }, [chapterList, activeChapterIndex]);

  const prevChapter = currentChapterPos > 0 ? chapterList[currentChapterPos - 1] : null;
  const nextChapter =
    currentChapterPos >= 0 && currentChapterPos < chapterList.length - 1
      ? chapterList[currentChapterPos + 1]
      : null;
  const currentChapter = currentChapterPos >= 0 ? chapterList[currentChapterPos] : null;

  // The pages a turn can reach across a chapter boundary.
  const prevIndex = prevChapter?.chapter_index;
  const nextIndex = nextChapter?.chapter_index;
  const prevChapterBlocks = useMemo(
    () => (doc && prevIndex !== undefined ? doc.blocks.filter((b) => b.chapter_index === prevIndex) : []),
    [doc, prevIndex]
  );
  const nextChapterBlocks = useMemo(
    () => (doc && nextIndex !== undefined ? doc.blocks.filter((b) => b.chapter_index === nextIndex) : []),
    [doc, nextIndex]
  );

  const markChapterRead = useCallback(async () => {
    if (!doc || chapterBlocks.length === 0) return;
    const targetBlock = chapterBlocks[chapterBlocks.length - 1];
    pendingMaxBlockRef.current = Math.max(pendingMaxBlockRef.current, targetBlock.block_index);
    const res = await storageClient.updateProgress({
      cts_hash: doc.cts_hash,
      high_water_block: targetBlock.block_index,
      high_water_offset: targetBlock.text.length,
    });
    setHighWaterBlock(res.high_water_block);
    // Finishing a chapter means reading it to its end. On the last chapter that is 100%.
    await storageClient.updateReadingStats({
      cts_hash: doc.cts_hash,
      progress_pct: computeProgressPct(doc.blocks, targetBlock.chapter_index, 1),
    });
  }, [doc, chapterBlocks]);

  const bumpAnnotations = useCallback(() => {
    setAnnotationVersion((v) => v + 1);
  }, []);

  return {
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
    currentChapterNumber: currentChapterPos + 1,
    markChapterRead,
    advanceProgressToBlock,
    bumpAnnotations,
  };
}
