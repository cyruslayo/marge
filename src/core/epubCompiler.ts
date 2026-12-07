import { strFromU8, unzipSync } from 'fflate';
import { computeMinHashSignature, computeSha256, normalizeText } from './textNormalize';
import {
  type AssetMeta,
  type BlockKind,
  type CanonicalBlock,
  type CanonicalDocument,
  type ChapterMeta,
  type CompileDiagnostics,
  CTS_SCHEMA_VERSION,
  type InlineNode,
  type TocEntry,
} from './types';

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
  /(?:^|[/_.-])(cover|titlepage|copyright|dedication|toc|nav|foreword)(?:$|[/_.-])/i;

const SCENE_BREAK_TEXT_PATTERN = /^[*•—–\-\s]{3,}$/;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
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

function resolveRelativePath(baseDir: string, href: string): string {
  const cleanHref = href.split('#')[0].split('?')[0];
  let decodedHref = cleanHref;
  try {
    decodedHref = decodeURIComponent(cleanHref);
  } catch {
    // Keep original if malformed URI sequence
  }
  const combined = baseDir ? `${baseDir}/${decodedHref}` : decodedHref;
  const parts = combined.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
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

export function flattenInlineText(nodes: InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'code':
        out += node.text;
        break;
      case 'br':
        out += '\n';
        break;
      case 'em':
      case 'strong':
      case 'sup':
      case 'sub':
      case 'link':
        out += flattenInlineText(node.children);
        break;
    }
  }
  return out;
}

interface InternalLinkMeta {
  node: Extract<InlineNode, { type: 'link' }>;
  targetFile: string;
  targetAnchor?: string;
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  if (!trimmed) return false;
  if (
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('vbscript:') ||
    trimmed.startsWith('data:')
  ) {
    return false;
  }
  return true;
}

function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href.trim());
}

function trimEdgeWhitespace(nodes: InlineNode[]): InlineNode[] {
  const clone = [...nodes];
  while (clone.length > 0) {
    const first = clone[0];
    if (first.type === 'text') {
      const t = first.text.replace(/^\s+/, '');
      if (!t) {
        clone.shift();
        continue;
      }
      clone[0] = { type: 'text', text: t };
      break;
    }
    if (first.type === 'br') {
      clone.shift();
      continue;
    }
    break;
  }

  while (clone.length > 0) {
    const last = clone[clone.length - 1];
    if (last.type === 'text') {
      const t = last.text.replace(/\s+$/, '');
      if (!t) {
        clone.pop();
        continue;
      }
      clone[clone.length - 1] = { type: 'text', text: t };
      break;
    }
    if (last.type === 'br') {
      clone.pop();
      continue;
    }
    break;
  }

  return clone;
}

function parseInlineNodes(
  html: string,
  chapterPath: string,
  chapterBaseDir: string,
  preserveBreaks = true
): {
  inlines: InlineNode[];
  anchorIds: string[];
  pendingLinks: InternalLinkMeta[];
} {
  const anchorIds: string[] = [];
  const pendingLinks: InternalLinkMeta[] = [];

  type StackFrame = {
    tag: string;
    children: InlineNode[];
    linkMeta?: { href: string; targetFile: string; targetAnchor?: string };
  };

  const root: InlineNode[] = [];
  const stack: StackFrame[] = [{ tag: '__root__', children: root }];
  const currentChildren = () => stack[stack.length - 1].children;

  const pushText = (raw: string) => {
    const decoded = decodeHtmlEntities(raw).replace(/[ \t\r\n\f\v]+/g, ' ');
    if (!decoded) return;
    const list = currentChildren();
    const prev = list[list.length - 1];
    if (prev && prev.type === 'text') {
      if (prev.text.endsWith(' ') && decoded.startsWith(' ')) {
        prev.text += decoded.slice(1);
      } else {
        prev.text += decoded;
      }
    } else {
      list.push({ type: 'text', text: decoded });
    }
  };

  const tokenRegex = /<(\/?)([a-zA-Z0-9_:-]+)([^>]*)>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(html)) !== null) {
    if (match[4] !== undefined) {
      pushText(match[4]);
      continue;
    }

    const isClose = match[1] === '/';
    const rawTag = match[2];
    const tag = rawTag.includes(':')
      ? rawTag.split(':').pop()!.toLowerCase()
      : rawTag.toLowerCase();
    const attrStr = match[3] ?? '';
    const isSelfClosing = /\/\s*$/.test(attrStr);

    if (!isClose) {
      const attrs = parseAttributes(attrStr);
      if (attrs.id) {
        anchorIds.push(attrs.id);
      }

      if (tag === 'br') {
        if (preserveBreaks) {
          currentChildren().push({ type: 'br' });
        } else {
          pushText(' ');
        }
        continue;
      }

      if (tag === 'img' || tag === 'svg' || tag === 'script' || tag === 'style') {
        continue;
      }

      if (isSelfClosing) {
        continue;
      }

      if (
        tag === 'em' ||
        tag === 'i' ||
        tag === 'strong' ||
        tag === 'b' ||
        tag === 'code' ||
        tag === 'sup' ||
        tag === 'sub'
      ) {
        stack.push({ tag, children: [] });
      } else if (tag === 'a' && attrs.href && isSafeHref(attrs.href)) {
        const rawHref = attrs.href.trim();
        let targetFile = '';
        let targetAnchor: string | undefined;
        if (!isExternalHref(rawHref)) {
          const hashIdx = rawHref.indexOf('#');
          const filePart = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref;
          const fragPart = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : '';
          targetFile = filePart
            ? resolveRelativePath(chapterBaseDir, filePart)
            : chapterPath;
          targetAnchor = fragPart || undefined;
        }
        stack.push({
          tag: 'a',
          children: [],
          linkMeta: { href: rawHref, targetFile, targetAnchor },
        });
      }
      continue;
    }

    // Closing tag
    let closeIdx = -1;
    for (let i = stack.length - 1; i >= 1; i--) {
      if (stack[i].tag === tag) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx < 1) continue;

    while (stack.length - 1 >= closeIdx) {
      const frame = stack.pop()!;
      const kids = frame.children;
      if (kids.length === 0) continue;

      if (frame.tag === 'em' || frame.tag === 'i') {
        currentChildren().push({ type: 'em', children: kids });
      } else if (frame.tag === 'strong' || frame.tag === 'b') {
        currentChildren().push({ type: 'strong', children: kids });
      } else if (frame.tag === 'sup') {
        currentChildren().push({ type: 'sup', children: kids });
      } else if (frame.tag === 'sub') {
        currentChildren().push({ type: 'sub', children: kids });
      } else if (frame.tag === 'code') {
        const codeText = flattenInlineText(kids);
        if (codeText) {
          currentChildren().push({ type: 'code', text: codeText });
        }
      } else if (frame.tag === 'a' && frame.linkMeta) {
        const linkNode: Extract<InlineNode, { type: 'link' }> = {
          type: 'link',
          href: frame.linkMeta.href,
          children: kids,
        };
        if (frame.linkMeta.targetFile) {
          pendingLinks.push({
            node: linkNode,
            targetFile: frame.linkMeta.targetFile,
            targetAnchor: frame.linkMeta.targetAnchor,
          });
        }
        currentChildren().push(linkNode);
      }
    }
  }

  // Unwind any unclosed inline tags
  while (stack.length > 1) {
    const frame = stack.pop()!;
    if (frame.children.length === 0) continue;
    if (frame.tag === 'em' || frame.tag === 'i') {
      currentChildren().push({ type: 'em', children: frame.children });
    } else if (frame.tag === 'strong' || frame.tag === 'b') {
      currentChildren().push({ type: 'strong', children: frame.children });
    } else if (frame.tag === 'sup') {
      currentChildren().push({ type: 'sup', children: frame.children });
    } else if (frame.tag === 'sub') {
      currentChildren().push({ type: 'sub', children: frame.children });
    } else if (frame.tag === 'code') {
      const codeText = flattenInlineText(frame.children);
      if (codeText) currentChildren().push({ type: 'code', text: codeText });
    } else if (frame.tag === 'a' && frame.linkMeta) {
      const linkNode: Extract<InlineNode, { type: 'link' }> = {
        type: 'link',
        href: frame.linkMeta.href,
        children: frame.children,
      };
      if (frame.linkMeta.targetFile) {
        pendingLinks.push({
          node: linkNode,
          targetFile: frame.linkMeta.targetFile,
          targetAnchor: frame.linkMeta.targetAnchor,
        });
      }
      currentChildren().push(linkNode);
    }
  }

  return {
    inlines: trimEdgeWhitespace(root),
    anchorIds,
    pendingLinks,
  };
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

interface ExtractedBlock {
  text: string;
  kind: BlockKind;
  heading_level?: number;
  inlines?: InlineNode[];
  anchor_ids?: string[];
  pendingLinks?: InternalLinkMeta[];
  image?: {
    asset_id: string;
    alt: string;
    caption?: string;
  };
}

const NESTED_BLOCK_CHECK =
  /<(?:[a-z0-9_-]+:)?(?:div|p|h[1-6]|blockquote|ul|ol|li|section|article|aside|table|hr|pre|figure|svg)\b/i;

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

function extractBlocksFromHtml(
  html: string,
  chapterPath: string,
  chapterBaseDir: string,
  registerImage: (src: string) => string | null
): ExtractedBlock[] {
  let content = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:[a-z0-9_-]+:)?head\b[^>]*>[\s\S]*?<\/(?:[a-z0-9_-]+:)?head>/gi, '')
    .replace(/<(?:[a-z0-9_-]+:)?script\b[^>]*>[\s\S]*?<\/(?:[a-z0-9_-]+:)?script>/gi, '')
    .replace(/<(?:[a-z0-9_-]+:)?style\b[^>]*>[\s\S]*?<\/(?:[a-z0-9_-]+:)?style>/gi, '');

  const pendingContainerIds: string[] = [];

  const bodyMatch = /<(?:[a-z0-9_-]+:)?body\b([^>]*)>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?body>/i.exec(
    content
  );
  if (bodyMatch) {
    const bodyAttrs = parseAttributes(bodyMatch[1] ?? '');
    if (bodyAttrs.id) {
      pendingContainerIds.push(bodyAttrs.id);
    }
    content = bodyMatch[2];
  }

  const blockRegex =
    /<(?:[a-z0-9_-]+:)?(hr|img)\b([^>]*?)\/?>|<(?:[a-z0-9_-]+:)?(figure|svg|p|h[1-6]|li|dt|dd|figcaption|pre|blockquote|div|section|article|aside)\b([^>]*)>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?\3>/gi;
  const extracted: ExtractedBlock[] = [];
  let match: RegExpExecArray | null;

  const pushBlock = (block: ExtractedBlock) => {
    if (pendingContainerIds.length > 0) {
      const merged = [...pendingContainerIds, ...(block.anchor_ids ?? [])];
      block.anchor_ids = Array.from(new Set(merged));
      pendingContainerIds.length = 0;
    }
    extracted.push(block);
  };

  const extractAllImagesFromHtml = (fragment: string, extraAnchor?: string) => {
    const imgRegex = /<(?:[a-z0-9_-]+:)?img\b([^>]*?)\/?>/gi;
    let imgM: RegExpExecArray | null;
    while ((imgM = imgRegex.exec(fragment)) !== null) {
      const imgAttrs = parseAttributes(imgM[1] ?? '');
      if (!imgAttrs.src) continue;
      const assetId = registerImage(imgAttrs.src);
      if (!assetId) continue;
      const anchors = [extraAnchor, imgAttrs.id].filter((x): x is string =>
        Boolean(x)
      );
      pushBlock({
        text: imgAttrs.alt ?? '',
        kind: 'image',
        anchor_ids: anchors.length > 0 ? anchors : undefined,
        image: { asset_id: assetId, alt: imgAttrs.alt ?? '' },
      });
    }
  };

  const pushInlineBlock = (
    innerHtml: string,
    openAttrsStr: string,
    kind: BlockKind,
    heading_level?: number,
    preserveBreaks = true
  ) => {
    const openAttrs = parseAttributes(openAttrsStr);
    const parsed = parseInlineNodes(
      innerHtml,
      chapterPath,
      chapterBaseDir,
      preserveBreaks
    );
    const anchors = openAttrs.id
      ? [openAttrs.id, ...parsed.anchorIds]
      : parsed.anchorIds;
    const text = flattenInlineText(parsed.inlines);
    if (text.length > 0) {
      const resolvedKind =
        kind === 'paragraph' && SCENE_BREAK_TEXT_PATTERN.test(text)
          ? 'scene_break'
          : kind;
      pushBlock({
        text,
        kind: resolvedKind,
        heading_level,
        inlines: parsed.inlines,
        anchor_ids: anchors.length > 0 ? anchors : undefined,
        pendingLinks: parsed.pendingLinks,
      });
    } else if (openAttrs.id) {
      pendingContainerIds.push(openAttrs.id);
    }
  };

  while ((match = blockRegex.exec(content)) !== null) {
    const voidTag = match[1]?.toLowerCase();
    if (voidTag === 'hr') {
      pushBlock({ text: '* * *', kind: 'scene_break' });
      continue;
    }
    if (voidTag === 'img') {
      const attrs = parseAttributes(match[2] ?? '');
      if (attrs.src) {
        const assetId = registerImage(attrs.src);
        if (assetId) {
          pushBlock({
            text: attrs.alt ?? '',
            kind: 'image',
            anchor_ids: attrs.id ? [attrs.id] : undefined,
            image: {
              asset_id: assetId,
              alt: attrs.alt ?? '',
            },
          });
        }
      }
      continue;
    }

    const tag = match[3].toLowerCase();
    const openAttrsStr = match[4] ?? '';
    const inner = match[5] ?? '';

    if (tag === 'svg') {
      const openAttrs = parseAttributes(openAttrsStr);
      const imageRegex = /<(?:[a-z0-9_-]+:)?image\b([^>]*?)\/?>/gi;
      let svgImgMatch: RegExpExecArray | null;
      while ((svgImgMatch = imageRegex.exec(inner)) !== null) {
        const imgAttrs = parseAttributes(svgImgMatch[1] ?? '');
        const src = imgAttrs['xlink:href'] ?? imgAttrs.href;
        if (!src) continue;
        const assetId = registerImage(src);
        if (assetId) {
          const anchors = [openAttrs.id, imgAttrs.id].filter((x): x is string =>
            Boolean(x)
          );
          pushBlock({
            text: imgAttrs.alt ?? '',
            kind: 'image',
            anchor_ids: anchors.length > 0 ? anchors : undefined,
            image: {
              asset_id: assetId,
              alt: imgAttrs.alt ?? '',
            },
          });
        }
      }
      continue;
    }

    if (tag === 'figure') {
      const openAttrs = parseAttributes(openAttrsStr);
      const imgMatch = /<(?:[a-z0-9_-]+:)?img\b([^>]*?)\/?>/i.exec(inner);
      if (imgMatch) {
        const imgAttrs = parseAttributes(imgMatch[1] ?? '');
        if (imgAttrs.src) {
          const assetId = registerImage(imgAttrs.src);
          if (assetId) {
            const capMatch =
              /<(?:[a-z0-9_-]+:)?figcaption\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?figcaption>/i.exec(
                inner
              );
            const caption = capMatch ? stripTagsAndClean(capMatch[1], false) : undefined;
            const anchors = [openAttrs.id, imgAttrs.id].filter((x): x is string =>
              Boolean(x)
            );
            pushBlock({
              text: imgAttrs.alt || caption || '',
              kind: 'image',
              anchor_ids: anchors.length > 0 ? anchors : undefined,
              image: {
                asset_id: assetId,
                alt: imgAttrs.alt ?? '',
                caption: caption || undefined,
              },
            });
            continue;
          }
        }
      }
      if (openAttrs.id) {
        pendingContainerIds.push(openAttrs.id);
      }
      const openTagEnd = content.indexOf('>', match.index);
      if (openTagEnd >= 0) {
        blockRegex.lastIndex = openTagEnd + 1;
      }
      continue;
    }

    if (tag === 'section' || tag === 'article' || tag === 'aside') {
      const openAttrs = parseAttributes(openAttrsStr);
      if (openAttrs.id) {
        pendingContainerIds.push(openAttrs.id);
      }
      const openTagEnd = content.indexOf('>', match.index);
      if (openTagEnd >= 0) {
        blockRegex.lastIndex = openTagEnd + 1;
      }
      continue;
    }

    if (tag === 'div') {
      const openAttrs = parseAttributes(openAttrsStr);
      if (NESTED_BLOCK_CHECK.test(inner)) {
        if (openAttrs.id) {
          pendingContainerIds.push(openAttrs.id);
        }
        const openTagEnd = content.indexOf('>', match.index);
        if (openTagEnd >= 0) {
          blockRegex.lastIndex = openTagEnd + 1;
        }
        continue;
      }
      if (stripTagsAndClean(inner, false).length === 0) {
        extractAllImagesFromHtml(inner, openAttrs.id);
        continue;
      }
      extractAllImagesFromHtml(inner);
      pushInlineBlock(inner, openAttrsStr, 'paragraph', undefined, true);
      continue;
    }

    if (tag === 'blockquote' || tag === 'li') {
      const kind: BlockKind = tag === 'blockquote' ? 'blockquote' : 'list_item';
      const openAttrs = parseAttributes(openAttrsStr);
      if (openAttrs.id) {
        pendingContainerIds.push(openAttrs.id);
      }
      const nestedPRegex =
        /<(?:[a-z0-9_-]+:)?p\b([^>]*)>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?p>/gi;
      if (nestedPRegex.test(inner)) {
        nestedPRegex.lastIndex = 0;
        let pMatch: RegExpExecArray | null;
        while ((pMatch = nestedPRegex.exec(inner)) !== null) {
          pushInlineBlock(pMatch[2], pMatch[1] ?? '', kind, undefined, true);
        }
        continue;
      }
      pushInlineBlock(inner, openAttrsStr, kind, undefined, true);
      continue;
    }

    if (tag.startsWith('h') && tag.length === 2) {
      const level = Number(tag[1]);
      pushInlineBlock(
        inner,
        openAttrsStr,
        'heading',
        Number.isFinite(level) ? level : 1,
        false
      );
      continue;
    }

    if (tag === 'pre') {
      const openAttrs = parseAttributes(openAttrsStr);
      const cleaned = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
      if (cleaned.length > 0) {
        pushBlock({
          text: cleaned,
          kind: 'pre',
          anchor_ids: openAttrs.id ? [openAttrs.id] : undefined,
        });
      }
      continue;
    }

    extractAllImagesFromHtml(inner);
    pushInlineBlock(inner, openAttrsStr, 'paragraph', undefined, true);
  }

  return extracted;
}

function isFrontMatter(id: string, href: string): boolean {
  const filePart = href.split('/').pop() ?? href;
  const stem = filePart.replace(/\.[^.]+$/, '');
  return FRONT_MATTER_PATTERN.test(id) || FRONT_MATTER_PATTERN.test(stem);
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
 * Pure TypeScript — uses fflate and lightweight XML/HTML tokenization (no DOMParser).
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

  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) continue;

    if (isFrontMatter(item.id, item.href)) {
      diagnostics.spine_items_skipped_frontmatter++;
      continue;
    }

    const resolvedPath = resolveRelativePath(opfDir, item.href);
    const chapterBytes =
      files.get(resolvedPath) ?? filesLower.get(resolvedPath.toLowerCase());
    if (!chapterBytes) {
      diagnostics.spine_items_empty++;
      continue;
    }

    const chapterBaseDir = resolvedPath.includes('/')
      ? resolvedPath.slice(0, resolvedPath.lastIndexOf('/'))
      : '';
    const chapterHtml = strFromU8(chapterBytes);
    const rawBlocks = extractBlocksFromHtml(
      chapterHtml,
      resolvedPath,
      chapterBaseDir,
      (src) => registerImagePath(resolveRelativePath(chapterBaseDir, src))
    );
    if (rawBlocks.length === 0) {
      diagnostics.spine_items_empty++;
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
