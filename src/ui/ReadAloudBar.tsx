import type { KokoroVoice } from '../workers/kokoroVoices';
import type { ReadAloudQuality, ReadAloudRate, ReadAloudStatus } from './useReadAloud';

interface ReadAloudBarProps {
  status: ReadAloudStatus;
  rate: ReadAloudRate;
  quality?: ReadAloudQuality;
  voices: SpeechSynthesisVoice[];
  kokoroVoices?: readonly KokoroVoice[];
  voiceURI: string;
  activeBlockIndex: number | null;
  loadingProgress?: number | null;
  loadingMessage?: string | null;
  engineError?: string | null;
  /** The reader's toolbar is showing: sit above it rather than in the band kept for the bar. */
  raised?: boolean;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onCycleSpeed: () => void;
  onToggleQuality?: () => void;
  onSelectVoice: (voiceURI: string) => void;
  onClose: () => void;
}

/** Gap between the bottom of the screen and the bar: room for the running footer below it. */
const READ_ALOUD_BAR_BOTTOM = '2rem';

/**
 * Space the page keeps free at its bottom while the bar is open: the bar's height plus a gap,
 * on top of the footer room the page already leaves.
 */
export const READ_ALOUD_BAR_RESERVE = '4.25rem';

function rateLabel(rate: ReadAloudRate): string {
  return rate === 1 || rate === 2 ? `${rate.toFixed(1)}×` : `${rate}×`;
}

/**
 * A compact pill while read-aloud is active. It sits in a band kept free of text at the
 * bottom of the page, just above the running footer, and lifts over the toolbar while it shows.
 */
export function ReadAloudBar({
  status,
  rate,
  quality = 'natural',
  voices,
  kokoroVoices = [],
  voiceURI,
  activeBlockIndex,
  loadingProgress = null,
  loadingMessage = null,
  engineError = null,
  raised = false,
  onTogglePlay,
  onPrev,
  onNext,
  onCycleSpeed,
  onToggleQuality,
  onSelectVoice,
  onClose,
}: ReadAloudBarProps) {
  if (status === 'idle') return null;

  const playing = status === 'playing';
  const shownVoices = voices.slice(0, 60);
  const hasNeuralVoices = kokoroVoices.length > 0;
  const statusText = loadingMessage
    ? loadingMessage
    : engineError
      ? engineError
      : activeBlockIndex != null
        ? `Reading · paragraph ${activeBlockIndex + 1}`
        : 'Listening';
  const showProgressInline = Boolean(loadingMessage || engineError);

  return (
    <div
      data-interactive="true"
      style={{
        backgroundColor: 'var(--reader-surface, #FFFFFF)',
        borderColor: 'var(--reader-border, #E7E5E4)',
        color: 'var(--reader-text, #1C1917)',
        bottom: raised
          ? 'calc(6.75rem + env(safe-area-inset-bottom, 0px))'
          : `calc(${READ_ALOUD_BAR_BOTTOM} + env(safe-area-inset-bottom, 0px))`,
        transition: 'bottom 200ms ease-out',
      }}
      className="fixed left-1/2 z-30 flex w-[calc(100%-1.5rem)] max-w-xl -translate-x-1/2 items-center gap-1 overflow-hidden rounded-full border px-1.5 py-1.5 shadow-lg backdrop-blur-md animate-fade-in sm:gap-1.5 sm:px-2"
      role="group"
      aria-label="Read aloud controls"
    >
      <button
        type="button"
        onClick={onTogglePlay}
        aria-label={playing ? 'Pause read aloud' : 'Resume read aloud'}
        style={{ backgroundColor: 'var(--reader-accent, #B45309)', color: '#FFFFFF' }}
        className="flex min-h-[38px] min-w-[38px] shrink-0 items-center justify-center rounded-full cursor-pointer active:scale-95"
      >
        {playing ? (
          <svg viewBox="0 0 20 20" className="h-4 w-4 fill-current" aria-hidden="true">
            <rect x="5.5" y="4" width="3.2" height="12" rx="0.8" />
            <rect x="11.3" y="4" width="3.2" height="12" rx="0.8" />
          </svg>
        ) : (
          <svg viewBox="0 0 20 20" className="h-4 w-4 fill-current" aria-hidden="true">
            <path d="M6 4.2l9 5.8-9 5.8z" />
          </svg>
        )}
      </button>

      <button
        type="button"
        onClick={onPrev}
        aria-label="Previous paragraph"
        style={{ color: 'var(--reader-muted, #78716C)' }}
        className="flex min-h-[36px] w-7 shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95 sm:w-8"
      >
        <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.8">
          <path d="M12.5 5.5L8 10l4.5 4.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <button
        type="button"
        onClick={onNext}
        aria-label="Next paragraph"
        style={{ color: 'var(--reader-muted, #78716C)' }}
        className="flex min-h-[36px] w-7 shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95 sm:w-8"
      >
        <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.8">
          <path d="M7.5 5.5L12 10l-4.5 4.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      <span
        style={{ color: engineError ? 'var(--reader-accent, #B45309)' : 'var(--reader-muted, #78716C)' }}
        className={`${showProgressInline ? 'flex items-center justify-center gap-1.5' : 'hidden sm:block'} min-w-0 flex-1 truncate text-center text-[11px] font-medium`}
        aria-live="polite"
      >
        {loadingMessage && (
          <span
            aria-hidden="true"
            style={{ backgroundColor: 'var(--reader-accent, #B45309)' }}
            className="h-1.5 w-1.5 shrink-0 rounded-full animate-pulse"
          />
        )}
        <span className="truncate">
          {statusText}
        </span>
        {loadingProgress !== null && loadingProgress < 100 && (
          <span className="sr-only">{`${loadingProgress}% complete`}</span>
        )}
      </span>

      <span className="sr-only" aria-live="polite">
        {playing ? 'Reading aloud' : 'Read aloud paused'}
      </span>

      <button
        type="button"
        onClick={onCycleSpeed}
        aria-label={`Reading speed ${rateLabel(rate)}. Change speed`}
        style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
        className="marge-tabular min-h-[34px] shrink-0 rounded-full border px-2.5 font-mono text-[11px] font-medium cursor-pointer hover:opacity-80 active:scale-95"
      >
        {rateLabel(rate)}
      </button>

      {hasNeuralVoices && onToggleQuality && (
        <button
          type="button"
          onClick={onToggleQuality}
          aria-label={`Voice quality ${quality === 'fast' ? 'Fast' : 'Natural'}. Change quality`}
          title={
            quality === 'fast'
              ? 'Fast: fewer denoising steps — quicker, slightly rougher'
              : 'Natural: full denoising steps — richer, slower on CPU devices'
          }
          style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
          className="min-h-[34px] shrink-0 rounded-full border px-2 text-[11px] font-medium cursor-pointer hover:opacity-80 active:scale-95"
        >
          {quality === 'fast' ? 'Fast' : 'Natural'}
        </button>
      )}

      <label className="sr-only" htmlFor="read-aloud-voice">
        Read-aloud voice
      </label>
      <select
        id="read-aloud-voice"
        value={voiceURI}
        onChange={(event) => onSelectVoice(event.target.value)}
        aria-label="Read-aloud voice"
        title="Choose the voice"
        style={{
          backgroundColor: 'var(--reader-surface, #FFFFFF)',
          borderColor: 'var(--reader-border, #E7E5E4)',
          color: 'var(--reader-text, #1C1917)',
        }}
        className="h-[34px] w-[5.5rem] shrink-0 truncate whitespace-nowrap rounded-full border px-2 text-[11px] leading-[32px] sm:w-[9.5rem] cursor-pointer"
      >
        {hasNeuralVoices ? (
          <>
            <optgroup label="Neural voices (~200 MB once · 10 voices)">
              {kokoroVoices.map((voice) => (
                <option key={voice.uri} value={voice.uri}>
                  {voice.name} · {voice.subtitle.split(' · ')[0]}
                </option>
              ))}
            </optgroup>
            <optgroup label="Device voices">
              <option value="">System voice</option>
              {shownVoices.map((voice) => (
                <option key={voice.voiceURI} value={voice.voiceURI}>
                  {voice.name}
                  {voice.localService ? '' : ' · online'}
                </option>
              ))}
            </optgroup>
          </>
        ) : (
          <>
            <option value="">System voice</option>
            {shownVoices.map((voice) => (
              <option key={voice.voiceURI} value={voice.voiceURI}>
                {voice.name}
                {voice.localService ? '' : ' · online'}
              </option>
            ))}
          </>
        )}
      </select>

      <button
        type="button"
        onClick={onClose}
        aria-label="Close read aloud"
        style={{ color: 'var(--reader-muted, #78716C)' }}
        className="flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-full text-xs cursor-pointer hover:opacity-80 active:scale-95"
      >
        ✕
      </button>

      {loadingProgress !== null && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[2.5px] bg-black/5"
        >
          <div
            style={{
              width: `${Math.max(2, Math.min(100, loadingProgress))}%`,
              backgroundColor: 'var(--reader-accent, #B45309)',
            }}
            className="h-full transition-[width] duration-200 ease-out"
          />
        </div>
      )}
    </div>
  );
}
