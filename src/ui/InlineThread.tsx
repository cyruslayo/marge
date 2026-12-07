import { useEffect, useRef } from 'react';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { scrollBehavior } from './motion';
import { getAuthorMeta } from './readerHelpers';
import { VoicePill } from './VoicePill';

interface InlineThreadProps {
  annotations: VisibleAnnotation[];
  onClose: () => void;
  /** Content only, for hosts that supply their own title and close control. */
  bare?: boolean;
}

interface ScribblePayload {
  strokes?: Array<Array<[number, number]>>;
}

function parseScribbleStrokes(bodyText?: string): Array<Array<[number, number]>> {
  if (!bodyText) return [];
  try {
    const parsed = JSON.parse(bodyText) as ScribblePayload;
    return Array.isArray(parsed.strokes) ? parsed.strokes : [];
  } catch {
    return [];
  }
}

export function InlineThread({ annotations, onClose, bare = false }: InlineThreadProps) {
  const asideRef = useRef<HTMLElement | null>(null);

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
          const author = getAuthorMeta(ann.author_id);
          return (
            <div key={ann.id} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${author.badgeBg}`}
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

              {ann.type === 'scribble' && (
                <svg
                  viewBox="0 0 280 120"
                  className="marge-field h-24 w-full max-w-[280px] rounded-xl border"
                >
                  {parseScribbleStrokes(ann.body_text).map((pts, idx) => (
                    <polyline
                      key={idx}
                      fill="none"
                      stroke="var(--reader-accent, #92400e)"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      points={pts.map(([x, y]) => `${x},${y}`).join(' ')}
                    />
                  ))}
                </svg>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
