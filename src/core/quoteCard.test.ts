import { describe, expect, it } from 'vitest';
import {
  buildCardFilename,
  CARD_DIMENSIONS,
  CARD_THEMES,
  cardDimensions,
  formatHighlightCount,
  formatReadingMinutes,
  getCardPalette,
  wrapLines,
} from './quoteCard';

describe('wrapLines', () => {
  it('wraps on word boundaries without exceeding the line width', () => {
    const lines = wrapLines('The quick brown fox jumps over the lazy dog', 10, 99);
    expect(lines).toEqual(['The quick', 'brown fox', 'jumps over', 'the lazy', 'dog']);
    expect(lines.every((line) => line.length <= 10)).toBe(true);
  });

  it('adds an ellipsis when the text is truncated', () => {
    const lines = wrapLines('The quick brown fox jumps over the lazy dog', 10, 3);
    expect(lines).toHaveLength(3);
    expect(lines[2].endsWith('…')).toBe(true);
    expect(lines.every((line) => line.length <= 10)).toBe(true);
  });

  it('trims the final truncated line back to a word boundary', () => {
    // The third full line would be "jumps over" (10 chars), so "…" cannot simply be appended.
    const lines = wrapLines('The quick brown fox jumps over the lazy dog', 10, 3);
    expect(lines[2]).toBe('jumps…');
  });

  it('does not add an ellipsis when everything fits', () => {
    const lines = wrapLines('A short passage', 24, 4);
    expect(lines).toEqual(['A short passage']);
    expect(lines.join(' ')).not.toContain('…');
  });

  it('returns no lines for empty or whitespace-only input', () => {
    expect(wrapLines('', 20, 3)).toEqual([]);
    expect(wrapLines('   \n\t ', 20, 3)).toEqual([]);
    expect(wrapLines('anything', 20, 0)).toEqual([]);
  });

  it('respects explicit line breaks and skips blank lines', () => {
    expect(wrapLines('first line\n\nsecond line', 20, 4)).toEqual(['first line', 'second line']);
  });

  it('hard-breaks a word longer than the line width', () => {
    const lines = wrapLines('antidisestablishmentarianism', 8, 10);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((line) => line.length <= 8)).toBe(true);
  });

  it('honours a multiline quote across the line budget', () => {
    expect(wrapLines('one\ntwo\nthree', 20, 2)).toEqual(['one', 'two…']);
  });
});

describe('card dimensions and themes', () => {
  it('uses the 9:16 story size and the 4:5 post size', () => {
    expect(cardDimensions('story')).toEqual({ width: 1080, height: 1920 });
    expect(cardDimensions('post')).toEqual({ width: 1080, height: 1350 });
    expect(CARD_DIMENSIONS.story).toEqual({ width: 1080, height: 1920 });
  });

  it('defines a complete, distinct palette for each theme', () => {
    const keys = ['paper', 'sepia', 'night'] as const;
    for (const theme of keys) {
      const palette = CARD_THEMES[theme];
      expect(palette.background).toMatch(/^#[0-9a-f]{6}$/i);
      expect(palette.ink).toMatch(/^#[0-9a-f]{6}$/i);
      expect(palette.accent).toMatch(/^#[0-9a-f]{6}$/i);
      expect(palette.noteBackground).toMatch(/^#[0-9a-f]{6}$/i);
      expect(palette.label.length).toBeGreaterThan(0);
    }
    expect(CARD_THEMES.night.background).not.toBe(CARD_THEMES.paper.background);
    expect(CARD_THEMES.sepia.background).not.toBe(CARD_THEMES.night.background);
    expect(getCardPalette('night')).toBe(CARD_THEMES.night);
  });

  it('builds a safe, deterministic filename', () => {
    expect(buildCardFilename('quote', 'sepia', 'story', 'The Left Hand of Darkness')).toBe(
      'marge-quote-the-left-hand-of-darkness-sepia-story.png'
    );
    expect(buildCardFilename('finished', 'night', 'post', '  ')).toBe(
      'marge-finished-card-night-post.png'
    );
  });

  it('formats reading stats without false precision', () => {
    expect(formatHighlightCount(0)).toBe('0 highlights');
    expect(formatHighlightCount(1)).toBe('1 highlight');
    expect(formatHighlightCount(12)).toBe('12 highlights');
    expect(formatReadingMinutes(0)).toBe('');
    expect(formatReadingMinutes(42)).toBe('42 min');
    expect(formatReadingMinutes(60)).toBe('1h');
    expect(formatReadingMinutes(380)).toBe('6h 20m');
  });
});
