/**
 * Parsers for companion-import sources.
 *
 * All parsers are total functions: arbitrary or malformed input terminates
 * without throwing and yields only structurally valid records (a book has
 * a string title; a highlight has a valid kind and, except for bookmarks,
 * non-empty quote or note text). HTML is reduced to text nodes only, so
 * markup/scripts in a source file can never become executable or survive
 * as tags in imported text.
 */

import { type ChildNode, type Element, isTag, isText } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import { cleanImportedText, normalizeColor, parseImportedDate, parseLocation } from './normalize';
import { normalizeText } from '../textNormalize';
import {
  ADAPTER_CAPABILITIES,
  type ParsedBook,
  type ParsedHighlight,
  type ParsedHighlightKind,
  type ParsedImport,
  type SourceKind,
} from './types';

type ImportContent = string | Uint8Array;

function toText(content: ImportContent): string {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else {
    text = new TextDecoder('utf-8').decode(content);
  }
  // Strip a leading BOM and NUL bytes (never meaningful in these formats).
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\u0000/g, '');
}

function emptyImport(sourceKind: SourceKind): ParsedImport {
  return { sourceKind, books: [], capabilities: ADAPTER_CAPABILITIES[sourceKind] };
}

interface MetaParts {
  kind?: ParsedHighlightKind;
  location?: string;
  locationStart?: number;
  locationEnd?: number;
  page?: string;
  chapter?: string;
  color?: string;
  createdAt?: string;
}

const META_KIND_RE = /Your\s+(Highlight|Note|Bookmark)\b/i;
const LOCATION_RE = /Location\s*\d[\d,]*(?:\s*[-–—]\s*\d[\d,]*)?/i;
const PAGE_RE = /\b(?:on\s+)?[Pp]age\s*(\d[\d,]*(?:\s*[-–—]\s*\d[\d,]*)?)/;
const ADDED_RE = /Added\s+on\s+([^|]+?)(?:\s*\||$)/i;
const CHAPTER_RE = /\bChapter\s+([^\s|,][^|,]*)/i;
const COLOR_WORD_RE = /\b(yellow|blue|pink|orange|green|purple|amber|sage|sky|rose|lavender)\b/i;

/**
 * Extract kind/location/page/date/colour/chapter signals from a metadata
 * string such as a Kindle heading or a "hidden" Readwise-style line.
 * Tolerant: every signal is optional and searched independently.
 */
function parseMetaText(raw: string): MetaParts {
  const text = raw.replace(/\s+/g, ' ').trim();
  const out: MetaParts = {};
  const kindMatch = META_KIND_RE.exec(text);
  if (kindMatch) {
    const w = kindMatch[1].toLowerCase();
    out.kind = w === 'note' ? 'note' : w === 'bookmark' ? 'bookmark' : 'highlight';
  }
  const locMatch = LOCATION_RE.exec(text);
  if (locMatch) {
    const parsed = parseLocation(locMatch[0]);
    out.location = parsed.location;
    out.locationStart = parsed.locationStart;
    out.locationEnd = parsed.locationEnd;
  } else {
    const bare = /(?<![\d.,-])(\d[\d,]*\s*[-–—]\s*\d[\d,]*)(?![\d.,-])/.exec(text);
    if (bare && /location|on\s+page|\blocation\b/i.test(text)) {
      const parsed = parseLocation(bare[1]);
      out.location = parsed.location;
      out.locationStart = parsed.locationStart;
      out.locationEnd = parsed.locationEnd;
    }
  }
  const pageMatch = PAGE_RE.exec(text);
  if (pageMatch) out.page = pageMatch[1].replace(/\s+/g, '').trim();
  const addedMatch = ADDED_RE.exec(text);
  if (addedMatch) out.createdAt = parseImportedDate(addedMatch[1]);
  const chapterMatch = CHAPTER_RE.exec(text);
  if (chapterMatch && /chapter/i.test(text.slice(0, chapterMatch.index + 9))) {
    out.chapter = cleanImportedText(`Chapter ${chapterMatch[1]}`);
  }
  // Colour is only taken from an explicit colour segment / word in a
  // short meta string, never from arbitrary prose.
  if (text.length <= 220) {
    const colorMatch = COLOR_WORD_RE.exec(text);
    if (colorMatch && /(color|colour|highlight|note|bookmark)/i.test(text)) {
      out.color = normalizeColor(colorMatch[1]);
    }
  }
  return out;
}

function applyMeta(h: ParsedHighlight, meta: MetaParts): void {
  if (meta.location !== undefined && h.location === undefined) h.location = meta.location;
  if (meta.locationStart !== undefined && h.locationStart === undefined) h.locationStart = meta.locationStart;
  if (meta.locationEnd !== undefined && h.locationEnd === undefined) h.locationEnd = meta.locationEnd;
  if (meta.page !== undefined && h.page === undefined) h.page = meta.page;
  if (meta.chapter !== undefined && h.chapter === undefined) h.chapter = meta.chapter;
  if (meta.color !== undefined && h.color === undefined) h.color = meta.color;
  if (meta.createdAt !== undefined && h.createdAt === undefined) h.createdAt = meta.createdAt;
}

function isValidHighlight(h: ParsedHighlight): boolean {
  if (h.kind !== 'highlight' && h.kind !== 'note' && h.kind !== 'bookmark') return false;
  if (h.quote !== undefined && typeof h.quote !== 'string') return false;
  if (h.note !== undefined && typeof h.note !== 'string') return false;
  if (h.kind === 'bookmark') return true;
  return Boolean((h.quote && h.quote.trim()) || (h.note && h.note.trim()));
}

function bookKey(title: string, author: string | undefined, sourceKey: string | undefined): string {
  if (sourceKey) return `key:${sourceKey}`;
  return `${normalizeText(title)}|${normalizeText(author ?? '')}`;
}

interface BookAccumulator {
  book: ParsedBook;
}

function addToBooks(
  map: Map<string, BookAccumulator>,
  order: ParsedBook[],
  title: string,
  author: string | undefined,
  sourceKey: string | undefined,
  identifiers: Record<string, string> | undefined,
  highlight: ParsedHighlight
): BookAccumulator | undefined {
  if (!isValidHighlight(highlight)) return undefined;
  const key = bookKey(title, author, sourceKey);
  let acc = map.get(key);
  if (!acc) {
    const book: ParsedBook = { title, highlights: [] };
    if (author) book.author = author;
    if (sourceKey) book.sourceKey = sourceKey;
    if (identifiers && Object.keys(identifiers).length > 0) book.identifiers = { ...identifiers };
    acc = { book };
    map.set(key, acc);
    order.push(book);
  } else {
    if (!acc.book.author && author) acc.book.author = author;
    if (!acc.book.sourceKey && sourceKey) acc.book.sourceKey = sourceKey;
    if (identifiers) {
      acc.book.identifiers = { ...(acc.book.identifiers ?? {}), ...identifiers };
    }
  }
  acc.book.highlights.push(highlight);
  return acc;
}

/**
 * Assign 1-based occurrence ordinals to highlights whose normalized
 * quote repeats within a book, ranked by numeric `locationStart`.
 *
 * Raw export order is deliberately NOT used: CSV row order, clippings
 * chronology, and re-highlighting do not reliably reflect document
 * order, so an ordinal derived from them could auto-place a repeated
 * quote at the wrong occurrence. An ordinal is assigned only when
 * every occurrence of the quote has a finite numeric locationStart
 * and those starts are all distinct. Otherwise the ordinal is removed.
 */
function assignQuoteOrdinals(books: ParsedBook[]): void {
  for (const book of books) {
    const groups = new Map<string, ParsedHighlight[]>();
    for (const h of book.highlights) {
      if (!h.quote) continue;
      const key = normalizeText(h.quote);
      const group = groups.get(key);
      if (group) group.push(h);
      else groups.set(key, [h]);
    }
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      const starts = group.map((h) => h.locationStart);
      const reliable =
        starts.every((s) => typeof s === 'number' && Number.isFinite(s)) &&
        new Set(starts).size === group.length;
      if (!reliable) {
        for (const h of group) delete h.ordinal;
        continue;
      }
      const ranked = [...group].sort(
        (a, b) => (a.locationStart as number) - (b.locationStart as number)
      );
      ranked.forEach((h, i) => {
        h.ordinal = i + 1;
      });
    }
  }
}

function parseTitleAuthor(line: string): { title: string; author?: string } {
  const trimmed = line.trim();
  if (trimmed.endsWith(')')) {
    const open = trimmed.lastIndexOf('(');
    if (open > 0) {
      const author = trimmed.slice(open + 1, -1).trim();
      const title = trimmed.slice(0, open).trim();
      if (title && author) return { title, author };
      if (title) return { title };
    }
  }
  return { title: trimmed };
}

// ---------------------------------------------------------------------------
// Kindle My Clippings.txt
// ---------------------------------------------------------------------------

function isDelimiterLine(line: string): boolean {
  return /^={10,}$/.test(line.trim());
}

function isMetaLine(line: string): boolean {
  return /^-?\s*Your\s+(Highlight|Note|Bookmark)\b/i.test(line.trim());
}

/** True when the first non-empty line at/after `from` begins a plausible entry. */
function looksLikeEntryStart(lines: string[], from: number): boolean {
  let p = from;
  while (p < lines.length && lines[p].trim() === '') p++;
  if (p >= lines.length) return true;
  if (isMetaLine(lines[p])) return true;
  let q = p + 1;
  while (q < lines.length && lines[q].trim() === '') q++;
  return q < lines.length && isMetaLine(lines[q]);
}

export function parseKindleClippings(content: ImportContent): ParsedImport {
  const sourceKind: SourceKind = 'kindle-clippings';
  try {
    const text = toText(content);
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const map = new Map<string, BookAccumulator>();
    const order: ParsedBook[] = [];
    let lastTitle = '';
    let lastAuthor: string | undefined;

    let i = 0;
    while (i < lines.length) {
      while (i < lines.length && lines[i].trim() === '') i++;
      if (i >= lines.length) break;
      if (isDelimiterLine(lines[i])) {
        i++;
        continue;
      }

      let titleLine: string | undefined;
      let metaIdx = -1;
      if (isMetaLine(lines[i])) {
        metaIdx = i;
      } else {
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === '') j++;
        if (j < lines.length && isMetaLine(lines[j])) {
          titleLine = lines[i].trim();
          metaIdx = j;
        } else {
          i++;
          continue;
        }
      }

      const metaLine = lines[metaIdx].trim();
      const meta = parseMetaText(metaLine);

      let c = metaIdx + 1;
      while (c < lines.length && lines[c].trim() === '') c++;
      const contentLines: string[] = [];
      let afterDelimiter = lines.length;
      let hitDelimiter = false;
      while (c < lines.length) {
        if (isDelimiterLine(lines[c])) {
          if (looksLikeEntryStart(lines, c + 1)) {
            hitDelimiter = true;
            afterDelimiter = c + 1;
            break;
          }
          contentLines.push(lines[c]);
          c++;
          continue;
        }
        contentLines.push(lines[c]);
        c++;
      }
      i = hitDelimiter ? afterDelimiter : lines.length;

      let title = lastTitle;
      let author = lastAuthor;
      if (titleLine !== undefined) {
        const parsed = parseTitleAuthor(titleLine);
        title = parsed.title;
        author = parsed.author;
        lastTitle = title;
        lastAuthor = author;
      }

      const body = cleanImportedText(contentLines.join('\n'));
      const kind: ParsedHighlightKind = meta.kind ?? 'highlight';
      const highlight: ParsedHighlight = { kind };
      applyMeta(highlight, meta);
      if (kind === 'highlight') {
        if (body) highlight.quote = body;
      } else if (kind === 'note') {
        if (body) highlight.note = body;
      }
      if (isValidHighlight(highlight)) {
        addToBooks(map, order, title, author, undefined, undefined, highlight);
      }
    }

    assignQuoteOrdinals(order);
    return { sourceKind, books: order, capabilities: ADAPTER_CAPABILITIES[sourceKind] };
  } catch {
    return emptyImport(sourceKind);
  }
}

// ---------------------------------------------------------------------------
// Readwise CSV
// ---------------------------------------------------------------------------

/** RFC-4180 CSV reader: quoted fields, embedded commas/newlines, doubled quotes. Total on malformed input. */
export function parseCsvRows(content: ImportContent): string[][] {
  const text = toText(content);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      i++;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\r') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i += text[i + 1] === '\n' ? 2 : 1;
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i++;
    } else {
      field += ch;
      i++;
    }
  }
  if (inQuotes || field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

type CsvField =
  | 'title'
  | 'author'
  | 'quote'
  | 'note'
  | 'location'
  | 'page'
  | 'chapter'
  | 'color'
  | 'type'
  | 'externalId'
  | 'bookId'
  | 'createdAt'
  | 'updatedAt'
  | 'isbn'
  | 'asin'
  | 'progress';

const CSV_ALIASES: Record<string, CsvField> = {
  title: 'title',
  booktitle: 'title',
  book: 'title',
  bookname: 'title',
  name: 'title',
  author: 'author',
  bookauthor: 'author',
  authors: 'author',
  authorname: 'author',
  highlight: 'quote',
  highlighttext: 'quote',
  highlightedtext: 'quote',
  text: 'quote',
  quote: 'quote',
  excerpt: 'quote',
  passage: 'quote',
  highlightcontent: 'quote',
  content: 'quote',
  note: 'note',
  notes: 'note',
  annotation: 'note',
  annotations: 'note',
  comment: 'note',
  mynote: 'note',
  notetext: 'note',
  marginnote: 'note',
  location: 'location',
  loc: 'location',
  position: 'location',
  locations: 'location',
  kindlelocation: 'location',
  page: 'page',
  pagenumber: 'page',
  pageno: 'page',
  pages: 'page',
  chapter: 'chapter',
  chaptertitle: 'chapter',
  chaptername: 'chapter',
  section: 'chapter',
  part: 'chapter',
  heading: 'chapter',
  color: 'color',
  colour: 'color',
  highlightcolor: 'color',
  highlightcolour: 'color',
  highlighttype: 'type',
  type: 'type',
  kind: 'type',
  highlightkind: 'type',
  notetype: 'type',
  entrytype: 'type',
  highlightid: 'externalId',
  id: 'externalId',
  annotationid: 'externalId',
  externalid: 'externalId',
  highlightkey: 'externalId',
  uid: 'externalId',
  bookid: 'bookId',
  readwisebookid: 'bookId',
  sourcebookid: 'bookId',
  createdat: 'createdAt',
  date: 'createdAt',
  addedon: 'createdAt',
  timestamp: 'createdAt',
  created: 'createdAt',
  highlightdate: 'createdAt',
  highlightedat: 'createdAt',
  datecreated: 'createdAt',
  datetime: 'createdAt',
  time: 'createdAt',
  updatedat: 'updatedAt',
  lastsyncedat: 'updatedAt',
  modifiedat: 'updatedAt',
  lastmodified: 'updatedAt',
  modified: 'updatedAt',
  updated: 'updatedAt',
  isbn: 'isbn',
  isbn13: 'isbn',
  isbn10: 'isbn',
  asin: 'asin',
  amazonbookid: 'asin',
  amazonasin: 'asin',
  kindleasin: 'asin',
  progress: 'progress',
  percentage: 'progress',
  percentread: 'progress',
};

function headerKey(raw: string): string {
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return clean.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function parseReadwiseCsv(content: ImportContent): ParsedImport {
  const sourceKind: SourceKind = 'readwise-csv';
  try {
    const rows = parseCsvRows(content);
    if (rows.length === 0) return emptyImport(sourceKind);
    const header = rows[0];
    const fieldIndex = new Map<CsvField, number>();
    header.forEach((h, idx) => {
      const field = CSV_ALIASES[headerKey(h)];
      if (field && !fieldIndex.has(field)) fieldIndex.set(field, idx);
    });
    if (!fieldIndex.has('title') && !fieldIndex.has('quote')) {
      return emptyImport(sourceKind);
    }
    const cell = (row: string[], field: CsvField): string => {
      const idx = fieldIndex.get(field);
      if (idx === undefined) return '';
      return (row[idx] ?? '').trim();
    };

    const map = new Map<string, BookAccumulator>();
    const order: ParsedBook[] = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (row.every((c) => c.trim() === '')) continue;
      const quoteRaw = cell(row, 'quote');
      const noteRaw = cell(row, 'note');
      const typeRaw = cell(row, 'type').toLowerCase();
      let kind: ParsedHighlightKind;
      if (typeRaw.includes('note')) kind = 'note';
      else if (typeRaw.includes('bookmark')) kind = 'bookmark';
      else if (typeRaw.includes('highlight')) kind = 'highlight';
      else if (quoteRaw) kind = 'highlight';
      else if (noteRaw) kind = 'note';
      else kind = 'bookmark';

      const highlight: ParsedHighlight = { kind };
      const extId = cell(row, 'externalId');
      if (extId) highlight.externalKey = extId;
      if (quoteRaw) highlight.quote = cleanImportedText(quoteRaw);
      if (noteRaw) highlight.note = cleanImportedText(noteRaw);
      const locRaw = cell(row, 'location');
      if (locRaw) {
        const parsed = parseLocation(locRaw);
        highlight.location = parsed.location;
        if (parsed.locationStart !== undefined) highlight.locationStart = parsed.locationStart;
        if (parsed.locationEnd !== undefined) highlight.locationEnd = parsed.locationEnd;
      }
      const pageRaw = cell(row, 'page');
      if (pageRaw) highlight.page = pageRaw;
      const chapterRaw = cell(row, 'chapter');
      if (chapterRaw) highlight.chapter = cleanImportedText(chapterRaw);
      const color = normalizeColor(cell(row, 'color'));
      if (color) highlight.color = color;
      const created = parseImportedDate(cell(row, 'createdAt'));
      if (created) highlight.createdAt = created;
      const updated = parseImportedDate(cell(row, 'updatedAt'));
      if (updated) highlight.updatedAt = updated;

      if (!isValidHighlight(highlight)) continue;

      const title = cleanImportedText(cell(row, 'title')) || 'Untitled';
      const authorRaw = cleanImportedText(cell(row, 'author'));
      const bookId = cell(row, 'bookId');
      const identifiers: Record<string, string> = {};
      if (bookId) identifiers.bookId = bookId;
      const isbn = cell(row, 'isbn');
      if (isbn) identifiers.isbn = isbn;
      const asin = cell(row, 'asin');
      if (asin) identifiers.asin = asin;

      const keySource = bookId || undefined;
      const acc = addToBooks(map, order, title, authorRaw || undefined, keySource, identifiers, highlight);
      const progressRaw = cell(row, 'progress');
      if (acc && progressRaw) {
        const n = Number.parseFloat(progressRaw.replace(/%$/, ''));
        if (Number.isFinite(n)) {
          const frac = n > 1 ? n / 100 : n;
          if (frac >= 0 && frac <= 1 && acc.book.progress === undefined) {
            acc.book.progress = frac;
          }
        }
      }
    }
    assignQuoteOrdinals(order);
    return { sourceKind, books: order, capabilities: ADAPTER_CAPABILITIES[sourceKind] };
  } catch {
    return emptyImport(sourceKind);
  }
}

// ---------------------------------------------------------------------------
// Kindle Notebook HTML
// ---------------------------------------------------------------------------

const SKIPPED_TAGS = new Set(['script', 'style', 'head', 'template', 'noscript']);
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul',
]);

function localName(el: Element): string {
  return el.name.toLowerCase();
}

function classTokens(el: Element): string[] {
  return (el.attribs.class ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

function idClassText(el: Element): string {
  return `${el.attribs.id ?? ''} ${el.attribs.class ?? ''}`.toLowerCase();
}

/** Text of a subtree; block boundaries become newlines. Script/style/head content is dropped. */
function elementText(node: ChildNode): string {
  if (isText(node)) return node.data;
  if (!isTag(node)) return '';
  const tag = localName(node);
  if (SKIPPED_TAGS.has(tag)) return '';
  if (tag === 'br') return '\n';
  const inner = node.children.map(elementText).join('');
  return BLOCK_TAGS.has(tag) ? `\n${inner}\n` : inner;
}

function compactText(el: Element): string {
  return cleanImportedText(elementText(el)).replace(/\s+/g, ' ').trim();
}

function collectElements(root: ChildNode[]): Element[] {
  const out: Element[] = [];
  const visit = (nodes: ChildNode[]): void => {
    for (const node of nodes) {
      if (isTag(node)) {
        out.push(node);
        if (!SKIPPED_TAGS.has(localName(node))) visit(node.children);
      }
    }
  };
  visit(root);
  return out;
}

function descendantsOf(el: Element): Element[] {
  return collectElements(el.children);
}

function isAddedOnMetadata(rest: string): boolean {
  const datePart = rest.split('|')[0].trim();
  if (!datePart) return false;
  const parsed = parseImportedDate(datePart);
  return Boolean(parsed && /^\d{4}-\d{2}-\d{2}T/.test(parsed));
}

function isMetaLikeText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^-?\s*Your\s+(Highlight|Note|Bookmark)\b/i.test(t)) return true;
  if (t.length <= 200) {
    // Require genuine metadata shapes rather than just a leading word:
    // real highlights can start with "Page after page...", "Chapter and
    // verse...", or "Location is...", and must not be discarded.
    if (/^Location\s+\d[\d,]*(?:\s*[-–—]\s*\d[\d,]*)?(?:\s*\|.*)?$/i.test(t)) return true;
    if (/^Page\s+\d[\d,]*(?:\s*[-–—]\s*\d[\d,]*)?(?:\s*\|.*)?$/i.test(t)) return true;
    if (/^Chapter\s+\d+(?:\s*[:.\-–—|].*)?$/i.test(t)) return true;
    if (/^Added\s+on\s+/i.test(t) && isAddedOnMetadata(t.replace(/^Added\s+on\s+/i, ''))) {
      return true;
    }
  }
  if (/^(Highlight|Note|Bookmark)(\s*[-:|].*)?$/i.test(t) && t.length <= 80) return true;
  return false;
}

function stripByPrefix(text: string): string {
  return text.replace(/^by\s+/i, '').trim();
}

interface HtmlEntry {
  highlight: ParsedHighlight;
  title: string;
  author?: string;
}

function colorFromElement(el: Element): string | undefined {
  for (const token of classTokens(el)) {
    const m = /(?:^|[-_])(yellow|blue|pink|orange|green|purple|amber|sage|sky|rose|lavender)(?:$|[-_])/.exec(token);
    if (m) return normalizeColor(m[1]);
    if (token.startsWith('color-') || token.startsWith('colour-')) {
      const c = normalizeColor(token.slice(token.indexOf('-') + 1));
      if (c) return c;
    }
  }
  return undefined;
}

function metaColorFromText(text: string): string | undefined {
  const m = /(?:color|colour)\s*[:#-]\s*([A-Za-z]+)/i.exec(text);
  if (m) return normalizeColor(m[1]);
  return undefined;
}

function parseContainerEntry(
  container: Element,
  fallbackChapter: string | undefined,
  title: string,
  author: string | undefined
): ParsedHighlight | null {
  const desc = descendantsOf(container);
  const headingEl = desc.find((el) => {
    const ic = idClassText(el);
    if (/(heading|meta|citation)/.test(ic)) return true;
    const t = compactText(el);
    return t.length <= 260 && META_KIND_RE.test(t) && !desc.some((d) => d !== el && el.children.includes(d as ChildNode));
  });
  const headingText = headingEl ? compactText(headingEl) : '';
  const fullText = elementText(container);
  const metaText = [headingText, ...desc.filter((el) => /(meta|citation|date|location)/.test(idClassText(el))).map(compactText)]
    .filter(Boolean)
    .join(' | ');
  const meta = parseMetaText(metaText || headingText || fullText.split('\n').find((l) => META_KIND_RE.test(l)) || '');

  let kind: ParsedHighlightKind = meta.kind ?? 'highlight';

  const findByClass = (re: RegExp): Element | undefined =>
    desc.find((el) => re.test(idClassText(el)) && compactText(el).length > 0);
  const quoteEl = findByClass(/quote|highlight-?text|passage|excerpt/);
  const noteElSpecific = findByClass(/your-?note|my-?note|margin-?note|note-?body/);
  const genericTextEl = findByClass(/notetext|note-?text|(^|\s)text(\s|$)|content|body/);

  const blocks = desc
    .filter((el) => BLOCK_TAGS.has(localName(el)) && !SKIPPED_TAGS.has(localName(el)))
    .filter((el) => !el.children.some((c) => isTag(c) && BLOCK_TAGS.has(localName(c))))
    .map((el) => ({ el, text: compactText(el) }))
    .filter((b) => b.text.length > 0 && !isMetaLikeText(b.text) && b.el !== headingEl);

  let quote: string | undefined;
  let note: string | undefined;

  if (quoteEl || noteElSpecific) {
    if (quoteEl) quote = compactText(quoteEl);
    if (noteElSpecific) {
      note = compactText(noteElSpecific);
      if (!meta.kind) kind = 'highlight';
    }
  } else if (genericTextEl) {
    const body = compactText(genericTextEl);
    if (kind === 'note') note = body;
    else if (kind === 'highlight') quote = body;
  } else if (blocks.length === 1) {
    if (kind === 'note') note = blocks[0].text;
    else if (kind === 'highlight') quote = blocks[0].text;
  } else if (blocks.length > 1) {
    if (kind === 'note') {
      note = blocks.map((b) => b.text).join('\n\n');
    } else if (kind === 'highlight') {
      quote = blocks[0].text;
      note = blocks.slice(1).map((b) => b.text).join('\n\n');
    }
  } else {
    const lines = fullText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !isMetaLikeText(l) && l !== headingText);
    const body = cleanImportedText(lines.join('\n'));
    if (kind === 'note') note = body || undefined;
    else if (kind === 'highlight') quote = body || undefined;
  }

  if (kind === 'highlight' && !quote && note) {
    quote = note;
    note = undefined;
  }

  const highlight: ParsedHighlight = { kind };
  if (quote) highlight.quote = quote;
  if (note) highlight.note = note;
  applyMeta(highlight, meta);
  if (!highlight.chapter && fallbackChapter) highlight.chapter = fallbackChapter;
  const dateEl = desc.find((el) => /(date|added)/.test(idClassText(el)));
  if (!highlight.createdAt && dateEl) {
    highlight.createdAt = parseImportedDate(compactText(dateEl));
  }
  const chapterEl = desc.find((el) => /chapter/.test(idClassText(el)) && compactText(el).length > 0);
  if (!highlight.chapter && chapterEl) highlight.chapter = compactText(chapterEl);
  const color =
    highlight.color ??
    colorFromElement(container) ??
    (headingEl ? colorFromElement(headingEl) : undefined) ??
    metaColorFromText(fullText);
  if (color) highlight.color = color;
  const ext =
    container.attribs['data-highlight-id'] ??
    container.attribs['data-external-id'] ??
    container.attribs['data-id'];
  if (ext && ext.trim()) highlight.externalKey = ext.trim();
  void title;
  void author;
  return isValidHighlight(highlight) ? highlight : null;
}

function isContainerCandidate(el: Element): boolean {
  const tag = localName(el);
  if (tag === 'blockquote' || tag === 'span' || tag === 'p') return false;
  const tokens = classTokens(el);
  const dataType = `${el.attribs['data-type'] ?? ''} ${el.attribs['data-kind'] ?? ''}`.toLowerCase();
  const classHit = tokens.some((t) =>
    ['note', 'annotation', 'entry', 'clipping', 'highlight', 'bookmark', 'highlight-entry', 'note-entry'].includes(t)
  );
  const dataHit = /(highlight|note|bookmark)/.test(dataType);
  if (!classHit && !dataHit) return false;
  if (tokens.some((t) => /(heading|notetext|note-heading|note-text|meta|citation)/.test(t))) return false;
  const desc = descendantsOf(el);
  const headingCount = desc.filter((d) => {
    const t = compactText(d);
    return t.length <= 260 && META_KIND_RE.test(t);
  }).length;
  if (headingCount > 1) return false;
  const text = compactText(el);
  if (text.length < 2) return false;
  return headingCount >= 1 || desc.some((d) => /(text|quote|content)/.test(idClassText(d)));
}

function isLeafBlock(el: Element): boolean {
  if (SKIPPED_TAGS.has(localName(el))) return false;
  if (!BLOCK_TAGS.has(localName(el))) return false;
  return !el.children.some((c) => isTag(c) && BLOCK_TAGS.has(localName(c)));
}

export function parseKindleNotebookHtml(content: ImportContent): ParsedImport {
  const sourceKind: SourceKind = 'kindle-notebook-html';
  try {
    const text = toText(content);
    const doc = parseDocument(text, { decodeEntities: true });
    const all = collectElements(doc.children);

    // --- Book metadata -----------------------------------------------------
    let title = '';
    let author: string | undefined;
    const titleEl = all.find((el) => {
      const ic = idClassText(el);
      if (!/(book-?title|title|book-?name|notebook-?title)/.test(ic)) return false;
      if (/(chapter|note|meta)/.test(ic) && !/book/.test(ic)) return false;
      const t = compactText(el);
      return t.length > 0 && t.length <= 300 && !META_KIND_RE.test(t);
    }) ?? all.find((el) => localName(el) === 'h1' && compactText(el).length > 0);
    if (titleEl) title = compactText(titleEl);

    const authorEl = all.find((el) => {
      const ic = idClassText(el);
      if (!/(author|byline|creator)/.test(ic)) return false;
      return compactText(el).length > 0;
    });
    if (authorEl) author = stripByPrefix(compactText(authorEl));
    if (!author && titleEl) {
      const idx = all.indexOf(titleEl);
      const next = all.slice(idx + 1).find((el) => compactText(el).length > 0);
      if (next) {
        const t = compactText(next);
        if (/^by\s+/i.test(t) && t.length <= 160) author = stripByPrefix(t);
      }
    }
    if (!author) {
      const metaAuthor = all.find(
        (el) => localName(el) === 'meta' && /author/i.test(el.attribs.name ?? '')
      );
      if (metaAuthor?.attribs.content) author = stripByPrefix(metaAuthor.attribs.content.trim());
    }
    if (!title) {
      const titleTag = all.find((el) => localName(el) === 'title');
      // collectElements skips head subtrees, so <title> may be missed there;
      // fall back to a regex over the raw head only for a non-generic title.
      void titleTag;
      const m = /<title[^>]*>([^<]*)<\/title>/i.exec(text);
      const rawTitle = m ? cleanImportedText(m[1]) : '';
      if (rawTitle && !/^(notebook|my notebook|highlights?|kindle notebook)$/i.test(rawTitle)) {
        title = rawTitle;
      }
    }

    const identifiers: Record<string, string> = {};
    for (const el of all) {
      for (const [k, v] of Object.entries(el.attribs)) {
        const key = k.toLowerCase();
        if (!v || !v.trim()) continue;
        if (key.includes('asin') && /^[A-Za-z0-9]{10}$/.test(v.trim())) identifiers.asin = v.trim();
        if (key.includes('isbn')) identifiers.isbn = v.trim();
        const hrefAsin = /(?:asin[/:=]|dp\/)([A-Z0-9]{10})/i.exec(v);
        if (hrefAsin && key === 'href') identifiers.asin = hrefAsin[1];
      }
      if (localName(el) === 'meta') {
        const name = (el.attribs.name ?? '').toLowerCase();
        const contentVal = (el.attribs.content ?? '').trim();
        if (name.includes('asin') && contentVal) identifiers.asin = contentVal;
        if (name.includes('isbn') && contentVal) identifiers.isbn = contentVal;
      }
    }
    const sourceKey = identifiers.asin;

    let exportedAt: string | undefined;
    const exportMatch = /exported(?:\s+on)?\s+([^<\n|]+)/i.exec(text);
    if (exportMatch) {
      const parsedDate = parseImportedDate(exportMatch[1]);
      if (parsedDate && parsedDate.endsWith('Z')) exportedAt = parsedDate;
    }

    const entries: HtmlEntry[] = [];

    // --- Phase 1: note containers, walked in document order ----------------
    let currentTitle = title;
    let currentAuthor = author;
    let currentChapter: string | undefined;
    const walk = (nodes: ChildNode[]): void => {
      for (const node of nodes) {
        if (!isTag(node)) continue;
        const el = node;
        const tag = localName(el);
        if (SKIPPED_TAGS.has(tag)) continue;
        const ic = idClassText(el);
        const textCompact = compactText(el);

        const isBookTitleEl =
          el === titleEl ||
          tag === 'h1' ||
          (/(book-?title|book-?name)/.test(ic) && textCompact.length > 0 && textCompact.length <= 300);
        if (isBookTitleEl && textCompact && !META_KIND_RE.test(textCompact)) {
          if (entries.length > 0 && textCompact !== currentTitle) {
            currentTitle = textCompact;
            currentAuthor = undefined;
          } else if (!currentTitle) {
            currentTitle = textCompact;
          }
        }
        const isAuthorEl = /(author|byline|creator)/.test(ic) && textCompact.length > 0 && textCompact.length <= 200;
        if (isAuthorEl) currentAuthor = stripByPrefix(textCompact);

        const isChapterHeading =
          !isBookTitleEl &&
          !isAuthorEl &&
          textCompact.length > 0 &&
          textCompact.length <= 300 &&
          !META_KIND_RE.test(textCompact) &&
          (/^h[2-6]$/.test(tag) || /chapter/.test(ic));
        if (isChapterHeading) currentChapter = textCompact;

        if (isContainerCandidate(el)) {
          const highlight = parseContainerEntry(el, currentChapter, currentTitle, currentAuthor);
          if (highlight) {
            entries.push({ highlight, title: currentTitle, author: currentAuthor });
          }
          continue;
        }
        walk(el.children);
      }
    };
    walk(doc.children);

    // --- Phase 2: heading-anchored leaf blocks -----------------------------
    if (entries.length === 0) {
      const leafBlocks = all.filter(isLeafBlock);
      let curTitle = title;
      let curAuthor = author;
      let chapter: string | undefined;
      let i = 0;
      while (i < leafBlocks.length) {
        const el = leafBlocks[i];
        const t = compactText(el);
        if (!t) {
          i++;
          continue;
        }
        const tag = localName(el);
        const ic = idClassText(el);
        if ((tag === 'h1' || /(book-?title|book-?name)/.test(ic)) && !META_KIND_RE.test(t)) {
          curTitle = t;
          i++;
          continue;
        }
        if (/(author|byline)/.test(ic)) {
          curAuthor = stripByPrefix(t);
          i++;
          continue;
        }
        if (META_KIND_RE.test(t) && t.length <= 400) {
          const meta = parseMetaText(t);
          const kind = meta.kind ?? 'highlight';
          const bodyParts: string[] = [];
          let j = i + 1;
          while (j < leafBlocks.length) {
            const bt = compactText(leafBlocks[j]);
            const btag = localName(leafBlocks[j]);
            if (META_KIND_RE.test(bt) && bt.length <= 400) break;
            if ((/^h[1-6]$/.test(btag) || /chapter/.test(idClassText(leafBlocks[j]))) && bt && bt !== curTitle) break;
            if (bt && !isMetaLikeText(bt)) bodyParts.push(bt);
            j++;
          }
          const body = cleanImportedText(bodyParts.join('\n\n'));
          const highlight: ParsedHighlight = { kind };
          applyMeta(highlight, meta);
          if (highlight.chapter === undefined && chapter) highlight.chapter = chapter;
          if (kind === 'highlight' && body) highlight.quote = body;
          if (kind === 'note' && body) highlight.note = body;
          if (isValidHighlight(highlight)) {
            entries.push({ highlight, title: curTitle, author: curAuthor });
          }
          i = j;
          continue;
        }
        if (/^h[2-6]$/.test(tag) || /chapter/.test(ic)) {
          chapter = t;
        }
        i++;
      }
    }

    // --- Phase 3: bare quote blocks ----------------------------------------
    if (entries.length === 0) {
      const leafBlocks = all.filter(isLeafBlock);
      let chapter: string | undefined;
      for (const el of leafBlocks) {
        const t = compactText(el);
        if (!t) continue;
        const tag = localName(el);
        if (tag === 'h1' || el === titleEl) continue;
        if (/^h[2-6]$/.test(tag) || /chapter/.test(idClassText(el))) {
          chapter = t;
          continue;
        }
        if (el === authorEl) continue;
        if (isMetaLikeText(t)) continue;
        const highlight: ParsedHighlight = { kind: 'highlight', quote: t };
        if (chapter) highlight.chapter = chapter;
        entries.push({ highlight, title, author });
      }
    }

    const map = new Map<string, BookAccumulator>();
    const order: ParsedBook[] = [];
    for (const entry of entries) {
      addToBooks(map, order, entry.title, entry.author, sourceKey, identifiers, entry.highlight);
    }

    assignQuoteOrdinals(order);
    const out: ParsedImport = {
      sourceKind,
      books: order,
      capabilities: ADAPTER_CAPABILITIES[sourceKind],
    };
    if (exportedAt) out.exportedAt = exportedAt;
    return out;
  } catch {
    return emptyImport(sourceKind);
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function sniffSourceKind(text: string): SourceKind {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('<') || /<(html|body|div|p|h\d|blockquote)[\s>]/i.test(text.slice(0, 4000))) {
    return 'kindle-notebook-html';
  }
  if (/Your\s+(Highlight|Note|Bookmark)\b/.test(text) && text.includes('==========')) {
    return 'kindle-clippings';
  }
  const firstLine = text.split('\n').find((l) => l.trim() !== '') ?? '';
  if (firstLine.includes(',')) {
    const keys = firstLine.split(',').map(headerKey);
    if (keys.some((k) => CSV_ALIASES[k] === 'quote' || CSV_ALIASES[k] === 'title')) {
      return 'readwise-csv';
    }
  }
  if (/Your\s+(Highlight|Note|Bookmark)\b/.test(text)) return 'kindle-clippings';
  return 'unknown';
}

/**
 * Dispatch by filename extension, falling back to content sniffing.
 * Never throws; unrecognized content yields an `unknown` import with no books.
 */
export function parseImportFile(fileName: string, content: ImportContent): ParsedImport {
  try {
    const text = toText(content);
    const lower = (fileName ?? '').toLowerCase();
    let kind: SourceKind;
    if (/\.(html?|xhtml)$/.test(lower)) kind = 'kindle-notebook-html';
    else if (/\.csv$/.test(lower)) kind = 'readwise-csv';
    else if (/\.txt$/.test(lower)) kind = 'kindle-clippings';
    else kind = sniffSourceKind(text);

    // Extension-based dispatch still honours obvious content mismatches
    // for .txt files (a CSV saved as .txt) and vice versa.
    if (kind === 'kindle-clippings' && !/Your\s+(Highlight|Note|Bookmark)\b/.test(text)) {
      const sniffed = sniffSourceKind(text);
      if (sniffed === 'readwise-csv' || sniffed === 'kindle-notebook-html') kind = sniffed;
    }

    if (kind === 'kindle-notebook-html') return parseKindleNotebookHtml(text);
    if (kind === 'kindle-clippings') return parseKindleClippings(text);
    if (kind === 'readwise-csv') return parseReadwiseCsv(text);
    return emptyImport('unknown');
  } catch {
    return emptyImport('unknown');
  }
}

/** Alias names for callers that prefer source-specific entry points. */
export const parseMyClippings = parseKindleClippings;
export const parseKindleNotebookHTML = parseKindleNotebookHtml;