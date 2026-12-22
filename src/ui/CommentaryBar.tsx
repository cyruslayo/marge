import { passageText } from '../core/passage';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { Roster } from '../workers/syncClient';
import { getAuthorMeta } from './readerHelpers';
import type { CommentarySpeed } from './useCommentaryMode';

export interface RaisedHandEntry {
  userId: string;
  userName: string;
}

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
  /** Local microphone state while on Live Voice. */
  muted?: boolean;
  onToggleMute?: () => void;
  /** This reader's hand, and every hand currently raised in the Circle. */
  handRaised?: boolean;
  raisedHands?: RaisedHandEntry[];
  onToggleRaiseHand?: () => void;
  /** The Circle host gets page-sync and mute-all controls. */
  isHost?: boolean;
  onSyncPage?: () => void;
  onMuteAll?: () => void;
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
  muted = false,
  onToggleMute,
  handRaised = false,
  raisedHands = [],
  onToggleRaiseHand,
  isHost = false,
  onSyncPage,
  onMuteAll,
}: CommentaryBarProps) {
  if (!enabled) return null;

  const author = currentItem ? getAuthorMeta(currentItem.author_id, roster) : null;
  const handNames = raisedHands.map((hand) => hand.userName).filter(Boolean);

  return (
    <div
      data-interactive="true"
      style={{
        backgroundColor: 'var(--reader-surface, #FFFFFF)',
        borderColor: 'var(--reader-border, #E7E5E4)',
        color: 'var(--reader-text, #1C1917)',
      }}
      className="fixed bottom-16 left-1/2 z-30 flex w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 flex-col rounded-2xl border px-3 py-2 shadow-lg backdrop-blur-md"
    >
      <div className="flex items-center justify-between gap-2">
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
              {author.name}: &ldquo;{passageText(currentItem, ' ')}&rdquo;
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

      {voiceActive && (
        <div
          style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
          className="mt-1.5 flex flex-wrap items-center gap-1 border-t pt-1.5"
        >
          <button
            type="button"
            onClick={onToggleMute}
            aria-pressed={muted}
            aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
            style={
              muted ? { backgroundColor: '#be123c', color: '#FFFFFF' } : undefined
            }
            className="min-h-[32px] rounded-lg border px-2 text-[11px] font-medium cursor-pointer"
          >
            {muted ? 'Unmute' : 'Mute'}
          </button>
          <button
            type="button"
            onClick={onToggleRaiseHand}
            aria-pressed={handRaised}
            aria-label={handRaised ? 'Lower hand' : 'Raise hand'}
            style={
              handRaised
                ? { backgroundColor: 'var(--reader-accent, #B45309)', color: '#FFFFFF' }
                : undefined
            }
            className="min-h-[32px] rounded-lg border px-2 text-[11px] font-medium cursor-pointer"
          >
            ✋ Hand
          </button>
          {raisedHands.length > 0 && (
            <span
              style={{ color: 'var(--reader-muted, #78716C)' }}
              title={handNames.join(', ')}
              aria-label={`${raisedHands.length} raised hand${raisedHands.length === 1 ? '' : 's'}: ${handNames.join(', ')}`}
              className="min-w-0 max-w-[10rem] truncate text-[11px] font-mono"
            >
              ✋ {raisedHands.length}
              {handNames.length > 0 ? ` · ${handNames.join(', ')}` : ''}
            </span>
          )}
          {isHost && (
            <div className="ml-auto flex items-center gap-1">
              {onSyncPage && (
                <button
                  type="button"
                  onClick={onSyncPage}
                  className="min-h-[32px] rounded-lg border px-2 text-[11px] font-medium cursor-pointer"
                >
                  Sync Page
                </button>
              )}
              {onMuteAll && (
                <button
                  type="button"
                  onClick={onMuteAll}
                  className="min-h-[32px] rounded-lg border px-2 text-[11px] font-medium cursor-pointer"
                >
                  Mute All
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
