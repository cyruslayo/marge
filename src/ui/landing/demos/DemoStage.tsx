import type { ReactNode, RefObject } from 'react';
import { Pause, Play, RotateCcw } from 'lucide-react';

interface DemoStageProps {
  /** Accessible name for the scripted scene (role="img" on the card only, so the controls stay outside it). */
  label: string;
  /** Ref to the scene element, so the timeline can observe its size and visibility. */
  sceneRef: RefObject<HTMLDivElement | null>;
  /** The scripted scene. Rendered inside an aria-hidden, inert container. */
  children: ReactNode;
  paused: boolean;
  /** When true (static frame: nothing animates), the pause and replay controls are not rendered at all. */
  controlsHidden: boolean;
  onTogglePause: () => void;
  onReplay: () => void;
  /** Painted wash: 'amber' (hero, the default), 'sage' (friend-note section), 'peach' (share-card section) or 'lilac' (how-it-starts section). */
  tone?: 'amber' | 'sage' | 'peach' | 'lilac';
}

const CONTROL_CLASS =
  'inline-flex h-11 w-11 items-center justify-center rounded-full border border-[#DFD7CA] bg-[#FAF8F5]/90 text-[#1C1917] shadow-[0_6px_16px_-10px_rgba(28,25,23,0.35)] transition-colors hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#B45309] disabled:opacity-45';

export function DemoStage({
  label,
  sceneRef,
  children,
  paused,
  controlsHidden,
  onTogglePause,
  onReplay,
  tone = 'amber',
}: DemoStageProps) {
  const stageClass =
    tone === 'sage'
      ? ' marge-demo-fn-stage'
      : tone === 'peach'
        ? ' marge-demo-sc-stage'
        : tone === 'lilac'
          ? ' marge-demo-hs-stage'
          : '';
  const sceneClass =
    tone === 'sage'
      ? 'marge-demo-fn-scene'
      : tone === 'peach'
        ? 'marge-demo-sc-scene'
        : tone === 'lilac'
          ? 'marge-demo-hs-scene'
          : 'marge-demo-scene';
  return (
    <div
      className={`marge-demo-stage relative rounded-[28px] p-3 sm:p-6 lg:p-9${stageClass}`}
    >
      <div
        role="img"
        aria-label={label}
        className="marge-demo-card relative rounded-[20px] border border-[#E5DFD5] bg-[rgba(250,248,245,0.86)] shadow-[0_40px_80px_-40px_rgba(28,25,23,0.35)] [backdrop-filter:blur(10px)]"
      >
        <div ref={sceneRef} aria-hidden="true" inert className={`${sceneClass} relative`}>
          {children}
        </div>
      </div>

      {controlsHidden ? null : (
        <div className="mt-3 flex justify-end gap-2 sm:absolute sm:bottom-5 sm:right-5 sm:mt-0 lg:bottom-7 lg:right-7">
          <button
            type="button"
            onClick={onTogglePause}
            aria-label={paused ? 'Play demo' : 'Pause demo'}
            className={CONTROL_CLASS}
          >
            {paused ? <Play size={18} aria-hidden="true" /> : <Pause size={18} aria-hidden="true" />}
          </button>
          <button type="button" onClick={onReplay} aria-label="Replay demo" className={CONTROL_CLASS}>
            <RotateCcw size={18} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
