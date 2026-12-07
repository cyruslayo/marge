import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from './motion';
import { useFocusTrap } from './useFocusTrap';

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  maxHeightClass?: string;
}

const DISMISS_THRESHOLD_PX = 72;

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  children,
  maxHeightClass = 'max-h-[78dvh]',
}: BottomSheetProps) {
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragStartYRef = useRef<number | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(open, sheetRef);

  useEffect(() => {
    if (!open) {
      setDragOffsetY(0);
      setDragging(false);
      return;
    }

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    pointerIdRef.current = e.pointerId;
    dragStartYRef.current = e.clientY;
    setDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if unsupported
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (pointerIdRef.current !== e.pointerId || dragStartYRef.current === null) return;
    const delta = Math.max(0, e.clientY - dragStartYRef.current);
    setDragOffsetY(delta);
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (pointerIdRef.current !== e.pointerId) return;
    pointerIdRef.current = null;
    dragStartYRef.current = null;
    setDragging(false);
    if (dragOffsetY > DISMISS_THRESHOLD_PX) {
      setDragOffsetY(0);
      onClose();
    } else {
      setDragOffsetY(0);
    }
  }

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={title}>
      <div
        onClick={onClose}
        className="fixed inset-0 bg-stone-950/35 backdrop-blur-[2px] animate-fade-in"
      />

      <div
        ref={sheetRef}
        tabIndex={-1}
        data-interactive="true"
        style={{
          transform: dragOffsetY > 0 ? `translateY(${dragOffsetY}px)` : undefined,
          transition:
            dragging || prefersReducedMotion()
              ? 'none'
              : 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
          paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))',
          backgroundColor: 'var(--reader-bg, #FAF8F5)',
          borderColor: 'var(--reader-border, #E7E5E4)',
          color: 'var(--reader-text, #1C1917)',
        }}
        className={`fixed inset-x-0 bottom-0 z-50 mx-auto flex w-full max-w-xl flex-col rounded-t-3xl border-t shadow-2xl animate-sheet-up ${maxHeightClass}`}
      >
        <div
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          style={{ touchAction: 'pan-x' }}
          className="flex cursor-grab flex-col items-center pt-2.5 pb-1 active:cursor-grabbing"
        >
          <span
            style={{ backgroundColor: 'var(--reader-border, #D6D3D1)' }}
            className="h-1 w-10 rounded-full"
            aria-hidden="true"
          />
        </div>

        <div
          style={{ borderColor: 'var(--reader-border, #E7E5E4)' }}
          className="flex items-center justify-between gap-3 border-b px-4 pb-3 pt-1"
        >
          <div className="min-w-0">
            <h2 className="marge-serif truncate text-lg font-semibold">
              {title}
            </h2>
            {subtitle && (
              <p
                style={{ color: 'var(--reader-muted, #78716C)' }}
                className="truncate text-xs"
              >
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{ color: 'var(--reader-muted, #78716C)' }}
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
              <path d="M5 5l10 10M15 5L5 15" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="sheet-scroll flex-1 overflow-y-auto px-4 pt-3">
          {children}
        </div>
      </div>
    </div>
  );
}
