import { describe, expect, it } from 'vitest';
import {
  chunkTextForSupertonic,
  normalizeTextForSupertonic,
  wrapSupertonicChunk,
} from './supertonicText';

describe('normalizeTextForSupertonic', () => {
  it('normalizes smart quotes, non-breaking spaces, control chars, and whitespace', () => {
    const raw = '  “It’s late—very late…”\u00A0she\twhispered.\u0007  ';
    expect(normalizeTextForSupertonic(raw)).toBe('"It\'s late—very late…" she whispered.');
  });

  it('returns an empty string for blank input', () => {
    expect(normalizeTextForSupertonic('  \t\u0000  ')).toBe('');
  });
});

describe('chunkTextForSupertonic', () => {
  it('keeps short sentences as a single chunk', () => {
    const sentence = 'It was a quiet evening by the river.';
    expect(chunkTextForSupertonic(sentence, 260)).toEqual([sentence]);
  });

  it('splits long sentences at clause boundaries without dropping words', () => {
    const long =
      'Beneath the lighthouse floor lay a vaulted cellar lined with cedar chests, ' +
      'each sealed with beeswax and stamped with the emblem of the glassmakers guild, ' +
      'holding forty-two bound notebooks chronicling every sunken bell in the archipelago, ' +
      'and the final entry revealed a secret kept for generations by the harbor keepers.';
    const chunks = chunkTextForSupertonic(long, 120);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120);
    }
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(long);
  });

  it('falls back to word boundaries when no punctuation is available', () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const chunks = chunkTextForSupertonic(words, 50);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(50);
    }
    expect(chunks.join(' ')).toBe(words);
  });

  it('wraps chunks in Supertonic language tags', () => {
    expect(wrapSupertonicChunk('Hello world.', 'en')).toBe('<en>Hello world.</en>');
  });
});
