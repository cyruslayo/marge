import { useEffect } from 'react';
import type { PendingJump } from './useShieldGuardedFocus';

/** How long the host notice stays before it clears itself. */
export const HOST_JUMP_TOAST_MS = 10000;

interface HostJumpToastProps {
  pending: PendingJump | null;
  /** The reader bars are showing, so sit above them. */
  raised: boolean;
  onJump: () => void;
  onDismiss: () => void;
}

/**
 * A non-blocking notice that the host has moved to a passage you have not reached yet. Reading
 * carries on underneath.
 * The live region stays mounted so new notices are announced.
 */
export function HostJumpToast({ pending, raised, onJump, onDismiss }: HostJumpToastProps) {
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(onDismiss, HOST_JUMP_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [pending, onDismiss]);

  return (
    <div
      role="status"
      aria-live="polite"
      style={{ bottom: `calc(env(safe-area-inset-bottom, 0px) + ${raised ? '15rem' : '8rem'})` }}
      className="pointer-events-none fixed inset-x-0 z-[60] flex justify-center px-4"
    >
      {pending && (
        <div
          key={`${pending.blockIndex}:${pending.exact ?? ''}`}
          data-interactive="true"
          style={{
            backgroundColor: 'var(--reader-surface)',
            borderColor: 'var(--reader-border)',
            color: 'var(--reader-text)',
          }}
          className="pointer-events-auto flex min-h-[44px] max-w-md items-center gap-2 rounded-full border py-1 pl-4 pr-1.5 text-sm shadow-lg animate-fade-in"
        >
          <span>Your host moved to a passage you haven&apos;t reached yet.</span>
          <button
            type="button"
            onClick={onJump}
            className="min-h-[40px] rounded-full bg-amber-700 px-3 font-semibold text-white active:scale-95 cursor-pointer"
          >
            Go there
          </button>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            style={{ color: 'var(--reader-muted)' }}
            className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-full cursor-pointer marge-hover"
          >
            <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.8" aria-hidden="true">
              <path d="M5 5l10 10M15 5L5 15" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
