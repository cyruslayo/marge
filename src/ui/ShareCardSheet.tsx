import { useEffect, useRef, useState } from 'react';
import {
  buildCardFilename,
  CARD_THEMES,
  type CardAspect,
  type CardTheme,
  cardDimensions,
  renderBookFinishedCard,
  renderMarginQuoteCard,
} from '../core/quoteCard';
import { BottomSheet } from './BottomSheet';
import { downloadBlobFile } from './downloadFile';

export interface ShareCardQuotePayload {
  quote: string;
  note?: string | null;
  authorName?: string | null;
}

export type ShareCardRequest =
  | ({ mode: 'quote' } & ShareCardQuotePayload)
  | {
      mode: 'finished';
      highlightCount: number;
      readingMinutes?: number;
      favoriteQuote?: string | null;
    };

interface ShareCardSheetProps {
  open: boolean;
  request: ShareCardRequest;
  bookTitle: string;
  bookAuthor?: string | null;
  onClose: () => void;
}

const ASPECT_OPTIONS: Array<{ value: CardAspect; label: string; hint: string }> = [
  { value: 'story', label: 'Story', hint: '9:16' },
  { value: 'post', label: 'Post', hint: '4:5' },
];

/**
 * The format and theme pickers are hidden: the card uses one default of each. The code stays,
 * so the pickers can come back without rewriting them.
 */
const SHOW_CARD_PICKERS = false;

export function ShareCardSheet({
  open,
  request,
  bookTitle,
  bookAuthor,
  onClose,
}: ShareCardSheetProps) {
  const [aspect, setAspect] = useState<CardAspect>('story');
  const [theme, setTheme] = useState<CardTheme>('paper');
  const [includeNote, setIncludeNote] = useState(true);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);

  const note = request.mode === 'quote' ? (request.note ?? '').trim() : '';
  const quote = request.mode === 'quote' ? request.quote : '';
  const authorName = request.mode === 'quote' ? (request.authorName ?? null) : null;
  const highlightCount = request.mode === 'finished' ? request.highlightCount : 0;
  const readingMinutes = request.mode === 'finished' ? request.readingMinutes : 0;
  const favoriteQuote = request.mode === 'finished' ? (request.favoriteQuote ?? null) : null;

  // The sheet keeps its aspect and theme choices while the reader adjusts the note.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setBusy(true);
    setError(null);

    const render = request.mode === 'quote'
      ? renderMarginQuoteCard({
          quote,
          note: includeNote && note ? note : null,
          authorName,
          bookTitle,
          bookAuthor,
          aspect,
          theme,
        })
      : renderBookFinishedCard({
          bookTitle,
          bookAuthor,
          highlightCount,
          readingMinutes,
          favoriteQuote,
          aspect,
          theme,
        });

    void render
      .then((next) => {
        if (cancelled) return;
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        const url = URL.createObjectURL(next);
        urlRef.current = url;
        setBlob(next);
        setPreviewUrl(url);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not render this card.');
        }
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    request.mode,
    quote,
    note,
    authorName,
    bookTitle,
    bookAuthor,
    highlightCount,
    readingMinutes,
    favoriteQuote,
    aspect,
    theme,
    includeNote,
  ]);

  useEffect(() => {
    return () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };
  }, []);

  const filename = buildCardFilename(
    request.mode === 'quote' ? 'quote' : 'finished',
    theme,
    aspect,
    bookTitle
  );

  function savePng() {
    if (!blob) return;
    downloadBlobFile(filename, blob);
    setNotice('Saved to your device.');
    setError(null);
  }

  async function shareImage() {
    if (!blob) return;
    setNotice(null);
    setError(null);

    const file =
      typeof File !== 'undefined'
        ? new File([blob], filename, { type: 'image/png' })
        : null;
    const shareData = file
      ? {
          files: [file],
          title:
            request.mode === 'quote'
              ? `${bookTitle} — a passage`
              : `Finished ${bookTitle}`,
        }
      : null;

    if (
      shareData &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: shareData.files })
    ) {
      try {
        await navigator.share(shareData);
        return;
      } catch (err) {
        // Aborting the system share sheet is not an error.
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }

    downloadBlobFile(filename, blob);
    setNotice('Saved to your device.');
  }

  const size = cardDimensions(aspect);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={request.mode === 'quote' ? 'Share this passage' : 'Share your reading card'}
      subtitle={
        request.mode === 'quote'
          ? 'A margin quote, ready to post'
          : 'Celebrate finishing the book'
      }
    >
      <div className="space-y-4 pb-2">
        <div className="flex justify-center px-1">
          <div
            style={{
              aspectRatio: aspect === 'story' ? '9 / 16' : '4 / 5',
              width: '100%',
              maxWidth: aspect === 'story' ? '230px' : '270px',
              backgroundColor: 'var(--reader-surface, #FFFFFF)',
            }}
            className="relative overflow-hidden rounded-2xl border shadow-md"
          >
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={`Share card preview, ${size.width} by ${size.height} pixels`}
                className="h-full w-full object-cover"
              />
            ) : (
              <div
                style={{ color: 'var(--reader-muted, #78716C)' }}
                className="flex h-full w-full items-center justify-center px-6 text-center text-xs"
              >
                {error ? 'Preview unavailable' : 'Rendering your card…'}
              </div>
            )}
            {busy && previewUrl && (
              <div className="absolute inset-x-0 bottom-0 bg-stone-950/55 px-2 py-1 text-center text-[10px] font-medium text-white">
                Rendering…
              </div>
            )}
          </div>
        </div>

        {SHOW_CARD_PICKERS && (
        <div className="space-y-1.5">
          <span className="block text-[11px] font-semibold uppercase tracking-wider marge-muted">
            Format
          </span>
          <div className="grid grid-cols-2 gap-1.5">
            {ASPECT_OPTIONS.map((option) => {
              const active = aspect === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setAspect(option.value)}
                  style={
                    active
                      ? {
                          backgroundColor: 'var(--reader-highlight, #F5EFE4)',
                          borderColor: 'var(--reader-accent, #B45309)',
                          color: 'var(--reader-text, #1C1917)',
                        }
                      : {
                          borderColor: 'var(--reader-border, #E7E5E4)',
                          color: 'var(--reader-muted, #78716C)',
                        }
                  }
                  className="min-h-[44px] rounded-xl border px-3 text-xs font-semibold transition-transform duration-100 ease-out active:scale-[0.98] cursor-pointer"
                >
                  {option.label}
                  <span className="ml-1.5 font-normal opacity-70">{option.hint}</span>
                </button>
              );
            })}
          </div>
        </div>
        )}

        {SHOW_CARD_PICKERS && (
        <div className="space-y-1.5">
          <span className="block text-[11px] font-semibold uppercase tracking-wider marge-muted">
            Theme
          </span>
          <div role="group" aria-label="Card theme" className="grid grid-cols-3 gap-1.5">
            {(['paper', 'sepia', 'night'] as const).map((key) => {
              const palette = CARD_THEMES[key];
              const active = theme === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTheme(key)}
                  style={
                    active
                      ? {
                          borderColor: 'var(--reader-accent, #B45309)',
                          backgroundColor: 'var(--reader-highlight, #F5EFE4)',
                        }
                      : { borderColor: 'var(--reader-border, #E7E5E4)' }
                  }
                  className="flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-xl border py-1.5 text-[11px] font-medium transition-transform duration-100 ease-out active:scale-[0.97] cursor-pointer"
                >
                  <span
                    style={{
                      backgroundColor: palette.background,
                      borderColor: palette.noteBorder,
                      color: palette.accent,
                    }}
                    className="flex h-6 w-6 items-center justify-center rounded-full border text-[11px]"
                  >
                    {active ? '✓' : ''}
                  </span>
                  <span>{palette.label}</span>
                </button>
              );
            })}
          </div>
        </div>
        )}

        {note && (
          <button
            type="button"
            aria-pressed={includeNote}
            onClick={() => setIncludeNote((value) => !value)}
            className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-1 text-left text-xs font-medium cursor-pointer"
          >
            <span
              style={{
                borderColor: includeNote
                  ? 'var(--reader-accent, #B45309)'
                  : 'var(--reader-border, #D6D3D1)',
                backgroundColor: includeNote
                  ? 'var(--reader-accent, #B45309)'
                  : 'transparent',
                color: '#FFFFFF',
              }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border text-[11px]"
            >
              {includeNote ? '✓' : ''}
            </span>
            <span style={{ color: 'var(--reader-text, #1C1917)' }}>
              Include margin note
            </span>
          </button>
        )}

        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-center text-xs marge-muted">
            {notice}
          </p>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            disabled={!blob || busy}
            onClick={() => void shareImage()}
            className="min-h-[46px] flex-1 rounded-xl marge-primary px-4 text-sm font-semibold transition-transform duration-100 ease-out active:scale-[0.98] disabled:opacity-40 cursor-pointer"
          >
            Share Image
          </button>
          <button
            type="button"
            disabled={!blob || busy}
            onClick={savePng}
            className="min-h-[46px] rounded-xl border px-4 text-sm font-medium transition-transform duration-100 ease-out active:scale-[0.98] disabled:opacity-40 cursor-pointer"
            style={{
              borderColor: 'var(--reader-border, #E7E5E4)',
              color: 'var(--reader-text, #1C1917)',
            }}
          >
            Save PNG
          </button>
        </div>
        <p className="text-center text-[11px] marge-muted">
          {size.width} × {size.height} px · PNG
        </p>
      </div>
    </BottomSheet>
  );
}
