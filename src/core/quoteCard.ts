/**
 * Editorial share cards, drawn onto an HTML canvas.
 *
 * Everything here is pure except the two `render*` entry points, which need a browser
 * canvas. The wrapping, palette and dimension helpers stay testable in Node.
 */

export type CardAspect = 'story' | 'post';
export type CardTheme = 'paper' | 'sepia' | 'night';
export type CardKind = 'quote' | 'finished';

export interface CardPalette {
  /** Swatch label shown in the share sheet. */
  label: string;
  background: string;
  backgroundAlt: string;
  ink: string;
  muted: string;
  accent: string;
  rule: string;
  noteBackground: string;
  noteBorder: string;
  grain: string;
}

export interface CardDimensions {
  width: number;
  height: number;
}

/** Portrait sizes for WhatsApp Status / IG Stories and X / IG Feed. */
export const CARD_DIMENSIONS: Record<CardAspect, CardDimensions> = {
  story: { width: 1080, height: 1920 },
  post: { width: 1080, height: 1350 },
};

export const CARD_THEMES: Record<CardTheme, CardPalette> = {
  paper: {
    label: 'Paper',
    background: '#FBF8F2',
    backgroundAlt: '#F3EDE2',
    ink: '#1F1B16',
    muted: '#7C7268',
    accent: '#B45309',
    rule: '#DED4C6',
    noteBackground: '#FFFDF9',
    noteBorder: '#E4D9C9',
    grain: '#8B6B45',
  },
  sepia: {
    label: 'Sepia',
    background: '#F4E8CF',
    backgroundAlt: '#EADBBE',
    ink: '#3E2D1B',
    muted: '#7A664D',
    accent: '#9A5B12',
    rule: '#D6C3A0',
    noteBackground: '#FBF0D9',
    noteBorder: '#D9C5A0',
    grain: '#6E522F',
  },
  night: {
    label: 'Night',
    background: '#12100E',
    backgroundAlt: '#1D1814',
    ink: '#F3EDE2',
    muted: '#A79C8E',
    accent: '#D97706',
    rule: '#3A322A',
    noteBackground: '#221C17',
    noteBorder: '#3D332A',
    grain: '#C9B79A',
  },
};

export const CARD_ASPECTS: CardAspect[] = ['story', 'post'];
export const CARD_THEME_KEYS: CardTheme[] = ['paper', 'sepia', 'night'];

export function cardDimensions(aspect: CardAspect): CardDimensions {
  return CARD_DIMENSIONS[aspect] ?? CARD_DIMENSIONS.post;
}

export function getCardPalette(theme: CardTheme): CardPalette {
  return CARD_THEMES[theme] ?? CARD_THEMES.paper;
}

/**
 * Wrap text on word boundaries into at most `maxLines` lines. A truncated result ends
 * its final line with `…`, trimmed back to a word boundary when one is close enough.
 * Explicit line breaks in the source are respected, so verse stays verse.
 */
export function wrapLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const limit = Math.max(1, Math.floor(maxCharsPerLine));
  const max = Math.max(0, Math.floor(maxLines));
  if (max === 0) return [];

  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines: string[] = [];

  for (const paragraph of source.split('\n')) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;

    let current = '';
    for (const word of words) {
      const pieces = word.length > limit ? splitLongWord(word, limit) : [word];
      for (const piece of pieces) {
        if (!current) {
          current = piece;
        } else if (current.length + 1 + piece.length <= limit) {
          current = `${current} ${piece}`;
        } else {
          lines.push(current);
          current = piece;
        }
      }
    }
    if (current) lines.push(current);
  }

  if (lines.length <= max) return lines;

  const kept = lines.slice(0, max);
  const last = kept[max - 1];
  if (last.length < limit) {
    kept[max - 1] = `${last}…`;
  } else {
    const room = limit - 1;
    let cut = last.slice(0, room);
    const space = cut.lastIndexOf(' ');
    if (space >= Math.floor(room * 0.5)) cut = cut.slice(0, space);
    kept[max - 1] = `${cut.trimEnd()}…`;
  }
  return kept;
}

/** Hide part of a long unbreakable word so a line never overflows the card. */
function splitLongWord(word: string, limit: number): string[] {
  const pieces: string[] = [];
  let rest = word;
  while (rest.length > limit) {
    pieces.push(rest.slice(0, limit));
    rest = rest.slice(limit);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/** `24 highlights`, `1 highlight`. */
export function formatHighlightCount(count: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  return `${safe} ${safe === 1 ? 'highlight' : 'highlights'}`;
}

/** A calm reading-time label, such as `6h 20m` or `42 min`. */
export function formatReadingMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  const rounded = Math.max(1, Math.round(minutes));
  if (rounded < 60) return `${rounded} min`;
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** A tidy, deterministic PNG filename. */
export function buildCardFilename(
  kind: CardKind,
  theme: CardTheme,
  aspect: CardAspect,
  bookTitle: string
): string {
  return `marge-${kind}-${slugify(bookTitle)}-${theme}-${aspect}.png`;
}

function slugify(value: string): string {
  const slug = String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'card';
}

export interface MarginQuoteCardInput {
  quote: string;
  note?: string | null;
  authorName?: string | null;
  bookTitle: string;
  bookAuthor?: string | null;
  aspect: CardAspect;
  theme: CardTheme;
}

export interface BookFinishedCardInput {
  bookTitle: string;
  bookAuthor?: string | null;
  highlightCount: number;
  readingMinutes?: number;
  favoriteQuote?: string | null;
  aspect: CardAspect;
  theme: CardTheme;
}

const SERIF = 'Georgia, "Iowan Old Style", "Palatino Linotype", "Times New Roman", serif';
const SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Helvetica, Arial, sans-serif';
const MARGIN = 96;
const CONTENT_WIDTH = 1080 - MARGIN * 2;

/** Draw one 9:16 or 4:5 margin quote card and return it as a PNG blob. */
export async function renderMarginQuoteCard(input: MarginQuoteCardInput): Promise<Blob> {
  const { canvas, ctx } = createCanvas(input.aspect);
  const W = canvas.width;
  const H = canvas.height;
  const palette = getCardPalette(input.theme);

  paintBackground(ctx, W, H, palette, input.theme);
  drawHeader(ctx, W, palette, 'MARGIN QUOTE');

  const aspect = input.aspect;
  const note = (input.note ?? '').trim();
  const authorName = (input.authorName ?? '').trim();
  const notePad = aspect === 'story' ? 40 : 30;
  const noteLabelHeight = 38;
  const noteFontSize = aspect === 'story' ? 34 : 29;
  const noteLineHeight = Math.round(noteFontSize * 1.4);
  const noteLines = note
    ? wrapLines(note, aspect === 'story' ? 42 : 40, aspect === 'story' ? 4 : 3)
    : [];
  const noteAuthorHeight = note && authorName ? 40 : 0;
  const noteHeight = note
    ? notePad * 2 + noteLabelHeight + noteLines.length * noteLineHeight + noteAuthorHeight
    : 0;

  const bookTitleBaseline = H - (aspect === 'story' ? 208 : 208);
  const noteBottom = bookTitleBaseline - 96;
  const noteTop = noteBottom - noteHeight;
  const quoteTop = aspect === 'story' ? (note ? 306 : 330) : note ? 220 : 250;
  const quoteTextTop = quoteTop + (aspect === 'story' ? 190 : 160);
  const quoteBottom = note ? noteTop - (aspect === 'story' ? 88 : 56) : bookTitleBaseline - 130;

  drawQuoteMark(ctx, palette, aspect, quoteTop);

  const attributionHeight = !note && authorName ? 48 : 0;
  const quote = fitQuote(
    ctx,
    (input.quote ?? '').trim() || 'A passage worth keeping.',
    CONTENT_WIDTH,
    Math.max(60, quoteBottom - quoteTextTop - attributionHeight),
    aspect
  );
  drawQuoteLines(ctx, palette, quote, quoteTextTop);

  if (!note && authorName) {
    const baseline = quoteTextTop + quote.lines.length * quote.lineHeight + 34;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = palette.muted;
    ctx.font = `500 ${aspect === 'story' ? 27 : 25}px ${SANS}`;
    ctx.fillText(`— ${authorName}`, W - MARGIN, baseline);
  }

  if (note) {
    drawNoteCard(
      ctx,
      W,
      palette,
      noteLines,
      authorName,
      noteTop,
      noteHeight,
      {
        pad: notePad,
        labelHeight: noteLabelHeight,
        fontSize: noteFontSize,
        lineHeight: noteLineHeight,
        authorHeight: noteAuthorHeight,
      }
    );
  }

  drawBookBlock(ctx, palette, input.bookTitle, input.bookAuthor ?? null, bookTitleBaseline, aspect);
  drawFooter(ctx, W, H, palette);

  return canvasToPngBlob(canvas);
}

/** Draw the finished-book celebration card and return it as a PNG blob. */
export async function renderBookFinishedCard(input: BookFinishedCardInput): Promise<Blob> {
  const { canvas, ctx } = createCanvas(input.aspect);
  const W = canvas.width;
  const H = canvas.height;
  const palette = getCardPalette(input.theme);

  paintBackground(ctx, W, H, palette, input.theme);
  drawHeader(ctx, W, palette, 'READING LOG');

  const aspect = input.aspect;
  const story = aspect === 'story';
  const sealY = story ? 300 : 208;
  const eyebrowY = story ? 442 : 314;
  const titleSizes = story
    ? [82, 76, 70, 64, 58, 52, 46, 40, 34, 30]
    : [68, 62, 56, 50, 45, 40, 35, 31, 27];
  const titleLayout = fitCenteredText(
    ctx,
    input.bookTitle,
    CONTENT_WIDTH,
    titleSizes,
    story ? 2 : 2,
    1.12
  );
  const titleTop = story ? 508 : 356;
  const titleBottom = titleTop + titleLayout.lines.length * titleLayout.lineHeight;
  const authorBaseline = titleBottom + (story ? 44 : 36);

  drawSeal(ctx, W / 2, sealY, story ? 54 : 42, palette);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = palette.accent;
  ctx.font = `600 ${story ? 27 : 23}px ${SANS}`;
  drawTracked(ctx, 'FINISHED READING', W / 2, eyebrowY, 6, 'center');

  ctx.fillStyle = palette.ink;
  ctx.font = `600 ${titleLayout.size}px ${SERIF}`;
  titleLayout.lines.forEach((line, index) => {
    ctx.fillText(line, W / 2, titleTop + titleLayout.lineHeight * (index + 1) - titleLayout.lineHeight * 0.24);
  });

  const author = (input.bookAuthor ?? '').trim();
  if (author) {
    const authorFit = fitOneLine(ctx, author, CONTENT_WIDTH, [30, 28, 26, 24], 400, SANS);
    ctx.fillStyle = palette.muted;
    ctx.font = `400 ${authorFit.size}px ${SANS}`;
    ctx.fillText(authorFit.text, W / 2, authorBaseline);
  }

  drawOrnament(ctx, W / 2, authorBaseline + (story ? 58 : 46), palette);

  const statsY = authorBaseline + (story ? 132 : 108);
  const stats = [formatHighlightCount(input.highlightCount)];
  const readingTime = formatReadingMinutes(input.readingMinutes ?? 0);
  if (readingTime) stats.push(readingTime);
  ctx.fillStyle = palette.muted;
  ctx.font = `500 ${story ? 30 : 26}px ${SANS}`;
  ctx.fillText(stats.join('   ·   '), W / 2, statsY);

  const quote = (input.favoriteQuote ?? '').trim();
  const quoteTop = statsY + (story ? 70 : 54);
  const quoteBottom = H - (story ? 250 : 214);
  if (quote) {
    drawFinishedQuote(ctx, W, palette, quote, quoteTop, quoteBottom, aspect);
  } else {
    drawOrnament(ctx, W / 2, quoteTop + 34, palette, 22);
  }

  drawFooter(ctx, W, H, palette);

  return canvasToPngBlob(canvas);
}

function createCanvas(aspect: CardAspect): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  if (typeof document === 'undefined') {
    throw new Error('Share cards need a browser canvas.');
  }
  const size = cardDimensions(aspect);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot draw share cards.');
  return { canvas, ctx };
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('This browser cannot export the card as an image.'));
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not render the share card.'));
      },
      'image/png'
    );
  });
}

function paintBackground(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  palette: CardPalette,
  theme: CardTheme
): void {
  const gradient = ctx.createLinearGradient(0, 0, 0, H);
  gradient.addColorStop(0, palette.background);
  gradient.addColorStop(1, palette.backgroundAlt);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(W * 0.5, H * 0.28, 0, W * 0.5, H * 0.36, W * 0.95);
  glow.addColorStop(0, theme === 'night' ? 'rgba(217, 119, 6, 0.10)' : 'rgba(180, 83, 9, 0.055)');
  glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // A light, deterministic paper grain. No random state between renders.
  let seed = 0x5eed1717;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  ctx.save();
  ctx.globalAlpha = theme === 'night' ? 0.055 : 0.045;
  ctx.fillStyle = palette.grain;
  for (let i = 0; i < 460; i += 1) {
    const x = random() * W;
    const y = random() * H;
    const s = random() > 0.86 ? 2 : 1;
    ctx.fillRect(x, y, s, s);
  }
  ctx.restore();

  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.strokeStyle = palette.rule;
  ctx.lineWidth = 2;
  ctx.strokeRect(43, 43, W - 86, H - 86);
  ctx.restore();
}

function drawHeader(
  ctx: CanvasRenderingContext2D,
  W: number,
  palette: CardPalette,
  rightLabel: string
): void {
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = palette.ink;
  ctx.font = `600 24px ${SANS}`;
  drawTracked(ctx, 'MARGE', MARGIN, 112, 6);

  ctx.fillStyle = palette.muted;
  ctx.font = `600 20px ${SANS}`;
  drawTracked(ctx, rightLabel, W - MARGIN, 112, 4, 'right');

  ctx.strokeStyle = palette.rule;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(MARGIN, 142);
  ctx.lineTo(W - MARGIN, 142);
  ctx.stroke();

  ctx.fillStyle = palette.accent;
  roundedRect(ctx, MARGIN, 136, 88, 7, 3.5);
  ctx.fill();
}

function drawFooter(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  palette: CardPalette
): void {
  ctx.strokeStyle = palette.rule;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(MARGIN, H - 132);
  ctx.lineTo(W - MARGIN, H - 132);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = palette.muted;
  ctx.font = `500 23px ${SANS}`;
  ctx.fillText('Read together on Marge', W / 2, H - 80);
}

function drawQuoteMark(
  ctx: CanvasRenderingContext2D,
  palette: CardPalette,
  aspect: CardAspect,
  quoteTop: number
): void {
  const size = aspect === 'story' ? 220 : 176;
  ctx.save();
  ctx.globalAlpha = 0.24;
  ctx.fillStyle = palette.accent;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `700 ${size}px ${SERIF}`;
  ctx.fillText('\u201C', MARGIN - 6, quoteTop + Math.round(size * 0.62));
  ctx.restore();
}

function drawQuoteLines(
  ctx: CanvasRenderingContext2D,
  palette: CardPalette,
  quote: { size: number; lineHeight: number; lines: string[] },
  textTop: number
): void {
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = palette.ink;
  ctx.font = `400 ${quote.size}px ${SERIF}`;
  quote.lines.forEach((line, index) => {
    ctx.fillText(line, MARGIN, textTop + index * quote.lineHeight);
  });
}

function drawNoteCard(
  ctx: CanvasRenderingContext2D,
  W: number,
  palette: CardPalette,
  lines: string[],
  authorName: string,
  noteTop: number,
  noteHeight: number,
  metrics: {
    pad: number;
    labelHeight: number;
    fontSize: number;
    lineHeight: number;
    authorHeight: number;
  }
): void {
  const width = W - MARGIN * 2;
  roundedRect(ctx, MARGIN, noteTop, width, noteHeight, 28);
  ctx.fillStyle = palette.noteBackground;
  ctx.fill();
  ctx.strokeStyle = palette.noteBorder;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = palette.accent;
  ctx.font = `600 19px ${SANS}`;
  drawTracked(ctx, 'MARGIN NOTE', MARGIN + metrics.pad, noteTop + metrics.pad + 14, 4);

  ctx.textBaseline = 'top';
  ctx.fillStyle = palette.ink;
  ctx.font = `italic 400 ${metrics.fontSize}px ${SERIF}`;
  const textTop = noteTop + metrics.pad + metrics.labelHeight;
  lines.forEach((line, index) => {
    ctx.fillText(line, MARGIN + metrics.pad, textTop + index * metrics.lineHeight);
  });

  if (authorName) {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = palette.muted;
    ctx.font = `500 25px ${SANS}`;
    ctx.fillText(
      `— ${authorName}`,
      MARGIN + width - metrics.pad,
      noteTop + noteHeight - metrics.pad - 4
    );
  }
}

function drawBookBlock(
  ctx: CanvasRenderingContext2D,
  palette: CardPalette,
  title: string,
  author: string | null,
  titleBaseline: number,
  aspect: CardAspect
): void {
  ctx.fillStyle = palette.accent;
  roundedRect(ctx, MARGIN, titleBaseline - 74, 54, 6, 3);
  ctx.fill();

  const titleFit = fitOneLine(
    ctx,
    (title ?? '').trim() || 'Untitled',
    CONTENT_WIDTH,
    aspect === 'story'
      ? [48, 44, 40, 36, 32, 29, 26]
      : [42, 38, 35, 32, 29, 26],
    600,
    SERIF
  );
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = palette.ink;
  ctx.font = `600 ${titleFit.size}px ${SERIF}`;
  ctx.fillText(titleFit.text, MARGIN, titleBaseline);

  const authorText = (author ?? '').trim();
  if (authorText) {
    const authorFit = fitOneLine(ctx, authorText, CONTENT_WIDTH, [27, 25, 23, 21], 400, SANS);
    ctx.fillStyle = palette.muted;
    ctx.font = `400 ${authorFit.size}px ${SANS}`;
    ctx.fillText(authorFit.text, MARGIN, titleBaseline + 46);
  }
}

function drawSeal(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  palette: CardPalette
): void {
  ctx.save();
  ctx.strokeStyle = palette.accent;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = 0.8;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.38, cy + radius * 0.02);
  ctx.lineTo(cx - radius * 0.08, cy + radius * 0.32);
  ctx.lineTo(cx + radius * 0.42, cy - radius * 0.3);
  ctx.stroke();
  ctx.restore();
}

function drawOrnament(
  ctx: CanvasRenderingContext2D,
  cx: number,
  y: number,
  palette: CardPalette,
  spread = 26
): void {
  ctx.save();
  ctx.strokeStyle = palette.rule;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx - spread * 3, y);
  ctx.lineTo(cx - spread, y);
  ctx.moveTo(cx + spread, y);
  ctx.lineTo(cx + spread * 3, y);
  ctx.stroke();

  ctx.fillStyle = palette.accent;
  ctx.beginPath();
  ctx.moveTo(cx, y - 7);
  ctx.lineTo(cx + 7, y);
  ctx.lineTo(cx, y + 7);
  ctx.lineTo(cx - 7, y);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawFinishedQuote(
  ctx: CanvasRenderingContext2D,
  W: number,
  palette: CardPalette,
  quote: string,
  top: number,
  maxBottom: number,
  aspect: CardAspect
): void {
  const story = aspect === 'story';
  const cardWidth = W - (story ? 220 : 240);
  const x = (W - cardWidth) / 2;
  const pad = story ? 40 : 32;
  const labelHeight = 42;
  const fontSize = story ? 36 : 31;
  const lineHeight = Math.round(fontSize * 1.42);
  const maxChars = Math.max(12, Math.floor((cardWidth - pad * 2) / (fontSize * 0.52)));
  const available = Math.max(lineHeight, maxBottom - top - pad * 2 - labelHeight);
  const maxLines = Math.max(1, Math.min(5, Math.floor(available / lineHeight)));
  const lines = wrapLines(quote, maxChars, maxLines);
  const height = pad * 2 + labelHeight + lines.length * lineHeight;

  roundedRect(ctx, x, top, cardWidth, height, 26);
  ctx.fillStyle = palette.noteBackground;
  ctx.fill();
  ctx.strokeStyle = palette.noteBorder;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = palette.accent;
  ctx.font = `600 19px ${SANS}`;
  drawTracked(ctx, 'A LINE WORTH KEEPING', W / 2, top + pad + 12, 4, 'center');

  ctx.textBaseline = 'top';
  ctx.fillStyle = palette.ink;
  ctx.font = `italic 400 ${fontSize}px ${SERIF}`;
  const textTop = top + pad + labelHeight;
  lines.forEach((line, index) => {
    ctx.fillText(line, W / 2, textTop + index * lineHeight);
  });
}

interface QuoteLayout {
  size: number;
  lineHeight: number;
  lines: string[];
}

function fitQuote(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxHeight: number,
  aspect: CardAspect
): QuoteLayout {
  const sizes =
    aspect === 'story'
      ? [78, 72, 66, 60, 54, 48, 43, 38, 34, 30, 26]
      : [64, 58, 53, 48, 43, 38, 34, 30, 26];
  const clean = text.replace(/\s+/g, ' ').trim();

  let fallback: QuoteLayout | null = null;
  for (const size of sizes) {
    ctx.font = `400 ${size}px ${SERIF}`;
    const maxChars = Math.max(10, Math.floor(maxWidth / (size * 0.52)));
    const lines = wrapLines(clean, maxChars, 999);
    const lineHeight = Math.round(size * 1.36);
    const widest = lines.reduce((width, line) => Math.max(width, ctx.measureText(line).width), 0);
    fallback = { size, lineHeight, lines };
    if (widest <= maxWidth && lines.length * lineHeight <= maxHeight) {
      return fallback;
    }
  }

  const size = sizes[sizes.length - 1];
  const lineHeight = Math.round(size * 1.36);
  const maxChars = Math.max(10, Math.floor(maxWidth / (size * 0.52)));
  const maxLines = Math.max(1, Math.floor(maxHeight / lineHeight));
  return { size, lineHeight, lines: wrapLines(clean, maxChars, Math.min(maxLines, 18)) };
}

function fitCenteredText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  sizes: number[],
  maxLines: number,
  lineHeightFactor: number
): { size: number; lineHeight: number; lines: string[] } {
  const clean = (text ?? '').trim() || 'Untitled';
  let best: { size: number; lineHeight: number; lines: string[] } | null = null;
  for (const size of sizes) {
    ctx.font = `600 ${size}px ${SERIF}`;
    const maxChars = Math.max(8, Math.floor(maxWidth / (size * 0.55)));
    const lines = wrapLines(clean, maxChars, maxLines);
    const widest = lines.reduce((width, line) => Math.max(width, ctx.measureText(line).width), 0);
    best = { size, lineHeight: Math.round(size * lineHeightFactor), lines };
    if (widest <= maxWidth && !lines.some((line) => line.endsWith('…'))) {
      return best;
    }
  }
  return best ?? { size: sizes[sizes.length - 1], lineHeight: 36, lines: [clean] };
}

function fitOneLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  sizes: number[],
  weight: number,
  family: string
): { size: number; text: string } {
  const clean = String(text ?? '').trim();
  for (const size of sizes) {
    ctx.font = `${weight} ${size}px ${family}`;
    if (ctx.measureText(clean).width <= maxWidth) return { size, text: clean };
  }

  const size = sizes[sizes.length - 1];
  ctx.font = `${weight} ${size}px ${family}`;
  let cut = clean;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return { size, text: `${cut.trimEnd()}…` };
}

function measureTracked(ctx: CanvasRenderingContext2D, text: string, spacing: number): number {
  let width = 0;
  for (const char of text) width += ctx.measureText(char).width + spacing;
  return Math.max(0, width - spacing);
}

function drawTracked(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  baseline: number,
  spacing: number,
  align: 'left' | 'center' | 'right' = 'left'
): void {
  const width = measureTracked(ctx, text, spacing);
  let cursor = x;
  if (align === 'right') cursor = x - width;
  else if (align === 'center') cursor = x - width / 2;
  for (const char of text) {
    ctx.fillText(char, cursor, baseline);
    cursor += ctx.measureText(char).width + spacing;
  }
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
