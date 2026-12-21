import {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_COLOR_LABELS,
  type HighlightColor,
} from '../core/types';
import type { NoteFilters as NoteFilterState, NoteTypeFilter } from './notesModel';

interface NoteFiltersProps {
  filters: NoteFilterState;
  onChange: (next: NoteFilterState) => void;
  people: Array<{ id: string; label: string }>;
  /** Per-book notebooks: the chapters that have notes. */
  chapters?: Array<{ index: number; title: string }>;
  /** All-notes: the books that have notes. */
  books?: Array<{ hash: string; title: string }>;
}

const TYPE_CHIPS: Array<{ value: NoteTypeFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'highlights', label: 'Highlights' },
  { value: 'comments', label: 'Comments' },
  { value: 'voice', label: 'Voice' },
];

const chipClass = (on: boolean) =>
  `min-h-[44px] rounded-full border px-3 text-xs font-medium transition-colors cursor-pointer ${
    on
      ? 'border-amber-700 bg-amber-700 text-white'
      : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
  }`;

const selectClass =
  'min-h-[44px] rounded-xl border border-stone-200 bg-white px-2.5 text-xs text-stone-800 cursor-pointer';

/** Type, person, chapter or book, and text filters shared by the notebook and all notes. */
export function NoteFilters({ filters, onChange, people, chapters, books }: NoteFiltersProps) {
  const set = (patch: Partial<NoteFilterState>) => onChange({ ...filters, ...patch });

  return (
    <div className="space-y-2.5">
      <input
        type="search"
        aria-label="Search notes"
        placeholder="Search quotes and notes"
        value={filters.query}
        onChange={(e) => set({ query: e.target.value })}
        className="min-h-[44px] w-full rounded-xl border border-stone-200 bg-white px-3 text-sm text-stone-900 placeholder:text-stone-400"
      />

      <div role="group" aria-label="Note type" className="flex flex-wrap gap-1.5">
        {TYPE_CHIPS.map((chip) => (
          <button
            key={chip.value}
            type="button"
            aria-pressed={filters.type === chip.value}
            onClick={() => set({ type: chip.value })}
            className={chipClass(filters.type === chip.value)}
          >
            {chip.label}
          </button>
        ))}
      </div>

      <div role="group" aria-label="Highlight color" className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          aria-pressed={filters.color === 'all'}
          onClick={() => set({ color: 'all' })}
          className={`min-h-[44px] rounded-full border px-3 text-xs font-medium transition-colors cursor-pointer ${
            filters.color === 'all'
              ? 'border-stone-700 bg-stone-800 text-white'
              : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-100'
          }`}
        >
          All colors
        </button>
        {HIGHLIGHT_COLORS.map((color: HighlightColor) => {
          const on = filters.color === color;
          return (
            <button
              key={color}
              type="button"
              aria-label={HIGHLIGHT_COLOR_LABELS[color]}
              title={`${HIGHLIGHT_COLOR_LABELS[color]} highlights`}
              aria-pressed={on}
              onClick={() => set({ color: on ? 'all' : color })}
              className="flex h-11 w-11 items-center justify-center rounded-full transition-transform duration-100 ease-out active:scale-95 cursor-pointer"
            >
              <span
                aria-hidden="true"
                style={{
                  backgroundColor: `var(--hl-${color}-solid)`,
                  boxShadow: on
                    ? '0 0 0 2px #FFFFFF, 0 0 0 4px #1C1917'
                    : '0 0 0 1px rgba(28, 25, 23, 0.12)',
                }}
                className="h-6 w-6 rounded-full transition-transform duration-100 ease-out hover:scale-110"
              />
            </button>
          );
        })}
      </div>

      <div role="group" aria-label="Person" className="flex flex-wrap gap-1.5">
        {[
          { id: 'everyone', label: 'Everyone' },
          { id: 'me', label: 'Me' },
          ...people,
        ].map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={filters.person === p.id}
            onClick={() => set({ person: p.id })}
            className={chipClass(filters.person === p.id)}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        {chapters && chapters.length > 1 && (
          <select
            aria-label="Chapter"
            value={String(filters.chapter)}
            onChange={(e) =>
              set({ chapter: e.target.value === 'all' ? 'all' : Number(e.target.value) })
            }
            className={selectClass}
          >
            <option value="all">All chapters</option>
            {chapters.map((c) => (
              <option key={c.index} value={String(c.index)}>
                {c.title}
              </option>
            ))}
          </select>
        )}
        {books && books.length > 1 && (
          <select
            aria-label="Book"
            value={filters.book}
            onChange={(e) => set({ book: e.target.value })}
            className={selectClass}
          >
            <option value="all">All books</option>
            {books.map((b) => (
              <option key={b.hash} value={b.hash}>
                {b.title}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}
