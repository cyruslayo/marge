import { useEffect, useRef, useState, type RefObject } from 'react';
import type { LibraryFilter, LibrarySort, LibraryView } from './libraryQuery';

export const SORT_OPTIONS: ReadonlyArray<{ value: LibrarySort; label: string }> = [
  { value: 'recent', label: 'Recently read' },
  { value: 'title', label: 'Title' },
  { value: 'author', label: 'Author' },
  { value: 'added', label: 'Date added' },
  { value: 'progress', label: 'Progress' },
];

export const FILTER_OPTIONS: ReadonlyArray<{ value: LibraryFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'reading', label: 'Reading' },
  { value: 'not_started', label: 'Not started' },
  { value: 'finished', label: 'Finished' },
  { value: 'in_circle', label: 'In a circle' },
];

const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700';

interface SortMenuProps {
  value: LibrarySort;
  onChange: (sort: LibrarySort) => void;
}

/** Sort picker: a button that opens a menu of radio items. Escape and outside clicks close it. */
function SortMenu({ value, onChange }: SortMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const current = SORT_OPTIONS.find((o) => o.value === value) ?? SORT_OPTIONS[0];

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    // Capture phase, and stopped here: the Escape that closes this menu must not also exit
    // selection mode, which listens further along.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [open]);

  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown') items[(index + 1) % items.length]?.focus();
    if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length]?.focus();
    if (event.key === 'Home') items[0]?.focus();
    if (event.key === 'End') items[items.length - 1]?.focus();
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) event.preventDefault();
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Sort by ${current.label}`}
        onClick={() => setOpen((v) => !v)}
        className={`flex min-h-[40px] items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer ${FOCUS_RING}`}
      >
        <span className="text-stone-500">Sort:</span>
        <span>{current.label}</span>
        <span aria-hidden="true" className="text-xs text-stone-500">
          ▾
        </span>
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Sort books"
          onKeyDown={moveFocus}
          className="absolute left-0 sm:left-auto sm:right-0 z-30 mt-1 min-w-[11rem] rounded-xl border border-stone-200 bg-white p-1 shadow-lg"
        >
          {SORT_OPTIONS.map((option) => {
            const checked = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                  buttonRef.current?.focus();
                }}
                className={`flex min-h-[40px] w-full items-center justify-between rounded-lg px-3 text-left text-sm cursor-pointer hover:bg-stone-100 ${FOCUS_RING} ${
                  checked ? 'font-semibold text-amber-900' : 'text-stone-800'
                }`}
              >
                <span>{option.label}</span>
                {checked && (
                  <span aria-hidden="true" className="text-xs">
                    ✓
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

const GridIcon = () => (
  <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.7" aria-hidden="true">
    <rect x="3" y="3" width="6" height="6" rx="1" />
    <rect x="11" y="3" width="6" height="6" rx="1" />
    <rect x="3" y="11" width="6" height="6" rx="1" />
    <rect x="11" y="11" width="6" height="6" rx="1" />
  </svg>
);

const ListIcon = () => (
  <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.7" aria-hidden="true" strokeLinecap="round">
    <path d="M7 5h10M7 10h10M7 15h10" />
    <path d="M3.5 5h.01M3.5 10h.01M3.5 15h.01" />
  </svg>
);

interface LibraryToolbarProps {
  searchRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearchChange: (value: string) => void;
  sort: LibrarySort;
  onSortChange: (sort: LibrarySort) => void;
  filter: LibraryFilter;
  onFilterChange: (filter: LibraryFilter) => void;
  /** Book counts per filter, computed after the search. */
  counts: Record<LibraryFilter, number>;
  view: LibraryView;
  onViewChange: (view: LibraryView) => void;
  selecting: boolean;
  onToggleSelecting: () => void;
}

export function LibraryToolbar({
  searchRef,
  search,
  onSearchChange,
  sort,
  onSortChange,
  filter,
  onFilterChange,
  counts,
  view,
  onViewChange,
  selecting,
  onToggleSelecting,
}: LibraryToolbarProps) {
  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <input
            ref={searchRef}
            type="search"
            aria-label="Search library"
            placeholder="Search title or author"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.preventDefault();
              onSearchChange('');
              e.currentTarget.blur();
            }}
            className={`min-h-[40px] w-full rounded-xl border border-stone-200 bg-white py-2 pl-3 pr-9 text-sm text-stone-900 placeholder:text-stone-400 shadow-xs [&::-webkit-search-cancel-button]:hidden focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25`}
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                onSearchChange('');
                searchRef.current?.focus();
              }}
              className={`absolute right-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 cursor-pointer ${FOCUS_RING}`}
            >
              <span aria-hidden="true">✕</span>
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 sm:justify-end">
          <SortMenu value={sort} onChange={onSortChange} />

          <div role="group" aria-label="View" className="flex shrink-0 rounded-xl border border-stone-200 bg-white p-0.5">
            <button
              type="button"
              aria-label="Grid view"
              aria-pressed={view === 'grid'}
              onClick={() => onViewChange('grid')}
              className={`flex h-9 w-9 items-center justify-center rounded-lg cursor-pointer ${FOCUS_RING} ${
                view === 'grid' ? 'bg-stone-900 text-white' : 'text-stone-600 hover:bg-stone-100'
              }`}
            >
              <GridIcon />
            </button>
            <button
              type="button"
              aria-label="List view"
              aria-pressed={view === 'list'}
              onClick={() => onViewChange('list')}
              className={`flex h-9 w-9 items-center justify-center rounded-lg cursor-pointer ${FOCUS_RING} ${
                view === 'list' ? 'bg-stone-900 text-white' : 'text-stone-600 hover:bg-stone-100'
              }`}
            >
              <ListIcon />
            </button>
          </div>

          <button
            type="button"
            aria-pressed={selecting}
            onClick={onToggleSelecting}
            className={`min-h-[40px] shrink-0 rounded-xl border px-3 text-sm font-medium cursor-pointer ${FOCUS_RING} ${
              selecting
                ? 'border-amber-700 bg-amber-50 text-amber-900'
                : 'border-stone-200 bg-white text-stone-800 hover:bg-stone-50'
            }`}
          >
            Select
          </button>
        </div>
      </div>

      <div
        role="group"
        aria-label="Filter books"
        className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0"
      >
        {FILTER_OPTIONS.map((option) => {
          const pressed = option.value === filter;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={pressed}
              onClick={() => onFilterChange(option.value)}
              className={`flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm cursor-pointer ${FOCUS_RING} ${
                pressed
                  ? 'border-stone-900 bg-stone-900 font-medium text-white'
                  : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
              }`}
            >
              <span>{option.label}</span>{' '}
              <span className={`tabular-nums text-xs ${pressed ? 'text-stone-300' : 'text-stone-500'}`}>
                {counts[option.value]}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface SelectionBarProps {
  count: number;
  onRemove: () => void;
  onCancel: () => void;
}

/** Sits above the mobile tab bar. Only shown while books are selected for removal. */
export function SelectionBar({ count, onRemove, onCancel }: SelectionBarProps) {
  return (
    <div
      role="region"
      aria-label="Selection actions"
      className="fixed inset-x-0 bottom-[calc(4.25rem+env(safe-area-inset-bottom))] z-30 px-4 sm:bottom-4"
    >
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-2.5 shadow-lg">
        <span aria-live="polite" className="text-sm font-medium text-stone-800">
          {count} selected
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={count === 0}
            onClick={onRemove}
            className={`min-h-[40px] rounded-xl bg-rose-700 px-4 text-sm font-medium text-white hover:bg-rose-800 disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
          >
            Remove
          </button>
          <button
            type="button"
            onClick={onCancel}
            className={`min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer ${FOCUS_RING}`}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
