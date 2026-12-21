import { useEffect, useState } from 'react';
import {
  READ_ALOUD_PITCH_DEFAULT,
  READ_ALOUD_PITCH_MAX,
  READ_ALOUD_PITCH_MIN,
  READ_ALOUD_RATES,
  isPreferredSystemVoice,
  type ReadAloudRate,
  type ReadAloudStatus,
} from './useReadAloud';

interface ReadAloudBarProps {
  status: ReadAloudStatus;
  rate: ReadAloudRate;
  pitch: number;
  voices: SpeechSynthesisVoice[];
  voiceURI: string;
  activeBlockIndex: number | null;
  previewing?: boolean;
  /** The reader's toolbar is showing: sit above it rather than in the band kept for the bar. */
  raised?: boolean;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onCycleSpeed: () => void;
  onSelectRate: (rate: ReadAloudRate) => void;
  onPitchChange: (pitch: number) => void;
  onPreviewVoice?: () => void;
  onSelectVoice: (voiceURI: string) => void;
  onClose: () => void;
}

/** Gap between the bottom of the screen and the bar: room for the running footer below it. */
const READ_ALOUD_BAR_BOTTOM = '2rem';
/** While the reader toolbar is showing, sit above its bottom navigation bar. */
const READ_ALOUD_BAR_RAISED_BOTTOM = '7.5rem';

/**
 * Space the page keeps free at its bottom while the bar is open: the bar's height plus a gap,
 * on top of the footer room the page already leaves.
 */
export const READ_ALOUD_BAR_RESERVE = '4.25rem';

const PITCH_PRESETS = [
  { label: 'Warm', pitch: 0.94, rate: 1 as ReadAloudRate },
  { label: 'Natural', pitch: 1, rate: 1 as ReadAloudRate },
  { label: 'Clear', pitch: 1.04, rate: 1.1 as ReadAloudRate },
];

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
  pitch,
  voices,
  voiceURI,
  activeBlockIndex,
  previewing = false,
  raised = false,
  onTogglePlay,
  onPrev,
  onNext,
  onCycleSpeed,
  onSelectRate,
  onPitchChange,
  onPreviewVoice,
  onSelectVoice,
  onClose,
}: ReadAloudBarProps) {
  const [tuneOpen, setTuneOpen] = useState(false);

  useEffect(() => {
    if (status === 'idle' && tuneOpen) setTuneOpen(false);
  }, [status, tuneOpen]);

  const bottom = raised
    ? `calc(${READ_ALOUD_BAR_RAISED_BOTTOM} + env(safe-area-inset-bottom, 0px))`
    : `calc(${READ_ALOUD_BAR_BOTTOM} + env(safe-area-inset-bottom, 0px))`;
  const tuneBottom = raised
    ? `calc(${READ_ALOUD_BAR_RAISED_BOTTOM} + 4.5rem + env(safe-area-inset-bottom, 0px))`
    : `calc(${READ_ALOUD_BAR_BOTTOM} + 4.5rem + env(safe-area-inset-bottom, 0px))`;
  const tuneMaxHeight = raised
    ? 'calc(100dvh - 12.5rem - env(safe-area-inset-bottom, 0px))'
    : 'calc(100dvh - 7rem - env(safe-area-inset-bottom, 0px))';
  if (status === 'idle') return null;

  const playing = status === 'playing';
  const preferredVoices = voices.filter(isPreferredSystemVoice);
  const otherVoices = voices.filter((voice) => !isPreferredSystemVoice(voice));
  const hasPreferredVoices = preferredVoices.length > 0;
  const statusText =
    activeBlockIndex != null ? `Reading · paragraph ${activeBlockIndex + 1}` : 'Listening';

  const renderVoiceOption = (voice: SpeechSynthesisVoice) => (
    <option key={voice.voiceURI} value={voice.voiceURI}>
      {voice.name}
      {voice.localService ? '' : ' · online'}
    </option>
  );

  return (
    <>
      {tuneOpen && (
        <div
          data-interactive="true"
          style={{
            backgroundColor: 'var(--reader-surface, #FFFFFF)',
            borderColor: 'var(--reader-border, #E7E5E4)',
            color: 'var(--reader-text, #1C1917)',
            bottom: tuneBottom,
            maxHeight: tuneMaxHeight,
            transition: 'bottom 200ms ease-out',
          }}
          className="sheet-scroll fixed left-1/2 z-30 w-[calc(100%-1.5rem)] max-w-sm -translate-x-1/2 overflow-y-auto rounded-2xl border p-3 shadow-xl backdrop-blur-md animate-fade-in"
          role="dialog"
          aria-label="Voice tuning"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold">Voice tuning</span>
            <button
              type="button"
              onClick={() => setTuneOpen(false)}
              aria-label="Close voice tuning"
              style={{ color: 'var(--reader-muted, #78716C)' }}
              className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[11px] cursor-pointer hover:opacity-80"
            >
              ✕
            </button>
          </div>

          <div className="mb-3">
            <div className="mb-1 flex items-center justify-between text-[11px]">
              <label htmlFor="read-aloud-pitch" style={{ color: 'var(--reader-muted, #78716C)' }}>
                Pitch
              </label>
              <span className="marge-tabular font-mono">{pitch.toFixed(2)}</span>
            </div>
            <input
              id="read-aloud-pitch"
              type="range"
              min={READ_ALOUD_PITCH_MIN}
              max={READ_ALOUD_PITCH_MAX}
              step={0.01}
              value={pitch}
              onChange={(event) => onPitchChange(Number(event.target.value))}
              aria-label="Voice pitch"
              className="h-11 w-full cursor-pointer accent-[var(--reader-accent,#B45309)]"
            />
            <div
              className="flex justify-between text-[10px]"
              style={{ color: 'var(--reader-muted, #78716C)' }}
            >
              <span>Lower</span>
              <span>Natural {READ_ALOUD_PITCH_DEFAULT.toFixed(0)}</span>
              <span>Brighter</span>
            </div>
          </div>

          <div className="mb-3 flex items-center gap-2">
            <label
              htmlFor="read-aloud-speed-select"
              className="text-[11px]"
              style={{ color: 'var(--reader-muted, #78716C)' }}
            >
              Speed
            </label>
            <select
              id="read-aloud-speed-select"
              value={rate}
              onChange={(event) => onSelectRate(Number(event.target.value) as ReadAloudRate)}
              style={{
                backgroundColor: 'var(--reader-surface, #FFFFFF)',
                borderColor: 'var(--reader-border, #E7E5E4)',
                color: 'var(--reader-text, #1C1917)',
              }}
              className="h-11 min-w-0 flex-1 rounded-full border px-3 text-base cursor-pointer sm:text-[11px]"
            >
              {READ_ALOUD_RATES.map((value) => (
                <option key={value} value={value}>
                  {rateLabel(value)}
                </option>
              ))}
            </select>
          </div>

          <div className="mb-3 flex items-center gap-2 sm:hidden">
            <label
              htmlFor="read-aloud-voice-tune"
              className="text-[11px]"
              style={{ color: 'var(--reader-muted, #78716C)' }}
            >
              Voice
            </label>
            <select
              id="read-aloud-voice-tune"
              value={voiceURI}
              onChange={(event) => onSelectVoice(event.target.value)}
              aria-label="Read-aloud voice"
              style={{
                backgroundColor: 'var(--reader-surface, #FFFFFF)',
                borderColor: 'var(--reader-border, #E7E5E4)',
                color: 'var(--reader-text, #1C1917)',
              }}
              className="min-h-[44px] min-w-0 flex-1 rounded-full border px-3 text-base cursor-pointer"
            >
              <option value="">System default</option>
              {hasPreferredVoices && (
                <optgroup label="Natural / online voices">{preferredVoices.map(renderVoiceOption)}</optgroup>
              )}
              {otherVoices.length > 0 && (
                <optgroup label={hasPreferredVoices ? 'Other voices' : 'System voices'}>
                  {otherVoices.map(renderVoiceOption)}
                </optgroup>
              )}
            </select>
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            <span
              className="text-[10px] uppercase tracking-wide"
              style={{ color: 'var(--reader-muted, #78716C)' }}
            >
              Presets
            </span>
            {PITCH_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  onPitchChange(preset.pitch);
                  onSelectRate(preset.rate);
                }}
                style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
                className="min-h-[44px] rounded-full border px-3 text-[11px] cursor-pointer hover:opacity-80 active:scale-95"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2">
            {onPreviewVoice ? (
              <button
                type="button"
                onClick={onPreviewVoice}
                disabled={previewing}
                style={{ backgroundColor: 'var(--reader-accent, #B45309)', color: '#FFFFFF' }}
                className="min-h-[44px] rounded-full px-4 text-xs font-medium cursor-pointer active:scale-95 disabled:opacity-60"
              >
                {previewing ? 'Testing…' : 'Test voice'}
              </button>
            ) : (
              <span />
            )}
            <span className="text-[10px] tabular-nums" style={{ color: 'var(--reader-muted, #78716C)' }}>
              {rateLabel(rate)} · {pitch.toFixed(2)}× pitch
            </span>
          </div>

          {!hasPreferredVoices && (
            <p
              className="mt-2 text-[10px] leading-snug"
              style={{ color: 'var(--reader-muted, #78716C)' }}
            >
              Tip: try Edge or install natural voices in your system Speech settings for a more
              human-sounding voice.
            </p>
          )}
        </div>
      )}

      <div
        data-interactive="true"
        style={{
          backgroundColor: 'var(--reader-surface, #FFFFFF)',
          borderColor: 'var(--reader-border, #E7E5E4)',
          color: 'var(--reader-text, #1C1917)',
          bottom,
          transition: 'bottom 200ms ease-out',
        }}
        className="fixed left-1/2 z-30 flex w-[calc(100%-1.5rem)] max-w-xl -translate-x-1/2 items-center justify-between gap-0.5 overflow-hidden rounded-full border px-1.5 py-1 shadow-lg backdrop-blur-md animate-fade-in sm:justify-start sm:gap-1.5 sm:px-2"
        role="group"
        aria-label="Read aloud controls"
      >
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={playing ? 'Pause read aloud' : 'Resume read aloud'}
          style={{ backgroundColor: 'var(--reader-accent, #B45309)', color: '#FFFFFF' }}
          className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full cursor-pointer active:scale-95"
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
          className="flex min-h-[44px] w-11 shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95"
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
          className="flex min-h-[44px] w-11 shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95"
        >
          <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.8">
            <path d="M7.5 5.5L12 10l-4.5 4.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        <span
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="hidden min-w-0 flex-1 truncate text-center text-[11px] font-medium sm:block"
          aria-live="polite"
        >
          {statusText}
        </span>

        <span className="sr-only" aria-live="polite">
          {playing ? 'Reading aloud' : 'Read aloud paused'}
        </span>

        <button
          type="button"
          onClick={onCycleSpeed}
          aria-label={`Reading speed ${rateLabel(rate)}. Change speed`}
          style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
          className="marge-tabular min-h-[44px] shrink-0 rounded-full border px-2.5 font-mono text-[11px] font-medium cursor-pointer hover:opacity-80 active:scale-95"
        >
          {rateLabel(rate)}
        </button>

        <button
          type="button"
          onClick={() => setTuneOpen((open) => !open)}
          aria-label="Voice tuning"
          aria-expanded={tuneOpen}
          title="Pitch, speed and voice presets"
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full cursor-pointer hover:opacity-80 active:scale-95"
        >
          <svg viewBox="0 0 20 20" className="h-3.5 w-3.5 stroke-current" fill="none" strokeWidth="1.6" aria-hidden="true">
            <path d="M4 6h7M14 6h2M4 10h2M9 10h7M4 14h4M11 14h5" strokeLinecap="round" />
            <circle cx="12.5" cy="6" r="1.4" />
            <circle cx="7.5" cy="10" r="1.4" />
            <circle cx="9.5" cy="14" r="1.4" />
          </svg>
        </button>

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
          className="hidden h-11 w-[9.5rem] min-w-0 shrink-0 truncate whitespace-nowrap rounded-full border px-2.5 text-base leading-none sm:block sm:text-[11px] cursor-pointer"
        >
          <option value="">System default</option>
          {hasPreferredVoices && (
            <optgroup label="Natural / online voices">{preferredVoices.map(renderVoiceOption)}</optgroup>
          )}
          {otherVoices.length > 0 && (
            <optgroup label={hasPreferredVoices ? 'Other voices' : 'System voices'}>
              {otherVoices.map(renderVoiceOption)}
            </optgroup>
          )}
        </select>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close read aloud"
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-xs cursor-pointer hover:opacity-80 active:scale-95"
        >
          ✕
        </button>
      </div>
    </>
  );
}
