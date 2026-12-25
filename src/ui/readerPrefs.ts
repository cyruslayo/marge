import { useSyncExternalStore } from 'react';

export type ReaderTheme = 'paper' | 'sepia' | 'night';
/** What the reader picked. `auto` is Paper or Night, following the device. */
export type ReaderThemeChoice = ReaderTheme | 'auto';
export type ReaderFontFamily = 'newsreader' | 'source-serif' | 'charter' | 'atkinson';
export type ReaderLineHeight = 'compact' | 'balanced' | 'airy';
export type ReaderAlign = 'left' | 'justify';
export type ReaderMargins = 'tight' | 'standard' | 'wide';
export type ReaderReadingMode = 'paginated' | 'scroll';

export interface ReaderPrefs {
  theme: ReaderThemeChoice;
  fontFamily: ReaderFontFamily;
  fontSize: number;
  lineHeight: ReaderLineHeight;
  align: ReaderAlign;
  margins: ReaderMargins;
  bookIndent: boolean;
  readingMode: ReaderReadingMode;
  /** Notes and marks are put away. Only applies while notes fit beside the text. */
  justTheBook: boolean;
}

export const READER_FONT_SIZES = [15, 16, 17, 18, 19, 20, 22, 24, 26] as const;

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  theme: 'paper',
  fontFamily: 'newsreader',
  fontSize: 18,
  lineHeight: 'balanced',
  align: 'left',
  margins: 'standard',
  bookIndent: true,
  readingMode: 'paginated',
  justTheBook: false,
};

export const THEME_META_COLORS: Record<ReaderTheme, string> = {
  paper: '#FAF8F5',
  sepia: '#F4ECD8',
  night: '#121214',
};

const DARK_QUERY = '(prefers-color-scheme: dark)';

function watchDeviceTheme(onChange: () => void): () => void {
  const query = window.matchMedia?.(DARK_QUERY);
  query?.addEventListener?.('change', onChange);
  return () => query?.removeEventListener?.('change', onChange);
}

/** The theme to show for a choice, kept current as the device moves between light and dark. */
export function useShownTheme(choice: ReaderThemeChoice): ReaderTheme {
  const dark = useSyncExternalStore(watchDeviceTheme, () =>
    Boolean(window.matchMedia?.(DARK_QUERY).matches)
  );
  if (choice !== 'auto') return choice;
  return dark ? 'night' : 'paper';
}

/** Sync page-level colors so overscroll, native controls and browser UI match the reader theme. */
export function applyDocumentTheme(theme: ReaderTheme, target: Document = document): void {
  const color = THEME_META_COLORS[theme];
  const scheme = theme === 'night' ? 'dark' : 'light';
  target.documentElement.style.colorScheme = scheme;
  target.documentElement.style.backgroundColor = color;
  target.body.style.backgroundColor = color;
  target.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
  target.querySelector('meta[name="color-scheme"]')?.setAttribute('content', scheme);
}

export const READER_FONTS: ReadonlyArray<{
  id: ReaderFontFamily;
  label: string;
  className: string;
}> = [
  { id: 'newsreader', label: 'Newsreader', className: 'marge-font-newsreader' },
  { id: 'source-serif', label: 'Source Serif', className: 'marge-font-source-serif' },
  { id: 'charter', label: 'Charter', className: 'marge-font-charter' },
  { id: 'atkinson', label: 'Atkinson', className: 'marge-font-atkinson' },
];

export const LINE_HEIGHT_VALUES: Record<ReaderLineHeight, number> = {
  compact: 1.48,
  balanced: 1.62,
  airy: 1.82,
};

const PREFS_STORAGE_KEY = 'marge:reader-prefs';

function migrateFontFamily(raw: unknown): ReaderFontFamily {
  // Retired values (serif, book, editorial, mono) fall through to the default.
  if (raw === 'sans') return 'atkinson';
  return READER_FONTS.find((f) => f.id === raw)?.id ?? DEFAULT_READER_PREFS.fontFamily;
}

function migrateLineHeight(raw: unknown): ReaderLineHeight {
  if (raw === 'compact' || raw === 'balanced' || raw === 'airy') return raw;
  if (raw === 'tight') return 'compact';
  if (raw === 'comfortable') return 'balanced';
  return DEFAULT_READER_PREFS.lineHeight;
}

function migrateMargins(raw: unknown): ReaderMargins {
  if (raw === 'tight' || raw === 'standard' || raw === 'wide') return raw;
  if (raw === 'narrow') return 'tight';
  if (raw === 'normal') return 'standard';
  return DEFAULT_READER_PREFS.margins;
}

export function loadReaderPrefs(): ReaderPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_READER_PREFS;
    const parsed = JSON.parse(raw) as Partial<ReaderPrefs> & Record<string, unknown>;
    return {
      theme:
        parsed.theme === 'paper' ||
        parsed.theme === 'sepia' ||
        parsed.theme === 'night' ||
        parsed.theme === 'auto'
          ? parsed.theme
          : DEFAULT_READER_PREFS.theme,
      fontFamily: migrateFontFamily(parsed.fontFamily),
      fontSize:
        typeof parsed.fontSize === 'number' &&
        READER_FONT_SIZES.includes(parsed.fontSize as (typeof READER_FONT_SIZES)[number])
          ? parsed.fontSize
          : DEFAULT_READER_PREFS.fontSize,
      lineHeight: migrateLineHeight(parsed.lineHeight),
      align:
        parsed.align === 'left' || parsed.align === 'justify'
          ? parsed.align
          : DEFAULT_READER_PREFS.align,
      margins: migrateMargins(parsed.margins),
      bookIndent:
        typeof parsed.bookIndent === 'boolean'
          ? parsed.bookIndent
          : DEFAULT_READER_PREFS.bookIndent,
      readingMode:
        parsed.readingMode === 'paginated' || parsed.readingMode === 'scroll'
          ? parsed.readingMode
          : DEFAULT_READER_PREFS.readingMode,
      justTheBook: parsed.justTheBook === true,
    };
  } catch {
    return DEFAULT_READER_PREFS;
  }
}

export function saveReaderPrefs(prefs: ReaderPrefs): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors
  }
}
