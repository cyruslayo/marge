import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { createTimeline, waapi, type Timeline } from 'animejs';
import {
  BookHeart,
  Highlighter,
  Lock,
  Pause,
  Play,
  RotateCcw,
  Shield,
  ShieldCheck,
} from 'lucide-react';
import {
  ANIME_SLIDER_SPRING,
  runCompositorWaapi,
  slideSegmentedPill,
  syncPreMountedPane,
} from './animeMotion';
import {
  ANIME_PAPER_EASE,
  ANIME_PAPER_EXIT_EASE,
  ANIME_TIMING_MS,
  CHOREOGRAPHY_SETTLE_MS,
  computeSegmentedPillOffset,
  formatMemoTime,
  isNoteRevealed,
  MARGINALIA_SEQUENCE,
  PRIVACY_SEQUENCE,
  SPOILER_SEQUENCE,
  type NoteDemoMode,
  type PrivacyDemoMode,
} from './landingParallax';

interface DemoProps {
  inView: boolean;
  reducedMotion: boolean;
  scope: 'desktop' | 'mobile';
}

const SPOILER_NOTES = [
  {
    chapter: 1,
    author: 'Amara',
    location: 'Ch. 1',
    text: 'That dry chronometer clicking against the storm feels like a countdown.',
  },
  {
    chapter: 2,
    author: 'Tomi',
    location: 'Ch. 2',
    text: 'Look at the beeswax seal—the same glassmaker crest from her grandfather’s ledger.',
  },
  {
    chapter: 3,
    author: 'Nadia',
    location: 'Ch. 3',
    text: 'The double reflection was never fog—it was her grandfather’s signal mirror.',
  },
] as const;

const VOICE_TRANSCRIPT_SEGMENTS = [
  {
    atSec: 1,
    text: '“I literally gasped out loud—',
  },
  {
    atSec: 4,
    text: 'her grandfather left notes here thirty years ago, and now ours sit right beside his.',
  },
  {
    atSec: 10,
    text: 'Don’t start Chapter II without me.”',
  },
] as const;

const MEMO_DURATION_SEC = 14;
const MEMO_DURATION_MS = MEMO_DURATION_SEC * 1000;
const DEMO_WAVE = [34, 58, 86, 62, 46, 94, 72, 50, 80, 98, 66, 44, 76, 88, 56, 40, 70, 52, 82, 48];

function ReplayAction({
  visible,
  label,
  reducedMotion,
  onReplay,
}: {
  visible: boolean;
  label: string;
  reducedMotion: boolean;
  onReplay: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    const el = btnRef.current;
    if (!el) return;
    el.style.pointerEvents = visible ? 'auto' : 'none';

    if (!mountedRef.current) {
      mountedRef.current = true;
      el.style.opacity = visible ? '1' : '0';
      el.style.transform = visible ? 'translate3d(0px, 0px, 0px)' : 'translate3d(4px, 0px, 0px)';
      return;
    }

    const anim = runCompositorWaapi(
      el,
      visible
        ? {
            opacity: 1,
            transform: 'translate3d(0px, 0px, 0px)',
            duration: ANIME_TIMING_MS.enter,
            ease: ANIME_PAPER_EASE,
          }
        : {
            opacity: 0,
            transform: 'translate3d(4px, 0px, 0px)',
            duration: ANIME_TIMING_MS.exit,
            ease: ANIME_PAPER_EXIT_EASE,
          },
      reducedMotion
    );
    return () => {
      anim?.cancel();
    };
  }, [visible, reducedMotion]);

  return (
    <button
      ref={btnRef}
      type="button"
      tabIndex={visible ? 0 : -1}
      aria-hidden={!visible}
      onClick={onReplay}
      aria-label={`Replay ${label} preview`}
      className="inline-flex min-h-[30px] items-center gap-1 text-xs font-medium text-[#B45309] transition-colors hover:text-[#92400E] active:scale-[0.96] whitespace-nowrap shrink-0 cursor-pointer"
      style={{ opacity: 0, pointerEvents: 'none', transform: 'translate3d(4px, 0px, 0px)' }}
    >
      <RotateCcw className="h-3 w-3" aria-hidden="true" />
      <span>Replay</span>
    </button>
  );
}

const SpoilerNoteCard = memo(function SpoilerNoteCard({
  note,
  revealed,
  reducedMotion,
}: {
  note: (typeof SPOILER_NOTES)[number];
  revealed: boolean;
  reducedMotion: boolean;
}) {
  const warmBgRef = useRef<HTMLDivElement | null>(null);
  const lockRef = useRef<HTMLSpanElement | null>(null);
  const sharpTextRef = useRef<HTMLParagraphElement | null>(null);
  const blurTextRef = useRef<HTMLParagraphElement | null>(null);
  const prevRevealedRef = useRef<boolean | null>(null);

  useEffect(() => {
    const isInitial = prevRevealedRef.current === null;
    const changed = prevRevealedRef.current !== revealed;
    prevRevealedRef.current = revealed;
    if (!isInitial && !changed) return;

    const warmEl = warmBgRef.current;
    const lockEl = lockRef.current;
    const sharpEl = sharpTextRef.current;
    const blurEl = blurTextRef.current;

    if (isInitial || reducedMotion) {
      if (warmEl) warmEl.style.opacity = revealed ? '0' : '1';
      if (lockEl) {
        lockEl.style.opacity = revealed ? '0' : '1';
        lockEl.style.transform = revealed
          ? 'translate3d(4px, 0px, 0px)'
          : 'translate3d(0px, 0px, 0px)';
      }
      if (sharpEl) {
        sharpEl.style.opacity = revealed ? '1' : '0';
        sharpEl.style.transform = revealed
          ? 'translate3d(0px, 0px, 0px)'
          : 'translate3d(0px, 3px, 0px)';
      }
      if (blurEl) blurEl.style.opacity = revealed ? '0' : '0.62';
      return;
    }

    const anims = [
      runCompositorWaapi(
        warmEl,
        {
          opacity: revealed ? 0 : 1,
          duration: revealed ? ANIME_TIMING_MS.enter : ANIME_TIMING_MS.exit,
          delay: revealed ? ANIME_TIMING_MS.overlapCardWarm : 0,
          ease: revealed ? ANIME_PAPER_EASE : ANIME_PAPER_EXIT_EASE,
        },
        false
      ),
      runCompositorWaapi(
        lockEl,
        {
          opacity: revealed ? 0 : 1,
          transform: revealed ? 'translate3d(4px, 0px, 0px)' : 'translate3d(0px, 0px, 0px)',
          duration: ANIME_TIMING_MS.exit,
          delay: revealed ? ANIME_TIMING_MS.overlapLockExit : 0,
          ease: revealed ? ANIME_PAPER_EXIT_EASE : ANIME_PAPER_EASE,
        },
        false
      ),
      runCompositorWaapi(
        sharpEl,
        {
          opacity: revealed ? 1 : 0,
          transform: revealed ? 'translate3d(0px, 0px, 0px)' : 'translate3d(0px, 3px, 0px)',
          duration: revealed ? ANIME_TIMING_MS.blurReveal : ANIME_TIMING_MS.blurRelock,
          delay: revealed ? ANIME_TIMING_MS.overlapBlurReveal : 0,
          ease: revealed ? ANIME_PAPER_EASE : ANIME_PAPER_EXIT_EASE,
        },
        false
      ),
      runCompositorWaapi(
        blurEl,
        {
          opacity: revealed ? 0 : 0.62,
          duration: revealed ? ANIME_TIMING_MS.blurReveal : ANIME_TIMING_MS.blurRelock,
          delay: revealed ? Math.round(ANIME_TIMING_MS.overlapBlurReveal * 0.6) : 0,
          ease: revealed ? ANIME_PAPER_EASE : ANIME_PAPER_EXIT_EASE,
        },
        false
      ),
    ];

    return () => {
      anims.forEach((a) => a?.cancel());
    };
  }, [revealed, reducedMotion]);

  return (
    <div
      data-note-chapter={note.chapter}
      data-revealed={revealed ? 'true' : 'false'}
      className="relative overflow-hidden rounded-lg border border-[#DFD4C3] bg-[#FAF8F5] p-3"
    >
      <div
        ref={warmBgRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[#F2ECE3]"
      />

      <div className="relative z-10 flex items-center justify-between gap-2 text-xs text-[#6B645F]">
        <span className="shrink-0 font-medium text-[#1C1917]">{note.author}</span>
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate">{note.location}</span>
          <span
            ref={lockRef}
            aria-hidden={revealed}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-[#B45309]"
          >
            <Lock className="h-3 w-3" aria-hidden="true" />
            Ch. {note.chapter}
          </span>
        </div>
      </div>

      <div className="relative z-10 mt-1.5 grid">
        <p
          ref={sharpTextRef}
          aria-hidden={!revealed}
          className="col-start-1 row-start-1 text-[13px] sm:text-sm leading-relaxed text-[#2C2723]"
        >
          {note.text}
        </p>

        <p
          ref={blurTextRef}
          aria-hidden="true"
          className="marge-blur-veil pointer-events-none col-start-1 row-start-1 select-none blur-[5px] text-[13px] sm:text-sm leading-relaxed text-[#6B645F]"
        >
          {note.text}
        </p>
      </div>
    </div>
  );
});

export const SpoilerShieldDemo = memo(function SpoilerShieldDemo({
  inView,
  reducedMotion,
  scope,
}: DemoProps) {
  const [readerChapter, setReaderChapter] = useState(1);
  const [manual, setManual] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);

  const fillRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const hasAnimatedControlsRef = useRef(false);

  useEffect(() => {
    if (!inView) {
      setReaderChapter(1);
      setCompleted(false);
      setManual(false);
      return;
    }
    if (manual || reducedMotion) return;

    setReaderChapter(SPOILER_SEQUENCE[0].value);
    setCompleted(false);

    const tl = createTimeline({ autoplay: true });
    SPOILER_SEQUENCE.slice(1).forEach((step, idx) => {
      const isLast = idx === SPOILER_SEQUENCE.length - 2;
      tl.call(() => {
        setReaderChapter(step.value);
        if (isLast) setCompleted(true);
      }, CHOREOGRAPHY_SETTLE_MS + step.delayMs);
    });

    return () => {
      tl.revert();
    };
  }, [inView, manual, reducedMotion, replayNonce]);

  const fillRatio = (readerChapter - 1) / 2;
  const pillOffset = computeSegmentedPillOffset(readerChapter - 1, 3);

  useEffect(() => {
    const immediate = !hasAnimatedControlsRef.current;
    hasAnimatedControlsRef.current = true;

    const fillEl = fillRef.current;
    const pillEl = pillRef.current;

    const fillTransform = `scaleX(${fillRatio})`;
    if (fillEl) {
      if (immediate || reducedMotion || typeof fillEl.animate !== 'function') {
        fillEl.style.transform = fillTransform;
      } else {
        waapi.animate(fillEl, {
          transform: fillTransform,
          ease: ANIME_SLIDER_SPRING,
        });
      }
    }

    const pillAnim = slideSegmentedPill(pillEl, pillOffset, reducedMotion, immediate);
    return () => {
      pillAnim?.cancel();
    };
  }, [fillRatio, pillOffset, reducedMotion]);

  const handleManualChapter = (chapter: number) => {
    setManual(true);
    setCompleted(false);
    setReaderChapter(chapter);
  };

  const handleReplay = () => {
    setManual(false);
    setCompleted(false);
    setReplayNonce((n) => n + 1);
  };

  const revealedCount = SPOILER_NOTES.filter((n) => isNoteRevealed(n.chapter, readerChapter)).length;
  const shieldedCount = SPOILER_NOTES.length - revealedCount;

  return (
    <div
      className="space-y-4 sm:space-y-5"
      data-testid="demo-spoiler-shield"
      data-chapter={readerChapter}
      data-in-view={inView ? 'true' : 'false'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DFD5] pb-3">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#1C1917]">
          {shieldedCount > 0 ? (
            <Shield className="h-4 w-4 text-[#B45309]" aria-hidden="true" />
          ) : (
            <ShieldCheck className="h-4 w-4 text-[#B45309]" aria-hidden="true" />
          )}
          {shieldedCount > 0
            ? 'Spoiler-safe: later chapters stay hidden'
            : 'Caught up — every note open beside you'}
        </span>
        <div className="flex items-center gap-3">
          <span className="marge-tabular text-xs text-[#6B645F]">
            {revealedCount} revealed · {shieldedCount} locked
          </span>
          <ReplayAction
            visible={completed || manual}
            label="Spoiler-safe"
            reducedMotion={reducedMotion}
            onReplay={handleReplay}
          />
        </div>
      </div>

      <div className="rounded-xl border border-[#E5DFD5] bg-[#FAF8F5] p-4 sm:p-5 space-y-3.5">
        <div className="space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <label
              htmlFor={`spoiler-shield-slider-${scope}`}
              className="font-medium text-[#1C1917]"
            >
              Your current page
            </label>
            <span className="marge-tabular font-medium text-[#B45309]">
              Chapter {readerChapter} of 3
            </span>
          </div>

          <div className="relative flex h-6 items-center">
            <div
              aria-hidden="true"
              className="pointer-events-none relative h-1.5 w-full overflow-hidden rounded-full bg-[#E5DFD5]"
            >
              <div
                ref={fillRef}
                className="h-full origin-left rounded-full bg-[#B45309]"
                style={{ transform: 'scaleX(0)' }}
              />
            </div>
            <input
              id={`spoiler-shield-slider-${scope}`}
              type="range"
              min={1}
              max={3}
              step={1}
              value={readerChapter}
              onChange={(e) => handleManualChapter(Number(e.target.value))}
              className="marge-scrubber absolute inset-0 w-full cursor-pointer opacity-90 accent-[#B45309]"
            />
          </div>

          <div className="relative grid grid-cols-3 rounded-lg bg-[#EFE9E0] p-1">
            <div aria-hidden="true" className="pointer-events-none absolute inset-1">
              <div
                ref={pillRef}
                className="h-full w-1/3 rounded-md bg-[#1C1917]"
                style={{ transform: 'translate3d(0%, 0px, 0px)' }}
              />
            </div>
            {[1, 2, 3].map((ch) => {
              const active = readerChapter === ch;
              return (
                <button
                  key={ch}
                  type="button"
                  onClick={() => handleManualChapter(ch)}
                  className={`relative z-10 min-h-[36px] rounded-md text-xs font-medium transition-colors duration-150 whitespace-nowrap cursor-pointer ${
                    active ? 'text-[#FAF8F5]' : 'text-[#5C554F] hover:text-[#1C1917]'
                  }`}
                >
                  Chapter {ch}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2 pt-0.5">
          {SPOILER_NOTES.map((note) => (
            <SpoilerNoteCard
              key={note.chapter}
              note={note}
              revealed={isNoteRevealed(note.chapter, readerChapter)}
              reducedMotion={reducedMotion}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

const MARGINALIA_TABS = [
  { id: 'highlight', label: 'Highlight' },
  { id: 'note', label: 'Margin note' },
  { id: 'thread', label: 'Thread' },
] as const;

export const MarginaliaDemo = memo(function MarginaliaDemo({
  inView,
  reducedMotion,
}: DemoProps) {
  const [noteMode, setNoteMode] = useState<NoteDemoMode>('highlight');
  const [manual, setManual] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);

  const pillRef = useRef<HTMLDivElement | null>(null);
  const highlightPaneRef = useRef<HTMLDivElement | null>(null);
  const notePaneRef = useRef<HTMLDivElement | null>(null);
  const threadPaneRef = useRef<HTMLDivElement | null>(null);
  const threadReplyRef = useRef<HTMLDivElement | null>(null);
  const prevNoteModeRef = useRef<NoteDemoMode | null>(null);

  useEffect(() => {
    if (!inView) {
      setNoteMode('highlight');
      setCompleted(false);
      setManual(false);
      return;
    }
    if (manual || reducedMotion) return;

    setNoteMode(MARGINALIA_SEQUENCE[0].value);
    setCompleted(false);

    const tl = createTimeline({ autoplay: true });
    MARGINALIA_SEQUENCE.slice(1).forEach((step, idx) => {
      const isLast = idx === MARGINALIA_SEQUENCE.length - 2;
      tl.call(() => {
        setNoteMode(step.value);
        if (isLast) setCompleted(true);
      }, CHOREOGRAPHY_SETTLE_MS + step.delayMs);
    });

    return () => {
      tl.revert();
    };
  }, [inView, manual, reducedMotion, replayNonce]);

  const activeIdx = MARGINALIA_TABS.findIndex((t) => t.id === noteMode);
  const pillOffset = computeSegmentedPillOffset(activeIdx, MARGINALIA_TABS.length);

  useEffect(() => {
    const prevMode = prevNoteModeRef.current;
    prevNoteModeRef.current = noteMode;

    const panes: Record<NoteDemoMode, HTMLDivElement | null> = {
      highlight: highlightPaneRef.current,
      note: notePaneRef.current,
      thread: threadPaneRef.current,
    };

    if (prevMode === null) {
      slideSegmentedPill(pillRef.current, pillOffset, reducedMotion, true);
      (Object.keys(panes) as NoteDemoMode[]).forEach((mode) => {
        syncPreMountedPane(panes[mode], mode === noteMode, reducedMotion, { immediate: true });
      });
      if (threadReplyRef.current) {
        threadReplyRef.current.style.opacity = noteMode === 'thread' ? '1' : '0';
        threadReplyRef.current.style.transform = 'translate3d(0px, 0px, 0px)';
      }
      return;
    }

    if (prevMode === noteMode) return;

    const anims = [
      slideSegmentedPill(pillRef.current, pillOffset, reducedMotion, false),
      syncPreMountedPane(panes[prevMode], false, reducedMotion),
      syncPreMountedPane(panes[noteMode], true, reducedMotion),
    ];

    const replyEl = threadReplyRef.current;
    if (replyEl) {
      if (reducedMotion) {
        replyEl.style.opacity = noteMode === 'thread' ? '1' : '0';
        replyEl.style.transform = 'translate3d(0px, 0px, 0px)';
      } else if (noteMode === 'thread') {
        anims.push(
          runCompositorWaapi(
            replyEl,
            {
              opacity: [0, 1],
              transform: ['translate3d(0px, 6px, 0px)', 'translate3d(0px, 0px, 0px)'],
              duration: ANIME_TIMING_MS.enter,
              delay: ANIME_TIMING_MS.overlapThreadReply,
              ease: ANIME_PAPER_EASE,
            },
            false
          )
        );
      } else {
        replyEl.style.opacity = '0';
      }
    }

    return () => {
      anims.forEach((a) => a?.cancel());
    };
  }, [noteMode, pillOffset, reducedMotion]);

  const handleManualMode = (mode: NoteDemoMode) => {
    setManual(true);
    setCompleted(false);
    setNoteMode(mode);
  };

  const handleReplay = () => {
    setManual(false);
    setCompleted(false);
    setReplayNonce((n) => n + 1);
  };

  return (
    <div
      className="space-y-4 sm:space-y-5"
      data-testid="demo-marginalia"
      data-mode={noteMode}
      data-in-view={inView ? 'true' : 'false'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DFD5] pb-3">
        <div className="flex items-center gap-3">
          <span className="text-xs font-medium text-[#6B645F]">
            Chapter I · Highlight to thread
          </span>
          <ReplayAction
            visible={completed || manual}
            label="Marginalia"
            reducedMotion={reducedMotion}
            onReplay={handleReplay}
          />
        </div>
        <div
          role="group"
          aria-label="Annotation preview style"
          className="relative grid grid-cols-3 rounded-lg bg-[#EAE3D8] p-1"
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-1">
            <div
              ref={pillRef}
              className="h-full w-1/3 rounded-md bg-[#FAF8F5] shadow-xs"
              style={{ transform: 'translate3d(0%, 0px, 0px)' }}
            />
          </div>
          {MARGINALIA_TABS.map((tab) => {
            const active = noteMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleManualMode(tab.id)}
                className={`relative z-10 min-h-[34px] rounded-md px-2.5 sm:px-3 text-xs font-medium transition-colors duration-150 whitespace-nowrap cursor-pointer ${
                  active ? 'text-[#1C1917]' : 'text-[#6B645F] hover:text-[#1C1917]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="rounded-xl border border-[#E5DFD5] bg-[#FAF8F5] p-4 sm:p-6">
        <p className="marge-font-source-serif text-[16px] leading-[1.78] text-[#1C1917]">
          Nobody in the village spoke of the winter charts anymore, yet{' '}
          <mark
            className={`rounded-[2px] px-0.5 text-inherit transition-colors duration-300 ${
              noteMode === 'thread'
                ? 'bg-[#D97706]/12 underline decoration-[#B45309] decoration-2 underline-offset-4'
                : 'bg-[#D97706]/26'
            }`}
          >
            every fisherman still knew how to read the double reflection on the horizon
          </mark>{' '}
          when the fog began to lift.
        </p>

        <div
          data-testid="marginalia-well"
          className="mt-5 grid min-h-[176px] sm:min-h-[152px] border-t border-[#EAE3D8] pt-4"
        >
          <div
            ref={highlightPaneRef}
            aria-hidden={noteMode !== 'highlight'}
            className="col-start-1 row-start-1 space-y-2"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-[#6B645F]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[#1C1917]">
                <Highlighter className="h-3.5 w-3.5 text-[#B45309]" aria-hidden="true" />
                One swipe across the line
              </span>
            </div>
            <p className="text-sm leading-relaxed text-[#5C554F]">
              Hold the sentence in amber—or open it into a thread for friends.
            </p>
          </div>

          <div
            ref={notePaneRef}
            aria-hidden={noteMode !== 'note'}
            className="col-start-1 row-start-1 space-y-1.5"
          >
            <p className="text-xs text-[#6B645F]">
              <span className="font-medium text-[#1C1917]">You</span> · 11:24 PM
            </p>
            <p className="text-sm leading-relaxed text-[#3B3530]">
              A double reflection means there’s a second lamp past the shoals. Who’s lighting it?
            </p>
          </div>

          <div
            ref={threadPaneRef}
            aria-hidden={noteMode !== 'thread'}
            className="col-start-1 row-start-1 space-y-3"
          >
            <div className="space-y-1">
              <p className="text-xs text-[#6B645F]">
                <span className="font-medium text-[#1C1917]">Amara</span> · 2h ago
              </p>
              <p className="text-sm leading-relaxed text-[#3B3530]">
                Why did the village stop speaking of the winter charts? That sounds like a cover-up.
              </p>
            </div>
            <div
              ref={threadReplyRef}
              className="border-t border-[#EAE3D8] pt-2.5 pl-4 space-y-1"
            >
              <p className="text-xs text-[#6B645F]">
                <span className="font-medium text-[#1C1917]">Tomi</span> · p. 14
              </p>
              <p className="text-sm leading-relaxed text-[#3B3530]">
                Read two paragraphs down—the iron-gall ledger blows this wide open.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});

export const VoiceMemoDemo = memo(function VoiceMemoDemo({
  inView,
  reducedMotion,
}: DemoProps) {
  const [voicePlaying, setVoicePlaying] = useState(false);
  const [voiceSecond, setVoiceSecond] = useState(0);
  const [manual, setManual] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);

  const maskOuterRef = useRef<HTMLDivElement | null>(null);
  const maskInnerRef = useRef<HTMLDivElement | null>(null);
  const playheadTrackRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<Timeline | null>(null);
  const lastSecRef = useRef(0);

  useEffect(() => {
    const maskOuter = maskOuterRef.current;
    const maskInner = maskInnerRef.current;
    const playheadTrack = playheadTrackRef.current;
    if (!maskOuter || !maskInner || !playheadTrack) return;

    const supportsWaapi = typeof maskOuter.animate === 'function';
    const tl = createTimeline({
      autoplay: false,
      duration: MEMO_DURATION_MS,
      onUpdate: (self) => {
        const nextSec = Math.min(MEMO_DURATION_SEC, Math.floor(self.currentTime / 1000));
        if (nextSec !== lastSecRef.current) {
          lastSecRef.current = nextSec;
          setVoiceSecond(nextSec);
        }
      },
      onComplete: () => {
        lastSecRef.current = MEMO_DURATION_SEC;
        setVoiceSecond(MEMO_DURATION_SEC);
        setVoicePlaying(false);
        setCompleted(true);
      },
    });

    if (supportsWaapi) {
      const maskAnim = waapi.animate(maskOuter, {
        transform: ['translate3d(-100%, 0px, 0px)', 'translate3d(0%, 0px, 0px)'],
        duration: MEMO_DURATION_MS,
        ease: 'linear',
        autoplay: false,
        persist: true,
      });
      const innerAnim = waapi.animate(maskInner, {
        transform: ['translate3d(100%, 0px, 0px)', 'translate3d(0%, 0px, 0px)'],
        duration: MEMO_DURATION_MS,
        ease: 'linear',
        autoplay: false,
        persist: true,
      });
      const playheadAnim = waapi.animate(playheadTrack, {
        transform: ['translate3d(-100%, 0px, 0px)', 'translate3d(0%, 0px, 0px)'],
        duration: MEMO_DURATION_MS,
        ease: 'linear',
        autoplay: false,
        persist: true,
      });
      tl.sync([maskAnim, innerAnim, playheadAnim], 0);
    }

    tl.seek(0, true);
    timelineRef.current = tl;

    return () => {
      timelineRef.current = null;
      tl.revert();
    };
  }, []);

  const resetAudio = useCallback(() => {
    lastSecRef.current = 0;
    setVoiceSecond(0);
    const tl = timelineRef.current;
    if (tl) {
      tl.pause();
      tl.seek(0, true);
    }
  }, []);

  useEffect(() => {
    const tl = timelineRef.current;
    if (!tl) return;
    if (voicePlaying) {
      if (tl.currentTime >= MEMO_DURATION_MS) {
        lastSecRef.current = 0;
        setVoiceSecond(0);
        tl.seek(0, true);
      }
      tl.play();
    } else {
      tl.pause();
    }
  }, [voicePlaying]);

  useEffect(() => {
    if (!inView) {
      setVoicePlaying(false);
      setCompleted(false);
      setManual(false);
      resetAudio();
      return;
    }
    if (manual || reducedMotion) return;

    setVoicePlaying(false);
    setCompleted(false);
    resetAudio();

    const startTl = createTimeline({ autoplay: true });
    startTl.call(() => {
      setVoicePlaying(true);
    }, CHOREOGRAPHY_SETTLE_MS + 180);

    return () => {
      startTl.revert();
    };
  }, [inView, manual, reducedMotion, replayNonce, resetAudio]);

  const togglePlay = () => {
    setManual(true);
    setCompleted(false);
    setVoicePlaying((playing) => {
      if (!playing && (timelineRef.current?.currentTime ?? 0) >= MEMO_DURATION_MS) {
        resetAudio();
      }
      return !playing;
    });
  };

  const handleReplay = () => {
    setManual(false);
    setCompleted(false);
    setVoicePlaying(false);
    resetAudio();
    setReplayNonce((n) => n + 1);
  };

  return (
    <div
      className="space-y-4 sm:space-y-5"
      data-testid="demo-voice-memo"
      data-elapsed={voiceSecond}
      data-playing={voicePlaying ? 'true' : 'false'}
      data-in-view={inView ? 'true' : 'false'}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[#E5DFD5] pb-3 text-xs text-[#6B645F]">
        <span>Chapter I · Spoken reaction in the margin</span>
        <div className="flex items-center gap-3">
          <span className="marge-tabular">
            {voicePlaying ? 'Playing preview' : 'Plays even offline'}
          </span>
          <ReplayAction
            visible={completed || manual}
            label="Voice reaction"
            reducedMotion={reducedMotion}
            onReplay={handleReplay}
          />
        </div>
      </div>

      <div className="rounded-xl border border-[#E5DFD5] bg-[#FAF8F5] p-4 sm:p-6 space-y-4">
        <p className="marge-font-source-serif text-[15px] leading-[1.75] text-[#4E4843]">
          “She unrolled the vellum ledger across the cedar table and traced the margin notes left by
          her grandfather three decades earlier in faded iron-gall ink.”
        </p>

        <div className="rounded-xl border border-[#E5DFD5] bg-[#F3EFEA] p-4 space-y-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={voicePlaying ? 'Pause voice note' : 'Play voice note'}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#1C1917] text-[#FAF8F5] transition-colors duration-150 hover:bg-[#332E2A] active:scale-[0.96] cursor-pointer"
            >
              {voicePlaying ? (
                <Pause className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Play className="h-4 w-4 translate-x-[1px]" aria-hidden="true" />
              )}
            </button>

            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[#1C1917]">Tomi · Recorded at 11:42 PM</span>
                <span className="marge-tabular text-[#6B645F]">
                  {formatMemoTime(voiceSecond)} / {formatMemoTime(MEMO_DURATION_SEC)}
                </span>
              </div>

              <div className="relative h-7 overflow-hidden" aria-hidden="true">
                <div className="flex h-full items-end gap-[3px]">
                  {DEMO_WAVE.map((height, idx) => (
                    <span
                      key={idx}
                      className="flex-1 rounded-full bg-[#D4C9BA]"
                      style={{ height: `${height}%` }}
                    />
                  ))}
                </div>

                <div
                  ref={maskOuterRef}
                  data-testid="waveform-active-layer"
                  className="pointer-events-none absolute inset-0 overflow-hidden will-change-transform"
                  style={{ transform: 'translate3d(-100%, 0px, 0px)' }}
                >
                  <div
                    ref={maskInnerRef}
                    className="flex h-full w-full items-end gap-[3px] will-change-transform"
                    style={{ transform: 'translate3d(100%, 0px, 0px)' }}
                  >
                    {DEMO_WAVE.map((height, idx) => (
                      <span
                        key={idx}
                        className="flex-1 rounded-full bg-[#B45309]"
                        style={{ height: `${height}%` }}
                      />
                    ))}
                  </div>
                </div>

                <div
                  ref={playheadTrackRef}
                  data-testid="waveform-playhead-track"
                  className="pointer-events-none absolute inset-0 flex justify-end will-change-transform transition-opacity duration-200"
                  style={{
                    transform: 'translate3d(-100%, 0px, 0px)',
                    opacity: voicePlaying || voiceSecond > 0 ? 0.85 : 0,
                  }}
                >
                  <span className="h-full w-[1.5px] rounded-full bg-[#92400E]" />
                </div>
              </div>
            </div>
          </div>

          <p className="text-xs leading-relaxed">
            {VOICE_TRANSCRIPT_SEGMENTS.map((seg, idx) => {
              const spoken = voiceSecond >= seg.atSec;
              return (
                <span
                  key={idx}
                  className={`transition-opacity duration-500 ${
                    spoken ? 'text-[#1C1917] opacity-100' : 'text-[#5C554F] opacity-55'
                  }`}
                >
                  {seg.text}{' '}
                </span>
              );
            })}
          </p>
        </div>
      </div>
    </div>
  );
});

const PRIVACY_TABS = [
  { id: 'solo', label: 'Reading Solo' },
  { id: 'circle', label: 'With Friends' },
] as const;

export const PrivateBookshelfDemo = memo(function PrivateBookshelfDemo({
  inView,
  reducedMotion,
}: DemoProps) {
  const [privacyMode, setPrivacyMode] = useState<PrivacyDemoMode>('solo');
  const [manual, setManual] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);

  const pillRef = useRef<HTMLDivElement | null>(null);
  const warmSurfaceRef = useRef<HTMLDivElement | null>(null);
  const soloPaneRef = useRef<HTMLDivElement | null>(null);
  const circlePaneRef = useRef<HTMLDivElement | null>(null);
  const prevPrivacyModeRef = useRef<PrivacyDemoMode | null>(null);

  useEffect(() => {
    if (!inView) {
      setPrivacyMode('solo');
      setCompleted(false);
      setManual(false);
      return;
    }
    if (manual || reducedMotion) return;

    setPrivacyMode(PRIVACY_SEQUENCE[0].value);
    setCompleted(false);

    const tl = createTimeline({ autoplay: true });
    PRIVACY_SEQUENCE.slice(1).forEach((step, idx) => {
      const isLast = idx === PRIVACY_SEQUENCE.length - 2;
      tl.call(() => {
        setPrivacyMode(step.value);
        if (isLast) setCompleted(true);
      }, CHOREOGRAPHY_SETTLE_MS + step.delayMs);
    });

    return () => {
      tl.revert();
    };
  }, [inView, manual, reducedMotion, replayNonce]);

  const activeIdx = PRIVACY_TABS.findIndex((t) => t.id === privacyMode);
  const pillOffset = computeSegmentedPillOffset(activeIdx, PRIVACY_TABS.length);

  useEffect(() => {
    const prevMode = prevPrivacyModeRef.current;
    prevPrivacyModeRef.current = privacyMode;

    const warmEl = warmSurfaceRef.current;
    const isCircle = privacyMode === 'circle';

    if (prevMode === null) {
      slideSegmentedPill(pillRef.current, pillOffset, reducedMotion, true);
      if (warmEl) warmEl.style.opacity = isCircle ? '1' : '0';
      syncPreMountedPane(soloPaneRef.current, !isCircle, reducedMotion, { immediate: true });
      syncPreMountedPane(circlePaneRef.current, isCircle, reducedMotion, { immediate: true });
      return;
    }

    if (prevMode === privacyMode) return;

    const anims = [
      slideSegmentedPill(pillRef.current, pillOffset, reducedMotion, false),
      runCompositorWaapi(
        warmEl,
        {
          opacity: isCircle ? 1 : 0,
          duration: ANIME_TIMING_MS.enter,
          delay: ANIME_TIMING_MS.overlapCardWarm,
          ease: ANIME_PAPER_EASE,
        },
        reducedMotion
      ),
      syncPreMountedPane(soloPaneRef.current, !isCircle, reducedMotion),
      syncPreMountedPane(circlePaneRef.current, isCircle, reducedMotion),
    ];

    return () => {
      anims.forEach((a) => a?.cancel());
    };
  }, [privacyMode, pillOffset, reducedMotion]);

  const handleManualMode = (mode: PrivacyDemoMode) => {
    setManual(true);
    setCompleted(false);
    setPrivacyMode(mode);
  };

  const handleReplay = () => {
    setManual(false);
    setCompleted(false);
    setReplayNonce((n) => n + 1);
  };

  return (
    <div
      className="space-y-4 sm:space-y-5"
      data-testid="demo-privacy"
      data-mode={privacyMode}
      data-in-view={inView ? 'true' : 'false'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DFD5] pb-3">
        <div className="flex items-center gap-3">
          <span className="text-xs font-medium text-[#6B645F]">
            How your bookshelf stays private
          </span>
          <ReplayAction
            visible={completed || manual}
            label="Private Bookshelf"
            reducedMotion={reducedMotion}
            onReplay={handleReplay}
          />
        </div>
        <div
          role="group"
          aria-label="Reading mode preview"
          className="relative grid grid-cols-2 rounded-lg bg-[#EAE3D8] p-1"
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-1">
            <div
              ref={pillRef}
              className="h-full w-1/2 rounded-md bg-[#FAF8F5] shadow-xs"
              style={{ transform: 'translate3d(0%, 0px, 0px)' }}
            />
          </div>
          {PRIVACY_TABS.map((tab) => {
            const active = privacyMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleManualMode(tab.id)}
                className={`relative z-10 min-h-[34px] rounded-md px-3 text-xs font-medium transition-colors duration-150 whitespace-nowrap cursor-pointer ${
                  active ? 'text-[#1C1917]' : 'text-[#6B645F] hover:text-[#1C1917]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="rounded-xl border border-[#E5DFD5] bg-[#FAF8F5] p-4 sm:p-5 space-y-4">
        <div className="flex items-start gap-3">
          <BookHeart className="mt-0.5 h-5 w-5 shrink-0 text-[#B45309]" aria-hidden="true" />
          <div>
            <p className="marge-font-source-serif text-base font-semibold text-[#1C1917]">
              The Glass Archipelago
            </p>
            <p className="mt-0.5 text-xs text-[#6B645F]">
              Kept privately on your device <span aria-hidden="true">·</span> Ready even offline
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 border-t border-[#EAE3D8] pt-4 sm:grid-cols-2">
          <div className="rounded-lg border border-[#E5DFD5] bg-[#F3EFEA] p-4">
            <p className="text-xs font-semibold text-[#1C1917]">Always on your device</p>
            <p className="mt-1.5 text-xs leading-relaxed text-[#5C554F]">
              Your book, your place, and every heard voice note stay ready offline.
            </p>
          </div>

          <div
            data-testid="privacy-mode-card"
            className="relative overflow-hidden rounded-lg border border-[#E5DFD5] bg-[#F3EFEA] p-4"
          >
            <div
              ref={warmSurfaceRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-lg border border-[#DFCFAF] bg-[#FAF5EC]"
            />

            <div className="relative z-10 grid min-h-[78px] sm:min-h-[84px]">
              <div
                ref={soloPaneRef}
                aria-hidden={privacyMode !== 'solo'}
                className="col-start-1 row-start-1"
              >
                <p className="text-xs font-semibold text-[#1C1917]">Completely quiet</p>
                <p className="mt-1.5 text-xs leading-relaxed text-[#5C554F]">
                  No account, no public profile, no feed interrupting the page.
                </p>
              </div>

              <div
                ref={circlePaneRef}
                aria-hidden={privacyMode !== 'circle'}
                className="col-start-1 row-start-1"
              >
                <p className="text-xs font-semibold text-[#1C1917]">
                  Shared only with your circle
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-[#5C554F]">
                  Only notes and voice reactions sync—never your book file.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
