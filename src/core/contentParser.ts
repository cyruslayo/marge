/**
 * XHTML content documents -> canonical blocks, by walking a real DOM tree.
 *
 * Invariant the reader depends on: for every block, `flattenInlineText(inlines) === text`
 * (tables join cells with a tab and rows with a newline).
 */
import { type ChildNode, type Document, type Element, isTag, isText } from 'domhandler';
import { parseDocument } from 'htmlparser2';
import { normalizeText } from './textNormalize';
import type {
  BlockKind,
  CanonicalBlock,
  InlineNode,
  ListLevel,
  NoteEntry,
  TableCell,
  TableData,
} from './types';

export interface InternalLinkMeta {
  node: Extract<InlineNode, { type: 'link' }>;
  targetFile: string;
  targetAnchor?: string;
}

export interface ExtractedBlock {
  text: string;
  kind: BlockKind;
  heading_level?: number;
  inlines?: InlineNode[];
  anchor_ids?: string[];
  pendingLinks?: InternalLinkMeta[];
  lang?: string;
  list?: ListLevel[];
  quote?: CanonicalBlock['quote'];
  table?: TableData;
  image?: { asset_id: string; alt: string; caption?: string };
}

export interface ExtractOptions {
  chapterPath: string;
  chapterBaseDir: string;
  documentLanguage?: string;
  /** `file#id` targets that something in the book links to. */
  referencedAnchors: Set<string>;
  /** Shared across chapters so list and quote ids are unique per book. */
  idCounter: { value: number };
  registerImage: (src: string) => string | null;
}

export interface ExtractResult {
  blocks: ExtractedBlock[];
  notes: Array<{ ids: string[]; entry: NoteEntry }>;
  /** Links found inside extracted notes, which never appear in `blocks`. */
  noteLinks: InternalLinkMeta[];
}

const SCENE_BREAK_TEXT_PATTERN = /^[*•—–\-\s]{3,}$/;
/** Collapsible XML whitespace. U+00A0 is deliberately absent. */
const COLLAPSIBLE = /[ \t\r\n\f\v]+/g;

const SKIPPED_TAGS = new Set(['head', 'script', 'style', 'template']);
const BLOCK_TAGS = new Set([
  'html', 'body', 'main', 'nav', 'header', 'footer', 'section', 'article', 'aside', 'div',
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote',
  'pre', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'caption', 'hr', 'address', 'center', 'details', 'summary',
]);

export function parseXhtml(source: string): Document {
  // XHTML allows <br></br>, but HTML parsing reads the closing tag as a second break.
  return parseDocument(source.replace(/<\/br\s*>/gi, ''), {
    decodeEntities: true,
    recognizeSelfClosing: true,
    recognizeCDATA: true,
  });
}

export function resolveRelativePath(baseDir: string, href: string): string {
  const cleanHref = href.split('#')[0].split('?')[0];
  let decodedHref = cleanHref;
  try {
    decodedHref = decodeURIComponent(cleanHref);
  } catch {
    // Keep original if malformed URI sequence
  }
  const combined = baseDir ? `${baseDir}/${decodedHref}` : decodedHref;
  const stack: string[] = [];
  for (const part of combined.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

export function flattenInlineText(nodes: InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'code') out += node.text;
    else if (node.type === 'br') out += '\n';
    else out += flattenInlineText(node.children);
  }
  return out;
}

export function flattenTableText(table: TableData): string {
  return [...table.headers, ...table.rows]
    .map((row) => row.map((cell) => flattenInlineText(cell.inlines)).join('\t'))
    .join('\n');
}

function localName(el: Element): string {
  const name = el.name.toLowerCase();
  return name.slice(name.indexOf(':') + 1);
}

function tokens(value: string | undefined): string[] {
  return value ? value.toLowerCase().split(/\s+/).filter(Boolean) : [];
}

function langOf(el: Element): string | undefined {
  return el.attribs['xml:lang'] || el.attribs.lang || undefined;
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return Boolean(trimmed) && !/^(javascript|vbscript|data):/.test(trimmed);
}

function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href.trim());
}

function internalTarget(href: string, chapterPath: string, chapterBaseDir: string) {
  const hashIdx = href.indexOf('#');
  const filePart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  return {
    targetFile: filePart ? resolveRelativePath(chapterBaseDir, filePart) : chapterPath,
    targetAnchor: (hashIdx >= 0 ? href.slice(hashIdx + 1) : '') || undefined,
  };
}

const NOTE_TAGS = new Set(['aside', 'div', 'li', 'dl', 'section', 'p']);

function noteKind(el: Element): NoteEntry['kind'] | null {
  const tag = localName(el);
  if (!NOTE_TAGS.has(tag)) return null;
  const types = tokens(el.attribs['epub:type']);
  const roles = tokens(el.attribs.role);
  if (types.includes('footnote') || roles.includes('doc-footnote')) return 'footnote';
  if (types.includes('endnote') || types.includes('rearnote') || roles.includes('doc-endnote')) {
    return 'endnote';
  }
  // Converters such as Calibre mark notes only by class, sometimes with a numeric suffix:
  // <dl class="footnote" id="note_3">, <dl class="footnote1">. Not the plural container.
  const classes = tokens(el.attribs.class);
  if (classes.some((c) => /^footnote\d*$/i.test(c))) return 'footnote';
  if (classes.some((c) => /^endnote\d*$/i.test(c))) return 'endnote';
  return null;
}

function isNoteref(el: Element): boolean {
  return (
    tokens(el.attribs['epub:type']).includes('noteref') ||
    tokens(el.attribs.role).includes('doc-noteref') ||
    tokens(el.attribs.class).includes('noteref')
  );
}

function isBacklink(el: Element): boolean {
  return (
    tokens(el.attribs['epub:type']).includes('backlink') ||
    tokens(el.attribs.role).includes('doc-backlink') ||
    /^[\s↩↑↵⏎^︎️]+$/.test(textContent(el)) ||
    // "←3", "[←3]", "↩ 12": an arrow plus the note number.
    /^[\s[(]*[←↩↑][\s\d]*[\])]*\s*$/.test(textContent(el))
  );
}

function textContent(node: ChildNode): string {
  if (isText(node)) return node.data;
  if (!isTag(node)) {
    return 'children' in node ? node.children.map(textContent).join('') : '';
  }
  const tag = localName(node);
  if (tag === 'br') return '\n';
  if (SKIPPED_TAGS.has(tag)) return '';
  return node.children.map(textContent).join('');
}

function walkElements(nodes: ChildNode[], visit: (el: Element) => void): void {
  for (const node of nodes) {
    if (isTag(node)) visit(node);
    if ('children' in node) walkElements(node.children, visit);
  }
}

/** Every internal `file#id` that something in the book links to. */
export function collectReferencedAnchors(
  docs: Array<{ path: string; baseDir: string; dom: Document }>
): Set<string> {
  const referenced = new Set<string>();
  for (const doc of docs) {
    walkElements(doc.dom.children, (el) => {
      const href = el.attribs.href?.trim();
      if (localName(el) !== 'a' || !href || isExternalHref(href) || !isSafeHref(href)) return;
      const { targetFile, targetAnchor } = internalTarget(href, doc.path, doc.baseDir);
      if (targetAnchor) referenced.add(`${targetFile}#${targetAnchor}`);
    });
  }
  return referenced;
}

/** Append, merging adjacent text runs and the double space that can form at the seam. */
function appendInline(list: InlineNode[], node: InlineNode): void {
  const prev = list[list.length - 1];
  if (node.type === 'text' && prev?.type === 'text') {
    prev.text +=
      prev.text.endsWith(' ') && node.text.startsWith(' ') ? node.text.slice(1) : node.text;
    return;
  }
  list.push(node.type === 'text' ? { ...node } : node);
}

function trimEdgeWhitespace(nodes: InlineNode[]): InlineNode[] {
  const out = [...nodes];
  const trimEdge = (atStart: boolean) => {
    while (out.length > 0) {
      const index = atStart ? 0 : out.length - 1;
      const node = out[index];
      if (node.type === 'text') {
        const text = node.text.replace(
          atStart ? /^[ \t\r\n\f\v]+/ : /[ \t\r\n\f\v]+$/,
          ''
        );
        if (text) {
          out[index] = { type: 'text', text };
          return;
        }
      } else if (node.type !== 'br') {
        return;
      }
      out.splice(index, 1);
    }
  };
  trimEdge(true);
  trimEdge(false);
  return out;
}

function hasSmallCapsHint(el: Element): boolean {
  return (
    tokens(el.attribs.class).some((c) => /^(small-?caps?|smcp|sc)$/.test(c)) ||
    /font-variant(-caps)?\s*:\s*(all-)?small-caps/i.test(el.attribs.style ?? '')
  );
}

interface Context {
  kind: BlockKind;
  headingLevel?: number;
  preserveBreaks: boolean;
  lang?: string;
  list?: ListLevel[];
  quote?: CanonicalBlock['quote'];
}

/** An image met while collecting inline content; it splits the surrounding text run. */
interface ImagePiece {
  image: Element;
}
type Piece = InlineNode | ImagePiece;

export function extractBlocks(dom: Document, options: ExtractOptions): ExtractResult {
  const { chapterPath, chapterBaseDir, documentLanguage, referencedAnchors } = options;
  const notes: ExtractResult['notes'] = [];
  const noteLinks: InternalLinkMeta[] = [];

  let blocks: ExtractedBlock[] = [];
  let pendingIds: string[] = [];
  let pendingLinks: InternalLinkMeta[] = [];
  let insideNote = false;

  const nextId = () => ++options.idCounter.value;

  function takeId(el: Element): void {
    const id = el.attribs.id || (localName(el) === 'a' ? el.attribs.name : undefined);
    if (id) pendingIds.push(id);
  }

  function push(block: ExtractedBlock, ctx: Context): void {
    if (pendingIds.length > 0) {
      block.anchor_ids = Array.from(new Set(pendingIds));
      pendingIds = [];
    }
    if (ctx.lang && ctx.lang !== documentLanguage) block.lang = ctx.lang;
    block.list = ctx.list;
    block.quote = ctx.quote;
    blocks.push(block);
  }

  function pushImage(img: Element, ctx: Context, caption?: string, src?: string): void {
    takeId(img);
    const source = src ?? img.attribs.src;
    if (!source) return;
    const assetId = options.registerImage(source);
    if (!assetId) return;
    const alt = img.attribs.alt ?? '';
    push(
      {
        text: alt || caption || '',
        kind: 'image',
        image: { asset_id: assetId, alt, caption: caption || undefined },
      },
      ctx
    );
  }

  function pushImageOrSvg(el: Element, ctx: Context): void {
    if (localName(el) !== 'svg') {
      pushImage(el, ctx);
      return;
    }
    takeId(el);
    walkElements(el.children, (child) => {
      if (localName(child) !== 'image') return;
      pushImage(child, ctx, undefined, child.attribs['xlink:href'] ?? child.attribs.href);
    });
  }

  /** Convert one inline-level node into inline nodes, with image markers where images sit. */
  function inlinePieces(node: ChildNode, ctx: Context, lang: string | undefined): Piece[] {
    if (isText(node)) {
      const text = node.data.replace(COLLAPSIBLE, ' ');
      return text ? [{ type: 'text', text }] : [];
    }
    if (!isTag(node)) {
      // CDATA sections
      return 'children' in node
        ? node.children.flatMap((c) => inlinePieces(c, ctx, lang))
        : [];
    }

    const tag = localName(node);
    if (SKIPPED_TAGS.has(tag)) return [];
    if (tag === 'img' || tag === 'svg') return [{ image: node }];
    takeId(node);
    if (tag === 'br') {
      return [ctx.preserveBreaks ? { type: 'br' } : { type: 'text', text: ' ' }];
    }
    if (insideNote && tag === 'a' && isBacklink(node)) return [];

    const ownLang = langOf(node);
    const pieces: Piece[] = [];
    for (const child of node.children) {
      // Block elements inside an inline context (cells, links) are separated by a break.
      if (isTag(child) && BLOCK_TAGS.has(localName(child)) && pieces.length > 0) {
        pieces.push(ctx.preserveBreaks ? { type: 'br' } : { type: 'text', text: ' ' });
      }
      pieces.push(...inlinePieces(child, ctx, ownLang ?? lang));
    }

    // Wrap each run of text between images, so images keep their position in the source.
    const out: Piece[] = [];
    let run: InlineNode[] = [];
    const flush = () => {
      if (run.length === 0) return;
      let wrapped = wrapInline(node, tag, run);
      if (ownLang && ownLang !== lang) {
        wrapped = [{ type: 'span', lang: ownLang, children: wrapped }];
      }
      out.push(...wrapped);
      run = [];
    };
    for (const piece of pieces) {
      if ('image' in piece) {
        flush();
        out.push(piece);
      } else {
        appendInline(run, piece);
      }
    }
    flush();
    return out;
  }

  function wrapInline(el: Element, tag: string, children: InlineNode[]): InlineNode[] {
    switch (tag) {
      case 'em':
      case 'i':
      case 'cite':
        return [{ type: 'em', children }];
      case 'strong':
      case 'b':
        return [{ type: 'strong', children }];
      case 'sup':
      case 'sub':
      case 'u':
        return [{ type: tag, children }];
      case 'ins':
        return [{ type: 'u', children }];
      case 's':
      case 'strike':
      case 'del':
        return [{ type: 's', children }];
      case 'small':
        return [{ type: 'small_caps', children }];
      case 'code':
      case 'kbd':
      case 'samp':
      case 'tt': {
        const text = flattenInlineText(children);
        return text ? [{ type: 'code', text }] : [];
      }
      case 'a': {
        const href = el.attribs.href?.trim();
        if (!href || !isSafeHref(href)) return children;
        const link: Extract<InlineNode, { type: 'link' }> = { type: 'link', href, children };
        if (isNoteref(el)) link.noteref = true;
        if (!isExternalHref(href)) {
          pendingLinks.push({ node: link, ...internalTarget(href, chapterPath, chapterBaseDir) });
        }
        return [link];
      }
      default:
        return hasSmallCapsHint(el) ? [{ type: 'small_caps', children }] : children;
    }
  }

  /** Turn the collected inline pieces into blocks, in source order. */
  function flushRun(pieces: Piece[], ctx: Context): void {
    let run: InlineNode[] = [];
    const emit = () => {
      const inlines = trimEdgeWhitespace(run);
      run = [];
      const text = flattenInlineText(inlines);
      // Blank runs keep their pending ids for the next real block.
      if (normalizeText(text).length === 0) return;
      const kind =
        ctx.kind === 'paragraph' && SCENE_BREAK_TEXT_PATTERN.test(text)
          ? 'scene_break'
          : ctx.kind;
      push({ text, kind, heading_level: ctx.headingLevel, inlines, pendingLinks }, ctx);
      pendingLinks = [];
    };
    for (const piece of pieces) {
      if (!('image' in piece)) {
        appendInline(run, piece);
        continue;
      }
      emit();
      pushImageOrSvg(piece.image, ctx);
    }
    emit();
  }

  /** Walk mixed content: inline runs become blocks, block children recurse. */
  function walkChildren(children: ChildNode[], ctx: Context, isQuoteRoot = false): void {
    let run: Piece[] = [];
    const flush = () => {
      if (run.length > 0) flushRun(run, ctx);
      run = [];
    };

    for (const [position, child] of children.entries()) {
      if (isTag(child)) {
        const tag = localName(child);
        if (SKIPPED_TAGS.has(tag)) continue;
        const runIsBlank = run.every(
          (p) => !('image' in p) && normalizeText(flattenInlineText([p])).length === 0
        );
        // A <cite> is an attribution only when it closes the quote on its own.
        const closingCite =
          tag === 'cite' &&
          isQuoteRoot &&
          runIsBlank &&
          children.slice(position + 1).every((s) => isText(s) && !s.data.trim());
        if (ctx.quote && (tag === 'footer' || closingCite)) {
          flush();
          takeId(child);
          walkChildren(child.children, {
            ...ctx,
            lang: langOf(child) ?? ctx.lang,
            quote: { path: ctx.quote.path, attribution: true },
          });
          continue;
        }
        let wrapsBlocks = false;
        if (tag !== 'svg' && !BLOCK_TAGS.has(tag)) {
          walkElements(child.children, (el) => {
            if (BLOCK_TAGS.has(localName(el))) wrapsBlocks = true;
          });
        }
        if (BLOCK_TAGS.has(tag) || wrapsBlocks) {
          flush();
          walkBlock(child, ctx);
          continue;
        }
      }
      run.push(...inlinePieces(child, ctx, ctx.lang));
    }
    flush();
  }

  /** Lift a referenced note out of the body. Returns false when `el` is not such a note. */
  function takeNote(el: Element, ctx: Context): boolean {
    const kind = insideNote ? null : noteKind(el);
    if (!kind) return false;
    const ids: string[] = [];
    walkElements([el], (e) => {
      if (e.attribs.id) ids.push(e.attribs.id);
    });
    // Only move content the reader can still reach: something must link to it.
    if (!ids.some((id) => referencedAnchors.has(`${chapterPath}#${id}`))) return false;

    const saved = { blocks, pendingIds, pendingLinks };
    blocks = [];
    pendingIds = [];
    pendingLinks = [];
    insideNote = true;
    walkChildren(el.children, {
      kind: 'paragraph',
      preserveBreaks: true,
      lang: langOf(el) ?? ctx.lang,
    });
    const paragraphs = blocks
      // Brackets left around a removed backlink ("[←3]" → "[]") are not a paragraph.
      .filter((b) => b.kind !== 'image' && /[\p{L}\p{N}]/u.test(b.text))
      .map((b) => b.inlines ?? [{ type: 'text' as const, text: b.text }]);
    for (const block of blocks) noteLinks.push(...(block.pendingLinks ?? []));
    insideNote = false;
    ({ blocks, pendingIds, pendingLinks } = saved);
    notes.push({ ids, entry: { id: ids[0], kind, paragraphs } });
    return true;
  }

  function walkBlock(el: Element, parent: Context): void {
    if (takeNote(el, parent)) return;
    const tag = localName(el);
    const ctx: Context = { ...parent, lang: langOf(el) ?? parent.lang };
    takeId(el);

    if (tag === 'hr') {
      push({ text: '* * *', kind: 'scene_break' }, ctx);
    } else if (/^h[1-6]$/.test(tag)) {
      walkChildren(el.children, {
        ...ctx,
        kind: 'heading',
        headingLevel: Number(tag[1]),
        preserveBreaks: false,
      });
    } else if (tag === 'pre') {
      walkElements(el.children, takeId);
      const text = textContent(el)
        .replace(/\r\n?/g, '\n')
        .replace(/^(?:[ \t]*\n)+/, '')
        .replace(/\s+$/, '');
      if (text) push({ text, kind: 'pre' }, ctx);
    } else if (tag === 'blockquote') {
      const quote = { path: [...(ctx.quote?.path ?? []), nextId()] };
      walkChildren(el.children, { ...ctx, kind: 'blockquote', quote }, true);
    } else if (tag === 'ul' || tag === 'ol') {
      walkList(el, ctx);
    } else if (tag === 'li') {
      walkListItem(el, ctx, { list_id: nextId(), ordered: false, item: 0 });
    } else if (tag === 'figure') {
      walkFigure(el, ctx);
    } else if (tag === 'table') {
      walkTable(el, ctx);
    } else {
      walkChildren(el.children, ctx);
    }
  }

  function walkList(el: Element, ctx: Context): void {
    const ordered = localName(el) === 'ol';
    const start = Number.parseInt(el.attribs.start ?? '', 10);
    const listId = nextId();
    let item = 0;
    for (const child of el.children) {
      if (!isTag(child)) continue;
      if (localName(child) !== 'li') {
        walkBlock(child, ctx);
        continue;
      }
      walkListItem(child, ctx, {
        list_id: listId,
        ordered,
        item: item++,
        start: ordered && Number.isFinite(start) ? start : undefined,
      });
    }
  }

  function walkListItem(el: Element, parent: Context, level: ListLevel): void {
    if (takeNote(el, parent)) return;
    takeId(el);
    walkChildren(el.children, {
      ...parent,
      kind: 'list_item',
      lang: langOf(el) ?? parent.lang,
      list: [...(parent.list ?? []), level],
    });
  }

  function walkFigure(el: Element, ctx: Context): void {
    const images: Element[] = [];
    let caption: string | undefined;
    walkElements(el.children, (child) => {
      if (localName(child) === 'img' && child.attribs.src) images.push(child);
      if (localName(child) === 'figcaption') {
        caption ??= textContent(child).replace(COLLAPSIBLE, ' ').trim();
      }
    });
    if (images.length === 0) {
      walkChildren(el.children, ctx);
      return;
    }
    images.forEach((img, i) => pushImage(img, ctx, i === images.length - 1 ? caption : undefined));
    // Anything else in the figure (credits, transcriptions) stays as body content.
    const rest = el.children.filter((child) => {
      if (!isTag(child)) return true;
      let consumed = false;
      walkElements([child], (c) => {
        if (['img', 'figcaption'].includes(localName(c))) consumed = true;
      });
      return !consumed;
    });
    walkChildren(rest, ctx);
  }

  function walkTable(el: Element, ctx: Context): void {
    const isCell = (node: ChildNode): node is Element =>
      isTag(node) && ['td', 'th'].includes(localName(node));
    const rowElements: Array<{ tr: Element; inHead: boolean }> = [];
    let captionEl: Element | undefined;
    for (const section of el.children) {
      if (!isTag(section)) continue;
      const tag = localName(section);
      if (tag === 'caption') captionEl = section;
      else if (tag === 'tr') rowElements.push({ tr: section, inHead: false });
      else if (['thead', 'tbody', 'tfoot'].includes(tag)) {
        for (const tr of section.children) {
          if (isTag(tr) && localName(tr) === 'tr') {
            rowElements.push({ tr, inHead: tag === 'thead' });
          }
        }
      }
    }

    // A single-column table is page layout, not tabular data.
    if (rowElements.every(({ tr }) => tr.children.filter(isCell).length <= 1)) {
      walkChildren(el.children, ctx);
      return;
    }

    if (captionEl) walkBlock(captionEl, ctx);
    const table: TableData = { headers: [], rows: [] };
    const images: Element[] = [];
    const cellCtx: Context = { ...ctx, preserveBreaks: true };
    const linksBefore = pendingLinks;
    pendingLinks = [];

    for (const { tr, inHead } of rowElements) {
      takeId(tr);
      const cells = tr.children.filter(isCell).map((cellEl) => {
        const inlines: InlineNode[] = [];
        for (const piece of inlinePieces(cellEl, cellCtx, ctx.lang)) {
          if ('image' in piece) images.push(piece.image);
          else appendInline(inlines, piece);
        }
        const cell: TableCell = { inlines: trimEdgeWhitespace(inlines) };
        if (localName(cellEl) === 'th') cell.header = true;
        const colspan = Number(cellEl.attribs.colspan);
        const rowspan = Number(cellEl.attribs.rowspan);
        if (colspan > 1) cell.colspan = colspan;
        if (rowspan > 1) cell.rowspan = rowspan;
        return cell;
      });
      if (cells.length > 0) (inHead ? table.headers : table.rows).push(cells);
    }

    const text = flattenTableText(table);
    if (normalizeText(text).length > 0) {
      push({ text, kind: 'table', table, pendingLinks }, ctx);
    }
    pendingLinks = linksBefore;
    for (const img of images) pushImageOrSvg(img, ctx);
  }

  walkChildren(dom.children, { kind: 'paragraph', preserveBreaks: true });

  // Anchors after the last block point at the last block rather than being lost.
  const last = blocks[blocks.length - 1];
  if (last && pendingIds.length > 0) {
    last.anchor_ids = Array.from(new Set([...(last.anchor_ids ?? []), ...pendingIds]));
  }

  return { blocks, notes, noteLinks };
}
