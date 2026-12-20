import { BottomSheet } from './BottomSheet';
import {
  READER_FONT_SIZES,
  READER_FONTS,
  type ReaderAlign,
  type ReaderLineHeight,
  type ReaderMargins,
  type ReaderPrefs,
  type ReaderReadingMode,
  type ReaderTheme,
} from './readerPrefs';

interface TypographySheetProps {
  open: boolean;
  prefs: ReaderPrefs;
  onClose: () => void;
  onUpdatePrefs: (patch: Partial<ReaderPrefs>) => void;
  /** Read aloud lives here rather than in the top bar. The row shows only when supported. */
  listening?: boolean;
  readAloudSupported?: boolean;
  onToggleListen?: () => void;
}

export function TypographySheet({
  open,
  prefs,
  onClose,
  onUpdatePrefs,
  listening = false,
  readAloudSupported = false,
  onToggleListen,
}: TypographySheetProps) {
  const fontSizeIdx = READER_FONT_SIZES.indexOf(
    prefs.fontSize as (typeof READER_FONT_SIZES)[number]
  );

  return (
    <BottomSheet open={open} onClose={onClose} title="Display & Typography">
      <div className="space-y-5 pb-3 text-sm">
        {/* Theme Swatches */}
        <div className="space-y-2">
          <span
            style={{ color: 'var(--reader-muted)' }}
            className="block text-xs font-semibold uppercase tracking-wider"
          >
            Theme
          </span>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'paper', label: 'Paper', bg: '#FAF8F5', fg: '#1C1917' },
                { id: 'sepia', label: 'Sepia', bg: '#F4ECD8', fg: '#3B2F23' },
                { id: 'night', label: 'Night', bg: '#121214', fg: '#D6D3CD' },
              ] as Array<{ id: ReaderTheme; label: string; bg: string; fg: string }>
            ).map((t) => {
              const active = prefs.theme === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onUpdatePrefs({ theme: t.id })}
                  aria-pressed={active}
                  style={{
                    backgroundColor: t.bg,
                    color: t.fg,
                    borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                  }}
                  className="flex min-h-[44px] items-center justify-center rounded-xl border-2 text-xs font-semibold transition-transform duration-100 active:scale-95 cursor-pointer"
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Layout: Pages | Scroll */}
        <div className="space-y-2">
          <span
            style={{ color: 'var(--reader-muted)' }}
            className="block text-xs font-semibold uppercase tracking-wider"
          >
            Layout
          </span>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: 'paginated', label: 'Pages' },
                { id: 'scroll', label: 'Scroll' },
              ] as Array<{ id: ReaderReadingMode; label: string }>
            ).map((mode) => {
              const active = prefs.readingMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => onUpdatePrefs({ readingMode: mode.id })}
                  aria-pressed={active}
                  style={{
                    backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                    borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                  }}
                  className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-semibold transition-transform duration-100 active:scale-95 cursor-pointer"
                >
                  {mode.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Font Family */}
        <div className="space-y-2">
          <span
            style={{ color: 'var(--reader-muted)' }}
            className="block text-xs font-semibold uppercase tracking-wider"
          >
            Typeface
          </span>
          <div className="grid grid-cols-2 gap-2">
            {READER_FONTS.map((f) => {
              const active = prefs.fontFamily === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => onUpdatePrefs({ fontFamily: f.id })}
                  aria-pressed={active}
                  style={{
                    backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                    borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                  }}
                  className={`flex min-h-[44px] items-center justify-center rounded-xl border text-sm font-medium transition-transform duration-100 active:scale-95 cursor-pointer ${f.className}`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Font Size Stepper */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span
              style={{ color: 'var(--reader-muted)' }}
              className="text-xs font-semibold uppercase tracking-wider"
            >
              Text Size
            </span>
            <span className="marge-tabular font-mono text-xs">{prefs.fontSize}px</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={fontSizeIdx <= 0}
              onClick={() =>
                onUpdatePrefs({
                  fontSize: READER_FONT_SIZES[Math.max(0, fontSizeIdx - 1)],
                })
              }
              style={{
                backgroundColor: 'var(--reader-surface)',
                borderColor: 'var(--reader-border)',
              }}
              className="flex min-h-[44px] items-center justify-center rounded-xl border text-sm font-semibold transition-transform duration-100 active:scale-95 disabled:opacity-40 cursor-pointer"
            >
              A−
            </button>
            <button
              type="button"
              disabled={fontSizeIdx >= READER_FONT_SIZES.length - 1}
              onClick={() =>
                onUpdatePrefs({
                  fontSize:
                    READER_FONT_SIZES[
                      Math.min(READER_FONT_SIZES.length - 1, fontSizeIdx + 1)
                    ],
                })
              }
              style={{
                backgroundColor: 'var(--reader-surface)',
                borderColor: 'var(--reader-border)',
              }}
              className="flex min-h-[44px] items-center justify-center rounded-xl border text-base font-semibold transition-transform duration-100 active:scale-95 disabled:opacity-40 cursor-pointer"
            >
              A+
            </button>
          </div>
        </div>

        {/* Line Spacing */}
        <div className="space-y-2">
          <span
            style={{ color: 'var(--reader-muted)' }}
            className="block text-xs font-semibold uppercase tracking-wider"
          >
            Line Height
          </span>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'compact', label: 'Compact' },
                { id: 'balanced', label: 'Balanced' },
                { id: 'airy', label: 'Airy' },
              ] as Array<{ id: ReaderLineHeight; label: string }>
            ).map((lh) => {
              const active = prefs.lineHeight === lh.id;
              return (
                <button
                  key={lh.id}
                  type="button"
                  onClick={() => onUpdatePrefs({ lineHeight: lh.id })}
                  aria-pressed={active}
                  style={{
                    backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                    borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                  }}
                  className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer"
                >
                  {lh.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Alignment & Margins */}
        <div className="space-y-5">
          <div className="space-y-2">
            <span
              style={{ color: 'var(--reader-muted)' }}
              className="block text-xs font-semibold uppercase tracking-wider"
            >
              Alignment
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { id: 'left', label: 'Left' },
                  { id: 'justify', label: 'Justify' },
                ] as Array<{ id: ReaderAlign; label: string }>
              ).map((a) => {
                const active = prefs.align === a.id;
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onUpdatePrefs({ align: a.id })}
                  aria-pressed={active}
                    style={{
                      backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                      borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                    }}
                    className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer"
                  >
                    {a.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <span
              style={{ color: 'var(--reader-muted)' }}
              className="block text-xs font-semibold uppercase tracking-wider"
            >
              Margins
            </span>
            <div className="grid grid-cols-3 gap-1">
              {(
                [
                  { id: 'tight', label: 'Tight' },
                  { id: 'standard', label: 'Standard' },
                  { id: 'wide', label: 'Wide' },
                ] as Array<{ id: ReaderMargins; label: string }>
              ).map((m) => {
                const active = prefs.margins === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onUpdatePrefs({ margins: m.id })}
                  aria-pressed={active}
                    style={{
                      backgroundColor: active ? 'var(--reader-highlight)' : 'var(--reader-surface)',
                      borderColor: active ? 'var(--reader-accent)' : 'var(--reader-border)',
                    }}
                    className="flex min-h-[44px] items-center justify-center rounded-xl border text-xs font-medium transition-transform duration-100 active:scale-95 cursor-pointer"
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Read Aloud */}
        {readAloudSupported && onToggleListen && (
          <button
            type="button"
            onClick={() => {
              onToggleListen();
              onClose();
            }}
            aria-pressed={listening}
            style={{
              backgroundColor: listening ? 'var(--reader-highlight)' : 'var(--reader-surface)',
              borderColor: 'var(--reader-border)',
              color: listening ? 'var(--reader-accent)' : 'var(--reader-text)',
            }}
            className="flex min-h-[48px] w-full items-center justify-center rounded-xl border px-3.5 text-xs font-semibold transition-transform duration-100 active:scale-[0.99] cursor-pointer"
          >
            {listening ? 'Stop reading aloud' : 'Read aloud'}
          </button>
        )}

        {/* Book Indents Toggle */}
        <button
          type="button"
          onClick={() => onUpdatePrefs({ bookIndent: !prefs.bookIndent })}
          aria-pressed={prefs.bookIndent}
          style={{
            backgroundColor: 'var(--reader-surface)',
            borderColor: 'var(--reader-border)',
          }}
          className="flex min-h-[48px] w-full items-center justify-between rounded-xl border px-3.5 text-left transition-transform duration-100 active:scale-[0.99] cursor-pointer"
        >
          <div>
            <span className="block text-xs font-semibold">Book Paragraph Indents</span>
            <span style={{ color: 'var(--reader-muted)' }} className="block text-[11px]">
              First-line indent on consecutive paragraphs
            </span>
          </div>
          <span
            style={{
              backgroundColor: prefs.bookIndent ? 'var(--reader-accent)' : 'var(--reader-border)',
            }}
            className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold text-white"
          >
            {prefs.bookIndent ? 'ON' : 'OFF'}
          </span>
        </button>
      </div>
    </BottomSheet>
  );
}
