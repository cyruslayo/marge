import { useEffect, useRef, useState } from 'react';

interface BookMenuProps {
  title: string;
  onRemove: () => void;
  /** Opens this book's notebook. Omitted where there is no notebook to open. */
  onNotes?: () => void;
  /** Opens the metadata & cover editor. Omitted where editing is unavailable. */
  onEditDetails?: () => void;
  /** Opens the shelf checklist for this book. */
  onAddToShelf?: () => void;
}

/** A small ⋯ menu for one book. Closes on Escape and on any click outside it. */
export function BookMenu({ title, onRemove, onNotes, onEditDetails, onAddToShelf }: BookMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-label={`More actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-[34px] min-w-[34px] items-center justify-center rounded-full border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100 active:scale-95 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
      >
        <span aria-hidden="true" className="text-base leading-none">
          ⋯
        </span>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-30 mt-1 min-w-[12rem] rounded-xl border border-stone-200 bg-white p-1 shadow-lg"
        >
          {onEditDetails && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onEditDetails();
              }}
              className="flex min-h-[40px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
            >
              Edit details
            </button>
          )}
          {onAddToShelf && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onAddToShelf();
              }}
              className="flex min-h-[40px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
            >
              Add to shelf…
            </button>
          )}
          {onNotes && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onNotes();
              }}
              className="flex min-h-[40px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 hover:bg-stone-100 cursor-pointer"
            >
              Notes
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onRemove();
            }}
            className="flex min-h-[40px] w-full items-center rounded-lg px-3 text-left text-sm text-rose-700 hover:bg-rose-50 cursor-pointer"
          >
            Remove from library
          </button>
        </div>
      )}
    </div>
  );
}
