import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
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

const VIEW_OPTIONS: ReadonlyArray<{ value: LibraryView; label: string }> = [
  { value: 'grid', label: 'Grid' },
  { value: 'list', label: 'List' },
];

const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700';

/** Shared open/close behaviour for the small menus: outside click and Escape close them. */
function useMenuDismiss(
  open: boolean,
  rootRef: RefObject<HTMLDivElement | null>,
  buttonRef: RefObject<HTMLButtonElement | null>,
  close: () => void
) {
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    // Capture phase, and stopped here: the Escape that closes a menu must not also exit
    // selection mode, which listens further along.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
    // close only calls setState, so the listeners stay correct although it is not in the deps.
  }, [open]);
}

/** Arrow / Home / End movement between the items of an open menu. */
function moveMenuFocus(
  event: React.KeyboardEvent<HTMLDivElement>,
  menu: HTMLDivElement | null
) {
  const items = Array.from(
    menu?.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]') ?? []
  );
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'ArrowDown') items[(index + 1) % items.length]?.focus();
  if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length]?.focus();
  if (event.key === 'Home') items[0]?.focus();
  if (event.key === 'End') items[items.length - 1]?.focus();
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) event.preventDefault();
}

function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <p aria-hidden="true" className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-stone-500">
        {label}
      </p>
      {children}
    </div>
  );
}

interface ViewMenuProps {
  sort: LibrarySort;
  onSortChange: (sort: LibrarySort) => void;
  filter: LibraryFilter;
  onFilterChange: (filter: LibraryFilter) => void;
  /** Book counts per filter, computed after the search. */
  counts: Record<LibraryFilter, number>;
  view: LibraryView;
  onViewChange: (view: LibraryView) => void;
  onManageShelves: () => void;
}

/**
 * The one control for how the shelf is arranged: sort, filter, layout, and shelf management.
 * Each choice closes the menu, as the sort picker always has.
 */
function ViewMenu({
  sort,
  onSortChange,
  filter,
  onFilterChange,
  counts,
  view,
  onViewChange,
  onManageShelves,
}: ViewMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const sortLabel = (SORT_OPTIONS.find((o) => o.value === sort) ?? SORT_OPTIONS[0]).label;
  const filterLabel = (FILTER_OPTIONS.find((o) => o.value === filter) ?? FILTER_OPTIONS[0]).label;
  const close = () => setOpen(false);

  useMenuDismiss(open, rootRef, buttonRef, close);

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [open]);

  const finish = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`View: ${sortLabel}, ${filterLabel}, ${view} layout`}
        onClick={() => setOpen((v) => !v)}
        className={`flex min-h-[40px] items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer ${FOCUS_RING}`}
      >
        <span>View</span>
        <span aria-hidden="true" className="text-xs text-stone-500">
          ▾
        </span>
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="View options"
          onKeyDown={(event) => moveMenuFocus(event, menuRef.current)}
          className="absolute left-0 sm:left-auto sm:right-0 z-30 mt-1 min-w-[13rem] rounded-xl border border-stone-200 bg-white p-1 shadow-lg"
        >
          <MenuGroup label="Sort">
            {SORT_OPTIONS.map((option) => {
              const checked = option.value === sort;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  onClick={() => {
                    onSortChange(option.value);
                    finish();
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
          </MenuGroup>

          <MenuGroup label="Show">
            {FILTER_OPTIONS.map((option) => {
              const checked = option.value === filter;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  onClick={() => {
                    onFilterChange(option.value);
                    finish();
                  }}
                  className={`flex min-h-[40px] w-full items-center justify-between rounded-lg px-3 text-left text-sm cursor-pointer hover:bg-stone-100 ${FOCUS_RING} ${
                    checked ? 'font-semibold text-amber-900' : 'text-stone-800'
                  }`}
                >
                  <span>{option.label}</span>
                  <span className="flex items-center gap-2">
                    <span className="tabular-nums text-xs text-stone-500">{counts[option.value]}</span>
                    {checked && (
                      <span aria-hidden="true" className="text-xs">
                        ✓
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </MenuGroup>

          <MenuGroup label="Layout">
            {VIEW_OPTIONS.map((option) => {
              const checked = option.value === view;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  onClick={() => {
                    onViewChange(option.value);
                    finish();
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
          </MenuGroup>

          <div role="separator" className="my-1 h-px bg-stone-200" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onManageShelves();
            }}
            className={`flex min-h-[40px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 cursor-pointer hover:bg-stone-100 ${FOCUS_RING}`}
          >
            Manage shelves…
          </button>
        </div>
      )}
    </div>
  );
}

interface ImportMenuProps {
  /** Trigger content (icon and/or text). */
  label: ReactNode;
  /** Classes for the trigger button, so each place keeps its own look. */
  buttonClassName: string;
  disabled?: boolean;
  /** Opens above the trigger (bottom tab bar) or below it (header, empty state). */
  placement: 'above' | 'below';
  onBookFile: () => void;
  onReadingHistory: () => void;
}

/**
 * The one Import menu. The header, the bottom tab bar and the empty state all use it, so the
 * two import paths (book files, and Kindle or Readwise highlights) live in one place.
 */
export function ImportMenu({
  label,
  buttonClassName,
  disabled = false,
  placement,
  onBookFile,
  onReadingHistory,
}: ImportMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const close = () => setOpen(false);

  useMenuDismiss(open, rootRef, buttonRef, close);

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);

  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={buttonClassName}
      >
        {label}
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Import"
          onKeyDown={(event) => moveMenuFocus(event, menuRef.current)}
          className={`absolute z-30 w-[16rem] rounded-xl border border-stone-200 bg-white p-1 text-left shadow-lg ${
            placement === 'above' ? 'bottom-full left-1/2 mb-2 -translate-x-1/2' : 'right-0 top-full mt-1'
          }`}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => choose(onBookFile)}
            className={`flex min-h-[44px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 cursor-pointer hover:bg-stone-100 ${FOCUS_RING}`}
          >
            Book file (EPUB, PDF, DOCX, Markdown)
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => choose(onReadingHistory)}
            className={`flex min-h-[44px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 cursor-pointer hover:bg-stone-100 ${FOCUS_RING}`}
          >
            Highlights from Kindle or Readwise
          </button>
        </div>
      )}
    </div>
  );
}

const SearchIcon = () => (
  <svg viewBox="0 0 20 20" className="h-4 w-4 shrink-0 stroke-current" fill="none" strokeWidth="1.8" aria-hidden="true">
    <circle cx="9" cy="9" r="5.5" />
    <path d="M13.2 13.2L17 17" strokeLinecap="round" />
  </svg>
);

interface LibraryToolbarProps {
  searchRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearchChange: (value: string) => void;
  /** Opens the full-text search of the notes for this query. The single search on the shelf. */
  onSearchNotes?: (query: string) => void;
  sort: LibrarySort;
  onSortChange: (sort: LibrarySort) => void;
  filter: LibraryFilter;
  onFilterChange: (filter: LibraryFilter) => void;
  /** Book counts per filter, computed after the search. */
  counts: Record<LibraryFilter, number>;
  view: LibraryView;
  onViewChange: (view: LibraryView) => void;
  onManageShelves: () => void;
  selecting: boolean;
  onToggleSelecting: () => void;
}

export function LibraryToolbar({
  searchRef,
  search,
  onSearchChange,
  onSearchNotes,
  sort,
  onSortChange,
  filter,
  onFilterChange,
  counts,
  view,
  onViewChange,
  onManageShelves,
  selecting,
  onToggleSelecting,
}: LibraryToolbarProps) {
  const query = search.trim();
  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <input
            ref={searchRef}
            type="search"
            aria-label="Search library"
            placeholder="Search books and notes"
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
          <ViewMenu
            sort={sort}
            onSortChange={onSortChange}
            filter={filter}
            onFilterChange={onFilterChange}
            counts={counts}
            view={view}
            onViewChange={onViewChange}
            onManageShelves={onManageShelves}
          />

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

      {query && onSearchNotes && (
        <button
          type="button"
          onClick={() => onSearchNotes(query)}
          className={`flex min-h-[40px] w-full items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 text-left text-sm text-stone-800 hover:bg-stone-50 cursor-pointer ${FOCUS_RING}`}
        >
          <SearchIcon />
          <span className="min-w-0 truncate">
            Search your notes for “{query}”
          </span>
        </button>
      )}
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
