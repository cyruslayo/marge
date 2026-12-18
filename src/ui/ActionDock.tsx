import { useEffect, useRef, useState } from 'react';
import { nextLocalHlcAbove, tickLocalHlc } from '../core/hlc';
import {
  DEFAULT_HIGHLIGHT_COLOR,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_COLOR_LABELS,
  type Annotation,
  type ChapterMeta,
  type HighlightColor,
} from '../core/types';
import {
  isDictionaryCandidate,
  lookupWord,
  type DictionaryResult,
} from '../core/dictionary';
import { transcribeAudio } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import {
  CURRENT_USER_ID,
  DEFAULT_GROUP_ID,
  computeKeyboardScrollDelta,
} from './readerHelpers';
import { scrollBehavior } from './motion';
import type { ShareCardQuotePayload } from './ShareCardSheet';
import type { SelectionResult } from './useOneSwipe';
import { useVoiceRecorder } from './useVoiceRecorder';
import type { RecordedVoiceResult } from './useVoiceRecorder';

type DockMode = 'menu' | 'comment' | 'voice' | 'link' | 'define';

interface ActionDockProps {
  selection: SelectionResult;
  groupId?: string;
  authorId?: string;
  chapters?: ChapterMeta[];
  hasE2eeKey?: boolean;
  onSaved: (saved: Annotation) => void;
  onCancel: () => void;
  /** Offered instead of Highlight and Copy when the selection is an existing highlight. */
  onRemoveHighlight?: () => void;
  onLaser?: () => void;
  /** Opens the editorial share-card sheet for the selected passage. */
  onShareCard?: (payload: ShareCardQuotePayload) => void;
  /** True when the reader is signed out. Voice memos and Circle comments are locked. */
  isGuest?: boolean;
  isSyncedGroup?: boolean;
  onRequireAuth?: (reason?: string) => void;
}

export function ActionDock({
  selection,
  groupId = DEFAULT_GROUP_ID,
  authorId = CURRENT_USER_ID,
  chapters = [],
  hasE2eeKey = false,
  onSaved,
  onCancel,
  onRemoveHighlight,
  onLaser,
  onShareCard,
  isGuest = false,
  isSyncedGroup = false,
  onRequireAuth,
}: ActionDockProps) {
  const [mode, setMode] = useState<DockMode>('menu');
  const [highlightColor, setHighlightColor] = useState<HighlightColor>(DEFAULT_HIGHLIGHT_COLOR);
  const [dictionary, setDictionary] = useState<DictionaryResult | null>(null);
  const [commentText, setCommentText] = useState('');
  const [sealChapterIdx, setSealChapterIdx] = useState<string>('');
  const [revealMenu, setRevealMenu] = useState<'closed' | 'quick' | 'all'>('closed');
  const [linkQuery, setLinkQuery] = useState('');
  const [linkHits, setLinkHits] = useState<Array<{ cts_hash: string; doc_title: string; block_index: number; snippet: string }>>([]);
  const [linkNote, setLinkNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  // A stopped recording waits here until it is saved or discarded.
  const [review, setReview] = useState<RecordedVoiceResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const previewRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (!review) return;
    const url = URL.createObjectURL(new Blob([review.buffer], { type: review.mimeType }));
    const audio = new Audio(url);
    audio.addEventListener('ended', () => setPreviewing(false));
    previewRef.current = audio;
    return () => {
      audio.pause();
      previewRef.current = null;
      setPreviewing(false);
      URL.revokeObjectURL(url);
    };
  }, [review]);

  async function togglePreview() {
    const audio = previewRef.current;
    if (!audio) return;
    if (previewing) {
      audio.pause();
      setPreviewing(false);
      return;
    }
    try {
      await audio.play();
      setPreviewing(true);
    } catch {
      setError('This recording cannot be played here');
    }
  }

  // A tap anywhere else dismisses the floating menu.
  useEffect(() => {
    if (mode !== 'menu' && mode !== 'define') return;
    const handleClick = (e: MouseEvent) => {
      // The path is fixed at dispatch, so it still holds a menu that has since re-rendered.
      const inside = e
        .composedPath()
        .some((node) => node instanceof Element && node.hasAttribute('data-action-dock'));
      if (!inside) onCancel();
    };
    // Deferred, so the tap that opened the menu is not counted.
    const timer = window.setTimeout(() => document.addEventListener('click', handleClick));
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('click', handleClick);
    };
  }, [mode, onCancel]);

  useEffect(() => {
    if (!selection.viaKeyboard) return;
    const origin = document.activeElement;
    dockRef.current?.querySelector('button')?.focus();
    return () => {
      if (origin instanceof HTMLElement && origin.isConnected) {
        origin.focus({ preventScroll: true });
      }
    };
  }, [selection]);

  async function copyQuote() {
    try {
      await navigator.clipboard.writeText(selection.anchor.exact);
      setCopied(true);
    } catch {
      setError('Copying is blocked by this browser');
    }
  }

  // Dismiss floating menu if user scrolls more than 60px away from the selection
  useEffect(() => {
    if (mode !== 'menu' && mode !== 'define') return;
    const initialScrollY = window.scrollY;
    const handleScroll = () => {
      if (Math.abs(window.scrollY - initialScrollY) > 60) {
        onCancel();
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll);
    };
  }, [mode, onCancel]);

  const {
    status: recStatus,
    liveLevel,
    elapsedMs,
    micError,
    startRecording,
    stopRecording,
    cancelRecording,
    simulateVoiceNote,
  } = useVoiceRecorder();

  const revealMenuOpenRef = useRef(false);
  revealMenuOpenRef.current = revealMenu !== 'closed';

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Escape closes the "Reveal later" popover first, not the whole note.
      if (revealMenuOpenRef.current) {
        setRevealMenu('closed');
        return;
      }
      cancelRecording();
      onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cancelRecording, onCancel]);

  // Mobile keyboard fix: keep the selected line visible above the virtual keyboard
  useEffect(() => {
    if (mode !== 'comment') return;
    const vv = window.visualViewport;
    if (!vv) return;

    const adjustForKeyboard = () => {
      const dockHeight = dockRef.current?.getBoundingClientRect().height ?? 210;
      const delta = computeKeyboardScrollDelta(
        selection.rect.bottom,
        vv.height,
        vv.offsetTop,
        dockHeight
      );
      if (delta > 0) {
        window.scrollBy({ top: delta, behavior: scrollBehavior() });
      }
    };

    vv.addEventListener('resize', adjustForKeyboard);
    vv.addEventListener('scroll', adjustForKeyboard);
    const timer = window.setTimeout(adjustForKeyboard, 120);

    return () => {
      window.clearTimeout(timer);
      vv.removeEventListener('resize', adjustForKeyboard);
      vv.removeEventListener('scroll', adjustForKeyboard);
    };
  }, [mode, selection.rect.bottom]);

  async function saveHighlight(color: HighlightColor = highlightColor) {
    setSaving(true);
    setError(null);
    try {
      const now = Date.now();
      const annotation: Annotation = {
        id: globalThis.crypto.randomUUID(),
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'highlight',
        highlight_color: color,
        anchor: selection.anchor,
        created_at: now,
        hlc: tickLocalHlc(now),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save highlight');
    } finally {
      setSaving(false);
    }
  }

  function pickHighlightColor(color: HighlightColor) {
    setHighlightColor(color);
  }

  /** A swatch in the menu is a one-tap highlight in that ink. */
  function highlightWithColor(color: HighlightColor) {
    setHighlightColor(color);
    void saveHighlight(color);
  }

  function openDictionary() {
    setMode('define');
    setDictionary(null);
    void lookupWord(selection.anchor.exact).then((result) => setDictionary(result));
  }

  async function saveComment() {
    const trimmed = commentText.trim();
    if (!trimmed) return;
    setSaving(true);
    setError(null);
    try {
      const targetChapter =
        sealChapterIdx !== ''
          ? chapters.find(
              (c) =>
                c.chapter_index === Number(sealChapterIdx) &&
                c.start_block > selection.anchor.block_index
            )
          : undefined;
      const now = Date.now();
      const annotation: Annotation = {
        id: globalThis.crypto.randomUUID(),
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'comment',
        highlight_color: highlightColor,
        anchor: selection.anchor,
        body_text: trimmed,
        created_at: now,
        hlc: tickLocalHlc(now),
        ...(targetChapter
          ? {
              unlock_at_block: targetChapter.start_block,
              unlock_chapter_title: targetChapter.title,
            }
          : {}),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save comment');
    } finally {
      setSaving(false);
    }
  }

  async function commitVoiceResult(result: RecordedVoiceResult) {
    setSaving(true);
    setError(null);
    try {
      const annotationId = globalThis.crypto.randomUUID();
      const { audio_opfs_path } = await mediaClient.writeAudioBlob(
        annotationId,
        result.buffer.slice(0)
      );
      const now = Date.now();
      const annotation: Annotation = {
        id: annotationId,
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'voice',
        anchor: selection.anchor,
        audio_opfs_path,
        waveform_peaks: result.waveformPeaks,
        body_text: JSON.stringify({
          mimeType: result.mimeType,
          durationMs: result.durationMs,
        }),
        created_at: now,
        hlc: tickLocalHlc(now),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
      if (
        !hasE2eeKey &&
        import.meta.env.MODE !== 'test' &&
        typeof navigator !== 'undefined' &&
        navigator.onLine !== false
      ) {
        const audioCopy = result.buffer.slice(0);
        void transcribeAudio(audioCopy, result.mimeType)
          .then(async (res) => {
            if (!res.transcript) return;
            const transcriptNow = Date.now();
            const withTranscript: Annotation = {
              ...annotation,
              transcript_text: res.transcript,
              updated_at: transcriptNow,
              // An update, not a replay: fresh HLC past the creation tick.
              hlc: nextLocalHlcAbove(annotation.hlc, transcriptNow),
            };
            await storageClient.saveAnnotation(withTranscript);
            onSaved(withTranscript);
          })
          .catch(() => {});
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save voice memo');
    } finally {
      setSaving(false);
    }
  }

  async function handleStopVoice() {
    const res = await stopRecording();
    if (res) setReview(res);
  }

  function discardVoice() {
    cancelRecording();
    onCancel();
  }

  function openCommentComposer() {
    if (isGuest && isSyncedGroup) {
      onRequireAuth?.('Sign in free to comment in a Reading Circle.');
      return;
    }
    setMode('comment');
  }

  function openVoiceRecorder() {
    if (isGuest) {
      onRequireAuth?.('Sign in free to record voice memos.');
      return;
    }
    setMode('voice');
  }

  const vw = typeof window !== 'undefined' ? window.innerWidth : 800;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 700;
  const dockWidth = Math.min(vw - 24, 340);
  const left = Math.max(12, Math.min(vw - dockWidth - 12, selection.rect.left));
  const placeBelow = selection.rect.top < 120;
  const top = placeBelow
    ? Math.min(vh - 72, selection.rect.bottom + 10)
    : Math.max(60, selection.rect.top - 60);

  const menuButton =
    'min-h-[44px] flex-1 rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-95 cursor-pointer';

  const colorSwatches = (onPick: (color: HighlightColor) => void) => (
    <div
      role="group"
      aria-label="Highlight color"
      className="flex items-center justify-center gap-2.5 px-1 pb-1.5 pt-0.5"
    >
      {HIGHLIGHT_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          disabled={saving}
          aria-label={`${HIGHLIGHT_COLOR_LABELS[color]} highlight`}
          title={HIGHLIGHT_COLOR_LABELS[color]}
          aria-pressed={highlightColor === color}
          onClick={() => onPick(color)}
          style={{
            backgroundColor: `var(--hl-${color}-solid, #D97706)`,
            boxShadow:
              highlightColor === color
                ? '0 0 0 2px var(--reader-surface, #FFFFFF), 0 0 0 3.5px var(--reader-text, #1C1917)'
                : undefined,
          }}
          className="h-6 w-6 rounded-full border border-black/10 transition-transform duration-100 ease-out hover:scale-110 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 cursor-pointer"
        />
      ))}
    </div>
  );

  if (mode === 'define') {
    return (
      <div
        ref={dockRef}
        data-action-dock="true"
        data-interactive="true"
        style={{ left: `${left}px`, top: `${top}px`, width: `${dockWidth}px` }}
        className="fixed z-40 rounded-2xl border marge-panel p-2 shadow-xl backdrop-blur-md animate-fade-in"
      >
        <div className="flex items-start justify-between gap-2 px-1 pt-0.5">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">
              {dictionary?.word ?? selection.anchor.exact}
            </p>
            {dictionary?.phonetic && (
              <p className="marge-muted truncate text-[11px] font-mono">{dictionary.phonetic}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close dictionary"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs marge-muted marge-hover cursor-pointer"
          >
            ✕
          </button>
        </div>
        {!dictionary ? (
          <p className="px-1 py-3 text-xs marge-muted">Looking up…</p>
        ) : dictionary.error ? (
          <p className="px-1 py-2 text-xs marge-muted" role="status">
            {dictionary.error}
          </p>
        ) : (
          <div className="max-h-64 space-y-2.5 overflow-y-auto px-1 pb-1 pt-1.5">
            {dictionary.meanings.slice(0, 3).map((meaning, mi) => (
              <section key={`${meaning.partOfSpeech}-${mi}`} className="space-y-1">
                <p className="text-[11px] font-semibold uppercase tracking-wide marge-muted">
                  {meaning.partOfSpeech}
                </p>
                <ol className="list-decimal space-y-1 pl-4 text-xs leading-snug">
                  {meaning.definitions.slice(0, 3).map((def, di) => (
                    <li key={di}>
                      {def.definition}
                      {def.example && (
                        <span className="mt-0.5 block italic marge-muted">
                          “{def.example}”
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            ))}
            {dictionary.cached && (
              <p className="text-[10px] marge-muted">From your offline cache.</p>
            )}
          </div>
        )}
      </div>
    );
  }

  if (mode === 'menu') {
    return (
      <div
        ref={dockRef}
        data-action-dock="true"
        data-interactive="true"
        style={{ left: `${left}px`, top: `${top}px`, width: `${dockWidth}px` }}
        className="fixed z-40 rounded-2xl border marge-panel p-1.5 shadow-xl backdrop-blur-md animate-fade-in"
      >
        {!onRemoveHighlight && colorSwatches(highlightWithColor)}
        <div className="flex items-center justify-between gap-1">
          {onRemoveHighlight ? (
            <button type="button" onClick={onRemoveHighlight} className={`${menuButton} whitespace-nowrap`}>
              Remove highlight
            </button>
          ) : (
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveHighlight()}
              className={menuButton}
            >
              Highlight
            </button>
          )}
          <button type="button" onClick={openCommentComposer} className={menuButton}>
            Comment
          </button>
          <button type="button" onClick={openVoiceRecorder} className={menuButton}>
            Voice
          </button>
          {!onRemoveHighlight && isDictionaryCandidate(selection.anchor.exact) && (
            <button type="button" onClick={openDictionary} className={menuButton}>
              Define
            </button>
          )}
          {!onRemoveHighlight && (
            <>
              <button
                type="button"
                onClick={() => void copyQuote()}
                aria-label={copied ? 'Copied quote' : 'Copy quote'}
                className={menuButton}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setMoreOpen((v) => !v)}
                  aria-label="More actions"
                  aria-expanded={moreOpen}
                  className="flex min-h-[44px] min-w-[38px] items-center justify-center rounded-xl px-2 text-xs font-medium marge-muted marge-hover transition-transform duration-100 ease-out active:scale-95 cursor-pointer"
                >
                  ⋯
                </button>
                {moreOpen && (
                  <div className="absolute right-0 bottom-full mb-1.5 w-36 rounded-xl border marge-panel p-1 shadow-xl">
                    {onShareCard && (
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          onCancel();
                          onShareCard({ quote: selection.anchor.exact });
                        }}
                        className="flex min-h-[40px] w-full items-center rounded-lg px-2.5 text-left text-xs font-medium marge-hover cursor-pointer"
                      >
                        Share Card
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        setMode('link');
                      }}
                      className="flex min-h-[40px] w-full items-center rounded-lg px-2.5 text-left text-xs font-medium marge-hover cursor-pointer"
                    >
                      Link passage
                    </button>
                    {onLaser && (
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          onLaser();
                        }}
                        className="flex min-h-[40px] w-full items-center rounded-lg px-2.5 text-left text-xs font-medium marge-hover cursor-pointer"
                      >
                        Laser pointer
                      </button>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close menu"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-xs marge-muted marge-hover transition-transform duration-100 ease-out active:scale-95 cursor-pointer"
          >
            ✕
          </button>
        </div>
        {error && <p className="mt-1 px-2 text-xs text-rose-600">{error}</p>}
      </div>
    );
  }

  const quiet =
    'min-h-[44px] rounded-xl px-4 text-sm font-medium marge-muted marge-hover transition-transform duration-100 ease-out active:scale-[0.97] disabled:opacity-40 cursor-pointer';
  const primary =
    'min-h-[44px] rounded-xl marge-primary px-5 text-sm font-medium transition-transform duration-100 ease-out active:scale-[0.97] disabled:opacity-40 cursor-pointer';

  // "Reveal later": hold a note back until the circle reaches a later chapter. Works the same
  // for a plot hunch in a novel and a "the author will get to this" note in non-fiction.
  const laterChapters = chapters.filter((c) => c.start_block > selection.anchor.block_index);
  const chapterLabel = (c: ChapterMeta) => c.title || `Chapter ${c.chapter_index + 1}`;
  const revealTarget =
    sealChapterIdx !== ''
      ? laterChapters.find((c) => c.chapter_index === Number(sealChapterIdx))
      : undefined;
  const pickReveal = (c: ChapterMeta | null) => {
    setSealChapterIdx(c ? String(c.chapter_index) : '');
    setRevealMenu('closed');
  };
  const nextChapter = laterChapters[0];
  const finalChapter = laterChapters.length > 1 ? laterChapters[laterChapters.length - 1] : undefined;
  const revealOption =
    'flex min-h-[44px] w-full flex-col items-start justify-center rounded-lg px-3 py-1.5 text-left marge-hover cursor-pointer';

  const revealControl = (
    <div className="relative mr-auto min-w-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={revealMenu !== 'closed'}
        onClick={() => setRevealMenu(revealMenu === 'closed' ? 'quick' : 'closed')}
        className={`flex min-h-[44px] max-w-full items-center gap-1.5 rounded-xl px-2.5 text-xs font-medium marge-hover cursor-pointer ${
          revealTarget ? '' : 'marge-muted'
        }`}
      >
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <circle cx="8" cy="8" r="6.25" />
          <path d="M8 4.75V8l2.25 1.5" />
        </svg>
        <span className="truncate">
          {revealTarget ? `Hidden until ${chapterLabel(revealTarget)}` : 'Reveal later'}
        </span>
      </button>
      {revealMenu !== 'closed' && (
        <div
          role="dialog"
          aria-label="Reveal later"
          className="absolute bottom-full left-0 z-10 mb-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-2xl border marge-panel p-1.5 shadow-xl animate-fade-in"
        >
          <p className="px-3 pb-1.5 pt-1 text-xs marge-muted">
            Your circle sees this when they reach…
          </p>
          {revealMenu === 'quick' ? (
            <>
              <button type="button" onClick={() => pickReveal(nextChapter)} className={revealOption}>
                <span className="text-sm font-medium">Next chapter</span>
                <span className="w-full truncate text-xs marge-muted">{chapterLabel(nextChapter)}</span>
              </button>
              {finalChapter && (
                <button type="button" onClick={() => pickReveal(finalChapter)} className={revealOption}>
                  <span className="text-sm font-medium">Final chapter</span>
                  <span className="w-full truncate text-xs marge-muted">{chapterLabel(finalChapter)}</span>
                </button>
              )}
              {laterChapters.length > 2 && (
                <button type="button" onClick={() => setRevealMenu('all')} className={revealOption}>
                  <span className="text-sm font-medium">Choose a chapter…</span>
                </button>
              )}
            </>
          ) : (
            <div className="max-h-[40vh] overflow-y-auto overscroll-contain">
              {laterChapters.map((c) => (
                <button
                  key={c.chapter_index}
                  type="button"
                  aria-pressed={revealTarget?.chapter_index === c.chapter_index}
                  onClick={() => pickReveal(c)}
                  className={`${revealOption} text-sm ${
                    revealTarget?.chapter_index === c.chapter_index ? 'font-semibold' : ''
                  }`}
                >
                  <span className="w-full truncate">{chapterLabel(c)}</span>
                </button>
              ))}
            </div>
          )}
          {revealTarget && (
            <button
              type="button"
              onClick={() => pickReveal(null)}
              className="mt-1 flex min-h-[40px] w-full items-center rounded-lg border-t px-3 text-left text-xs marge-muted marge-hover cursor-pointer"
            >
              Show it right away instead
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50">
      <div
        onClick={() => {
          cancelRecording();
          onCancel();
        }}
        className="fixed inset-0 z-40 bg-stone-950/25 backdrop-blur-[1px] animate-fade-in"
      />
      <div
        ref={dockRef}
        data-interactive="true"
        style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))' }}
        className="fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-xl rounded-t-3xl border-t marge-panel px-4 pt-3 shadow-2xl animate-sheet-up"
      >
        <div className="mb-2 flex justify-center" aria-hidden="true">
          <span className="h-1 w-10 marge-track rounded-full" />
        </div>

        {mode === 'comment' && (
          <div className="space-y-3">
            <span className="block text-xs font-semibold uppercase tracking-wider marge-muted">
              Add margin note
            </span>
            <p
              style={{ borderColor: `var(--hl-${highlightColor}-solid, #D97706)` }}
              className="line-clamp-2 border-l-2 pl-2.5 text-xs italic marge-muted"
            >
              &ldquo;{selection.anchor.exact}&rdquo;
            </p>
            {colorSwatches(pickHighlightColor)}
            <textarea
              autoFocus
              rows={3}
              enterKeyHint="send"
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
              placeholder="Write a thought for your reading circle..."
              className="w-full resize-none rounded-xl border marge-field p-3 text-base"
            />
            <div className="flex items-center justify-end gap-2">
              {laterChapters.length > 0 && revealControl}
              <button type="button" onClick={onCancel} className={quiet}>
                Cancel
              </button>
              <button
                type="button"
                disabled={saving || !commentText.trim()}
                onClick={saveComment}
                className={primary}
              >
                {saving ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        )}

        {mode === 'link' && (
          <div className="space-y-3">
            <span className="block text-xs font-semibold uppercase tracking-wider marge-muted">
              Link to another passage
            </span>
            <p className="line-clamp-2 border-l-2 border-amber-400 pl-2.5 text-xs italic marge-muted">
              &ldquo;{selection.anchor.exact}&rdquo;
            </p>
            <input
              type="search"
              autoFocus
              value={linkQuery}
              onChange={(e) => {
                const q = e.target.value;
                setLinkQuery(q);
                if (q.trim() && typeof storageClient.searchLibrary === 'function') {
                  void storageClient
                    .searchLibrary({ query: q.trim(), limit: 6, viewer_ids: [authorId] })
                    .then((res) => setLinkHits(res))
                    .catch(() => setLinkHits([]));
                } else {
                  setLinkHits([]);
                }
              }}
              placeholder="Search any book in your library…"
              className="min-h-[40px] w-full rounded-xl border marge-field px-3 text-xs"
            />
            <input
              type="text"
              value={linkNote}
              onChange={(e) => setLinkNote(e.target.value)}
              placeholder="Optional connection note…"
              className="min-h-[38px] w-full rounded-xl border marge-field px-3 text-xs"
            />
            <div className="max-h-40 space-y-1.5 overflow-y-auto">
              {linkHits.map((hit, idx) => (
                <button
                  key={`${hit.cts_hash}-${hit.block_index}-${idx}`}
                  type="button"
                  onClick={() => {
                    if (typeof storageClient.createPassageLink === 'function') {
                      void storageClient
                        .createPassageLink({
                          from_doc_hash: selection.anchor.source_cts_hash,
                          from_block_index: selection.anchor.block_index,
                          from_exact: selection.anchor.exact,
                          to_doc_hash: hit.cts_hash,
                          to_block_index: hit.block_index,
                          to_exact: hit.snippet.replace(/<<|>>/g, ''),
                          note: linkNote.trim() || undefined,
                        })
                        .then(() => onCancel());
                    }
                  }}
                  className="w-full rounded-xl border marge-field p-2 text-left text-xs hover:opacity-80 cursor-pointer"
                >
                  <p className="font-semibold truncate">{hit.doc_title}</p>
                  <p className="line-clamp-2 opacity-80">{hit.snippet.replace(/<<|>>/g, '')}</p>
                </button>
              ))}
            </div>
            <div className="flex justify-end">
              <button type="button" onClick={onCancel} className={quiet}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {mode === 'voice' && (
          <div className="space-y-3">
            <span className="block text-xs font-semibold uppercase tracking-wider marge-muted">
              Offline voice memo
            </span>

            <div className="space-y-2 rounded-2xl border marge-field p-3.5">
              <div className="flex items-center justify-between text-xs marge-muted">
                <span>
                  {review
                    ? 'Review before saving'
                    : recStatus === 'recording'
                      ? 'Recording...'
                      : recStatus === 'processing'
                        ? 'Encoding...'
                        : 'Ready to record'}
                </span>
                <span className="font-mono">
                  {((review ? review.durationMs : elapsedMs) / 1000).toFixed(1)}s
                </span>
              </div>
              <div className="h-2.5 w-full marge-track overflow-hidden rounded-full">
                <div
                  style={{ width: `${review ? 100 : Math.max(4, Math.round(liveLevel * 100))}%` }}
                  className="h-full rounded-full bg-amber-600 transition-all duration-75"
                />
              </div>
            </div>

            {micError && !review && (
              <p className="rounded-xl marge-field border px-3 py-2 text-xs">
                Mic unavailable ({micError}). You can use a simulated 3s voice note below.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              {review ? (
                <>
                  <button type="button" onClick={() => void togglePreview()} className={quiet}>
                    {previewing ? 'Pause' : 'Play'}
                  </button>
                  <div className="flex gap-2">
                    <button type="button" disabled={saving} onClick={discardVoice} className={quiet}>
                      Discard
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void commitVoiceResult(review)}
                      className={primary}
                    >
                      {saving ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <button type="button" onClick={discardVoice} className={quiet}>
                    {recStatus === 'recording' ? 'Discard' : 'Cancel'}
                  </button>
                  {recStatus === 'recording' ? (
                    <button
                      type="button"
                      onClick={() => void handleStopVoice()}
                      className="min-h-[44px] flex-1 rounded-xl bg-rose-600 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-rose-700 active:scale-[0.97] cursor-pointer"
                    >
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={recStatus === 'processing'}
                      onClick={() => void startRecording()}
                      className={`${primary} flex-1`}
                    >
                      Start Mic
                    </button>
                  )}
                  {micError && (
                    <button
                      type="button"
                      disabled={recStatus === 'recording'}
                      onClick={() => setReview(simulateVoiceNote())}
                      className="min-h-[44px] rounded-xl border marge-field px-3 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-[0.97] disabled:opacity-40 cursor-pointer"
                    >
                      Simulate 3s Voice Note
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {error && <p className="mt-2 text-xs text-rose-600">{error}</p>}
      </div>
    </div>
  );
}
