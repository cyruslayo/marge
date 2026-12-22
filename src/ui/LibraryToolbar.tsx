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
      <p aria-hidden="true" className="px-3 pb-1 pt-2 text-[13px] font-medium text-stone-600">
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
  selecting: boolean;
  onToggleSelecting: () => void;
}

/**
 * The one control for how the shelf is arranged: sort, filter, layout, shelves and selection.
 * Each choice closes the menu, as the sort picker always has.
 */
export function ViewMenu({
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
        // On phones the panel docks above the tab bar instead of running under it.
        <div
          ref={menuRef}
          role="menu"
          aria-label="View options"
          onKeyDown={(event) => moveMenuFocus(event, menuRef.current)}
          className="fixed inset-x-3 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-40 grid max-h-[70dvh] grid-cols-2 gap-x-2 overflow-y-auto rounded-2xl border border-stone-200 bg-white p-2 shadow-lg sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:mt-1 sm:w-[36rem] sm:grid-cols-3"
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

          <div className="col-span-2 sm:col-span-1">
            <MenuGroup label="Layout">
              <div className="grid grid-cols-2">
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
              </div>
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
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onToggleSelecting();
                finish();
              }}
              className={`flex min-h-[40px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 cursor-pointer hover:bg-stone-100 ${FOCUS_RING}`}
            >
              {selecting ? 'Stop selecting' : 'Select books…'}
            </button>
          </div>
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
  /** Opens the box for pasting a circle invite. */
  onInviteLink?: () => void;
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
  onInviteLink,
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
          {onInviteLink && (
            <button
              type="button"
              role="menuitem"
              onClick={() => choose(onInviteLink)}
              className={`flex min-h-[44px] w-full items-center rounded-lg px-3 text-left text-sm text-stone-800 cursor-pointer hover:bg-stone-100 ${FOCUS_RING}`}
            >
              Join with an invite link
            </button>
          )}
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

interface LibrarySearchProps {
  searchRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearchChange: (value: string) => void;
  /** Placement in the header. */
  className?: string;
}

/** The single search on the shelf. Filters books as you type; NotesSearchRow covers the notes. */
export function LibrarySearch({
  searchRef,
  search,
  onSearchChange,
  className = '',
}: LibrarySearchProps) {
  return (
    <div className={`relative min-w-0 ${className}`}>
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-stone-500">
        <SearchIcon />
      </span>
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
        className={`min-h-[44px] w-full rounded-xl border border-stone-200 bg-white py-2 pl-9 pr-11 text-base text-stone-900 placeholder:text-stone-500 sm:text-sm [&::-webkit-search-cancel-button]:hidden focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25`}
      />
      {search && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onSearchChange('');
            searchRef.current?.focus();
          }}
          className={`absolute right-0.5 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 cursor-pointer ${FOCUS_RING}`}
        >
          <span aria-hidden="true">✕</span>
        </button>
      )}
    </div>
  );
}

interface NotesSearchRowProps {
  query: string;
  onSearchNotes: (query: string) => void;
}

/** Carries the shelf search over to the full text of the notes. */
export function NotesSearchRow({ query, onSearchNotes }: NotesSearchRowProps) {
  return (
    <button
      type="button"
      onClick={() => onSearchNotes(query)}
      className={`flex min-h-[44px] w-full items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 text-left text-sm text-stone-800 hover:bg-stone-50 cursor-pointer ${FOCUS_RING}`}
    >
      <SearchIcon />
      <span className="min-w-0 truncate">
        Search your notes for “{query}”
      </span>
    </button>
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
      <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-2.5 shadow-lg">
        <span aria-live="polite" className="text-sm font-medium text-stone-800">
          {count} selected
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={count === 0}
            onClick={onRemove}
            className={`min-h-[44px] rounded-xl bg-rose-700 px-4 text-sm font-medium text-white hover:bg-rose-800 disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
          >
            Remove
          </button>
          <button
            type="button"
            onClick={onCancel}
            className={`min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer ${FOCUS_RING}`}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
