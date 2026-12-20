import type { KokoroVoice } from '../workers/neuralTtsVoices';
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
  /** First neural use: ask before downloading the ~200 MB on-device model. */
  downloadPrompt?: boolean;
  /** The reader's toolbar is showing: sit above it rather than in the band kept for the bar. */
  raised?: boolean;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onCycleSpeed: () => void;
  onToggleQuality?: () => void;
  onSelectVoice: (voiceURI: string) => void;
  onConfirmDownload?: () => void;
  onDeclineDownload?: () => void;
  onClearCache?: () => void;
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
  downloadPrompt = false,
  raised = false,
  onTogglePlay,
  onPrev,
  onNext,
  onCycleSpeed,
  onToggleQuality,
  onSelectVoice,
  onConfirmDownload,
  onDeclineDownload,
  onClearCache,
  onClose,
}: ReadAloudBarProps) {
  const bottom = raised
    ? 'calc(6.75rem + env(safe-area-inset-bottom, 0px))'
    : `calc(${READ_ALOUD_BAR_BOTTOM} + env(safe-area-inset-bottom, 0px))`;

  if (downloadPrompt) {
    return (
      <div
        data-interactive="true"
        style={{
          backgroundColor: 'var(--reader-surface, #FFFFFF)',
          borderColor: 'var(--reader-border, #E7E5E4)',
          color: 'var(--reader-text, #1C1917)',
          bottom,
          transition: 'bottom 200ms ease-out',
        }}
        className="fixed left-1/2 z-30 flex w-[calc(100%-1.5rem)] max-w-xl -translate-x-1/2 flex-wrap items-center gap-2 rounded-2xl border px-3 py-2 shadow-lg backdrop-blur-md animate-fade-in sm:rounded-full"
        role="dialog"
        aria-label="Confirm neural voice download"
      >
        <span className="min-w-0 flex-1 basis-48 text-xs font-medium">
          Download neural voice model? ~200 MB once, saved on this device.
        </span>
        <button
          type="button"
          onClick={onConfirmDownload}
          style={{ backgroundColor: 'var(--reader-accent, #B45309)', color: '#FFFFFF' }}
          className="min-h-[34px] shrink-0 rounded-full px-3 text-[11px] font-medium cursor-pointer active:scale-95"
        >
          Download ~200 MB
        </button>
        <button
          type="button"
          onClick={onDeclineDownload}
          style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
          className="min-h-[34px] shrink-0 rounded-full border px-3 text-[11px] font-medium cursor-pointer hover:opacity-80 active:scale-95"
        >
          Use system voice
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cancel download"
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="min-h-[34px] min-w-[34px] shrink-0 rounded-full text-xs cursor-pointer hover:opacity-80 active:scale-95"
        >
          ✕
        </button>
      </div>
    );
  }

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
        bottom,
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
        className="hidden min-h-[36px] w-7 shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95 min-[420px]:flex sm:w-8"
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
        className="hidden min-h-[36px] w-7 shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95 min-[420px]:flex sm:w-8"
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
        className="h-[34px] w-[6.25rem] min-w-0 shrink-0 truncate whitespace-nowrap rounded-full border px-2 text-[11px] leading-[32px] sm:w-[9.5rem] cursor-pointer"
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

      {onClearCache && (
        <button
          type="button"
          onClick={onClearCache}
          aria-label="Clear voice cache"
          title="Clear voice cache (removes the ~200 MB model stored on this device)"
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="flex min-h-[34px] min-w-[30px] shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95"
        >
          <svg viewBox="0 0 20 20" className="h-3.5 w-3.5 stroke-current" fill="none" strokeWidth="1.6" aria-hidden="true">
            <path d="M4.5 6h11M8 6V4.5h4V6M6.3 6l.6 9.5h6.2L13.7 6M8.6 9v4M11.4 9v4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}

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
