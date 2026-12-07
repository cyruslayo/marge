import { useEffect, useState } from 'react';
import type { ToastState } from './useAnnotationUndo';

export const UNDO_TOAST_MS = 5000;

interface UndoToastProps {
  toast: ToastState | null;
  /** The reader bars are showing, so sit above them. */
  raised: boolean;
  onUndo: () => void;
  onDismiss: () => void;
}

export function UndoToast({ toast, raised, onUndo, onDismiss }: UndoToastProps) {
  const [heldKey, setHeldKey] = useState<number | null>(null);
  // Hover or focus holds the timer, so the button cannot vanish while being reached for.
  const held = toast !== null && heldKey === toast.key;

  useEffect(() => {
    if (!toast || held) return;
    const timer = window.setTimeout(onDismiss, UNDO_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast, held, onDismiss]);

  // The live region stays mounted so that new messages are announced.
  return (
    <div
      role="status"
      aria-live="polite"
      style={{ bottom: `calc(env(safe-area-inset-bottom, 0px) + ${raised ? '10rem' : '3rem'})` }}
      className="pointer-events-none fixed inset-x-0 z-[60] flex justify-center px-4"
    >
      {toast && (
        <div
          key={toast.key}
          data-interactive="true"
          onPointerEnter={() => setHeldKey(toast.key)}
          onPointerLeave={() => setHeldKey(null)}
          onFocus={() => setHeldKey(toast.key)}
          onBlur={() => setHeldKey(null)}
          style={{
            backgroundColor: 'var(--reader-surface)',
            borderColor: 'var(--reader-border)',
            color: 'var(--reader-text)',
          }}
          className="pointer-events-auto flex min-h-[44px] items-center gap-2 rounded-full border py-1 pl-4 pr-1.5 text-sm shadow-lg animate-fade-in"
        >
          <span className={toast.canUndo ? '' : 'pr-2.5'}>{toast.message}</span>
          {toast.canUndo && (
            <button
              type="button"
              onClick={onUndo}
              style={{ color: 'var(--reader-accent)' }}
              className="min-h-[40px] rounded-full px-3 font-semibold marge-hover cursor-pointer"
            >
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}
