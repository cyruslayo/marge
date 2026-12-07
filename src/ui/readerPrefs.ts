export type ReaderTheme = 'paper' | 'sepia' | 'night';
export type ReaderFontFamily = 'book' | 'editorial' | 'sans';
export type ReaderLineHeight = 'tight' | 'comfortable' | 'airy';
export type ReaderAlign = 'left' | 'justify';
export type ReaderMargins = 'narrow' | 'normal' | 'wide';

export interface ReaderPrefs {
  theme: ReaderTheme;
  fontFamily: ReaderFontFamily;
  fontSize: number;
  lineHeight: ReaderLineHeight;
  align: ReaderAlign;
  margins: ReaderMargins;
  bookIndent: boolean;
}

export const READER_FONT_SIZES = [15, 17, 19, 21, 24] as const;

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  theme: 'paper',
  fontFamily: 'book',
  fontSize: 19,
  lineHeight: 'comfortable',
  align: 'left',
  margins: 'normal',
  bookIndent: true,
};

export const THEME_META_COLORS: Record<ReaderTheme, string> = {
  paper: '#faf8f4',
  sepia: '#f4ecd8',
  night: '#141413',
};

export const LINE_HEIGHT_VALUES: Record<ReaderLineHeight, number> = {
  tight: 1.55,
  comfortable: 1.75,
  airy: 1.95,
};

const PREFS_STORAGE_KEY = 'marge:reader-prefs';

export function loadReaderPrefs(): ReaderPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_READER_PREFS;
    const parsed = JSON.parse(raw) as Partial<ReaderPrefs>;
    return {
      theme:
        parsed.theme === 'paper' || parsed.theme === 'sepia' || parsed.theme === 'night'
          ? parsed.theme
          : DEFAULT_READER_PREFS.theme,
      fontFamily:
        parsed.fontFamily === 'book' ||
        parsed.fontFamily === 'editorial' ||
        parsed.fontFamily === 'sans'
          ? parsed.fontFamily
          : DEFAULT_READER_PREFS.fontFamily,
      fontSize:
        typeof parsed.fontSize === 'number' &&
        READER_FONT_SIZES.includes(parsed.fontSize as (typeof READER_FONT_SIZES)[number])
          ? parsed.fontSize
          : DEFAULT_READER_PREFS.fontSize,
      lineHeight:
        parsed.lineHeight === 'tight' ||
        parsed.lineHeight === 'comfortable' ||
        parsed.lineHeight === 'airy'
          ? parsed.lineHeight
          : DEFAULT_READER_PREFS.lineHeight,
      align:
        parsed.align === 'left' || parsed.align === 'justify'
          ? parsed.align
          : DEFAULT_READER_PREFS.align,
      margins:
        parsed.margins === 'narrow' ||
        parsed.margins === 'normal' ||
        parsed.margins === 'wide'
          ? parsed.margins
          : DEFAULT_READER_PREFS.margins,
      bookIndent:
        typeof parsed.bookIndent === 'boolean'
          ? parsed.bookIndent
          : DEFAULT_READER_PREFS.bookIndent,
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
