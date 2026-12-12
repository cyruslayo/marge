import type { CanonicalBlock, CanonicalDocument, SyncedAnnotationAnchor } from '../core/types';
import {
  getClientUserId,
  getOwnUserIds,
  getProfile,
  type Roster,
} from '../workers/syncClient';

export const DEFAULT_GROUP_ID = 'local-circle';
export const CURRENT_USER_ID = 'reader-you';

export interface AuthorMeta {
  id: string;
  name: string;
  /** Tailwind text class (presets and fallback palette). */
  accentClass: string;
  /** CSS colour for underlines; rgba for presets, derived from the hex for roster authors. */
  underlineColor: string;
  /** Tailwind badge classes (presets and fallback palette). */
  badgeBg: string;
  /**
   * Set only for roster authors: their exact hex colour, and inline badge styles
   * for callers that can use inline styles instead of `badgeBg`.
   */
  color?: string;
  badgeStyle?: { backgroundColor: string; color: string; borderColor: string };
}

/** Convert `#rrggbb` to `rgba(r, g, b, alpha)`; returns null for other formats. */
function hexToRgba(hex: string, alpha: number): string | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) return null;
  const n = parseInt(match[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

const AUTHOR_PRESETS: Record<string, AuthorMeta> = {
  'reader-you': {
    id: 'reader-you',
    name: 'You',
    accentClass: 'text-amber-900',
    underlineColor: 'rgba(217, 119, 6, 0.72)',
    badgeBg: 'bg-amber-100 text-amber-900 border-amber-200',
  },
  'friend-clara': {
    id: 'friend-clara',
    name: 'Clara',
    accentClass: 'text-emerald-900',
    underlineColor: 'rgba(5, 150, 105, 0.65)',
    badgeBg: 'bg-emerald-100 text-emerald-900 border-emerald-200',
  },
  'friend-marcus': {
    id: 'friend-marcus',
    name: 'Marcus',
    accentClass: 'text-sky-900',
    underlineColor: 'rgba(2, 132, 199, 0.65)',
    badgeBg: 'bg-sky-100 text-sky-900 border-sky-200',
  },
};

const FALLBACK_COLORS = [
  {
    accentClass: 'text-violet-900',
    underlineColor: 'rgba(124, 58, 237, 0.65)',
    badgeBg: 'bg-violet-100 text-violet-900 border-violet-200',
  },
  {
    accentClass: 'text-rose-900',
    underlineColor: 'rgba(225, 29, 72, 0.65)',
    badgeBg: 'bg-rose-100 text-rose-900 border-rose-200',
  },
];

export function getAuthorMeta(authorId: string, roster?: Roster): AuthorMeta {
  const preset = AUTHOR_PRESETS[authorId];
  if (preset) return preset;

  let hash = 0;
  for (let i = 0; i < authorId.length; i++) {
    hash = (hash * 31 + authorId.charCodeAt(i)) | 0;
  }
  const palette = FALLBACK_COLORS[Math.abs(hash) % FALLBACK_COLORS.length];

  // A reader's own notes should use their chosen profile name/colour, not the
  // generated device id or an older anonymous id.
  const ownIds = new Set(getOwnUserIds());
  ownIds.add(getClientUserId());
  if (ownIds.has(authorId)) {
    const profile = getProfile();
    const color = profile?.color ?? '#B45309';
    return {
      id: authorId,
      name: profile?.display_name ?? 'You',
      ...palette,
      underlineColor: hexToRgba(color, 0.65) ?? palette.underlineColor,
      color,
      badgeStyle: {
        backgroundColor: hexToRgba(color, 0.12) ?? 'transparent',
        color,
        borderColor: hexToRgba(color, 0.35) ?? 'transparent',
      },
    };
  }

  const entry = roster?.[authorId];
  const rosterName = entry?.display_name?.trim();
  if (entry && rosterName) {
    const color = entry.color;
    return {
      id: authorId,
      name: rosterName,
      ...palette,
      underlineColor: hexToRgba(color, 0.65) ?? palette.underlineColor,
      color,
      badgeStyle: {
        backgroundColor: hexToRgba(color, 0.12) ?? 'transparent',
        color,
        borderColor: hexToRgba(color, 0.35) ?? 'transparent',
      },
    };
  }

  return {
    id: authorId,
    name: authorId.replace(/^friend-/, ''),
    ...palette,
  };
}

/**
 * Extract a deterministic CTS anchor from a CanonicalDocument block and character offsets.
 * Normalizes reversed or out-of-bounds offsets and returns null for empty ranges.
 */
export function extractCtsAnchor(
  doc: CanonicalDocument,
  blockIndex: number,
  startOffset: number,
  endOffset: number,
  contextChars = 32
): SyncedAnnotationAnchor | null {
  const block =
    doc.blocks.find((b) => b.block_index === blockIndex) ?? doc.blocks[blockIndex];
  if (!block) return null;

  const text = block.text;
  const len = text.length;
  if (len === 0) return null;

  const rawStart = Number.isFinite(startOffset) ? Math.floor(startOffset) : 0;
  const rawEnd = Number.isFinite(endOffset) ? Math.floor(endOffset) : 0;

  const start = Math.max(0, Math.min(len, Math.min(rawStart, rawEnd)));
  const end = Math.max(0, Math.min(len, Math.max(rawStart, rawEnd)));
  if (start >= end) return null;

  const safeContext = Math.max(0, Math.floor(contextChars));
  const prefixStart = Math.max(0, start - safeContext);
  const suffixEnd = Math.min(len, end + safeContext);

  return {
    source_cts_hash: doc.cts_hash,
    block_index: block.block_index,
    start_offset: start,
    end_offset: end,
    relative_progress: doc.total_blocks > 0 ? block.block_index / doc.total_blocks : 0,
    exact: text.slice(start, end),
    prefix: text.slice(prefixStart, start),
    suffix: text.slice(end, suffixEnd),
  };
}

/**
 * Downsample audio amplitude samples into a fixed-length Uint8Array (default 64 bytes)
 * of peak amplitudes quantized to 0..255.
 */
export function downsampleWaveformPeaks(
  samples: Float32Array | ArrayLike<number>,
  targetBins = 64
): Uint8Array {
  const bins = Math.max(1, Math.floor(targetBins));
  const out = new Uint8Array(bins);
  const len = samples.length;
  if (len === 0) return out;

  for (let i = 0; i < bins; i++) {
    const start = Math.floor((i * len) / bins);
    const end = Math.max(start + 1, Math.floor(((i + 1) * len) / bins));
    let peak = 0;
    for (let j = start; j < end && j < len; j++) {
      const v = Math.abs(samples[j]);
      if (v > peak) peak = v;
    }
    const clamped = Math.max(0, Math.min(1, peak));
    out[i] = Math.round(clamped * 255);
  }

  return out;
}

/**
 * Compute the vertical scroll delta needed to keep an annotated line visible
 * above a virtual keyboard and floating composer dock.
 */
export function computeKeyboardScrollDelta(
  selectionBottom: number,
  visualViewportHeight: number,
  visualViewportOffsetTop: number,
  dockHeight: number,
  padding = 16
): number {
  const safeBottom = visualViewportOffsetTop + visualViewportHeight - dockHeight - padding;
  if (selectionBottom > safeBottom) {
    return Math.ceil(selectionBottom - safeBottom);
  }
  return 0;
}

/**
 * Sniff container MIME type from the first 12 bytes of an audio buffer.
 */
export function sniffAudioMimeType(
  buffer: ArrayBuffer,
  fallback = 'audio/webm;codecs=opus'
): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 12) {
    // RIFF....WAVE
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x41 &&
      bytes[10] === 0x56 &&
      bytes[11] === 0x45
    ) {
      return 'audio/wav';
    }
    // EBML / WebM
    if (
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    ) {
      return 'audio/webm';
    }
    // MP4 ftyp
    if (
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    ) {
      return 'audio/mp4';
    }
  }
  return fallback;
}

/**
 * Synthesize a short valid 16-bit mono PCM WAV voice note for headless/blocked mic fallback.
 */
export function synthesizeWavVoiceNote(
  durationSeconds = 3,
  sampleRate = 8000
): {
  buffer: ArrayBuffer;
  mimeType: 'audio/wav';
  durationMs: number;
  waveformPeaks: Uint8Array;
} {
  const totalSamples = Math.max(1, Math.floor(durationSeconds * sampleRate));
  const dataBytes = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  const floatSamples = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const envelope =
      Math.sin(Math.PI * (i / totalSamples)) *
      (0.45 + 0.35 * Math.sin(2 * Math.PI * 2.5 * t));
    const tone =
      0.5 * Math.sin(2 * Math.PI * 261.63 * t) +
      0.3 * Math.sin(2 * Math.PI * 329.63 * t) +
      0.2 * Math.sin(2 * Math.PI * 392.0 * t);
    const sample = Math.max(-1, Math.min(1, tone * envelope * 0.65));
    floatSamples[i] = sample;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }

  return {
    buffer,
    mimeType: 'audio/wav',
    durationMs: Math.round(durationSeconds * 1000),
    waveformPeaks: downsampleWaveformPeaks(floatSamples, 64),
  };
}

/**
 * Compute total pages in a CSS multi-column container from its scrollWidth,
 * measured pageWidth, and column gap.
 */
export function computePageCount(
  scrollWidth: number,
  pageWidth: number,
  pageGap: number
): number {
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 1;
  const gap = Math.max(0, Number.isFinite(pageGap) ? pageGap : 0);
  const sw = Math.max(0, Number.isFinite(scrollWidth) ? scrollWidth : 0);
  if (sw <= pageWidth + 1) return 1;
  return Math.max(1, Math.round((sw + gap) / (pageWidth + gap)));
}

export type TapZone = 'prev' | 'center' | 'next';

/**
 * Classify a horizontal tap coordinate into left (22%), center (56%), or right (22%).
 */
export function classifyTapZone(clientX: number, viewportWidth: number): TapZone {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return 'center';
  const ratio = clientX / viewportWidth;
  if (ratio < 0.22) return 'prev';
  if (ratio > 0.78) return 'next';
  return 'center';
}

function isEpigraphLikeBlocks(blocks: CanonicalBlock[] | undefined): boolean {
  if (!blocks || blocks.length === 0) return false;
  const nonEmpty = blocks.filter((b) => b.text.trim().length > 0);
  if (nonEmpty.length === 0 || nonEmpty.length > 3) return false;
  if (blocks.some((b) => b.kind === 'image')) return false;
  const totalLen = nonEmpty.reduce((sum, b) => sum + b.text.length, 0);
  if (totalLen >= 450) return false;
  const combined = nonEmpty.map((b) => b.text.trim()).join(' ');
  return (
    nonEmpty.some((b) => b.kind === 'blockquote') ||
    /^[“"‘']/.test(combined) ||
    /[—–]|--/.test(combined)
  );
}

function isFrontMatterLikeBlocks(
  chapterIndex: number,
  blocks: CanonicalBlock[] | undefined
): boolean {
  if (chapterIndex !== 0 || !blocks || blocks.length === 0) return false;
  const nonEmpty = blocks.filter((b) => b.text.trim().length > 0);
  if (nonEmpty.length > 4) return false;
  return !nonEmpty.some((b) => /^Chapter\b/i.test(b.text.trim()));
}

/**
 * Ensure chapter and TOC titles never display a stuffed first sentence of prose.
 */
export function sanitizeChapterTitle(
  rawTitle: string | undefined,
  chapterIndex: number,
  chapterBlocks?: CanonicalBlock[]
): string {
  const trimmed = (rawTitle ?? '').trim();
  const fallbackLabel = isEpigraphLikeBlocks(chapterBlocks)
    ? 'Epigraph'
    : isFrontMatterLikeBlocks(chapterIndex, chapterBlocks)
      ? 'Front Matter'
      : `Chapter ${chapterIndex + 1}`;

  if (!trimmed) return fallbackLabel;

  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  const startsWithQuote = /^[“"‘']/.test(trimmed);
  const isStructuralPrefix =
    /^(Chapter|Part|Book|Section|Prologue|Epilogue|Appendix|Introduction|Preface)\b/i.test(
      trimmed
    );

  const isProseStuffed =
    (startsWithQuote && trimmed.length > 30) ||
    trimmed.length > 75 ||
    (wordCount >= 10 && /[.!?…"”]$/.test(trimmed) && !isStructuralPrefix);

  if (isProseStuffed) {
    if (startsWithQuote || /[—–]|--/.test(trimmed) || isEpigraphLikeBlocks(chapterBlocks)) {
      return 'Epigraph';
    }
    return fallbackLabel;
  }

  return trimmed;
}

/** True when a chapter title is only the start of its own first line, copied or cut off. */
export function isTitleEchoOfOpening(
  title: string | undefined,
  blocks: CanonicalBlock[]
): boolean {
  const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const wanted = words(title ?? '');
  const first = blocks.find((b) => b.text.trim().length > 0);
  // Short real titles ("Home") may well begin a first line; a copied sentence is longer.
  return wanted.length >= 12 && Boolean(first) && words(first!.text).startsWith(wanted);
}

/**
 * Classify whether a chapter is an epigraph or title-page front matter for centered framing.
 */
export function classifyFrontMatterChapter(
  chapterTitle: string | undefined,
  blocks: CanonicalBlock[]
): 'epigraph' | 'title_page' | null {
  if (blocks.length === 0) return null;
  const hasImages = blocks.some((b) => b.kind === 'image');
  const nonEmpty = blocks.filter((b) => b.text.trim().length > 0);
  const totalLen = nonEmpty.reduce((sum, b) => sum + b.text.length, 0);
  const firstText = nonEmpty[0]?.text.trim() ?? '';

  // A lone sentence with its source, no quotation marks: the importer titled the
  // chapter from the sentence itself.
  const isQuotedSentence =
    !hasImages &&
    nonEmpty.length >= 2 &&
    nonEmpty.length <= 3 &&
    totalLen < 450 &&
    nonEmpty[0].kind !== 'heading' &&
    firstText.split(/\s+/).length >= 8 &&
    /[.!?…]$/.test(firstText) &&
    nonEmpty[nonEmpty.length - 1].text.trim().length <= 60 &&
    isTitleEchoOfOpening(chapterTitle, blocks);

  if (
    isQuotedSentence ||
    chapterTitle === 'Epigraph' ||
    (!hasImages &&
      nonEmpty.length > 0 &&
      nonEmpty.length <= 3 &&
      totalLen < 450 &&
      (nonEmpty.some((b) => b.kind === 'blockquote') ||
        /^[“"‘']/.test(firstText) ||
        nonEmpty.some((b) => b.text.includes('—'))))
  ) {
    return 'epigraph';
  }

  if (
    /^(Front Matter|Title Page|Half Title|Dedication|Copyright)$/i.test(
      (chapterTitle ?? '').trim()
    ) ||
    (!hasImages &&
      nonEmpty.length > 0 &&
      nonEmpty.length <= 5 &&
      totalLen < 320 &&
      nonEmpty.every((b) => b.text.length < 160) &&
      !blocks.some((b) => b.kind === 'list_item' || b.kind === 'pre'))
  ) {
    return 'title_page';
  }

  return null;
}

export interface FocusTarget {
  chapterIndex: number;
  blockIndex: number;
}

/**
 * The block a focus jump may land on, or null when `blockIndex` is not a finite non-negative
 * integer naming a block in `doc`. The chapter always comes from the document, never the caller.
 */
export function resolveFocusTarget(
  doc: Pick<CanonicalDocument, 'blocks'> | null | undefined,
  blockIndex: unknown
): FocusTarget | null {
  if (!doc || typeof blockIndex !== 'number' || !Number.isInteger(blockIndex) || blockIndex < 0) {
    return null;
  }
  const block = doc.blocks.find((b) => b.block_index === blockIndex);
  if (!block || !Number.isInteger(block.chapter_index)) return null;
  return { chapterIndex: block.chapter_index, blockIndex: block.block_index };
}

/**
 * Focuses a validated block and, when `broadcast` is given, shares the jump with the circle.
 * An invalid block does nothing at all. Returns whether the jump happened.
 */
export function applyHostFocus(
  doc: Pick<CanonicalDocument, 'blocks'> | null | undefined,
  blockIndex: unknown,
  exact: unknown,
  focus: (chapterIndex: number, blockIndex: number) => void,
  broadcast?: (payload: { chapterIndex: number; blockIndex: number; exact?: string }) => void
): boolean {
  const target = resolveFocusTarget(doc, blockIndex);
  if (!target) return false;
  focus(target.chapterIndex, target.blockIndex);
  broadcast?.({ ...target, ...(typeof exact === 'string' ? { exact } : {}) });
  return true;
}

/**
 * True when `targetBlockIndex` lies past the reader's high-water block, i.e. text this reader
 * has not reached yet. A block at the watermark counts as reached.
 */
export function isAheadOfWatermark(targetBlockIndex: number, highWaterBlock: number): boolean {
  return targetBlockIndex > highWaterBlock;
}

export type FocusJumpDecision = 'jump' | 'confirm';

/**
 * Whether a focus jump may happen at once. Only a jump that would switch the shield off for a
 * block past the watermark needs the reader's confirmation. Everything else jumps as before.
 */
export function decideFocusJump(
  shieldOn: boolean,
  targetBlockIndex: number,
  highWaterBlock: number
): FocusJumpDecision {
  return shieldOn && isAheadOfWatermark(targetBlockIndex, highWaterBlock) ? 'confirm' : 'jump';
}
