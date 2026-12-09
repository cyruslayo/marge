import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { Roster } from '../workers/syncClient';
import { getAuthorMeta } from './readerHelpers';
import type { CommentarySpeed } from './useCommentaryMode';

interface CommentaryBarProps {
  enabled: boolean;
  playing: boolean;
  speed: CommentarySpeed;
  currentIndex: number;
  totalCount: number;
  currentItem: VisibleAnnotation | null;
  roster: Roster;
  onTogglePlay: () => void;
  onNext: () => void;
  onCycleSpeed: () => void;
  onJumpToPassage: (blockIndex: number) => void;
  onClose: () => void;
  voiceActive?: boolean;
  voicePeerCount?: number;
  voiceError?: string | null;
  liveStageAllowed?: boolean;
  onRequireLiveStage?: () => void;
  onToggleLiveVoice?: () => void;
}

export function CommentaryBar({
  enabled,
  playing,
  speed,
  currentIndex,
  totalCount,
  currentItem,
  roster,
  onTogglePlay,
  onNext,
  onCycleSpeed,
  onJumpToPassage,
  onClose,
  voiceActive = false,
  voicePeerCount = 0,
  voiceError = null,
  liveStageAllowed = false,
  onRequireLiveStage,
  onToggleLiveVoice,
}: CommentaryBarProps) {
  if (!enabled) return null;

  const author = currentItem ? getAuthorMeta(currentItem.author_id, roster) : null;

  return (
    <div
      data-interactive="true"
      style={{
        backgroundColor: 'var(--reader-surface, #FFFFFF)',
        borderColor: 'var(--reader-border, #E7E5E4)',
        color: 'var(--reader-text, #1C1917)',
      }}
      className="fixed bottom-16 left-1/2 z-30 flex w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 items-center justify-between gap-2 rounded-2xl border px-3 py-2 shadow-lg backdrop-blur-md"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold">
          <span>Director&apos;s Commentary</span>
          {totalCount > 0 && (
            <span style={{ color: 'var(--reader-muted, #78716C)' }} className="font-mono">
              {currentIndex + 1}/{totalCount}
            </span>
          )}
        </div>
        {currentItem && author ? (
          <button
            type="button"
            onClick={() => onJumpToPassage(currentItem.local_block_index)}
            style={{ color: 'var(--reader-muted, #78716C)' }}
            className="block max-w-full truncate text-left text-[11px] hover:underline cursor-pointer"
          >
            {author.name}: &ldquo;{currentItem.anchor.exact}&rdquo;
          </button>
        ) : (
          <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-[11px]">
            No voice memos in this chapter yet.
          </p>
        )}
      </div>

      <div className="flex items-center gap-1 shrink-0">
        {totalCount > 0 && (
          <>
            <button
              type="button"
              onClick={onTogglePlay}
              style={{
                backgroundColor: 'var(--reader-accent, #B45309)',
                color: '#FFFFFF',
              }}
              className="min-h-[36px] rounded-xl px-3 text-xs font-medium cursor-pointer"
            >
              {playing ? 'Pause' : 'Play'}
            </button>
            <button
              type="button"
              onClick={onNext}
              disabled={currentIndex + 1 >= totalCount}
              className="min-h-[36px] rounded-xl border px-2.5 text-xs font-medium disabled:opacity-40 cursor-pointer"
            >
              Next
            </button>
            <button
              type="button"
              onClick={onCycleSpeed}
              className="min-h-[36px] rounded-xl border px-2 text-xs font-mono cursor-pointer"
            >
              {speed}x
            </button>
          </>
        )}
        {voiceError && <span className="text-[11px] text-rose-600">{voiceError}</span>}
        {onToggleLiveVoice && (
          <button
            type="button"
            onClick={
              liveStageAllowed || voiceActive
                ? onToggleLiveVoice
                : (onRequireLiveStage ?? onToggleLiveVoice)
            }
            aria-label={
              liveStageAllowed || voiceActive
                ? 'Toggle Live Voice'
                : 'Live Voice is a Book Club Pro feature'
            }
            style={
              voiceActive
                ? { backgroundColor: '#be123c', color: '#FFFFFF' }
                : undefined
            }
            className="min-h-[36px] rounded-xl border px-2.5 text-xs font-medium cursor-pointer"
          >
            {voiceActive
              ? `Leave Voice${voicePeerCount > 0 ? ` (${voicePeerCount})` : ''}`
              : liveStageAllowed
                ? 'Live Voice'
                : 'Live Voice · Pro'}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close commentary mode"
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="min-h-[36px] min-w-[36px] rounded-xl text-xs cursor-pointer"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
