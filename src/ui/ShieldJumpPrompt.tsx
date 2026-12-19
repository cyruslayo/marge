import { useEffect, useRef } from 'react';
import { useFocusTrap } from './useFocusTrap';

interface ShieldJumpPromptProps {
  open: boolean;
  onJump: () => void;
  onStay: () => void;
}

/**
 * Asks before a jump to a passage that holds notes from later in the book. "Stay here" is the
 * focused default, and Escape or a click outside the card also stays.
 */
export function ShieldJumpPrompt({ open, onJump, onStay }: ShieldJumpPromptProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const stayRef = useRef<HTMLButtonElement | null>(null);
  useFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) return;
    stayRef.current?.focus({ preventScroll: true });
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onStay();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onStay]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center p-4 sm:items-center safe-bottom animate-fade-in"
      style={{ backgroundColor: 'rgba(28, 25, 23, 0.45)' }}
      onClick={onStay}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="shield-jump-title"
        data-interactive="true"
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--reader-surface)',
          borderColor: 'var(--reader-border)',
          color: 'var(--reader-text)',
        }}
        className="w-full max-w-sm rounded-2xl border p-5 shadow-2xl outline-none"
      >
        <p id="shield-jump-title" className="text-base leading-relaxed">
          You&apos;re about to see notes from later in the book.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={stayRef}
            type="button"
            onClick={onStay}
            style={{
              borderColor: 'var(--reader-border)',
              color: 'var(--reader-text)',
            }}
            className="min-h-[44px] rounded-xl border px-4 text-sm font-medium cursor-pointer marge-hover"
          >
            Stay here
          </button>
          <button
            type="button"
            onClick={onJump}
            className="min-h-[44px] rounded-xl bg-amber-700 px-4 text-sm font-semibold text-white active:scale-95 cursor-pointer"
          >
            Go anyway
          </button>
        </div>
      </div>
    </div>
  );
}
