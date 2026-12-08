import { createContext, useContext, useEffect, useRef } from 'react';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { Roster } from '../workers/syncClient';
import { scrollBehavior } from './motion';
import { getAuthorMeta } from './readerHelpers';
import { VoicePill } from './VoicePill';

interface InlineThreadProps {
  annotations: VisibleAnnotation[];
  onClose: () => void;
  /** Content only, for hosts that supply their own title and close control. */
  bare?: boolean;
}

/** Lets the reader delete their own entries wherever a thread is shown. */
export const ThreadActionsContext = createContext<{
  canDelete: (annotation: VisibleAnnotation) => boolean;
  onDelete: (annotation: VisibleAnnotation) => void;
} | null>(null);

/** Display names and colours of circle members, so roster authors render with their own colour. */
export const RosterContext = createContext<Roster>({});

const KIND_LABEL: Record<VisibleAnnotation['type'], string> = {
  highlight: 'highlight',
  comment: 'note',
  voice: 'voice memo',
  scribble: 'scribble',
};

export function InlineThread({ annotations, onClose, bare = false }: InlineThreadProps) {
  const asideRef = useRef<HTMLElement | null>(null);
  const actions = useContext(ThreadActionsContext);
  const roster = useContext(RosterContext);

  useEffect(() => {
    const el = asideRef.current;
    if (!el || bare) return;
    el.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
  }, [annotations, bare]);

  if (annotations.length === 0) return null;

  return (
    <aside
      ref={asideRef}
      data-interactive="true"
      style={
        bare
          ? undefined
          : {
              backgroundColor: 'var(--reader-surface, #FFFFFF)',
              borderColor: 'var(--reader-border, #E7E5E4)',
              color: 'var(--reader-text, #1C1917)',
            }
      }
      aria-label="Margin thread"
      className={bare ? 'space-y-3 pb-2' : 'my-4 scroll-mb-24 rounded-2xl border p-3.5 shadow-sm space-y-3'}
    >
      <div
        hidden={bare}
        style={{ borderColor: 'var(--reader-border, #F5F5F4)' }}
        className={bare ? undefined : 'flex items-center justify-between border-b pb-2'}
      >
        <span
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="text-xs font-semibold uppercase tracking-wider"
        >
          Margin Thread ({annotations.length})
        </span>
        <button
          type="button"
          onClick={onClose}
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="min-h-[44px] min-w-[44px] rounded-xl px-3 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
        >
          Collapse
        </button>
      </div>

      <div className="space-y-3">
        {annotations.map((ann) => {
          const author = getAuthorMeta(ann.author_id, roster);
          return (
            <div key={ann.id} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    style={author.badgeStyle}
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${author.badgeStyle ? '' : author.badgeBg}`}
                  >
                    {author.name}
                  </span>
                  <span
                    style={{ color: 'var(--reader-muted, #A8A29E)' }}
                    className="text-[11px] capitalize"
                  >
                    {ann.type}
                  </span>
                </div>
                <span
                  style={{ color: 'var(--reader-muted, #A8A29E)' }}
                  className="text-[11px]"
                >
                  {new Date(ann.created_at).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>

              <p
                style={{
                  borderColor: 'var(--reader-border, #E7E5E4)',
                  color: 'var(--reader-muted, #78716C)',
                }}
                className="border-l-2 pl-2.5 text-xs italic"
              >
                &ldquo;{ann.anchor.exact}&rdquo;
              </p>

              {ann.type === 'comment' && ann.body_text && (
                <p className="text-sm leading-relaxed select-text">{ann.body_text}</p>
              )}

              {ann.type === 'highlight' && (
                <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-xs">
                  Highlighted passage.
                </p>
              )}

              {ann.type === 'voice' && <VoicePill annotation={ann} />}

              {/* Drawing was removed; older records stay readable as a label. */}
              {ann.type === 'scribble' && (
                <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-xs">
                  Scribble from an earlier version (no longer shown).
                </p>
              )}

              {actions?.canDelete(ann) && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => actions.onDelete(ann)}
                    aria-label={`Delete ${KIND_LABEL[ann.type]}`}
                    style={{ color: 'var(--reader-muted, #78716C)' }}
                    className="min-h-[44px] min-w-[44px] rounded-xl px-3 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
                  >
                    Delete
                  </button>
                </div>
              )}

            </div>
          );
        })}
      </div>
    </aside>
  );
}
