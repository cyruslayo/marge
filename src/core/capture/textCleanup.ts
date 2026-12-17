/**
 * Cleanup for text that arrived from speech-to-text, OCR, or a share sheet.
 *
 * Speech and OCR engines emit line-wrapped text: words split across lines
 * with a trailing hyphen, curly quotes, soft hyphens, and runs of stray
 * whitespace. `repairCapturedText` tidies that surface noise without
 * guessing at meaning: it never splits a quote from a note (the caller
 * owns that decision), never truncates, and never throws on empty or
 * whitespace-only input. It is idempotent, so re-running it on its own
 * output (e.g. a draft repaired on arrival and again at save time) is a
 * no-op.
 *
 * What it does:
 * - joins a word hyphenated across a single line break ("exam-" + newline
 *   + "ple"), including the soft-hyphen variant;
 * - collapses single line breaks and runs of spaces/tabs to one space,
 *   but preserves actual paragraph breaks (blank lines) as exactly "\n\n";
 * - straightens curly quotes and apostrophes, and normalizes the common
 *   dash code points to "-";
 * - drops soft hyphens, zero-width characters, BOMs, and other control
 *   characters (except newline and tab, which are handled above);
 * - trims both ends.
 *
 * What it does not do: strip HTML, split quote vs note, spell-correct, or
 * impose any length limit (limits live in capture.ts / inbox.ts).
 */

const SOFT_HYPHEN = '\u00AD';
const PARAGRAPH_PLACEHOLDER = '\u0000\u0001PARA\u0001\u0000';

/** Straighten curly quotes/apostrophes and normalize dash code points to "-". */
function normalizePunctuation(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC\u02B9]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
    // Hyphen, non-breaking hyphen, figure/en/em/horizontal dashes, minus sign.
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-');
}

/**
 * Join words hyphenated across a single line break. A blank line after the
 * hyphen is a paragraph break, not a wrapped word, so it is left alone:
 * "well-" + blank line + "known" keeps its hyphen and paragraph break.
 */
function joinHyphenatedLineBreaks(text: string): string {
  return text
    .replace(new RegExp('(\\p{L})' + SOFT_HYPHEN + '[ \\t]*\\n[ \\t]*(\\p{L})', 'gu'), '$1$2')
    .replace(/(\p{L})-[ \t]*\n[ \t]*(\p{L})/gu, '$1$2');
}

/**
 * Repair captured text (OCR / transcript / shared snippet) as described in
 * the module docstring above. Returns '' for empty or whitespace-only
 * input, and '' for non-string input at runtime (defensive; the typed
 * signature requires a string).
 */
export function repairCapturedText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';

  let result = text.replace(/\uFEFF/g, '');

  // Join a word split by a soft hyphen at a line wrap first; a soft
  // hyphen elsewhere (or at a wrap before a paragraph break) is simply
  // dropped below. Tab and newline survive the control sweep.
  result = result.replace(
    new RegExp('(\\p{L})' + SOFT_HYPHEN + '[ \\t]*\\n[ \\t]*(\\p{L})', 'gu'),
    '$1$2'
  );
  result = result.replace(new RegExp(SOFT_HYPHEN + '[ \\t]*\\n[ \\t]*', 'g'), '\n');
  result = result
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B\u00AD]/g, '')
    .replace(/\r\n|\r/g, '\n');

  result = normalizePunctuation(result);
  result = joinHyphenatedLineBreaks(result);

  // Protect paragraph breaks (two or more newlines), collapse each
  // paragraph's internal wraps/runs of whitespace to single spaces, then
  // restore exactly one blank line between paragraphs.
  result = result.replace(/[ \t]*\n[ \t]*(?:\n[ \t]*)+/g, PARAGRAPH_PLACEHOLDER);

  const paragraphs = result
    .split(PARAGRAPH_PLACEHOLDER)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter((paragraph) => paragraph.length > 0);

  return paragraphs.join('\n\n');
}

/** True when the text has any non-whitespace content after repair. */
export function hasCapturedText(text: string): boolean {
  return repairCapturedText(text).length > 0;
}