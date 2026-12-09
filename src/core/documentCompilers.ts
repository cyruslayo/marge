/// <reference types="vite/client" />
/**
 * Client-side importers for the formats Marge accepts besides EPUB.
 *
 * Each compiler produces the same `CanonicalDocument` shape as `epubCompiler.ts`, so the
 * reader, Spoiler Shield, edition matching and FTS all treat the result identically.
 * Heavy parsers (`mammoth`, `pdfjs-dist`) are loaded with dynamic `import()` so the main
 * bundle never grows just because a reader might open a Word document or a PDF.
 */
import { extractBlocks, flattenInlineText, parseXhtml } from './contentParser';
import { computeMinHashSignature, computeSha256, normalizeText } from './textNormalize';
import type {
  BlockKind,
  CanonicalBlock,
  CanonicalDocument,
  ChapterMeta,
  InlineNode,
  ListLevel,
  TocEntry,
} from './types';
import { CTS_SCHEMA_VERSION } from './types';
import type { PDFDocumentProxy } from 'pdfjs-dist';

export type TextDocumentFormat = 'md' | 'txt';

/** Paragraphs per chapter when a plain text file has no headings. */
const TXT_PARAGRAPHS_PER_CHAPTER = 40;
/** Pages per chapter when a PDF has no usable outline. */
const PDF_PAGES_PER_CHAPTER = 15;

interface RawBlock {
  text: string;
  kind: BlockKind;
  heading_level?: number;
  inlines?: InlineNode[];
  list?: ListLevel[];
  quote?: CanonicalBlock['quote'];
}

interface RawChapter {
  title: string;
  blocks: RawBlock[];
}

interface FinalizeInput {
  title: string;
  author?: string;
  language?: string;
  chapters: RawChapter[];
  /** Markdown and DOCX expose their headings as a nested table of contents. */
  tocFromHeadings?: boolean;
}

const SAFE_HREF = /^(?:https?:|mailto:|#|\/|\.{0,2}\/)/i;

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  return Boolean(trimmed) && SAFE_HREF.test(trimmed) && !/^(?:javascript|vbscript|data):/i.test(trimmed);
}

/** `notes-export.md` -> `notes export`; a title we can show until a real one is found. */
export function titleFromFilename(filename: string): string {
  const base = filename
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || 'Untitled';
}

function plainInlines(text: string): InlineNode[] {
  return text ? [{ type: 'text', text }] : [];
}

function makeBlock(text: string, kind: BlockKind, inlines: InlineNode[] = plainInlines(text)): RawBlock {
  return { text, kind, inlines };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function defaultChapterTitle(
  chapter: RawChapter,
  chapterNumber: number,
  documentTitle: string
): string {
  if (chapter.title.trim()) return chapter.title.trim();
  const heading = chapter.blocks.find((block) => block.kind === 'heading');
  if (heading?.text.trim()) return heading.text.trim();
  if (chapterNumber === 0) return documentTitle;
  return `Part ${chapterNumber + 1}`;
}

function tocFromChapters(chapters: ChapterMeta[]): TocEntry[] {
  return chapters.map((chapter) => ({
    label: chapter.title,
    href: '',
    chapter_index: chapter.chapter_index,
    block_index: chapter.start_block,
    depth: 0,
  }));
}

/** Turn parsed chapters into the canonical block/toc/hash document. */
async function finalizeDocument(input: FinalizeInput): Promise<CanonicalDocument> {
  const blocks: CanonicalBlock[] = [];
  const chapters: ChapterMeta[] = [];

  for (const chapter of input.chapters) {
    const startBlock = blocks.length;
    const chapterTitle = defaultChapterTitle(
      chapter,
      chapters.length,
      input.title
    );

    for (const raw of chapter.blocks) {
      const normalized = normalizeText(raw.text);
      if (normalized.length === 0) continue;

      let inlines = raw.inlines;
      if (inlines && flattenInlineText(inlines) !== raw.text) {
        inlines = undefined;
      }

      blocks.push({
        block_index: blocks.length,
        text: raw.text,
        normalized_text: normalized,
        chapter_index: chapters.length,
        kind: raw.kind,
        heading_level: raw.heading_level,
        chapter_title: chapterTitle,
        inlines,
        list: raw.list,
        quote: raw.quote,
      });
    }

    if (blocks.length > startBlock) {
      chapters.push({
        chapter_index: chapters.length,
        title: chapterTitle,
        start_block: startBlock,
      });
    }
  }

  if (blocks.length === 0) {
    throw new Error(`No readable text found in “${input.title}”.`);
  }

  let toc: TocEntry[];
  if (input.tocFromHeadings) {
    toc = blocks
      .filter((block) => block.kind === 'heading')
      .map((block) => ({
        label: block.text,
        href: '',
        chapter_index: block.chapter_index,
        block_index: block.block_index,
        depth: Math.max(0, (block.heading_level ?? 1) - 1),
      }));
  } else {
    toc = tocFromChapters(chapters);
  }
  if (toc.length === 0) toc = tocFromChapters(chapters);

  const joinedNormalized = blocks
    .map((block) => block.normalized_text)
    .filter((text) => text.length > 0)
    .join('\n');
  const cts_hash = await computeSha256(joinedNormalized);
  const shingle_signature = computeMinHashSignature(joinedNormalized);

  return {
    cts_hash,
    shingle_signature,
    title: input.title,
    language: input.language,
    author: input.author,
    total_blocks: blocks.length,
    blocks,
    chapters,
    toc,
    cts_version: CTS_SCHEMA_VERSION,
  };
}

/* --------------------------------------------------------------------------------------------
 * Text decoding
 * ------------------------------------------------------------------------------------------ */

function decodeTextBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const start =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return new TextDecoder('utf-8').decode(bytes.subarray(start)).replace(/^\uFEFF/, '');
}

/* --------------------------------------------------------------------------------------------
 * Markdown
 * ------------------------------------------------------------------------------------------ */

const INLINE_TOKEN =
  /(`[^`\n]+`|\*\*(?!\s)[^*\n]+?(?<!\s)\*\*|__(?!\s)[^_\n]+?(?<!\s)__|\*(?!\s)[^*\n]+?(?<!\s)\*|(?<![\w])_(?!\s)[^_\n]+?(?<!\s)_(?![\w])|\[[^\]\n]+\]\([^)\s]+\))/g;

function appendText(nodes: InlineNode[], text: string): void {
  if (!text) return;
  const previous = nodes[nodes.length - 1];
  if (previous?.type === 'text') {
    previous.text += text;
    return;
  }
  nodes.push({ type: 'text', text });
}

/** A deliberately small Markdown inline reader: code, bold, italic and links. */
function parseMarkdownInlines(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) appendText(nodes, text.slice(lastIndex, index));
    const token = match[0];

    if (token.startsWith('`')) {
      nodes.push({ type: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push({
        type: 'strong',
        children: parseMarkdownInlines(token.slice(2, -2)),
      });
    } else if (token.startsWith('*') || token.startsWith('_')) {
      nodes.push({
        type: 'em',
        children: parseMarkdownInlines(token.slice(1, -1)),
      });
    } else {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      if (link && isSafeHref(link[2])) {
        nodes.push({
          type: 'link',
          href: link[2],
          children: parseMarkdownInlines(link[1]),
        });
      } else if (link) {
        nodes.push(...parseMarkdownInlines(link[1]));
      }
    }

    lastIndex = index + token.length;
  }
  if (lastIndex < text.length) appendText(nodes, text.slice(lastIndex));
  return nodes;
}

function inlineBlock(text: string, kind: BlockKind, headingLevel?: number): RawBlock | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const inlines = parseMarkdownInlines(trimmed);
  const flattened = flattenInlineText(inlines).trim();
  if (!flattened) return null;
  return {
    text: flattened,
    kind,
    heading_level: headingLevel,
    inlines,
  };
}

interface ParsedMarkdown {
  title?: string;
  author?: string;
  blocks: RawBlock[];
}

function parseMarkdown(source: string): ParsedMarkdown {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: RawBlock[] = [];
  let title: string | undefined;
  let author: string | undefined;
  let index = 0;

  // Optional YAML front matter with just the two fields we can use.
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, at) => at > 0 && line.trim() === '---');
    if (end > 0) {
      for (let at = 1; at < end; at++) {
        const field = /^(title|author)\s*:\s*(.*)$/i.exec(lines[at].trim());
        if (!field) continue;
        const value = field[2].replace(/^["']|["']$/g, '').trim();
        if (field[1].toLowerCase() === 'title') title = value || undefined;
        else author = value || undefined;
      }
      index = end + 1;
    }
  }

  let paragraphLines: string[] = [];
  let listStack: Array<{
    level: number;
    listId: number;
    ordered: boolean;
    item: number;
    start?: number;
  }> = [];
  let lastListBlock: RawBlock | null = null;
  let listIdCounter = 0;
  let quoteIdCounter = 0;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const block = inlineBlock(paragraphLines.join(' '), 'paragraph');
    if (block) blocks.push(block);
    paragraphLines = [];
  };

  const resetList = () => {
    listStack = [];
    lastListBlock = null;
  };

  while (index < lines.length) {
    const line = lines[index];

    if (!line.trim()) {
      flushParagraph();
      resetList();
      index++;
      continue;
    }

    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      flushParagraph();
      resetList();
      const marker = fence[1][0];
      const minimum = fence[1].length;
      const codeLines: string[] = [];
      index++;
      while (index < lines.length) {
        const closing = new RegExp(`^ {0,3}${marker === '`' ? '`' : '~'}{${minimum},}\\s*$`);
        if (closing.test(lines[index])) {
          index++;
          break;
        }
        codeLines.push(lines[index]);
        index++;
      }
      const code = codeLines.join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
      if (code.trim()) {
        blocks.push({
          text: code,
          kind: 'pre',
          inlines: [{ type: 'code', text: code }],
        });
      }
      continue;
    }

    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flushParagraph();
      resetList();
      const block = inlineBlock(heading[2], 'heading', heading[1].length);
      if (block) blocks.push(block);
      index++;
      continue;
    }

    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph();
      resetList();
      blocks.push(makeBlock('* * *', 'scene_break', []));
      index++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      flushParagraph();
      resetList();
      const quoteId = ++quoteIdCounter;
      const quoteParagraphs: string[] = [];
      let quoteLines: string[] = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        const content = lines[index].replace(/^\s*>\s?/, '');
        if (!content.trim()) {
          if (quoteLines.length > 0) {
            quoteParagraphs.push(quoteLines.join(' '));
            quoteLines = [];
          }
        } else {
          quoteLines.push(content.trim());
        }
        index++;
      }
      if (quoteLines.length > 0) quoteParagraphs.push(quoteLines.join(' '));
      const attributionAt =
        quoteParagraphs.length > 1 && /^[—–]\s*\S/.test(quoteParagraphs[quoteParagraphs.length - 1])
          ? quoteParagraphs.length - 1
          : -1;
      quoteParagraphs.forEach((paragraph, at) => {
        const block = inlineBlock(paragraph, 'blockquote');
        if (!block) return;
        block.quote = {
          path: [quoteId],
          attribution: at === attributionAt ? true : undefined,
        };
        blocks.push(block);
      });
      continue;
    }

    const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (listItem) {
      flushParagraph();
      const indent = listItem[1].replace(/\t/g, '  ').length;
      const level = Math.min(5, Math.floor(indent / 2));
      const ordered = /^\d/.test(listItem[2]);
      const start = ordered ? Number.parseInt(listItem[2], 10) : undefined;

      while (listStack.length > level) listStack.pop();
      while (listStack.length < level) {
        listStack.push({
          level: listStack.length,
          listId: ++listIdCounter,
          ordered: false,
          item: 0,
        });
      }
      const existing = listStack[level];
      if (!existing || existing.ordered !== ordered) {
        listStack[level] = {
          level,
          listId: ++listIdCounter,
          ordered,
          item: 0,
          start: Number.isFinite(start) ? start : undefined,
        };
      }
      const current = listStack[level];

      const block = inlineBlock(listItem[3], 'list_item');
      if (block) {
        block.list = listStack.map((entry) => ({
          list_id: entry.listId,
          ordered: entry.ordered,
          item: entry.item,
          ...(entry.ordered && entry.start !== undefined ? { start: entry.start } : {}),
        }));
        blocks.push(block);
        lastListBlock = block;
      }
      current.item++;
      index++;
      continue;
    }

    // A wrapped line inside the list item that just started.
    if (lastListBlock && /^\s{2,}\S/.test(line)) {
      const continuation = line.trim();
      lastListBlock.text = `${lastListBlock.text} ${continuation}`;
      lastListBlock.inlines = parseMarkdownInlines(lastListBlock.text);
      lastListBlock.text = flattenInlineText(lastListBlock.inlines);
      index++;
      continue;
    }

    resetList();
    paragraphLines.push(line.trim());
    index++;
  }

  flushParagraph();
  return { title, author, blocks };
}

function groupByHeadings(blocks: RawBlock[]): RawChapter[] {
  const chapters: RawChapter[] = [];
  let current: RawChapter = { title: '', blocks: [] };

  for (const block of blocks) {
    const startsChapter =
      block.kind === 'heading' && (block.heading_level ?? 6) <= 2;
    if (startsChapter && current.blocks.length > 0) {
      chapters.push(current);
      current = { title: '', blocks: [] };
    }
    if (startsChapter && !current.title) current.title = block.text;
    current.blocks.push(block);
  }

  if (current.blocks.length > 0) chapters.push(current);
  return chapters;
}

function firstHeadingTitle(blocks: RawBlock[]): string | undefined {
  const h1 = blocks.find((block) => block.kind === 'heading' && block.heading_level === 1);
  return h1?.text.trim() || blocks.find((block) => block.kind === 'heading')?.text.trim();
}

/** Split plain text into paragraphs, keeping wrapped lines together. */
function txtParagraphs(source: string): string[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  if (!/\n[ \t]*\n/.test(normalized)) {
    return normalized
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return normalized
    .split(/\n[ \t]*\n+/)
    .map((chunk) =>
      chunk
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
    )
    .filter(Boolean);
}

/**
 * Compile a Markdown or plain-text file into a canonical document.
 * Markdown chapters start at `#`/`##` headings; plain text is grouped every 40 paragraphs.
 */
export async function compileTextDocument(
  bytes: Uint8Array,
  filename: string,
  format: TextDocumentFormat
): Promise<CanonicalDocument> {
  const source = decodeTextBytes(bytes);
  if (!source.trim()) {
    throw new Error(`“${filename}” is empty.`);
  }

  if (format === 'md') {
    const parsed = parseMarkdown(source);
    if (parsed.blocks.length === 0) {
      throw new Error(`No readable text found in “${filename}”.`);
    }
    const title =
      parsed.title?.trim() ||
      firstHeadingTitle(parsed.blocks) ||
      titleFromFilename(filename);
    return finalizeDocument({
      title,
      author: parsed.author,
      chapters: groupByHeadings(parsed.blocks),
      tocFromHeadings: true,
    });
  }

  const title = titleFromFilename(filename);
  const paragraphs = txtParagraphs(source);
  if (paragraphs.length === 0) {
    throw new Error(`No readable text found in “${filename}”.`);
  }

  const blocks = paragraphs.map((paragraph) => makeBlock(paragraph, 'paragraph'));
  const chapterCount = Math.ceil(paragraphs.length / TXT_PARAGRAPHS_PER_CHAPTER);
  const chapters: RawChapter[] = [];
  for (let at = 0; at < blocks.length; at += TXT_PARAGRAPHS_PER_CHAPTER) {
    chapters.push({
      title: chapterCount > 1 ? `Part ${chapters.length + 1}` : title,
      blocks: blocks.slice(at, at + TXT_PARAGRAPHS_PER_CHAPTER),
    });
  }

  return finalizeDocument({ title, chapters });
}

/* --------------------------------------------------------------------------------------------
 * DOCX
 * ------------------------------------------------------------------------------------------ */

type MammothInput =
  | { buffer: Buffer }
  | { arrayBuffer: ArrayBuffer };

function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.versions?.node === 'string' &&
    typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === 'undefined'
  );
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
}

async function loadMammoth() {
  const module = (await import('mammoth')) as unknown as {
    default?: typeof import('mammoth');
  } & typeof import('mammoth');
  return (module.default ?? module) as typeof import('mammoth');
}

/** Mammoth's Node build wants a Buffer; its browser build wants an ArrayBuffer. */
function mammothInput(bytes: Uint8Array): MammothInput {
  if (isNodeRuntime() && typeof Buffer !== 'undefined') {
    return { buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }
  return { arrayBuffer: exactArrayBuffer(bytes) };
}

/**
 * Compile a Word document into a canonical document. Images are intentionally skipped:
 * the current ingest pipeline only persists EPUB image assets.
 */
export async function compileDocxDocument(
  bytes: Uint8Array,
  filename: string
): Promise<CanonicalDocument> {
  if (bytes.byteLength === 0) {
    throw new Error(`“${filename}” is empty.`);
  }

  const mammoth = await loadMammoth();
  let html: string;
  try {
    const result = await mammoth.convertToHtml(mammothInput(bytes), {
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      // Word styles that should map to the structures the reader knows.
      styleMap: [
        "p[style-name='Quote'] => blockquote:fresh",
        "p[style-name='Intense Quote'] => blockquote:fresh",
        "p[style-name='Quoted'] => blockquote:fresh",
        "p[style-name='Code'] => pre:separator('\\n')",
        "p[style-name='Source Code'] => pre:separator('\\n')",
      ],
    });
    html = result.value;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read “${filename}” as a Word document. ${detail}`);
  }

  const dom = parseXhtml(html);
  const extraction = extractBlocks(dom, {
    chapterPath: filename,
    chapterBaseDir: '',
    referencedAnchors: new Set(),
    idCounter: { value: 0 },
    registerImage: () => null,
  });

  const blocks: RawBlock[] = extraction.blocks
    .filter((block) => normalizeText(block.text).length > 0)
    .map((block) => ({
      text: block.text,
      kind: block.kind,
      heading_level: block.heading_level,
      inlines: block.inlines,
      list: block.list,
      quote: block.quote,
    }));

  if (blocks.length === 0) {
    throw new Error(`No readable text found in “${filename}”.`);
  }

  const title = firstHeadingTitle(blocks) || titleFromFilename(filename);
  return finalizeDocument({
    title,
    chapters: groupByHeadings(blocks),
    tocFromHeadings: true,
  });
}

/* --------------------------------------------------------------------------------------------
 * PDF
 * ------------------------------------------------------------------------------------------ */

type PdfJsModule = typeof import('pdfjs-dist');

async function loadPdfJs(): Promise<PdfJsModule> {
  if (isNodeRuntime()) {
    // Kept out of the browser bundle: the path is only resolved by Node at runtime.
    const legacyBuild = 'pdfjs-dist/legacy/build/pdf.mjs';
    return (await import(/* @vite-ignore */ legacyBuild)) as unknown as PdfJsModule;
  }

  const pdfjs = await import('pdfjs-dist');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  }
  return pdfjs;
}

interface PdfLine {
  text: string;
  fontSize: number;
  y: number;
}

interface PdfPageText {
  pageIndex: number;
  lines: PdfLine[];
}

interface TextSpanLike {
  str: string;
  width: number;
  height: number;
  transform: number[];
}

function isTextSpan(item: unknown): item is TextSpanLike {
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof (item as TextSpanLike).str === 'string' &&
    Array.isArray((item as TextSpanLike).transform)
  );
}

async function extractPdfPages(pdfDoc: PDFDocumentProxy): Promise<PdfPageText[]> {
  const pages: PdfPageText[] = [];

  for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber++) {
    const page = await pdfDoc.getPage(pageNumber);
    const content = await page.getTextContent();
    const spans = (
      content.items.filter(isTextSpan) as TextSpanLike[]
    )
      .map((item) => {
        const size =
          item.height ||
          Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0) ||
          10;
        return {
          item,
          x: item.transform[4] ?? 0,
          y: item.transform[5] ?? 0,
          size,
        };
      })
      .filter((span) => span.item.str.length > 0)
      .sort((a, b) => {
        // Reading order: top of page first (PDF y grows upward), then left to right.
        const vertical = b.y - a.y;
        return Math.abs(vertical) > 1.5 ? vertical : a.x - b.x;
      });

    const rows: Array<{ y: number; spans: typeof spans }> = [];
    for (const span of spans) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(row.y - span.y) <= Math.max(1.5, span.size * 0.3)) {
        row.spans.push(span);
      } else {
        rows.push({ y: span.y, spans: [span] });
      }
    }

    const lines: PdfLine[] = [];
    for (const row of rows) {
      row.spans.sort((a, b) => a.x - b.x);
      let text = '';
      let previous: (typeof row.spans)[number] | undefined;
      let weightedSize = 0;
      let sizeChars = 0;

      for (const span of row.spans) {
        const str = span.item.str;
        if (!str) continue;
        if (text && previous && !text.endsWith(' ') && !str.startsWith(' ')) {
          const gap = span.x - (previous.x + previous.item.width);
          if (gap > Math.max(1, span.size * 0.2)) text += ' ';
        }
        text += str;
        const chars = str.length;
        weightedSize += span.size * chars;
        sizeChars += chars;
        previous = span;
      }

      const cleaned = text.replace(/[ \t]+/g, ' ').trim();
      if (cleaned) {
        lines.push({
          text: cleaned,
          fontSize: sizeChars > 0 ? weightedSize / sizeChars : 10,
          y: row.y,
        });
      }
    }

    pages.push({ pageIndex: pageNumber - 1, lines });
  }

  return pages;
}

interface PdfParagraph {
  pageIndex: number;
  text: string;
  headingLevel?: number;
}

function pageParagraphs(page: PdfPageText): PdfParagraph[] {
  const sizes = page.lines.map((line) => line.fontSize).filter((size) => size > 0);
  const bodySize = median(sizes) || 10;
  const paragraphs: PdfParagraph[] = [];
  let gathered: string[] = [];
  let gatheredHeading: number | undefined;
  let previousLine: PdfLine | null = null;

  const flush = () => {
    if (gathered.length === 0) return;
    let text = '';
    for (const line of gathered) {
      if (!text) {
        text = line;
      } else if (/-$/.test(text) && /^[a-z]/.test(line)) {
        text = `${text.slice(0, -1)}${line}`;
      } else {
        text = `${text} ${line}`;
      }
    }
    paragraphs.push({ pageIndex: page.pageIndex, text, headingLevel: gatheredHeading });
    gathered = [];
    gatheredHeading = undefined;
  };

  for (const line of page.lines) {
    const headingLevel =
      line.fontSize >= bodySize * 1.2 && line.text.length <= 120 ? 1 : undefined;
    const verticalGap = previousLine ? Math.abs(previousLine.y - line.y) : 0;
    const newParagraph =
      gathered.length === 0 ||
      headingLevel !== undefined ||
      gatheredHeading !== undefined ||
      verticalGap > bodySize * 1.7;

    if (newParagraph) {
      flush();
      gatheredHeading = headingLevel;
    }
    gathered.push(line.text);
    previousLine = line;
  }
  flush();
  return paragraphs;
}

interface PdfChapterStart {
  pageIndex: number;
  title: string;
}

async function resolveDestPage(
  pdfDoc: PDFDocumentProxy,
  destination: unknown
): Promise<number | null> {
  try {
    const resolved =
      typeof destination === 'string'
        ? await pdfDoc.getDestination(destination)
        : destination;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const reference = resolved[0];
    if (typeof reference === 'number') return reference;
    if (!reference || typeof reference !== 'object') return null;
    const pageIndex = await pdfDoc.getPageIndex(
      reference as Parameters<PDFDocumentProxy['getPageIndex']>[0]
    );
    return Number.isInteger(pageIndex) ? pageIndex : null;
  } catch {
    return null;
  }
}

async function readOutlineChapters(pdfDoc: PDFDocumentProxy): Promise<PdfChapterStart[]> {
  const outline = (await pdfDoc.getOutline()) as Array<{
    title?: string;
    dest?: unknown;
    items?: unknown[];
  }> | null;
  if (!outline || outline.length === 0) return [];

  const chapters: PdfChapterStart[] = [];
  const walk = async (items: typeof outline): Promise<void> => {
    for (const item of items) {
      const pageIndex = await resolveDestPage(pdfDoc, item.dest);
      const title = item.title?.trim();
      if (pageIndex !== null && title) chapters.push({ pageIndex, title });
      if (Array.isArray(item.items) && item.items.length > 0) {
        await walk(item.items as typeof outline);
      }
    }
  };
  await walk(outline);

  chapters.sort((a, b) => a.pageIndex - b.pageIndex);
  // One chapter per page: a deeper bookmark on the same page must not split it twice.
  return chapters.filter(
    (chapter, at) => at === 0 || chapter.pageIndex !== chapters[at - 1].pageIndex
  );
}

/**
 * Compile a PDF into a canonical document. Text is reconstructed page by page;
 * chapters come from the PDF outline when available, otherwise every 15 pages.
 */
export async function compilePdfDocument(
  bytes: Uint8Array,
  filename: string
): Promise<CanonicalDocument> {
  if (bytes.byteLength === 0) {
    throw new Error(`“${filename}” is empty.`);
  }

  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
  });

  let pdfDoc: PDFDocumentProxy;
  try {
    pdfDoc = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy().catch(() => undefined);
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read “${filename}” as a PDF. ${detail}`);
  }

  try {
    const pages = await extractPdfPages(pdfDoc);
    const extractedParagraphs = pages.flatMap(pageParagraphs);
    const hasText = extractedParagraphs.some(
      (paragraph) => normalizeText(paragraph.text).length > 0
    );
    if (!hasText) {
      throw new Error('This PDF appears to be scanned images with no selectable text.');
    }

    let title = titleFromFilename(filename);
    let author: string | undefined;
    try {
      const metadata = (await pdfDoc.getMetadata()) as {
        info?: { Title?: unknown; Author?: unknown };
      };
      const metaTitle =
        typeof metadata.info?.Title === 'string' ? metadata.info.Title.trim() : '';
      if (metaTitle) title = metaTitle;
      const metaAuthor =
        typeof metadata.info?.Author === 'string' ? metadata.info.Author.trim() : '';
      if (metaAuthor) author = metaAuthor;
    } catch {
      // Metadata is optional.
    }

    const outline = await readOutlineChapters(pdfDoc);
    const chapters: RawChapter[] = [];
    const chapterKeyForPage = (pageIndex: number): { key: string; title: string } => {
      if (outline.length > 0) {
        let selected = outline[0];
        let selectedAt = 0;
        for (let at = 0; at < outline.length; at++) {
          if (outline[at].pageIndex <= pageIndex) {
            selected = outline[at];
            selectedAt = at;
          }
        }
        return { key: `outline:${selectedAt}`, title: selected.title };
      }
      const bucket = Math.floor(pageIndex / PDF_PAGES_PER_CHAPTER);
      const start = bucket * PDF_PAGES_PER_CHAPTER + 1;
      const end = Math.min(
        pdfDoc.numPages,
        (bucket + 1) * PDF_PAGES_PER_CHAPTER
      );
      const label = start === end ? `Page ${start}` : `Pages ${start}–${end}`;
      return { key: `pages:${bucket}`, title: label };
    };

    let currentKey: string | null = null;
    let currentChapter: RawChapter | null = null;
    for (const paragraph of extractedParagraphs) {
      const { key, title: chapterTitle } = chapterKeyForPage(paragraph.pageIndex);
      if (key !== currentKey || !currentChapter) {
        currentKey = key;
        currentChapter = { title: chapterTitle, blocks: [] };
        chapters.push(currentChapter);
      }
      const block =
        paragraph.headingLevel !== undefined
          ? inlineBlock(paragraph.text, 'heading', paragraph.headingLevel)
          : inlineBlock(paragraph.text, 'paragraph');
      if (block) currentChapter.blocks.push(block);
    }

    return await finalizeDocument({
      title,
      author,
      chapters: chapters.filter((chapter) => chapter.blocks.length > 0),
    });
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}
