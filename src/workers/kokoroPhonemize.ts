/**
 * Pure text normalization and English IPA phonemization helpers for Kokoro-82M.
 *
 * Kokoro expects IPA phoneme strings with punctuation tokens preserved so
 * prosody and pauses follow the author's sentence structure.
 */

export type PhonemizerFn = (chunk: string, lang: string) => Promise<string[]>;

const PUNCTUATION_SPLIT_RE = /([,.;:!?()[\]]+)/;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Normalize typographic punctuation, dashes, quotes, and whitespace into clean
 * plain text suitable for eSpeak NG phonemization.
 */
export function normalizeTextForKokoro(text: string): string {
  return text
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/\s*[\u2013\u2014]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanupPhonemes(ipa: string): string {
  return ipa
    .replace(/kəkˈoːɹoʊ/g, 'kˈoʊkəɹoʊ')
    .replace(/kəkˈɔːɹəʊ/g, 'kˈəʊkəɹəʊ')
    .replace(/ʲ/g, 'j')
    .replace(/r/g, 'ɹ')
    .replace(/x/g, 'k')
    .replace(/ɬ/g, 'l')
    .replace(/\u0303/g, '')
    .replace(/\s+([,.;:!?)\]])/g, '$1')
    .replace(/([(\[])\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

async function defaultPhonemizer(chunk: string, lang: string): Promise<string[]> {
  const { phonemize } = await import('phonemizer');
  return phonemize(chunk, lang);
}

/**
 * Convert raw prose into a Kokoro-compatible IPA phoneme string while preserving
 * punctuation boundaries for natural phrasing and pauses.
 */
export async function phonemizeForKokoro(
  text: string,
  lang: 'en-us' | 'en-gb',
  runPhonemizer: PhonemizerFn = defaultPhonemizer
): Promise<string> {
  const normalized = normalizeTextForKokoro(text);
  if (!normalized) return '';

  const parts = normalized.split(PUNCTUATION_SPLIT_RE);
  const out: string[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      // Punctuation separator captured by the split group.
      out.push(part);
      continue;
    }
    const trimmed = part.trim();
    if (!trimmed) continue;
    const result = await runPhonemizer(trimmed, lang);
    const joined = result.join(' ').trim();
    if (joined) {
      out.push(out.length > 0 && !/^[(\[]$/.test(out[out.length - 1]) ? ` ${joined}` : joined);
    }
  }

  return cleanupPhonemes(out.join(''));
}
