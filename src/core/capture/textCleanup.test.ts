import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import { hasCapturedText, repairCapturedText } from './textCleanup';

describe('repairCapturedText examples', () => {
  it('joins words hyphenated across a single line break', () => {
    expect(repairCapturedText('exam-\nple')).toBe('example');
    expect(repairCapturedText('the exam-\n  ple was hard')).toBe('the example was hard');
    expect(repairCapturedText('exam\u00AD\nple')).toBe('example');
    expect(repairCapturedText('exam\u00ADple')).toBe('example');
  });

  it('collapses single line breaks and whitespace runs to single spaces', () => {
    expect(repairCapturedText('hello\nworld')).toBe('hello world');
    expect(repairCapturedText('hello   \t  world')).toBe('hello world');
    expect(repairCapturedText('  hello world  ')).toBe('hello world');
    expect(repairCapturedText('hello\r\nworld')).toBe('hello world');
  });

  it('preserves actual paragraph breaks as exactly one blank line', () => {
    expect(repairCapturedText('first para\n\nsecond para')).toBe('first para\n\nsecond para');
    expect(repairCapturedText('first para\n\n\n\nsecond para')).toBe('first para\n\nsecond para');
    expect(repairCapturedText('first\n  \nsecond')).toBe('first\n\nsecond');
    // A hyphen before a paragraph break is punctuation, not a wrapped word.
    expect(repairCapturedText('well-\n\nknown')).toBe('well-\n\nknown');
  });

  it('straightens curly quotes and dashes and drops soft hyphens', () => {
    expect(repairCapturedText('\u201Chello\u201D \u2014 it\u2019s fine')).toBe('"hello" - it\'s fine');
    expect(repairCapturedText('a\u2013b\u2212c')).toBe('a-b-c');
    expect(repairCapturedText('soft\u00ADhyphen')).toBe('softhyphen');
  });

  it('handles empty and whitespace-only text safely', () => {
    expect(repairCapturedText('')).toBe('');
    expect(repairCapturedText('   \n\t  ')).toBe('');
    expect(repairCapturedText('\u00AD\uFEFF')).toBe('');
    expect(hasCapturedText('  \n ')).toBe(false);
    expect(hasCapturedText(' x ')).toBe(true);
  });
});

describe('repairCapturedText properties', () => {
  const alphabet = fc.constantFrom(
    'a', 'b', 'word', ' ', '  ', '\t', '\n', '\n\n', '\r\n', '-',
    '\u201C', '\u201D', '\u2018', '\u2019', '\u2014', '\u2013', '\u00AD', '\uFEFF', '\u200B'
  );
  const textArb = fc.stringOf(alphabet, { minLength: 0, maxLength: 60 });

  it('is idempotent for arbitrary captured text', () => {
    fc.assert(
      fc.property(textArb, (text) => {
        const once = repairCapturedText(text);
        expect(repairCapturedText(once)).toBe(once);
      }),
      PBT_OPTIONS
    );
  });

  it('normalizes structure: trimmed, no soft hyphens/CR/tabs, no 3+ newlines, no double spaces', () => {
    fc.assert(
      fc.property(textArb, (text) => {
        const result = repairCapturedText(text);
        expect(result).toBe(result.trim());
        expect(result).not.toContain('\u00AD');
        expect(result).not.toContain('\r');
        expect(result).not.toContain('\t');
        expect(result).not.toMatch(/\n{3,}/);
        expect(result).not.toContain('  ');
        for (const line of result.split('\n')) {
          expect(line).toBe(line.trim());
        }
        if (result.length > 0) {
          expect(result.trim().length).toBeGreaterThan(0);
        }
      }),
      PBT_OPTIONS
    );
  });

  it('returns empty exactly for whitespace/punctuation-noise-only input', () => {
    fc.assert(
      fc.property(
        fc.stringOf(fc.constantFrom(' ', '\t', '\n', '\r', '\u00A0', '\uFEFF', '\u00AD'), {
          minLength: 0,
          maxLength: 30,
        }),
        (text) => {
          expect(repairCapturedText(text)).toBe('');
        }
      ),
      PBT_OPTIONS
    );
  });
});