/**
 * Pure text normalization, chunking, and language wrapping helpers for
 * Supertonic-3 ONNX (`<en>...</en>`, max ~300 chars per synthesis chunk).
 */

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function normalizeTextForSupertonic(text: string): string {
  return text
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split long sentences cleanly at clause punctuation (`,`, `;`, `:`, `—`) or
 * word boundaries so every chunk stays safely under Supertonic-3's 300-char limit.
 */
export function chunkTextForSupertonic(text: string, maxChars = 260): string[] {
  const normalized = normalizeTextForSupertonic(text);
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars + 1);
    let splitAt = -1;

    // Prefer a natural pause boundary in the second half of the window.
    const minPauseIdx = Math.floor(maxChars * 0.35);
    for (let i = maxChars; i >= minPauseIdx; i -= 1) {
      const ch = window[i];
      if (ch === ';' || ch === ':' || ch === '—' || ch === '–' || ch === ',' || ch === '.' || ch === '!' || ch === '?') {
        splitAt = i + 1;
        break;
      }
    }

    // Fallback to the last whitespace boundary inside the window.
    if (splitAt === -1) {
      const spaceIdx = window.lastIndexOf(' ');
      if (spaceIdx > 0) splitAt = spaceIdx;
    }

    // Hard split only for a single unbroken token longer than maxChars.
    if (splitAt <= 0) {
      splitAt = maxChars;
    }

    const head = remaining.slice(0, splitAt).trim();
    if (head) chunks.push(head);
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

export function wrapSupertonicChunk(chunk: string, lang = 'en'): string {
  return `<${lang}>${chunk}</${lang}>`;
}
