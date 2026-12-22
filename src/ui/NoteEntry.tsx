import { passageText } from '../core/passage';
import { DEFAULT_HIGHLIGHT_COLOR } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { Roster } from '../workers/syncClient';
import { formatRelativeTime } from './libraryProgress';
import { getAuthorMeta } from './readerHelpers';
import { VoicePill } from './VoicePill';

interface NoteEntryProps {
  note: VisibleAnnotation;
  roster: Roster;
  now: number;
  canDelete: boolean;
  onDelete: (note: VisibleAnnotation) => void;
  /** Omit for a note that is already being read in its book. */
  onOpen?: (note: VisibleAnnotation) => void;
}

const KIND: Record<VisibleAnnotation['type'], { label: string; glyph: string }> = {
  highlight: { label: 'Highlight', glyph: '▮' },
  scribble: { label: 'Highlight', glyph: '▮' },
  comment: { label: 'Note', glyph: '✎' },
  voice: { label: 'Voice memo', glyph: '●' },
};

/** One note in a notebook: who wrote it, what it is, the passage, and its own actions. */
export function NoteEntry({ note, roster, now, canDelete, onDelete, onOpen }: NoteEntryProps) {
  const author = getAuthorMeta(note.author_id, roster);
  const kind = KIND[note.type];

  return (
    <article
      className="space-y-2 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs"
      aria-label={`${kind.label} by ${author.name}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            style={author.badgeStyle}
            className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${author.badgeStyle ? '' : author.badgeBg}`}
          >
            {author.name}
          </span>
          <span className="flex items-center gap-1 text-[11px] text-stone-500">
            <span
              aria-hidden="true"
              style={{
                backgroundColor: `var(--hl-${note.highlight_color ?? DEFAULT_HIGHLIGHT_COLOR}-solid)`,
              }}
              className="h-2 w-2 rounded-full"
            />
            <span aria-hidden="true">{kind.glyph}</span>
            {kind.label}
          </span>
        </div>
        <time className="shrink-0 text-[11px] text-stone-400" dateTime={new Date(note.created_at).toISOString()}>
          {formatRelativeTime(note.created_at, now)}
        </time>
      </div>

      <p className="whitespace-pre-line border-l-2 border-stone-200 pl-2.5 text-xs italic text-stone-500 select-text">
        &ldquo;{passageText(note)}&rdquo;
      </p>

      {(note.type === 'comment' || note.type === 'highlight') && note.body_text && (
        <p className="text-sm leading-relaxed text-stone-900 select-text">{note.body_text}</p>
      )}

      {note.type === 'voice' && <VoicePill annotation={note} />}

      {(onOpen || canDelete) && (
        <div className="flex items-center justify-end gap-1">
          {onOpen && (
            <button
              type="button"
              onClick={() => onOpen(note)}
              className="min-h-[44px] rounded-xl px-3 text-xs font-semibold text-amber-800 hover:bg-amber-50 cursor-pointer"
            >
              Open in book
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={() => onDelete(note)}
              aria-label={`Delete ${kind.label.toLowerCase()}`}
              className="min-h-[44px] rounded-xl px-3 text-xs font-medium text-stone-500 hover:bg-stone-100 cursor-pointer"
            >
              Delete
            </button>
          )}
        </div>
      )}
    </article>
  );
}
