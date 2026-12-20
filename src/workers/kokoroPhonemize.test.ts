import { describe, expect, it, vi } from 'vitest';
import {
  encodePiperPhonemes,
  normalizeTextForKokoro,
  phonemizeForKokoro,
  phonemizeForPiper,
} from './kokoroPhonemize';

describe('normalizeTextForKokoro', () => {
  it('normalizes smart quotes, dashes, ellipsis, and whitespace', () => {
    const raw = '  “It’s late—very late…”\u00A0she\twhispered.\u0007  ';
    expect(normalizeTextForKokoro(raw)).toBe('"It\'s late, very late..." she whispered.');
  });

  it('normalizes en-dashes and collapses repeated spaces', () => {
    expect(normalizeTextForKokoro('pages 10 – 12   only')).toBe('pages 10, 12 only');
  });

  it('returns an empty string for blank or control-only input', () => {
    expect(normalizeTextForKokoro('  \u0000\u001F\t  ')).toBe('');
  });
});

describe('phonemizeForKokoro', () => {
  it('preserves punctuation pauses between phonemized prose chunks', async () => {
    const fakePhonemizer = vi.fn(async (chunk: string) => [`/${chunk.toLowerCase()}/`]);
    const result = await phonemizeForKokoro('Hello, world! Are you ready?', 'en-us', fakePhonemizer);
    expect(fakePhonemizer).toHaveBeenCalledTimes(3);
    expect(fakePhonemizer).toHaveBeenNthCalledWith(1, 'Hello', 'en-us');
    expect(fakePhonemizer).toHaveBeenNthCalledWith(2, 'world', 'en-us');
    expect(fakePhonemizer).toHaveBeenNthCalledWith(3, 'Are you ready', 'en-us');
    expect(result).toBe('/hello/, /woɹld/! /aɹe you ɹeady/?');
  });

  it('applies Kokoro IPA cleanups and respects the requested accent', async () => {
    const fakePhonemizer = vi.fn(async () => ['kəkˈoːɹoʊ', 're\u0303d']);
    const result = await phonemizeForKokoro('Kokoro read', 'en-gb', fakePhonemizer);
    expect(fakePhonemizer).toHaveBeenCalledWith('Kokoro read', 'en-gb');
    expect(result).toBe('kˈoʊkəɹoʊ ɹed');
  });

  it('returns an empty string without calling the phonemizer for empty text', async () => {
    const fakePhonemizer = vi.fn(async () => ['ignored']);
    expect(await phonemizeForKokoro('   ', 'en-us', fakePhonemizer)).toBe('');
    expect(fakePhonemizer).not.toHaveBeenCalled();
  });
});

describe('phonemizeForPiper & encodePiperPhonemes', () => {
  it('preserves raw eSpeak NG IPA without Kokoro substitutions', async () => {
    const fakePhonemizer = vi.fn(async (chunk: string) => [chunk === 'read' ? 'rˈiːd' : 'həˈloʊ']);
    const result = await phonemizeForPiper('hello, read!', 'en-us', fakePhonemizer);
    expect(result).toBe('həˈloʊ, rˈiːd!');
  });

  it('encodes IPA characters with BOS, PAD interleaving, NFD normalization, and EOS', () => {
    const map: Record<string, number[]> = {
      '^': [1],
      _: [0],
      $: [2],
      a: [14],
      '\u0303': [55],
      b: [15],
    };
    // Precomposed 'ã' (U+00E3) normalizes to 'a' + '\u0303' under NFD.
    const ids = encodePiperPhonemes('ãb?', map);
    expect(Array.from(ids)).toEqual([1n, 0n, 14n, 0n, 55n, 0n, 15n, 0n, 2n]);
  });
});
