// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import { computeOffsetInBlock, domPositionAtOffset, rangeForOffsets } from './domOffsets';
import { findReadAloudStart, firstVisibleOffset, pageForLeft } from './readAloudFollow';
import { sentenceIndexAt, splitSentences, wordSpanAt, wordStartAt } from './readAloudText';
import {
  READ_ALOUD_RATES,
  clampReadAloudPitch,
  isPreferredSystemVoice,
  sortSystemVoices,
  useReadAloud,
} from './useReadAloud';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('splitSentences', () => {
  it('returns trimmed sentence spans as offsets into the original text', () => {
    const text = '  It was late. Who is there? She waited!  Nobody answered';
    const spans = splitSentences(text);
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([
      'It was late.',
      'Who is there?',
      'She waited!',
      'Nobody answered',
    ]);
  });

  it('finds the sentence to speak from an offset', () => {
    const text = 'One two. Three four.';
    const spans = splitSentences(text);
    expect(sentenceIndexAt(spans, 0)).toBe(0);
    expect(sentenceIndexAt(spans, 8)).toBe(1); // the space between sentences
    expect(sentenceIndexAt(spans, 12)).toBe(1);
    expect(sentenceIndexAt(spans, text.length)).toBe(-1);
  });

  it('moves an offset back to the start of its word', () => {
    const text = 'alpha beta iron-gall';
    expect(wordStartAt(text, 0)).toBe(0);
    expect(wordStartAt(text, 2)).toBe(0);
    expect(wordStartAt(text, 6)).toBe(6);
    expect(wordStartAt(text, 8)).toBe(6);
    expect(wordStartAt(text, 16)).toBe(11);
  });

  it('returns the full word span around an offset, skipping whitespace gaps', () => {
    const text = 'alpha   beta, gamma.';
    expect(wordSpanAt(text, 0)).toEqual({ start: 0, end: 5 });
    expect(wordSpanAt(text, 2)).toEqual({ start: 0, end: 5 });
    expect(wordSpanAt(text, 6)).toEqual({ start: 8, end: 13 }); // gap advances to next word
    expect(wordSpanAt(text, 12)).toEqual({ start: 8, end: 13 }); // punctuation stays attached
    expect(wordSpanAt(text, text.length)).toEqual({ start: 14, end: 20 });
    expect(wordSpanAt('   ', 1)).toBeNull();
    expect(wordSpanAt('', 0)).toBeNull();
  });
});

describe('domPositionAtOffset', () => {
  function blockEl(html: string): HTMLElement {
    const el = document.createElement('p');
    el.innerHTML = html;
    document.body.appendChild(el);
    return el;
  }

  it('is the inverse of computeOffsetInBlock, skipping reader UI and counting <br>', () => {
    const el = blockEl('Hello <em>wide</em><sup data-cts-skip>1</sup> world<br>again');
    // block.text is "Hello wide world\nagain"
    for (const offset of [0, 3, 6, 9, 10, 12, 16, 17, 20]) {
      const pos = domPositionAtOffset(el, offset)!;
      expect(computeOffsetInBlock(el, pos.node, pos.offset)).toBe(offset);
    }
    expect(rangeForOffsets(el, 11, 16)!.toString()).toBe('world');
    expect(rangeForOffsets(el, 17, 22)!.toString()).toBe('again');
    el.remove();
  });
});

describe('page and visibility math', () => {
  it('maps a client x-coordinate to its page column', () => {
    expect(pageForLeft(100, 100, 432)).toBe(0);
    expect(pageForLeft(530, 100, 432)).toBe(0);
    expect(pageForLeft(531, 100, 432)).toBe(1);
    expect(pageForLeft(100 + 432 * 3, 100, 432)).toBe(3);
  });

  it('finds the first visible character by binary search', () => {
    expect(firstVisibleOffset(100, (i) => i >= 37)).toBe(37);
    expect(firstVisibleOffset(100, () => true)).toBe(0);
    expect(firstVisibleOffset(100, () => false)).toBe(100);
  });
});

describe('findReadAloudStart', () => {
  const STRIDE = 400;
  let restore: Array<() => void> = [];

  afterEach(() => {
    restore.forEach((fn) => fn());
    restore = [];
    document.body.innerHTML = '';
  });

  /** Lays text out 10px per character, `perPage` characters to a page column. */
  function layOut(article: HTMLElement, perPage: number) {
    const rect = (left: number, width = 10) =>
      ({ left, right: left + width, top: 0, bottom: 20, width, height: 20, x: left, y: 0 }) as DOMRect;
    const absolute = (node: Node, offset: number) => {
      const block = (node.parentElement as HTMLElement).closest<HTMLElement>('[data-block-index]')!;
      return Number(block.dataset.start) + computeOffsetInBlock(block, node, offset);
    };
    const leftOf = (char: number) => Math.floor(char / perPage) * STRIDE + (char % perPage) * 10;
    const originalRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function (this: Range) {
      return [rect(leftOf(absolute(this.startContainer, this.startOffset)))] as unknown as DOMRectList;
    };
    restore.push(() => {
      Range.prototype.getClientRects = originalRects;
    });
    article.getBoundingClientRect = () => rect(0, 0);
    article.querySelectorAll<HTMLElement>('[data-block-index]').forEach((el) => {
      const start = Number(el.dataset.start);
      const length = el.textContent!.length;
      el.getBoundingClientRect = () => {
        const left = leftOf(start);
        return rect(left, Math.max(10, leftOf(start + length - 1) + 10 - left));
      };
    });
  }

  function article(blocks: string[]): HTMLElement {
    const el = document.createElement('article');
    let start = 0;
    blocks.forEach((text, i) => {
      const p = document.createElement('p');
      p.dataset.blockIndex = String(i);
      p.dataset.start = String(start);
      p.textContent = text;
      start += text.length;
      el.appendChild(p);
    });
    document.body.appendChild(el);
    return el;
  }

  it('starts at the top of the visible page, part-way into a paragraph that began earlier', () => {
    // 30 characters fit on a page; block 1 runs from page 0 onto page 1.
    const el = article(['A'.repeat(20), 'one two three four five six seven']);
    layOut(el, 30);
    const point = findReadAloudStart(el, { mode: 'paginated', currentPage: 1, stride: STRIDE }, () => true);
    // Page 1 starts at absolute character 30, which is offset 10 of block 1.
    expect(point).toEqual({ blockIndex: 1, charOffset: 10 });
  });

  it('starts at a paragraph that begins on the visible page', () => {
    const el = article(['A'.repeat(20), 'B'.repeat(20), 'C'.repeat(20)]);
    layOut(el, 40);
    const point = findReadAloudStart(el, { mode: 'paginated', currentPage: 1, stride: STRIDE }, () => true);
    expect(point).toEqual({ blockIndex: 2, charOffset: 0 });
  });

  it('skips blocks that are not read aloud', () => {
    const el = article(['A'.repeat(50), 'B'.repeat(20)]);
    layOut(el, 40);
    const point = findReadAloudStart(
      el,
      { mode: 'paginated', currentPage: 1, stride: STRIDE },
      (index) => index !== 0
    );
    expect(point).toEqual({ blockIndex: 1, charOffset: 0 });
  });
});

describe('useReadAloud', () => {
  interface FakeUtterance {
    text: string;
    rate: number;
    pitch: number;
    volume: number;
    voice: SpeechSynthesisVoice | null;
    lang: string;
    onend: (() => void) | null;
    onerror: ((e: unknown) => void) | null;
    onboundary: ((e: { name: string; charIndex: number }) => void) | null;
  }
  let spoken: FakeUtterance[];
  let voiceList: SpeechSynthesisVoice[];

  function fakeVoice(
    voiceURI: string,
    name: string,
    localService: boolean,
    isDefault = false
  ): SpeechSynthesisVoice {
    return {
      voiceURI,
      name,
      localService,
      default: isDefault,
      lang: 'en-US',
    } as unknown as SpeechSynthesisVoice;
  }

  beforeEach(() => {
    spoken = [];
    voiceList = [];
    window.localStorage.clear();
    class Utterance {
      text: string;
      rate = 1;
      pitch = 1;
      volume = 1;
      onend = null;
      onerror = null;
      onboundary = null;
      voice = null;
      lang = '';
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
    vi.stubGlobal('speechSynthesis', {
      speak: (u: FakeUtterance) => spoken.push(u),
      cancel: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      getVoices: () => voiceList,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  function block(index: number, text: string, kind = 'p'): CanonicalBlock {
    return { block_index: index, chapter_index: 0, kind, text } as unknown as CanonicalBlock;
  }

  const doc = {
    cts_hash: 'book',
    blocks: [
      block(0, 'First one. Second one.'),
      block(1, '', 'image'),
      block(2, 'Third one.'),
    ],
  } as unknown as CanonicalDocument;

  async function mountHook(onWord?: (b: number, c: number) => void) {
    const result: { current: ReturnType<typeof useReadAloud> | null } = { current: null };
    function Probe() {
      result.current = useReadAloud({ doc, onWord });
      return null;
    }
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    return { result, unmount: () => act(async () => root.unmount()) };
  }

  it('speaks sentence by sentence, from a starting offset, across blocks', async () => {
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.start(0, 6));
    expect(spoken.at(-1)!.text).toBe('one.');
    expect(result.current!.activeRange).toMatchObject({ blockIndex: 0, start: 6, end: 10 });

    await act(async () => spoken.at(-1)!.onend!());
    expect(spoken.at(-1)!.text).toBe('Second one.');
    expect(result.current!.activeRange).toMatchObject({ blockIndex: 0, start: 11, end: 22 });

    // The image block is skipped.
    await act(async () => spoken.at(-1)!.onend!());
    expect(spoken.at(-1)!.text).toBe('Third one.');
    expect(result.current!.activeBlockIndex).toBe(2);

    await act(async () => spoken.at(-1)!.onend!());
    expect(result.current!.status).toBe('idle');
    expect(result.current!.activeRange).toBeNull();
    await unmount();
  });

  it('starts a page that opens mid-word at the start of that word', async () => {
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.start(0, 13));
    expect(spoken.at(-1)!.text).toBe('Second one.');
    await unmount();
  });

  it('reports spoken words as offsets into the block text', async () => {
    const onWord = vi.fn();
    const { result, unmount } = await mountHook(onWord);
    await act(async () => result.current!.start(0, 11));
    spoken.at(-1)!.onboundary!({ name: 'word', charIndex: 7 });
    expect(onWord).toHaveBeenCalledWith(0, 18);
    await unmount();
  });

  it('restarts the current sentence, from where it began, when the speed changes', async () => {
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.start(0, 6));
    await act(async () => result.current!.setRate(1.5));
    expect(spoken.at(-1)!.text).toBe('one.');
    expect(spoken.at(-1)!.rate).toBe(1.5);
    await act(async () => result.current!.setRate(1));
    await unmount();
  });

  it('moves by paragraph with next and previous', async () => {
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.start(0, 11));
    await act(async () => result.current!.nextBlock());
    expect(spoken.at(-1)!.text).toBe('Third one.');
    await act(async () => result.current!.prevBlock());
    expect(spoken.at(-1)!.text).toBe('First one.');
    await unmount();
  });

  it('applies pitch and finer speed steps to system utterances', async () => {
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.setPitch(0.94));
    await act(async () => result.current!.start(0, 0));
    expect(spoken.at(-1)!.pitch).toBe(0.94);
    expect(spoken.at(-1)!.rate).toBe(1);
    await act(async () => result.current!.setRate(1.1));
    expect(spoken.at(-1)!.rate).toBe(1.1);
    expect(spoken.at(-1)!.pitch).toBe(0.94);
    expect(window.localStorage.getItem('marge:read-aloud-pitch')).toBe('0.94');
    expect(READ_ALOUD_RATES).toContain(1.1);
    await unmount();
  });

  it('clamps pitch and restores per-voice tuning when switching voices', async () => {
    voiceList = [
      fakeVoice('local-1', 'Legacy Device Voice', true, true),
      fakeVoice('natural-1', 'Microsoft Aria Online (Natural)', false),
    ];
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.start(0, 0));
    await act(async () => result.current!.setVoice('local-1'));
    await act(async () => result.current!.setPitch(9));
    expect(result.current!.pitch).toBe(1.2);
    await act(async () => result.current!.setPitch(0.92));
    await act(async () => result.current!.setRate(1.25));
    await act(async () => result.current!.setVoice('natural-1'));
    await act(async () => result.current!.setPitch(1.05));
    await act(async () => result.current!.setVoice('local-1'));
    expect(result.current!.pitch).toBe(0.92);
    expect(result.current!.rate).toBe(1.25);
    expect(spoken.at(-1)!.voice?.voiceURI).toBe('local-1');
    expect(spoken.at(-1)!.pitch).toBe(0.92);
    expect(spoken.at(-1)!.rate).toBe(1.25);
    await unmount();
  });

  it('previews the tuned voice and then resumes the current sentence', async () => {
    const { result, unmount } = await mountHook();
    await act(async () => result.current!.start(0, 0));
    await act(async () => result.current!.setPitch(0.96));
    await act(async () => {
      result.current!.previewVoice();
    });
    expect(result.current!.previewing).toBe(true);
    expect(spoken.at(-1)!.text).toContain('The night was quiet');
    expect(spoken.at(-1)!.pitch).toBe(0.96);
    await act(async () => spoken.at(-1)!.onend!());
    expect(result.current!.previewing).toBe(false);
    expect(spoken.at(-1)!.text).toBe('First one.');
    await unmount();
  });

  it('ranks natural and online voices ahead of legacy local voices', () => {
    const legacy = fakeVoice('legacy', 'Microsoft George', true);
    const natural = fakeVoice('natural', 'Microsoft Aria Online (Natural)', false);
    const enhanced = fakeVoice('enhanced', 'Samantha (Enhanced)', true);
    expect(isPreferredSystemVoice(natural)).toBe(true);
    expect(isPreferredSystemVoice(legacy)).toBe(false);
    expect(sortSystemVoices([legacy, enhanced, natural])).toEqual([natural, enhanced, legacy]);
    expect(clampReadAloudPitch(0.5)).toBe(0.8);
    expect(clampReadAloudPitch(2)).toBe(1.2);
  });
});

