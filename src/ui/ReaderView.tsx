import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { partitionBlockIntervals } from '../core/intervalPartitioner';
import {
  type CanonicalBlock,
  type CanonicalDocument,
  CTS_SCHEMA_VERSION,
  type InlineNode,
  type TextSpan,
} from '../core/types';
import type {
  StorageMode,
  StoredDocumentWithProgress,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import { mediaClient, storageClient } from '../workers/workerClient';
import { ActionDock } from './ActionDock';
import { BottomSheet } from './BottomSheet';
import { ImageLightbox } from './ImageLightbox';
import { InlineThread } from './InlineThread';
import {
  CURRENT_USER_ID,
  DEFAULT_GROUP_ID,
  getAuthorMeta,
} from './readerHelpers';
import {
  LINE_HEIGHT_VALUES,
  loadReaderPrefs,
  READER_FONT_SIZES,
  type ReaderAlign,
  type ReaderFontFamily,
  type ReaderLineHeight,
  type ReaderMargins,
  type ReaderPrefs,
  type ReaderTheme,
  saveReaderPrefs,
  THEME_META_COLORS,
} from './readerPrefs';
import {
  clearActiveSwipeHighlight,
  type SelectionResult,
  useOneSwipe,
} from './useOneSwipe';

interface ReaderViewProps {
  docMeta: StoredDocumentWithProgress;
  storageMode: StorageMode;
  onBack: () => void;
}

interface ActiveThreadState {
  blockIndex: number;
  annotationIds: string[];
}

const HINT_DISMISSED_KEY = 'marge:reader-hint-dismissed';

export function ReaderView({ docMeta, storageMode: _storageMode, onBack }: ReaderViewProps) {
  const [doc, setDoc] = useState<CanonicalDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<VisibleAnnotation[]>([]);
  const [highWaterBlock, setHighWaterBlock] = useState(docMeta.high_water_block);
  const [debriefMode, setDebriefMode] = useState(false);
  const [selection, setSelection] = useState<SelectionResult | null>(null);
  const [activeThread, setActiveThread] = useState<ActiveThreadState | null>(null);
  const [annotationVersion, setAnnotationVersion] = useState(0);
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [prefs, setPrefs] = useState<ReaderPrefs>(() => loadReaderPrefs());
  const [activeChapterIndex, setActiveChapterIndex] = useState<number>(0);
  const [assetUrls, setAssetUrls] = useState<Record<string, string>>({});
  const [lightboxImage, setLightboxImage] = useState<{
    src: string;
    alt: string;
    caption?: string;
  } | null>(null);
  const [returnLocation, setReturnLocation] = useState<{
    chapterIndex: number;
    scrollY: number;
  } | null>(null);
  const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);
  const [hintDismissed, setHintDismissed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(HINT_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });

  const [canvasEl, setCanvasEl] = useState<HTMLElement | null>(null);
  const pendingMaxBlockRef = useRef<number>(docMeta.high_water_block);
  const progressTimerRef = useRef<number | null>(null);
  const lastScrollYRef = useRef<number>(0);
  const hasUserScrolledRef = useRef<boolean>(false);
  const pendingScrollTargetRef = useRef<{
    blockIndex?: number;
    anchorId?: string;
    scrollY?: number;
  } | null>(null);

  const updatePrefs = useCallback((patch: Partial<ReaderPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveReaderPrefs(next);
      return next;
    });
  }, []);

  // Sync mobile browser chrome theme-color with active reader theme
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) {
      meta.content = THEME_META_COLORS[prefs.theme];
    }
    return () => {
      if (meta) {
        meta.content = THEME_META_COLORS.paper;
      }
    };
  }, [prefs.theme]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    mediaClient
      .readCanonicalDocument(docMeta.opfs_cts_path)
      .then((loaded) => {
        if (!cancelled) {
          setDoc(loaded);
          const initialBlock =
            loaded.blocks.find((b) => b.block_index === docMeta.high_water_block) ??
            loaded.blocks[0];
          if (initialBlock) {
            setActiveChapterIndex(initialBlock.chapter_index);
          }
          setLoading(false);
        }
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
  }, [docMeta.opfs_cts_path]);

  const refreshAnnotations = useCallback(async () => {
    if (!doc) return;
    const rows = await storageClient.getVisibleAnnotations({
      local_doc_hash: doc.cts_hash,
      group_id: DEFAULT_GROUP_ID,
      current_user_id: CURRENT_USER_ID,
      start_block: 0,
      end_block: Math.max(0, doc.total_blocks - 1),
      debrief_mode: debriefMode,
    });
    setAnnotations(rows);
  }, [doc, debriefMode]);

  useEffect(() => {
    void refreshAnnotations();
  }, [refreshAnnotations, highWaterBlock, annotationVersion]);

  useOneSwipe({
    container: canvasEl,
    doc,
    enabled: !loading && !loadError,
    onSelect: (res) => {
      setSelection(res);
    },
  });

  const chapterBlocks = useMemo(() => {
    if (!doc) return [];
    return doc.blocks.filter((b) => b.chapter_index === activeChapterIndex);
  }, [doc, activeChapterIndex]);

  // Load chapter-scoped OPFS image Blob URLs and revoke previous chapter URLs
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

    async function loadImages() {
      const nextUrls: Record<string, string> = {};
      for (const blk of imageBlocks) {
        const assetId = blk.image.asset_id;
        if (nextUrls[assetId]) continue;
        const meta = doc?.assets?.[assetId];
        if (!meta) continue;
        try {
          const { buffer, mime_type } = await mediaClient.readAssetBlob(
            meta.opfs_path,
            meta.mime_type
          );
          if (cancelled) return;
          const url = URL.createObjectURL(new Blob([buffer], { type: mime_type }));
          createdUrls.push(url);
          nextUrls[assetId] = url;
        } catch {
          // Skip missing or unreadable asset
        }
      }
      if (!cancelled) {
        setAssetUrls(nextUrls);
      } else {
        createdUrls.forEach((u) => URL.revokeObjectURL(u));
      }
    }

    void loadImages();

    return () => {
      cancelled = true;
      createdUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [doc, chapterBlocks]);

  // Execute deferred scroll after switching chapters
  useEffect(() => {
    const target = pendingScrollTargetRef.current;
    if (!target || !canvasEl) return;
    pendingScrollTargetRef.current = null;

    const frame = requestAnimationFrame(() => {
      if (typeof target.scrollY === 'number') {
        window.scrollTo({ top: target.scrollY, behavior: 'auto' });
        return;
      }
      if (target.anchorId) {
        const anchorEl = canvasEl.querySelector<HTMLElement>(
          `[data-anchor-ids~="${CSS.escape(target.anchorId)}"]`
        );
        if (anchorEl) {
          anchorEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
      }
      if (typeof target.blockIndex === 'number') {
        const blockEl = canvasEl.querySelector<HTMLElement>(
          `[data-block-index="${target.blockIndex}"]`
        );
        if (blockEl) {
          blockEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
      }
      window.scrollTo({ top: 0, behavior: 'auto' });
    });

    return () => cancelAnimationFrame(frame);
  }, [activeChapterIndex, canvasEl]);

  // Automatic High-Water-Mark Progress via IntersectionObserver (scoped to current chapter)
  useEffect(() => {
    if (!doc || !canvasEl) return;

    const markScrolled = () => {
      hasUserScrolledRef.current = true;
    };
    window.addEventListener('scroll', markScrolled, { passive: true });
    window.addEventListener('wheel', markScrolled, { passive: true });
    window.addEventListener('touchmove', markScrolled, { passive: true });

    const flushProgress = () => {
      progressTimerRef.current = null;
      const targetBlockIdx = pendingMaxBlockRef.current;
      const targetBlock = doc.blocks.find((b) => b.block_index === targetBlockIdx);
      const offset = targetBlock ? targetBlock.text.length : 0;
      void storageClient
        .updateProgress({
          cts_hash: doc.cts_hash,
          high_water_block: targetBlockIdx,
          high_water_offset: offset,
        })
        .then((res) => {
          setHighWaterBlock((prev) => Math.max(prev, res.high_water_block));
        })
        .catch((err) => {
          console.warn('Failed to persist reading progress:', err);
        });
    };

    const progressObserver = new IntersectionObserver(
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
          if (progressTimerRef.current !== null) {
            window.clearTimeout(progressTimerRef.current);
          }
          progressTimerRef.current = window.setTimeout(flushProgress, 300);
        }
      },
      {
        rootMargin: '0px 0px -30% 0px',
        threshold: 0.5,
      }
    );

    const nodes = canvasEl.querySelectorAll<HTMLElement>('[data-block-index]');
    nodes.forEach((node) => progressObserver.observe(node));

    return () => {
      window.removeEventListener('scroll', markScrolled);
      window.removeEventListener('wheel', markScrolled);
      window.removeEventListener('touchmove', markScrolled);
      progressObserver.disconnect();
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
    };
  }, [doc, canvasEl, activeChapterIndex]);

  // Auto-hide top/bottom reader chrome on downward scroll
  useEffect(() => {
    lastScrollYRef.current = window.scrollY;
    const handleScroll = () => {
      const y = window.scrollY;
      const delta = y - lastScrollYRef.current;
      lastScrollYRef.current = y;

      if (chaptersOpen || appearanceOpen || selection) return;

      if (y < 40) {
        setChromeVisible(true);
      } else if (delta > 10 && y > 64) {
        setChromeVisible(false);
      } else if (delta < -16) {
        setChromeVisible(true);
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll);
    };
  }, [chaptersOpen, appearanceOpen, selection]);

  const annotationsById = useMemo(() => {
    const map = new Map<string, VisibleAnnotation>();
    for (const ann of annotations) {
      map.set(ann.id, ann);
    }
    return map;
  }, [annotations]);

  const annotationsByBlock = useMemo(() => {
    const map = new Map<number, VisibleAnnotation[]>();
    for (const ann of annotations) {
      const list = map.get(ann.local_block_index) ?? [];
      list.push(ann);
      map.set(ann.local_block_index, list);
    }
    return map;
  }, [annotations]);

  async function handleMarkChapterRead() {
    if (!doc || doc.blocks.length === 0) return;
    const sameChapterBlocks = doc.blocks.filter(
      (b) => b.chapter_index === activeChapterIndex
    );
    const targetBlock = sameChapterBlocks[sameChapterBlocks.length - 1];
    if (!targetBlock) return;

    pendingMaxBlockRef.current = Math.max(
      pendingMaxBlockRef.current,
      targetBlock.block_index
    );
    const res = await storageClient.updateProgress({
      cts_hash: doc.cts_hash,
      high_water_block: targetBlock.block_index,
      high_water_offset: targetBlock.text.length,
    });
    setHighWaterBlock(res.high_water_block);
  }

  function jumpToLocation(
    chapterIndex: number,
    blockIndex?: number,
    anchorId?: string,
    recordReturn = false
  ) {
    if (recordReturn) {
      setReturnLocation({
        chapterIndex: activeChapterIndex,
        scrollY: window.scrollY,
      });
    }
    setChaptersOpen(false);
    setActiveThread(null);
    clearActiveSwipeHighlight();
    setSelection(null);

    if (chapterIndex === activeChapterIndex) {
      if (anchorId && canvasEl) {
        const anchorEl = canvasEl.querySelector<HTMLElement>(
          `[data-anchor-ids~="${CSS.escape(anchorId)}"]`
        );
        if (anchorEl) {
          anchorEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
      }
      if (typeof blockIndex === 'number' && canvasEl) {
        const blockEl = canvasEl.querySelector<HTMLElement>(
          `[data-block-index="${blockIndex}"]`
        );
        if (blockEl) {
          blockEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    pendingScrollTargetRef.current = { blockIndex, anchorId };
    setActiveChapterIndex(chapterIndex);
  }

  function renderAnnotatedTextSlice(
    text: string,
    startPos: number,
    blockIndex: number,
    spans: TextSpan[],
    keyPrefix: string
  ): React.ReactNode {
    if (!text) return null;
    if (spans.length === 0) return text;

    const endPos = startPos + text.length;
    const parts: React.ReactNode[] = [];
    let partIdx = 0;

    for (const span of spans) {
      if (span.end <= startPos) continue;
      if (span.start >= endPos) break;
      const overlapStart = Math.max(startPos, span.start);
      const overlapEnd = Math.min(endPos, span.end);
      if (overlapStart >= overlapEnd) continue;

      const slice = text.slice(overlapStart - startPos, overlapEnd - startPos);
      if (span.annotation_ids.length === 0) {
        parts.push(<span key={`${keyPrefix}-${partIdx++}`}>{slice}</span>);
      } else {
        const firstAnn = annotationsById.get(span.annotation_ids[0]);
        const author = getAuthorMeta(firstAnn?.author_id ?? CURRENT_USER_ID);
        const isMulti = span.annotation_ids.length > 1;
        const isSelected =
          activeThread?.blockIndex === blockIndex &&
          span.annotation_ids.some((id) => activeThread.annotationIds.includes(id));

        parts.push(
          <span
            key={`${keyPrefix}-${partIdx++}`}
            role="button"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation();
              setActiveThread((prev) => {
                if (
                  prev &&
                  prev.blockIndex === blockIndex &&
                  prev.annotationIds.join(',') === span.annotation_ids.join(',')
                ) {
                  return null;
                }
                return {
                  blockIndex,
                  annotationIds: span.annotation_ids,
                };
              });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setActiveThread({
                  blockIndex,
                  annotationIds: span.annotation_ids,
                });
              }
            }}
            style={{
              backgroundColor: isSelected ? 'var(--reader-highlight)' : undefined,
              textDecorationLine: 'underline',
              textDecorationColor: author.underlineColor,
              textDecorationStyle: isMulti ? 'double' : 'solid',
              textDecorationThickness: '2px',
              textUnderlineOffset: '3px',
            }}
            className="cursor-pointer rounded-sm transition-colors duration-300"
          >
            {slice}
          </span>
        );
      }
    }

    return parts.length === 1 ? parts[0] : parts;
  }

  function renderInlinesWithSpans(
    nodes: InlineNode[],
    blockIndex: number,
    spans: TextSpan[],
    cursor: { pos: number },
    keyPrefix: string
  ): React.ReactNode {
    return nodes.map((node, i) => {
      const k = `${keyPrefix}-${i}`;
      switch (node.type) {
        case 'text': {
          const start = cursor.pos;
          cursor.pos += node.text.length;
          return (
            <span key={k}>
              {renderAnnotatedTextSlice(node.text, start, blockIndex, spans, k)}
            </span>
          );
        }
        case 'code': {
          const start = cursor.pos;
          cursor.pos += node.text.length;
          return (
            <code
              key={k}
              style={{ backgroundColor: 'var(--reader-surface)' }}
              className="rounded px-1 py-0.5 font-mono text-[0.86em]"
            >
              {renderAnnotatedTextSlice(node.text, start, blockIndex, spans, k)}
            </code>
          );
        }
        case 'br': {
          cursor.pos += 1;
          return <br key={k} />;
        }
        case 'em':
          return (
            <em key={k}>
              {renderInlinesWithSpans(node.children, blockIndex, spans, cursor, k)}
            </em>
          );
        case 'strong':
          return (
            <strong key={k}>
              {renderInlinesWithSpans(node.children, blockIndex, spans, cursor, k)}
            </strong>
          );
        case 'sup':
          return (
            <sup key={k}>
              {renderInlinesWithSpans(node.children, blockIndex, spans, cursor, k)}
            </sup>
          );
        case 'sub':
          return (
            <sub key={k}>
              {renderInlinesWithSpans(node.children, blockIndex, spans, cursor, k)}
            </sub>
          );
        case 'link': {
          const inner = renderInlinesWithSpans(
            node.children,
            blockIndex,
            spans,
            cursor,
            k
          );
          if (node.target_chapter !== undefined) {
            return (
              <a
                key={k}
                href={`#${node.target_anchor ?? ''}`}
                data-interactive="true"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  jumpToLocation(
                    node.target_chapter!,
                    node.target_block,
                    node.target_anchor,
                    true
                  );
                }}
                style={{ color: 'var(--reader-accent)' }}
                className="underline decoration-dotted underline-offset-3 cursor-pointer hover:opacity-80"
              >
                {inner}
              </a>
            );
          }
          if (/^(https?:|mailto:)/i.test(node.href)) {
            return (
              <a
                key={k}
                href={node.href}
                target="_blank"
                rel="noopener noreferrer"
                data-interactive="true"
                style={{ color: 'var(--reader-accent)' }}
                className="underline underline-offset-3 hover:opacity-80"
              >
                {inner}
              </a>
            );
          }
          return <span key={k}>{inner}</span>;
        }
      }
    });
  }

  function renderBlockContent(block: CanonicalBlock) {
    const blockAnns = annotationsByBlock.get(block.block_index) ?? [];
    const spans =
      blockAnns.length > 0
        ? partitionBlockIntervals(
            block.text,
            blockAnns.map((a) => ({
              id: a.id,
              start: a.local_start_offset,
              end: a.local_end_offset,
            }))
          )
        : [];

    if (block.inlines && block.inlines.length > 0) {
      return renderInlinesWithSpans(
        block.inlines,
        block.block_index,
        spans,
        { pos: 0 },
        `b${block.block_index}`
      );
    }

    if (spans.length === 0) {
      return block.text;
    }

    return renderAnnotatedTextSlice(
      block.text,
      0,
      block.block_index,
      spans,
      `b${block.block_index}`
    );
  }

  const chapterList = useMemo(() => {
    if (!doc) return [];
    if (doc.chapters && doc.chapters.length > 0) return doc.chapters;
    const derived: Array<{ chapter_index: number; title: string; start_block: number }> = [];
    let lastCh = -1;
    for (const b of doc.blocks) {
      if (b.chapter_index !== lastCh) {
        lastCh = b.chapter_index;
        derived.push({
          chapter_index: b.chapter_index,
          title: b.chapter_title ?? `Chapter ${b.chapter_index + 1}`,
          start_block: b.block_index,
        });
      }
    }
    return derived;
  }, [doc]);

  function dismissHint() {
    setHintDismissed(true);
    try {
      window.localStorage.setItem(HINT_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage errors
    }
  }

  function handleCanvasClick(e: React.MouseEvent<HTMLElement>) {
    if (selection) return;
    if (
      e.target instanceof Element &&
      e.target.closest('button, a, [role="button"], [data-interactive="true"]')
    ) {
      return;
    }
    if (window.getSelection()?.toString()) return;
    setChromeVisible((prev) => !prev);
  }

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

  const isLegacyDoc = Boolean(doc && (doc.cts_version ?? 1) < CTS_SCHEMA_VERSION);

  const currentChapter = useMemo(() => {
    if (!doc || chapterList.length === 0) return null;
    return (
      chapterList.find((c) => c.chapter_index === activeChapterIndex) ??
      chapterList[0]
    );
  }, [doc, chapterList, activeChapterIndex]);

  const fontClass =
    prefs.fontFamily === 'book'
      ? 'marge-font-book'
      : prefs.fontFamily === 'editorial'
        ? 'marge-font-editorial'
        : 'marge-font-sans';

  const alignClass = prefs.align === 'justify' ? 'marge-prose-justified' : 'text-left';

  const measureClass =
    prefs.margins === 'narrow'
      ? 'max-w-[68ch] px-4 sm:px-6'
      : prefs.margins === 'wide'
        ? 'max-w-[52ch] px-8 sm:px-10'
        : 'max-w-[60ch] px-6 sm:px-8';

  const themeClass = `marge-theme-${prefs.theme}`;
  const lineHeightVal = LINE_HEIGHT_VALUES[prefs.lineHeight];

  function renderSemanticBlock(
    block: CanonicalBlock,
    idx: number,
    prevBlock: CanonicalBlock | null,
    isNewChapter: boolean
  ) {
    const kind = block.kind;
    const anchorAttr = block.anchor_ids?.join(' ');

    if (kind === 'image' && block.image) {
      const src = assetUrls[block.image.asset_id];
      const w = block.image.width;
      const h = block.image.height;
      return (
        <figure
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          data-interactive="true"
          className="scroll-mt-20 my-6 flex flex-col items-center"
        >
          <button
            type="button"
            disabled={!src}
            onClick={(e) => {
              e.stopPropagation();
              if (src) {
                setLightboxImage({
                  src,
                  alt: block.image!.alt,
                  caption: block.image!.caption,
                });
              }
            }}
            className="w-full overflow-hidden rounded-xl transition-transform duration-150 active:scale-[0.99] cursor-zoom-in"
          >
            {src ? (
              <img
                src={src}
                alt={block.image.alt}
                width={w}
                height={h}
                loading="lazy"
                decoding="async"
                style={{
                  aspectRatio: w && h ? `${w} / ${h}` : undefined,
                }}
                className={`mx-auto max-h-[65dvh] w-auto max-w-full rounded-xl object-contain ${
                  prefs.theme === 'night'
                    ? 'brightness-90 contrast-105'
                    : 'mix-blend-multiply'
                }`}
              />
            ) : (
              <div
                style={{
                  aspectRatio: w && h ? `${w} / ${h}` : '4 / 3',
                  backgroundColor: 'var(--reader-surface)',
                  borderColor: 'var(--reader-border)',
                }}
                className="mx-auto flex max-h-[45dvh] w-full items-center justify-center rounded-xl border text-xs opacity-60"
              >
                Loading image...
              </div>
            )}
          </button>
          {block.image.caption && (
            <figcaption
              style={{ color: 'var(--reader-muted)' }}
              className="mt-2 max-w-md text-center text-xs italic leading-relaxed"
            >
              {block.image.caption}
            </figcaption>
          )}
        </figure>
      );
    }

    if (kind === 'scene_break') {
      return (
        <div
          aria-hidden="true"
          style={{ color: 'var(--reader-muted)' }}
          className="my-8 text-center text-sm tracking-[0.55em] select-none"
        >
          * * *
        </div>
      );
    }

    const isLegacyHeading =
      !kind && (idx === 0 || isNewChapter || /^Chapter\b/i.test(block.text));

    if (kind === 'heading' || isLegacyHeading) {
      const level = block.heading_level ?? 1;
      const content = renderBlockContent(block);
      const hasAnns = (annotationsByBlock.get(block.block_index)?.length ?? 0) > 0;

      if (level === 1) {
        const chapterMatch = !hasAnns
          ? block.text.match(/^(Chapter\s+[IVXLCDM\d]+|Part\s+[IVXLCDM\d]+)\s*[:—-]\s*(.+)$/i)
          : null;

        return (
          <header
            data-block-index={block.block_index}
            data-chapter-index={block.chapter_index}
            data-anchor-ids={anchorAttr}
            className="scroll-mt-20 pt-4 pb-6 text-center"
          >
            {chapterMatch ? (
              <>
                <p
                  style={{ color: 'var(--reader-muted)' }}
                  className="mb-2 text-[11px] font-semibold uppercase tracking-[0.22em]"
                >
                  {chapterMatch[1]}
                </p>
                <h1 className="marge-heading text-[1.65em] font-semibold leading-tight tracking-tight">
                  {chapterMatch[2]}
                </h1>
              </>
            ) : (
              <h1 className="marge-heading text-[1.65em] font-semibold leading-tight tracking-tight">
                {content}
              </h1>
            )}
            <div
              aria-hidden="true"
              style={{ backgroundColor: 'var(--reader-border)' }}
              className="mx-auto mt-5 h-px w-10"
            />
          </header>
        );
      }

      if (level === 2) {
        return (
          <h2
            data-block-index={block.block_index}
            data-chapter-index={block.chapter_index}
            data-anchor-ids={anchorAttr}
            className="marge-heading scroll-mt-20 mt-8 mb-3 text-[1.25em] font-semibold leading-snug tracking-tight"
          >
            {content}
          </h2>
        );
      }
      return (
        <h3
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          className="marge-heading scroll-mt-20 mt-6 mb-2 text-[1.08em] font-semibold leading-snug"
        >
          {content}
        </h3>
      );
    }

    if (kind === 'blockquote') {
      return (
        <blockquote
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          style={{
            borderColor: 'var(--reader-accent)',
            color: 'var(--reader-muted)',
          }}
          className="marge-prose scroll-mt-20 my-5 border-l-2 py-0.5 pl-4 italic whitespace-pre-line"
        >
          {renderBlockContent(block)}
        </blockquote>
      );
    }

    if (kind === 'list_item') {
      return (
        <div className="relative mt-2.5 pl-5">
          <span
            aria-hidden="true"
            style={{ backgroundColor: 'var(--reader-muted)' }}
            className="absolute left-1 top-[0.65em] h-1.5 w-1.5 rounded-full select-none"
          />
          <p
            data-block-index={block.block_index}
            data-chapter-index={block.chapter_index}
            data-anchor-ids={anchorAttr}
            className={`marge-prose scroll-mt-20 ${alignClass} whitespace-pre-line`}
          >
            {renderBlockContent(block)}
          </p>
        </div>
      );
    }

    if (kind === 'pre') {
      return (
        <pre
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          style={{
            backgroundColor: 'var(--reader-surface)',
            borderColor: 'var(--reader-border)',
          }}
          className="scroll-mt-20 my-4 overflow-x-auto rounded-lg border p-3 font-mono text-sm"
        >
          {renderBlockContent(block)}
        </pre>
      );
    }

    const isContinuationParagraph =
      prevBlock !== null &&
      !isNewChapter &&
      (prevBlock.kind === 'paragraph' || !prevBlock.kind) &&
      !(idx === 1 && !prevBlock.kind);

    const useBookIndent = prefs.bookIndent && isContinuationParagraph;

    return (
      <p
        data-block-index={block.block_index}
        data-chapter-index={block.chapter_index}
        data-anchor-ids={anchorAttr}
        className={`marge-prose scroll-mt-20 ${alignClass} whitespace-pre-line ${
          useBookIndent ? 'marge-book-indent mt-1.5' : 'mt-4'
        }`}
      >
        {renderBlockContent(block)}
      </p>
    );
  }

  const progressPct =
    doc && doc.total_blocks > 0
      ? Math.min(100, Math.round(((highWaterBlock + 1) / doc.total_blocks) * 100))
      : 0;

  const showBars = chromeVisible || chaptersOpen || appearanceOpen;
  const fontSizeIdx = READER_FONT_SIZES.indexOf(
    prefs.fontSize as (typeof READER_FONT_SIZES)[number]
  );

  return (
    <div
      style={{
        backgroundColor: 'var(--reader-bg)',
        color: 'var(--reader-text)',
      }}
      className={`min-h-dvh transition-colors duration-200 ${themeClass}`}
    >
      {/* Always-visible 2px reading-progress hairline */}
      <div
        style={{ backgroundColor: 'var(--reader-border)' }}
        className="fixed inset-x-0 top-0 z-40 h-[2px] opacity-80"
        aria-hidden="true"
      >
        <div
          style={{
            width: `${progressPct}%`,
            backgroundColor: 'var(--reader-accent)',
          }}
          className="h-full transition-all duration-300 ease-out"
        />
      </div>

      {/* Single-row minimal Top Bar */}
      <header
        style={{
          backgroundColor: 'var(--reader-chrome-bg)',
          borderColor: 'var(--reader-border)',
        }}
        className={`fixed inset-x-0 top-0 z-30 safe-top border-b backdrop-blur-md transition-transform duration-200 ease-out ${
          showBars ? 'translate-y-0' : '-translate-y-full'
        }`}
      >
        <div className="mx-auto flex h-13 max-w-3xl items-center justify-between gap-2 px-2 sm:px-4">
          <button
            type="button"
            onClick={() => {
              clearActiveSwipeHighlight();
              onBack();
            }}
            aria-label="Back to shelf"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-xl px-2 text-sm font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
              <path d="M12.5 4.5L7 10l5.5 5.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="hidden sm:inline">Shelf</span>
          </button>

          <div className="min-w-0 flex-1 text-center">
            <h1 className="truncate text-sm font-semibold">
              {doc?.title ?? docMeta.title}
            </h1>
            {currentChapter && (
              <p
                style={{ color: 'var(--reader-muted)' }}
                className="truncate text-[11px]"
              >
                {currentChapter.title}
              </p>
            )}
          </div>

          <span
            style={{ color: 'var(--reader-muted)' }}
            className="marge-tabular flex min-w-[44px] shrink-0 items-center justify-end pr-2 font-mono text-xs font-medium"
          >
            {progressPct}%
          </span>
        </div>
      </header>

      <main className={`mx-auto ${measureClass} pb-36 pt-20`}>
        {loading && (
          <p
            style={{ color: 'var(--reader-muted)' }}
            className="py-12 text-center text-sm"
          >
            Opening book from local storage...
          </p>
        )}

        {loadError && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
            {loadError}
          </div>
        )}

        {!loading && !loadError && doc && (
          <article
            ref={setCanvasEl}
            onClick={handleCanvasClick}
            style={{
              fontSize: `${prefs.fontSize}px`,
              lineHeight: lineHeightVal,
            }}
            className={`marge-reader-canvas ${fontClass}`}
          >
            {isLegacyDoc && !legacyBannerDismissed && (
              <div
                data-interactive="true"
                style={{
                  backgroundColor: 'var(--reader-surface)',
                  borderColor: 'var(--reader-accent)',
                  color: 'var(--reader-text)',
                }}
                className="mb-4 flex items-center justify-between gap-2 rounded-2xl border pl-3.5 pr-1.5 py-2 text-xs leading-snug"
              >
                <span>
                  This book was imported with an older format. Re-import the EPUB on the
                  Shelf to enable embedded images, rich formatting, and active Table of
                  Contents links.
                </span>
                <button
                  type="button"
                  onClick={() => setLegacyBannerDismissed(true)}
                  aria-label="Dismiss format notice"
                  className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl opacity-70 hover:opacity-100 active:scale-95 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}

            {!hintDismissed && (
              <div
                data-interactive="true"
                style={{
                  backgroundColor: 'var(--reader-surface)',
                  borderColor: 'var(--reader-border)',
                  color: 'var(--reader-muted)',
                }}
                className="mb-6 flex items-center justify-between gap-2 rounded-2xl border pl-3.5 pr-1.5 py-2 text-xs leading-snug"
              >
                <span>
                  Swipe across any phrase to annotate. Tap underlined passages for notes, or tap
                  the page to toggle bars.
                </span>
                <button
                  type="button"
                  onClick={dismissHint}
                  aria-label="Dismiss tip"
                  className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl opacity-70 hover:opacity-100 active:scale-95 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}

            {chapterBlocks.map((block, idx) => {
              const prevBlock = idx > 0 ? chapterBlocks[idx - 1] : null;
              const isNewChapter = idx === 0;

              const threadAnnotations =
                activeThread?.blockIndex === block.block_index
                  ? activeThread.annotationIds
                      .map((id) => annotationsById.get(id))
                      .filter((a): a is VisibleAnnotation => Boolean(a))
                  : [];

              return (
                <div key={block.block_index}>
                  {renderSemanticBlock(block, idx, prevBlock, isNewChapter)}
                  {threadAnnotations.length > 0 && (
                    <InlineThread
                      annotations={threadAnnotations}
                      onClose={() => setActiveThread(null)}
                    />
                  )}
                </div>
              );
            })}

            {/* Chapter Navigation Footer */}
            {chapterList.length > 1 && (
              <footer
                data-interactive="true"
                style={{ borderColor: 'var(--reader-border)' }}
                className="mt-14 flex items-stretch justify-between gap-3 border-t pt-6"
              >
                {prevChapter ? (
                  <button
                    type="button"
                    onClick={() => jumpToLocation(prevChapter.chapter_index)}
                    style={{
                      backgroundColor: 'var(--reader-surface)',
                      borderColor: 'var(--reader-border)',
                    }}
                    className="flex min-h-[52px] flex-1 flex-col items-start justify-center rounded-2xl border px-4 py-2.5 text-left transition-transform duration-100 active:scale-[0.98] cursor-pointer"
                  >
                    <span
                      style={{ color: 'var(--reader-muted)' }}
                      className="text-[10px] font-semibold uppercase tracking-wider"
                    >
                      ← Previous
                    </span>
                    <span className="mt-0.5 line-clamp-1 text-xs font-semibold">
                      {prevChapter.title}
                    </span>
                  </button>
                ) : (
                  <div className="flex-1" />
                )}

                {nextChapter ? (
                  <button
                    type="button"
                    onClick={() => {
                      void handleMarkChapterRead();
                      jumpToLocation(nextChapter.chapter_index);
                    }}
                    style={{
                      backgroundColor: 'var(--reader-surface)',
                      borderColor: 'var(--reader-border)',
                    }}
                    className="flex min-h-[52px] flex-1 flex-col items-end justify-center rounded-2xl border px-4 py-2.5 text-right transition-transform duration-100 active:scale-[0.98] cursor-pointer"
                  >
                    <span
                      style={{ color: 'var(--reader-accent)' }}
                      className="text-[10px] font-semibold uppercase tracking-wider"
                    >
                      Next Chapter →
                    </span>
                    <span className="mt-0.5 line-clamp-1 text-xs font-semibold">
                      {nextChapter.title}
                    </span>
                  </button>
                ) : (
                  <div className="flex-1" />
                )}
              </footer>
            )}
          </article>
        )}
      </main>

      {/* Floating Back-to-Previous-Spot Pill after jumping via an internal link */}
      {returnLocation && (
        <div
          data-interactive="true"
          style={{ bottom: 'calc(4.5rem + env(safe-area-inset-bottom, 0px))' }}
          className="fixed inset-x-0 z-30 flex justify-center px-4 pointer-events-none"
        >
          <div
            style={{
              backgroundColor: 'var(--reader-surface)',
              borderColor: 'var(--reader-border)',
            }}
            className="pointer-events-auto flex items-center gap-1 rounded-full border pl-3.5 pr-1.5 py-1 shadow-lg animate-fade-in"
          >
            <button
              type="button"
              onClick={() => {
                const target = returnLocation;
                setReturnLocation(null);
                pendingScrollTargetRef.current = { scrollY: target.scrollY };
                if (target.chapterIndex === activeChapterIndex) {
                  window.scrollTo({ top: target.scrollY, behavior: 'smooth' });
                  pendingScrollTargetRef.current = null;
                } else {
                  setActiveChapterIndex(target.chapterIndex);
                }
              }}
              style={{ color: 'var(--reader-accent)' }}
              className="min-h-[36px] text-xs font-semibold cursor-pointer"
            >
              ← Back to previous spot
            </button>
            <button
              type="button"
              onClick={() => setReturnLocation(null)}
              aria-label="Dismiss back button"
              style={{ color: 'var(--reader-muted)' }}
              className="flex h-8 w-8 items-center justify-center rounded-full text-xs hover:opacity-80 cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Thumb-zone Bottom Reader Bar */}
      <nav
        aria-label="Reader controls"
        style={{
          backgroundColor: 'var(--reader-chrome-bg)',
          borderColor: 'var(--reader-border)',
        }}
        className={`fixed inset-x-0 bottom-0 z-30 safe-bottom border-t backdrop-blur-md transition-transform duration-200 ease-out ${
          showBars && !selection ? 'translate-y-0' : 'translate-y-full'
        }`}
      >
        <div className="mx-auto grid max-w-2xl grid-cols-4 gap-1 px-2 py-1">
          <button
            type="button"
            disabled={chapterList.length <= 1}
            onClick={() => setChaptersOpen(true)}
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-[0.97] disabled:opacity-40 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
              <path d="M4 5h12M4 10h12M4 15h8" strokeLinecap="round" />
            </svg>
            <span>Chapters</span>
          </button>

          <button
            type="button"
            onClick={() => setAppearanceOpen(true)}
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-[0.97] cursor-pointer"
          >
            <span className="marge-serif text-sm font-semibold leading-none">Aa</span>
            <span>Display</span>
          </button>

          <button
            type="button"
            onClick={() => setDebriefMode((prev) => !prev)}
            aria-pressed={debriefMode}
            style={
              debriefMode
                ? {
                    backgroundColor: 'var(--reader-highlight)',
                    color: 'var(--reader-accent)',
                  }
                : undefined
            }
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-all duration-100 ease-out hover:opacity-80 active:scale-[0.97] cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
              <path
                d="M10 2.5l6 2.5v4.5c0 4-2.6 6.8-6 8-3.4-1.2-6-4-6-8V5l6-2.5z"
                strokeLinejoin="round"
              />
            </svg>
            <span>{debriefMode ? 'Shield Off' : 'Shield On'}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleMarkChapterRead()}
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-[0.97] cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.8">
              <path d="M4.5 10.5l3.5 3.5 7.5-8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>Mark Read</span>
          </button>
        </div>
      </nav>

      {/* Chapters / Table of Contents Bottom Sheet */}
      <BottomSheet
        open={chaptersOpen}
        onClose={() => setChaptersOpen(false)}
        title="Table of Contents"
        subtitle={doc?.title ?? docMeta.title}
      >
        <div className="space-y-1 pb-2">
          {(doc?.toc && doc.toc.length > 0
            ? doc.toc
            : chapterList.map((c) => ({
                label: c.title,
                href: '',
                chapter_index: c.chapter_index,
                anchor_id: undefined as string | undefined,
                block_index: c.start_block,
                depth: 0,
              }))
          ).map((entry, idx) => {
            const isCurrent =
              entry.depth === 0 && activeChapterIndex === entry.chapter_index;
            return (
              <button
                key={`${entry.chapter_index}-${entry.block_index}-${idx}`}
                type="button"
                onClick={() =>
                  jumpToLocation(
                    entry.chapter_index,
                    entry.block_index,
                    entry.anchor_id,
                    false
                  )
                }
                style={{
                  paddingLeft: `${14 + Math.min(entry.depth, 3) * 16}px`,
                  ...(isCurrent
                    ? {
                        backgroundColor: 'var(--reader-highlight)',
                        color: 'var(--reader-accent)',
                      }
                    : undefined),
                }}
                className={`flex min-h-[48px] w-full items-center justify-between gap-3 rounded-xl pr-3.5 py-2.5 text-left transition-transform duration-100 ease-out active:scale-[0.99] cursor-pointer ${
                  entry.depth > 0 ? 'text-xs' : 'text-sm'
                } ${isCurrent ? 'font-semibold' : 'hover:opacity-80'}`}
              >
                <span className="truncate">{entry.label}</span>
                {isCurrent && (
                  <span
                    style={{ backgroundColor: 'var(--reader-accent)' }}
                    className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium text-white"
                  >
                    Reading
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* Reader Appearance (Aa) Bottom Sheet */}
      <BottomSheet
        open={appearanceOpen}
        onClose={() => setAppearanceOpen(false)}
        title="Display & Typography"
      >
        <div className="space-y-5 pb-3 text-sm">
          {/* Theme swatches */}
          <div className="space-y-2">
            <span
              style={{ color: 'var(--reader-muted)' }}
              className="block text-xs font-semibold uppercase tracking-wider"
            >
              Theme
            </span>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'paper', label: 'Paper', bg: '#FAF8F4', fg: '#1C1917' },
                  { id: 'sepia', label: 'Sepia', bg: '#F4ECD8', fg: '#3B2D1F' },
                  { id: 'night', label: 'Night', bg: '#141413', fg: '#DFDCD5' },
                ] as Array<{ id: ReaderTheme; label: string; bg: string; fg: string }>
              ).map((t) => {
                const active = prefs.theme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => updatePrefs({ theme: t.id })}
                    style={{
                      backgroundColor: t.bg,
                      color: t.fg,
                      borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                    }}
                    className={`flex min-h-[44px] items-center justify-center rounded-xl border-2 text-xs font-semibold transition-transform duration-100 active:scale-95 cursor-pointer`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Font Family */}
          <div className="space-y-2">
            <span
              style={{ color: 'var(--reader-muted)' }}
              className="block text-xs font-semibold uppercase tracking-wider"
            >
              Typeface
            </span>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'book', label: 'Book', cls: 'marge-font-book' },
                  { id: 'editorial', label: 'Editorial', cls: 'marge-font-editorial' },
                  { id: 'sans', label: 'Sans', cls: 'marge-font-sans' },
                ] as Array<{ id: ReaderFontFamily; label: string; cls: string }>
              ).map((f) => {
                const active = prefs.fontFamily === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => updatePrefs({ fontFamily: f.id })}
                    style={{
                      backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                      borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                    }}
                    className={`flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer ${f.cls}`}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Font Size Stepper */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span
                style={{ color: 'var(--reader-muted)' }}
                className="text-xs font-semibold uppercase tracking-wider"
              >
                Text Size
              </span>
              <span className="marge-tabular font-mono text-xs">{prefs.fontSize}px</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={fontSizeIdx <= 0}
                onClick={() =>
                  updatePrefs({ fontSize: READER_FONT_SIZES[Math.max(0, fontSizeIdx - 1)] })
                }
                style={{
                  backgroundColor: 'var(--reader-surface)',
                  borderColor: 'var(--reader-border)',
                }}
                className="flex min-h-[44px] items-center justify-center rounded-xl border text-sm font-semibold transition-transform duration-100 active:scale-95 disabled:opacity-40 cursor-pointer"
              >
                A−
              </button>
              <button
                type="button"
                disabled={fontSizeIdx >= READER_FONT_SIZES.length - 1}
                onClick={() =>
                  updatePrefs({
                    fontSize:
                      READER_FONT_SIZES[
                        Math.min(READER_FONT_SIZES.length - 1, fontSizeIdx + 1)
                      ],
                  })
                }
                style={{
                  backgroundColor: 'var(--reader-surface)',
                  borderColor: 'var(--reader-border)',
                }}
                className="flex min-h-[44px] items-center justify-center rounded-xl border text-base font-semibold transition-transform duration-100 active:scale-95 disabled:opacity-40 cursor-pointer"
              >
                A+
              </button>
            </div>
          </div>

          {/* Line Spacing */}
          <div className="space-y-2">
            <span
              style={{ color: 'var(--reader-muted)' }}
              className="block text-xs font-semibold uppercase tracking-wider"
            >
              Line Spacing
            </span>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'tight', label: 'Tight' },
                  { id: 'comfortable', label: 'Normal' },
                  { id: 'airy', label: 'Airy' },
                ] as Array<{ id: ReaderLineHeight; label: string }>
              ).map((lh) => {
                const active = prefs.lineHeight === lh.id;
                return (
                  <button
                    key={lh.id}
                    type="button"
                    onClick={() => updatePrefs({ lineHeight: lh.id })}
                    style={{
                      backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                      borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                    }}
                    className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer"
                  >
                    {lh.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Alignment & Margins */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <span
                style={{ color: 'var(--reader-muted)' }}
                className="block text-xs font-semibold uppercase tracking-wider"
              >
                Alignment
              </span>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'left', label: 'Left' },
                    { id: 'justify', label: 'Justify' },
                  ] as Array<{ id: ReaderAlign; label: string }>
                ).map((a) => {
                  const active = prefs.align === a.id;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => updatePrefs({ align: a.id })}
                      style={{
                        backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                        borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                      }}
                      className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer"
                    >
                      {a.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <span
                style={{ color: 'var(--reader-muted)' }}
                className="block text-xs font-semibold uppercase tracking-wider"
              >
                Margins
              </span>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'narrow', label: 'S' },
                    { id: 'normal', label: 'M' },
                    { id: 'wide', label: 'L' },
                  ] as Array<{ id: ReaderMargins; label: string }>
                ).map((m) => {
                  const active = prefs.margins === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => updatePrefs({ margins: m.id })}
                      style={{
                        backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                        borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                      }}
                      className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer"
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Book Indents Toggle */}
          <button
            type="button"
            onClick={() => updatePrefs({ bookIndent: !prefs.bookIndent })}
            aria-pressed={prefs.bookIndent}
            style={{
              backgroundColor: 'var(--reader-surface)',
              borderColor: 'var(--reader-border)',
            }}
            className="flex min-h-[48px] w-full items-center justify-between rounded-xl border px-3.5 text-left transition-transform duration-100 active:scale-[0.99] cursor-pointer"
          >
            <div>
              <span className="block text-xs font-semibold">Book Paragraph Indents</span>
              <span style={{ color: 'var(--reader-muted)' }} className="block text-[11px]">
                First-line indent on consecutive paragraphs
              </span>
            </div>
            <span
              style={{
                backgroundColor: prefs.bookIndent ? 'var(--reader-accent)' : 'var(--reader-border)',
              }}
              className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold text-white"
            >
              {prefs.bookIndent ? 'ON' : 'OFF'}
            </span>
          </button>
        </div>
      </BottomSheet>

      {selection && (
        <ActionDock
          selection={selection}
          onSaved={() => {
            clearActiveSwipeHighlight();
            setSelection(null);
            setAnnotationVersion((v) => v + 1);
          }}
          onCancel={() => {
            clearActiveSwipeHighlight();
            setSelection(null);
          }}
        />
      )}

      <ImageLightbox
        src={lightboxImage?.src ?? null}
        alt={lightboxImage?.alt ?? ''}
        caption={lightboxImage?.caption}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
}
