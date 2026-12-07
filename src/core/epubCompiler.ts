import { strFromU8, unzipSync } from 'fflate';
import { computeMinHashSignature, computeSha256, normalizeText } from './textNormalize';
import {
  collectReferencedAnchors,
  type ExtractedBlock,
  extractBlocks,
  flattenInlineText,
  type InternalLinkMeta,
  parseXhtml,
  resolveRelativePath,
} from './contentParser';
import {
  type AssetMeta,
  type CanonicalBlock,
  type CanonicalDocument,
  type ChapterMeta,
  type CompileDiagnostics,
  CTS_SCHEMA_VERSION,
  type NoteEntry,
  type TocEntry,
} from './types';

export { flattenInlineText };

export interface ExtractedAsset {
  id: string;
  opfs_path: string;
  mime_type: string;
  bytes: Uint8Array;
}

export interface CompiledEpubPackage {
  doc: CanonicalDocument;
  assets: ExtractedAsset[];
}

const FRONT_MATTER_PATTERN =
  /(?:^|[/_.-])(cover|titlepage|copyright|toc|nav)(?:$|[/_.-])/i;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: '\u00A0',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  eacute: '\u00E9',
  egrave: '\u00E8',
  ecirc: '\u00EA',
  aacute: '\u00E1',
  agrave: '\u00E0',
  acirc: '\u00E2',
  iacute: '\u00ED',
  oacute: '\u00F3',
  uacute: '\u00FA',
  ntilde: '\u00F1',
  ccedil: '\u00E7',
  uuml: '\u00FC',
  ouml: '\u00F6',
  auml: '\u00E4',
  oelig: '\u0153',
  OElig: '\u0152',
  aelig: '\u00E6',
  AElig: '\u00C6',
  szlig: '\u00DF',
  bull: '\u2022',
  middot: '\u00B7',
  times: '\u00D7',
  deg: '\u00B0',
  sect: '\u00A7',
  para: '\u00B6',
  dagger: '\u2020',
  Dagger: '\u2021',
  laquo: '\u00AB',
  raquo: '\u00BB',
  lsaquo: '\u2039',
  rsaquo: '\u203A',
  thinsp: '\u2009',
  ensp: '\u2002',
  emsp: '\u2003',
  frac12: '\u00BD',
  frac14: '\u00BC',
  frac34: '\u00BE',
  prime: '\u2032',
  Prime: '\u2033',
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&([a-zA-Z]+);/g, (full, name: string) => {
      if (name === 'amp') return '&';
      return NAMED_ENTITIES[name] ?? full;
    })
    .replace(/&amp;/g, '&');
}

function normalizeArchivePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

function parseAttributes(tagAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(tagAttrs)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

function stripTagsAndClean(html: string, preserveBreaks = true): string {
  const withBreaks = preserveBreaks
    ? html.replace(/<(?:[a-z0-9_-]+:)?br\b[^>]*\/?>/gi, '\n')
    : html.replace(/<(?:[a-z0-9_-]+:)?br\b[^>]*\/?>/gi, ' ');
  const noTags = withBreaks.replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(noTags);
  if (!preserveBreaks) {
    return decoded.replace(/\s+/g, ' ').trim();
  }
  return decoded
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isFrontMatter(id: string, href: string): boolean {
  const filePart = href.split('/').pop() ?? href;
  const stem = filePart.replace(/\.[^.]+$/, '');
  return FRONT_MATTER_PATTERN.test(id) || FRONT_MATTER_PATTERN.test(stem);
}

function guessMimeType(path: string, fallback = 'application/octet-stream'): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'avif':
      return 'image/avif';
    default:
      return fallback;
  }
}

function deriveUntitledSectionLabel(
  rawBlocks: ExtractedBlock[],
  chapterIndex: number
): string {
  const firstTextBlock = rawBlocks.find(
    (b) => b.kind !== 'scene_break' && b.kind !== 'image' && b.text.trim().length > 0
  );
  if (!firstTextBlock) return 'Untitled Section';

  const totalChars = rawBlocks.reduce((acc, b) => acc + b.text.length, 0);
  const firstLine = firstTextBlock.text.split('\n')[0].trim();

  if (
    chapterIndex < 6 &&
    totalChars <= 500 &&
    (/^[“"‘']/.test(firstLine) || /[—–]\s*[A-Z]/.test(firstTextBlock.text))
  ) {
    return 'Epigraph';
  }

  if (firstLine.length <= 42) return firstLine;
  const clipped = firstLine.slice(0, 42).replace(/\s+\S*$/, '');
  return `${clipped || firstLine.slice(0, 42)}…`;
}

interface RawTocEntry {
  label: string;
  href: string;
  resolvedFile: string;
  anchorId?: string;
  depth: number;
}

function parseNavTocEntries(navHtml: string, navBaseDir: string): RawTocEntry[] {
  const tocNavMatch =
    /<(?:[a-z0-9_-]+:)?nav\b[^>]*epub:type\s*=\s*["'][^"']*toc[^"']*["'][^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?nav>/i.exec(
      navHtml
    );
  const scope = tocNavMatch ? tocNavMatch[1] : navHtml;
  const entries: RawTocEntry[] = [];

  const tokenRegex =
    /<(\/?)(?:[a-z0-9_-]+:)?(ol|ul|li|a)\b([^>]*)>|([\s\S]+?)(?=<\/?(?:[a-z0-9_-]+:)?(?:ol|ul|li|a)\b|$)/gi;
  let listDepth = 0;
  let insideAnchor = false;
  let anchorHref = '';
  let anchorText = '';
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(scope)) !== null) {
    if (match[0].length === 0) {
      tokenRegex.lastIndex++;
      continue;
    }
    if (match[4] !== undefined) {
      if (insideAnchor) {
        anchorText += match[4];
      }
      continue;
    }
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attrsStr = match[3] ?? '';

    if (tag === 'ol' || tag === 'ul') {
      if (!isClose) listDepth++;
      else listDepth = Math.max(0, listDepth - 1);
      continue;
    }

    if (tag === 'a') {
      if (!isClose) {
        const attrs = parseAttributes(attrsStr);
        if (attrs.href) {
          insideAnchor = true;
          anchorHref = attrs.href.trim();
          anchorText = '';
        }
      } else if (insideAnchor) {
        insideAnchor = false;
        const label = stripTagsAndClean(anchorText, false);
        if (label && anchorHref) {
          const hashIdx = anchorHref.indexOf('#');
          const filePart = hashIdx >= 0 ? anchorHref.slice(0, hashIdx) : anchorHref;
          const fragPart = hashIdx >= 0 ? anchorHref.slice(hashIdx + 1) : '';
          entries.push({
            label,
            href: anchorHref,
            resolvedFile: resolveRelativePath(navBaseDir, filePart),
            anchorId: fragPart || undefined,
            depth: Math.max(0, listDepth - 1),
          });
        }
      }
    }
  }

  return entries;
}

function parseNcxTocEntries(ncxXml: string, ncxBaseDir: string): RawTocEntry[] {
  const navMapMatch =
    /<(?:[a-z0-9_-]+:)?navMap\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?navMap>/i.exec(
      ncxXml
    );
  const scope = navMapMatch ? navMapMatch[1] : ncxXml;
  const entries: RawTocEntry[] = [];

  const tokenRegex =
    /<(\/?)(?:[a-z0-9_-]+:)?(navPoint|content)\b([^>]*)\/?>|<(?:[a-z0-9_-]+:)?text\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?text>/gi;

  const stack: Array<{ depth: number; label: string; src: string }> = [];
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(scope)) !== null) {
    if (match[4] !== undefined) {
      if (stack.length > 0 && !stack[stack.length - 1].label) {
        stack[stack.length - 1].label = stripTagsAndClean(match[4], false);
      }
      continue;
    }

    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attrsStr = match[3] ?? '';

    if (tag === 'navpoint') {
      if (!isClose) {
        stack.push({ depth: stack.length, label: '', src: '' });
      } else {
        stack.pop();
      }
    } else if (tag === 'content' && stack.length > 0) {
      const attrs = parseAttributes(attrsStr);
      const top = stack[stack.length - 1];
      if (attrs.src && !top.src) {
        top.src = attrs.src.trim();
        if (top.label) {
          const hashIdx = top.src.indexOf('#');
          const filePart = hashIdx >= 0 ? top.src.slice(0, hashIdx) : top.src;
          const fragPart = hashIdx >= 0 ? top.src.slice(hashIdx + 1) : '';
          entries.push({
            label: top.label,
            href: top.src,
            resolvedFile: resolveRelativePath(ncxBaseDir, filePart),
            anchorId: fragPart || undefined,
            depth: top.depth,
          });
        }
      }
    }
  }

  return entries;
}

/**
 * Compile an EPUB archive (Uint8Array) into a CanonicalDocument + extracted OPFS image assets.
 * Pure TypeScript — uses fflate and htmlparser2, which runs in workers and Node (no DOMParser).
 */
export async function compileEpubPackage(
  epubBytes: Uint8Array
): Promise<CompiledEpubPackage> {
  const archive = unzipSync(epubBytes);
  const files = new Map<string, Uint8Array>();
  const filesLower = new Map<string, Uint8Array>();

  for (const [rawPath, data] of Object.entries(archive)) {
    const norm = normalizeArchivePath(rawPath);
    files.set(norm, data);
    filesLower.set(norm.toLowerCase(), data);
    try {
      const decoded = normalizeArchivePath(decodeURIComponent(norm));
      if (!files.has(decoded)) {
        files.set(decoded, data);
      }
      const lowerDecoded = decoded.toLowerCase();
      if (!filesLower.has(lowerDecoded)) {
        filesLower.set(lowerDecoded, data);
      }
    } catch {
      // Ignore malformed URI encoding
    }
  }

  const containerBytes = files.get('META-INF/container.xml');
  if (!containerBytes) {
    throw new Error('Invalid EPUB: missing META-INF/container.xml');
  }

  const containerXml = strFromU8(containerBytes);
  const rootfileMatch = /<(?:[a-z0-9_-]+:)?rootfile\b([^>]*)\/?>/i.exec(containerXml);
  if (!rootfileMatch) {
    throw new Error('Invalid EPUB: missing <rootfile> in container.xml');
  }

  const rootfileAttrs = parseAttributes(rootfileMatch[1]);
  const opfPathRaw = rootfileAttrs['full-path'];
  if (!opfPathRaw) {
    throw new Error('Invalid EPUB: missing full-path attribute on <rootfile>');
  }

  const opfPath = normalizeArchivePath(opfPathRaw);
  const opfBytes = files.get(opfPath);
  if (!opfBytes) {
    throw new Error(`Invalid EPUB: missing OPF file at ${opfPath}`);
  }

  const opfXml = strFromU8(opfBytes);
  const opfSlashIdx = opfPath.lastIndexOf('/');
  const opfDir = opfSlashIdx >= 0 ? opfPath.slice(0, opfSlashIdx) : '';

  // Extract title
  const dcTitleMatch =
    /<(?:[a-z0-9_-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?title>/i.exec(
      opfXml
    );
  const rawTitle = dcTitleMatch?.[1] ?? '';
  const title = stripTagsAndClean(rawTitle, false) || 'Untitled';

  // Optional Dublin Core metadata. Absent values stay absent.
  const readDc = (name: string): string | undefined => {
    const match = new RegExp(
      `<(?:[a-z0-9_-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?${name}>`,
      'i'
    ).exec(opfXml);
    return (match && stripTagsAndClean(match[1], false)) || undefined;
  };
  const language = readDc('language');
  const author = readDc('creator');

  // Detect meta cover id (EPUB 2)
  let coverMetaId: string | null = null;
  const metaRegex = /<(?:[a-z0-9_-]+:)?meta\b([^>]*?)\/?>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRegex.exec(opfXml)) !== null) {
    const attrs = parseAttributes(metaMatch[1]);
    if (attrs.name?.toLowerCase() === 'cover' && attrs.content) {
      coverMetaId = attrs.content;
    }
  }

  // Parse <manifest> items
  const manifest = new Map<
    string,
    { id: string; href: string; mediaType: string; properties: string }
  >();
  const pathToMediaType = new Map<string, string>();
  let navHref: string | null = null;
  let ncxHref: string | null = null;
  let coverItemHref: string | null = null;

  const itemRegex = /<(?:[a-z0-9_-]+:)?item\b([^>]*?)\/?>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRegex.exec(opfXml)) !== null) {
    const attrs = parseAttributes(itemMatch[1]);
    if (attrs.id && attrs.href) {
      const entry = {
        id: attrs.id,
        href: attrs.href,
        mediaType: attrs['media-type'] ?? '',
        properties: attrs.properties ?? '',
      };
      manifest.set(attrs.id, entry);
      pathToMediaType.set(resolveRelativePath(opfDir, entry.href), entry.mediaType);
      if (/\bnav\b/i.test(entry.properties)) {
        navHref = entry.href;
      }
      if (entry.mediaType.toLowerCase() === 'application/x-dtbncx+xml') {
        ncxHref = entry.href;
      }
      if (/\bcover-image\b/i.test(entry.properties) || entry.id === coverMetaId) {
        coverItemHref = entry.href;
      }
    }
  }

  // Parse nested TOC entries
  let rawTocEntries: RawTocEntry[] = [];
  if (navHref) {
    const navPath = resolveRelativePath(opfDir, navHref);
    const navBytes = files.get(navPath);
    if (navBytes) {
      const navBase = navPath.includes('/')
        ? navPath.slice(0, navPath.lastIndexOf('/'))
        : '';
      rawTocEntries = parseNavTocEntries(strFromU8(navBytes), navBase);
    }
  }
  if (rawTocEntries.length === 0 && ncxHref) {
    const ncxPath = resolveRelativePath(opfDir, ncxHref);
    const ncxBytes = files.get(ncxPath);
    if (ncxBytes) {
      const ncxBase = ncxPath.includes('/')
        ? ncxPath.slice(0, ncxPath.lastIndexOf('/'))
        : '';
      rawTocEntries = parseNcxTocEntries(strFromU8(ncxBytes), ncxBase);
    }
  }

  const tocTitles = new Map<string, string>();
  for (const entry of rawTocEntries) {
    if (!tocTitles.has(entry.resolvedFile)) {
      tocTitles.set(entry.resolvedFile, entry.label);
    }
  }

  // Parse <spine> itemrefs in reading order
  const spineMatch =
    /<(?:[a-z0-9_-]+:)?spine\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?spine>/i.exec(opfXml);
  const spineContent = spineMatch ? spineMatch[1] : opfXml;
  const spineIds: string[] = [];
  const itemrefRegex = /<(?:[a-z0-9_-]+:)?itemref\b([^>]*?)\/?>/gi;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = itemrefRegex.exec(spineContent)) !== null) {
    const attrs = parseAttributes(refMatch[1]);
    if (attrs.idref) {
      spineIds.push(attrs.idref);
    }
  }

  const blocks: CanonicalBlock[] = [];
  const chapters: ChapterMeta[] = [];
  const fileToChapterMap = new Map<string, { chapter_index: number; start_block: number }>();
  const anchorToTargetMap = new Map<string, { chapter_index: number; block_index: number }>();
  const allPendingLinks: InternalLinkMeta[] = [];

  const extractedAssets: ExtractedAsset[] = [];
  const pathToAssetId = new Map<string, string>();
  let assetCounter = 0;

  const diagnostics: CompileDiagnostics = {
    spine_items_total: spineIds.length,
    spine_items_skipped_frontmatter: 0,
    spine_items_empty: 0,
    untitled_sections: 0,
    unresolved_links: 0,
    unresolved_toc_entries: 0,
    missing_images: 0,
  };

  const registerImagePath = (resolvedPath: string): string | null => {
    const existing = pathToAssetId.get(resolvedPath);
    if (existing) return existing;
    const lowerPath = resolvedPath.toLowerCase();
    const existingLower = pathToAssetId.get(lowerPath);
    if (existingLower) return existingLower;

    const bytes = files.get(resolvedPath) ?? filesLower.get(lowerPath);
    if (!bytes) {
      diagnostics.missing_images++;
      return null;
    }
    const id = `img_${assetCounter++}`;
    const mime_type =
      pathToMediaType.get(resolvedPath) || guessMimeType(resolvedPath);
    pathToAssetId.set(resolvedPath, id);
    pathToAssetId.set(lowerPath, id);
    extractedAssets.push({
      id,
      opfs_path: '',
      mime_type,
      bytes,
    });
    return id;
  };

  let coverAssetId: string | undefined;
  if (coverItemHref) {
    const coverPath = resolveRelativePath(opfDir, coverItemHref);
    coverAssetId = registerImagePath(coverPath) ?? undefined;
  }

  let chapterIndex = 0;

  // Parse every spine document first: a note is only lifted out of the body if something links to it.
  const spineDocs: Array<{ path: string; baseDir: string; dom: ReturnType<typeof parseXhtml> }> = [];
  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) continue;

    if (isFrontMatter(item.id, item.href)) {
      diagnostics.spine_items_skipped_frontmatter++;
      continue;
    }

    const path = resolveRelativePath(opfDir, item.href);
    const bytes = files.get(path) ?? filesLower.get(path.toLowerCase());
    if (!bytes) {
      diagnostics.spine_items_empty++;
      continue;
    }

    spineDocs.push({
      path,
      baseDir: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
      dom: parseXhtml(strFromU8(bytes)),
    });
  }

  const referencedAnchors = collectReferencedAnchors(spineDocs);
  const notes: Record<string, NoteEntry> = {};
  const bareIdNotes: Record<string, NoteEntry> = {};
  const idCounter = { value: 0 };

  for (const { path: resolvedPath, baseDir, dom } of spineDocs) {
    const extraction = extractBlocks(dom, {
      chapterPath: resolvedPath,
      chapterBaseDir: baseDir,
      documentLanguage: language,
      referencedAnchors,
      idCounter,
      registerImage: (src) => registerImagePath(resolveRelativePath(baseDir, src)),
    });
    const rawBlocks: ExtractedBlock[] = extraction.blocks;
    allPendingLinks.push(...extraction.noteLinks);
    for (const { ids, entry } of extraction.notes) {
      for (const id of ids) {
        notes[`${resolvedPath}#${id}`] = entry;
        bareIdNotes[id] ??= entry;
      }
    }
    // A file left with only a heading after note extraction would be an empty page.
    const onlyNoteShell =
      extraction.notes.length > 0 && rawBlocks.every((b) => b.kind === 'heading');
    if (rawBlocks.length === 0 || onlyNoteShell) {
      if (extraction.notes.length === 0) diagnostics.spine_items_empty++;
      continue;
    }

    const tocTitle = tocTitles.get(resolvedPath);
    const firstHeading = rawBlocks.find((b) => b.kind === 'heading')?.text;
    let chapterTitle = tocTitle ?? firstHeading;
    if (!chapterTitle) {
      diagnostics.untitled_sections++;
      chapterTitle = deriveUntitledSectionLabel(rawBlocks, chapterIndex);
    }
    const startBlock = blocks.length;

    for (const rawBlock of rawBlocks) {
      const normalized = normalizeText(rawBlock.text);
      if (
        normalized.length === 0 &&
        rawBlock.kind !== 'scene_break' &&
        rawBlock.kind !== 'image'
      ) {
        continue;
      }

      const blockIndex = blocks.length;
      if (rawBlock.anchor_ids) {
        for (const anchorId of rawBlock.anchor_ids) {
          const key = `${resolvedPath}#${anchorId}`;
          if (!anchorToTargetMap.has(key)) {
            anchorToTargetMap.set(key, {
              chapter_index: chapterIndex,
              block_index: blockIndex,
            });
          }
        }
      }
      if (rawBlock.pendingLinks) {
        allPendingLinks.push(...rawBlock.pendingLinks);
      }

      blocks.push({
        block_index: blockIndex,
        text: rawBlock.text,
        normalized_text: normalized,
        chapter_index: chapterIndex,
        kind: rawBlock.kind,
        heading_level: rawBlock.heading_level,
        chapter_title: chapterTitle,
        inlines: rawBlock.inlines,
        anchor_ids: rawBlock.anchor_ids,
        image: rawBlock.image,
        lang: rawBlock.lang,
        list: rawBlock.list,
        quote: rawBlock.quote,
        table: rawBlock.table,
      });
    }

    if (blocks.length > startBlock) {
      fileToChapterMap.set(resolvedPath, {
        chapter_index: chapterIndex,
        start_block: startBlock,
      });
      chapters.push({
        chapter_index: chapterIndex,
        title: chapterTitle,
        start_block: startBlock,
      });
      chapterIndex++;
    }
  }

  // Pass 2: Resolve internal links
  for (const pending of allPendingLinks) {
    const noteKey = `${pending.targetFile}#${pending.targetAnchor}`;
    if (pending.targetAnchor && notes[noteKey]) {
      pending.node.noteref = true;
      pending.node.note_key = noteKey;
      continue;
    }
    if (pending.targetAnchor) {
      const anchorHit = anchorToTargetMap.get(
        `${pending.targetFile}#${pending.targetAnchor}`
      );
      if (anchorHit) {
        pending.node.target_chapter = anchorHit.chapter_index;
        pending.node.target_anchor = pending.targetAnchor;
        pending.node.target_block = anchorHit.block_index;
        continue;
      }
    }
    const fileHit = fileToChapterMap.get(pending.targetFile);
    if (fileHit) {
      pending.node.target_chapter = fileHit.chapter_index;
      pending.node.target_anchor = pending.targetAnchor;
      pending.node.target_block = fileHit.start_block;
    } else {
      diagnostics.unresolved_links++;
    }
  }

  // Pass 2: Resolve nested TOC entries
  const toc: TocEntry[] = [];
  for (const raw of rawTocEntries) {
    if (raw.anchorId) {
      const anchorHit = anchorToTargetMap.get(`${raw.resolvedFile}#${raw.anchorId}`);
      if (anchorHit) {
        toc.push({
          label: raw.label,
          href: raw.href,
          chapter_index: anchorHit.chapter_index,
          anchor_id: raw.anchorId,
          block_index: anchorHit.block_index,
          depth: raw.depth,
        });
        continue;
      }
    }
    const fileHit = fileToChapterMap.get(raw.resolvedFile);
    if (fileHit) {
      toc.push({
        label: raw.label,
        href: raw.href,
        chapter_index: fileHit.chapter_index,
        anchor_id: raw.anchorId,
        block_index: fileHit.start_block,
        depth: raw.depth,
      });
    } else {
      diagnostics.unresolved_toc_entries++;
    }
  }

  // Guardrail 4: Post-compile integrity validation
  const validatedToc = toc.filter((entry) => {
    const valid =
      entry.chapter_index >= 0 &&
      entry.chapter_index < chapters.length &&
      entry.block_index >= 0 &&
      entry.block_index < blocks.length;
    if (!valid) {
      diagnostics.unresolved_toc_entries++;
    }
    return valid;
  });

  for (const block of blocks) {
    if (block.inlines && flattenInlineText(block.inlines) !== block.text) {
      block.inlines = undefined;
    }
  }

  const joinedNormalized = blocks
    .map((b) => b.normalized_text)
    .filter((t) => t.length > 0)
    .join('\n');
  const cts_hash = await computeSha256(joinedNormalized);
  const shingle_signature = computeMinHashSignature(joinedNormalized);

  const assetsRecord: Record<string, AssetMeta> = {};
  for (const asset of extractedAssets) {
    asset.opfs_path = `/assets/${cts_hash}/${asset.id}`;
    assetsRecord[asset.id] = {
      id: asset.id,
      opfs_path: asset.opfs_path,
      mime_type: asset.mime_type,
    };
  }

  const doc: CanonicalDocument = {
    cts_hash,
    shingle_signature,
    title,
    language,
    author,
    notes: Object.keys(notes).length > 0 ? { ...bareIdNotes, ...notes } : undefined,
    total_blocks: blocks.length,
    blocks,
    chapters,
    toc:
      validatedToc.length > 0
        ? validatedToc
        : chapters.map((c) => ({
            label: c.title,
            href: '',
            chapter_index: c.chapter_index,
            block_index: c.start_block,
            depth: 0,
          })),
    assets: extractedAssets.length > 0 ? assetsRecord : undefined,
    cover_asset_id: coverAssetId,
    cts_version: CTS_SCHEMA_VERSION,
    diagnostics,
  };

  return { doc, assets: extractedAssets };
}

/**
 * Compile an EPUB archive (Uint8Array) into a CanonicalDocument (Canonical Text Stream).
 */
export async function compileEpubToCTS(
  epubBytes: Uint8Array
): Promise<CanonicalDocument> {
  const { doc } = await compileEpubPackage(epubBytes);
  return doc;
}
