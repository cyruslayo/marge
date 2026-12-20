// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import { computeOffsetInBlock, domPositionAtOffset, rangeForOffsets } from './domOffsets';
import { findReadAloudStart, firstVisibleOffset, pageForLeft } from './readAloudFollow';
import { sentenceIndexAt, splitSentences, wordSpanAt, wordStartAt } from './readAloudText';
import type { NeuralAudioCallbacks } from './neuralAudioPlayer';
import {
  useReadAloud,
  type KokoroEngineAdapter,
  type NeuralPlayerLike,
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
    onend: (() => void) | null;
    onerror: ((e: unknown) => void) | null;
    onboundary: ((e: { name: string; charIndex: number }) => void) | null;
  }
  let spoken: FakeUtterance[];

  beforeEach(() => {
    spoken = [];
    class Utterance {
      text: string;
      rate = 1;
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
      getVoices: () => [],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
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
});

describe('useReadAloud (Kokoro neural TTS)', () => {
  interface FakeUtterance {
    text: string;
    rate: number;
    onend: (() => void) | null;
    onerror: ((e: unknown) => void) | null;
    onboundary: ((e: { name: string; charIndex: number }) => void) | null;
  }

  let spoken: FakeUtterance[];
  let activeCallbacks: NeuralAudioCallbacks | null;
  let player: NeuralPlayerLike;
  let synthesize: ReturnType<typeof vi.fn<KokoroEngineAdapter['synthesize']>>;
  let prefetch: ReturnType<typeof vi.fn<KokoroEngineAdapter['prefetch']>>;
  let adapter: KokoroEngineAdapter;

  function block(index: number, text: string, kind = 'p'): CanonicalBlock {
    return { block_index: index, chapter_index: 0, kind, text } as unknown as CanonicalBlock;
  }

  const doc = {
    cts_hash: 'neural-book',
    blocks: [
      block(0, 'First one. Second one.'),
      block(1, '', 'image'),
      block(2, 'Third one.'),
    ],
  } as unknown as CanonicalDocument;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem('marge:read-aloud-download-consent', '1');
    spoken = [];
    activeCallbacks = null;
    class Utterance {
      text: string;
      rate = 1;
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
      getVoices: () => [],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    player = {
      unlock: vi.fn(),
      play: vi.fn((_pcm, _rate, cbs) => {
        activeCallbacks = cbs;
      }),
      pause: vi.fn(),
      resume: vi.fn(),
      stop: vi.fn(),
      dispose: vi.fn(),
    };
    synthesize = vi.fn(async () => ({ pcm: new Float32Array([0.1, 0.2]), sampleRate: 24000 }));
    prefetch = vi.fn();
    adapter = {
      isSupported: () => true,
      synthesize,
      prefetch,
      createPlayer: () => player,
    };
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  async function mountNeuralHook(onWord?: (b: number, c: number) => void) {
    const result: { current: ReturnType<typeof useReadAloud> | null } = { current: null };
    function Probe() {
      result.current = useReadAloud({ doc, onWord, kokoro: adapter });
      return null;
    }
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    return { result, unmount: () => act(async () => root.unmount()) };
  }

  it('defaults to Supertonic-3 Clara (supertonic:F1) when neural TTS is supported', async () => {
    const { result, unmount } = await mountNeuralHook();
    expect(result.current!.neuralSupported).toBe(true);
    expect(result.current!.voiceURI).toBe('supertonic:F1');
    expect(result.current!.kokoroVoices.length).toBe(10);
    await unmount();
  });

  it('synthesizes sentence by sentence, advances across blocks, and prefetches after settle delay', async () => {
    vi.useFakeTimers();
    try {
      const { result, unmount } = await mountNeuralHook();
      await act(async () => {
        result.current!.start(0, 0);
        await Promise.resolve();
      });
      expect(synthesize).toHaveBeenCalledWith(
        'First one.',
        'F1',
        1,
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      expect(player.unlock).toHaveBeenCalled();
      expect(player.play).toHaveBeenCalledTimes(1);
      // Lookahead starts immediately so the buffer is built while the first clip plays.
      expect(prefetch).toHaveBeenCalledWith('Second one.', 'F1', 1);
      expect(prefetch).toHaveBeenCalledWith('Third one.', 'F1', 1);

      await act(async () => {
        activeCallbacks!.onEnded();
        await Promise.resolve();
      });
      expect(synthesize).toHaveBeenCalledWith('Second one.', 'F1', 1, expect.any(Object));
      expect(prefetch).toHaveBeenLastCalledWith('Third one.', 'F1', 1);

      await act(async () => {
        activeCallbacks!.onEnded();
        await Promise.resolve();
      });
      expect(result.current!.activeBlockIndex).toBe(2);

      await act(async () => {
        activeCallbacks!.onEnded();
      });
      expect(result.current!.status).toBe('idle');
      await unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays cached clips synchronously without calling synthesize or showing loading', async () => {
    const cachedClip = { pcm: new Float32Array([0.2, -0.2]), sampleRate: 44100 };
    adapter.getCached = vi.fn(() => cachedClip);
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
    });
    expect(adapter.getCached).toHaveBeenCalledWith('First one.', 'F1', 1);
    expect(synthesize).not.toHaveBeenCalled();
    expect(player.play).toHaveBeenCalledWith(cachedClip.pcm, 44100, expect.any(Object));
    expect(result.current!.loadingMessage).toBeNull();
    await unmount();
  });

  it('prefetches with the new voice after switching mid-playback', async () => {
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    await act(async () => {
      result.current!.setVoice('supertonic:M1');
      await Promise.resolve();
    });
    expect(synthesize).toHaveBeenLastCalledWith('First one.', 'M1', 1, expect.any(Object));
    expect(prefetch).toHaveBeenCalledWith('Second one.', 'M1', 1);
    expect(prefetch).toHaveBeenCalledWith('Third one.', 'M1', 1);
    await unmount();
  });

  it('reports download progress with MB and phase and clears it once playback starts', async () => {
    let resolveSynth!: (clip: { pcm: Float32Array; sampleRate: number }) => void;
    let emitProgress!: (event: {
      progress: number;
      phase: 'downloading' | 'initializing';
      loadedBytes?: number;
      totalBytes?: number;
      device?: 'webgpu' | 'wasm';
    }) => void;
    synthesize.mockImplementation(
      (_text, _voice, _speed, opts) =>
        new Promise((resolve) => {
          resolveSynth = resolve;
          emitProgress = opts?.onProgress ?? (() => {});
        })
    );

    const { result, unmount } = await mountNeuralHook();
    await act(async () => result.current!.start(0, 0));
    await act(async () =>
      emitProgress({
        progress: 42,
        phase: 'downloading',
        loadedBytes: 137 * 1024 * 1024,
        totalBytes: 326 * 1024 * 1024,
      })
    );
    expect(result.current!.loadingProgress).toBe(42);
    expect(result.current!.loadingMessage).toBe('Downloading voice · 137/326 MB (42%)');

    await act(async () =>
      emitProgress({
        progress: 100,
        phase: 'initializing',
        loadedBytes: 326 * 1024 * 1024,
        totalBytes: 326 * 1024 * 1024,
        device: 'webgpu',
      })
    );
    expect(result.current!.loadingMessage).toBe('Initializing voice (GPU)…');

    await act(async () =>
      emitProgress({
        progress: 100,
        phase: 'initializing',
        device: 'wasm',
      })
    );
    expect(result.current!.loadingMessage).toBe('Initializing voice (CPU)…');

    await act(async () => {
      resolveSynth({ pcm: new Float32Array([0.1]), sampleRate: 24000 });
      await Promise.resolve();
    });
    expect(result.current!.loadingProgress).toBeNull();
    expect(result.current!.loadingMessage).toBeNull();
    expect(player.play).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('reports advancing word offsets during neural playback progress ticks', async () => {
    const onWord = vi.fn();
    const { result, unmount } = await mountNeuralHook(onWord);
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    activeCallbacks!.onProgress?.(0);
    activeCallbacks!.onProgress?.(0.5);
    activeCallbacks!.onProgress?.(0.9);
    expect(onWord).toHaveBeenNthCalledWith(1, 0, 0);
    expect(onWord).toHaveBeenNthCalledWith(2, 0, 5);
    expect(onWord).toHaveBeenNthCalledWith(3, 0, 9);
    await unmount();
  });

  it('pauses and resumes neural playback', async () => {
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    await act(async () => result.current!.pause());
    expect(result.current!.status).toBe('paused');
    expect(player.pause).toHaveBeenCalledTimes(1);

    await act(async () => result.current!.resume());
    expect(result.current!.status).toBe('playing');
    expect(player.resume).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('switches between Supertonic-3 and device voices mid-playback', async () => {
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    await act(async () => {
      result.current!.setVoice('supertonic:M1');
      await Promise.resolve();
    });
    expect(synthesize).toHaveBeenLastCalledWith('First one.', 'M1', 1, expect.any(Object));

    await act(async () => result.current!.setVoice(''));
    expect(spoken.at(-1)!.text).toBe('First one.');
    await unmount();
  });

  it('restarts the current sentence at the new speed when rate changes', async () => {
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    await act(async () => {
      result.current!.setRate(1.25);
      await Promise.resolve();
    });
    expect(synthesize).toHaveBeenLastCalledWith('First one.', 'F1', 1.25, expect.any(Object));
    await unmount();
  });

  it('merges consecutive sentences into one lookahead utterance and tracks the active sentence', async () => {
    vi.useFakeTimers();
    try {
      const cachedClip = { pcm: new Float32Array(44100 * 3), sampleRate: 44100 };
      const shortDoc = {
        cts_hash: 'merge-book',
        blocks: [block(0, 'Aa. Bb. Cc. Dd.')],
      } as unknown as CanonicalDocument;
      adapter.getCached = vi.fn(() => cachedClip);
      const enqueued: NeuralAudioCallbacks[] = [];
      player.enqueue = vi.fn((_pcm, _rate, cbs) => {
        enqueued.push(cbs);
        return true;
      });
      player.hasScheduled = vi.fn(() => false);
      const onWord = vi.fn();
      const result: { current: ReturnType<typeof useReadAloud> | null } = { current: null };
      function Probe() {
        result.current = useReadAloud({ doc: shortDoc, onWord, kokoro: adapter });
        return null;
      }
      const host = document.body.appendChild(document.createElement('div'));
      const root = createRoot(host);
      await act(async () => root.render(createElement(Probe)));
      await act(async () => result.current!.start(0, 0));
      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      // Sentences Bb, Cc and Dd are prefetched as one merged utterance.
      expect(prefetch).toHaveBeenCalledWith('Bb. Cc. Dd.', 'F1', 1);
      expect(enqueued).toHaveLength(1);
      await act(async () => {
        enqueued[0].onProgress?.(0.5);
      });
      // Halfway through 'Bb. Cc. Dd.' lands in sentence Cc (offset 9 in the block).
      expect(onWord).toHaveBeenLastCalledWith(0, 9);
      expect(result.current!.activeRange).toEqual({
        blockIndex: 0,
        chapterIndex: 0,
        start: 8,
        end: 11,
      });
      await act(async () => {
        enqueued[0].onEnded();
      });
      expect(result.current!.status).toBe('idle');
      await act(async () => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to Web Speech API if neural synthesis fails', async () => {
    synthesize.mockRejectedValueOnce(new Error('network down'));
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current!.engineError).toBe('Neural voice unavailable · using device voice');
    expect(spoken.at(-1)!.text).toBe('First one.');
    expect(result.current!.status).toBe('playing');
    await unmount();
  });

  it('asks once before downloading the ~200 MB model and starts after confirming', async () => {
    window.localStorage.removeItem('marge:read-aloud-download-consent');
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    expect(result.current!.downloadPromptOpen).toBe(true);
    expect(synthesize).not.toHaveBeenCalled();
    await act(async () => result.current!.confirmDownload());
    expect(window.localStorage.getItem('marge:read-aloud-download-consent')).toBe('1');
    expect(result.current!.downloadPromptOpen).toBe(false);
    expect(synthesize).toHaveBeenCalledWith('First one.', 'F1', 1, expect.any(Object));
    await unmount();
  });

  it('falls back to the system voice when the download prompt is declined', async () => {
    window.localStorage.removeItem('marge:read-aloud-download-consent');
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    expect(result.current!.downloadPromptOpen).toBe(true);
    await act(async () => result.current!.declineDownload());
    expect(result.current!.downloadPromptOpen).toBe(false);
    expect(result.current!.voiceURI).toBe('');
    expect(synthesize).not.toHaveBeenCalled();
    expect(spoken.at(-1)!.text).toBe('First one.');
    await unmount();
  });

  it('clears the voice cache through the adapter and stops playback', async () => {
    const clearCache = vi.fn(async () => {});
    adapter.clearCache = clearCache;
    const { result, unmount } = await mountNeuralHook();
    await act(async () => {
      result.current!.start(0, 0);
      await Promise.resolve();
    });
    await act(async () => result.current!.clearVoiceCache());
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(result.current!.status).toBe('idle');
    expect(player.stop).toHaveBeenCalled();
    await unmount();
  });

  it('pre-rolls a short first clip until the next chunk is cached before starting playback', async () => {
    vi.useFakeTimers();
    try {
      const longClip = { pcm: new Float32Array(24000 * 3), sampleRate: 24000 };
      let nextReady = false;
      adapter.getCached = vi.fn((text: string) =>
        text.startsWith('Second one.') && nextReady ? longClip : null
      );
      const enqueued: NeuralAudioCallbacks[] = [];
      player.enqueue = vi.fn((_pcm, _rate, cbs) => {
        enqueued.push(cbs);
        return true;
      });
      player.hasScheduled = vi.fn(() => false);
      const { result, unmount } = await mountNeuralHook();
      await act(async () => {
        result.current!.start(0, 0);
        await Promise.resolve();
      });
      expect(player.play).not.toHaveBeenCalled();
      expect(prefetch).toHaveBeenCalledWith('Second one.', 'F1', 1);
      nextReady = true;
      await act(async () => {
        vi.advanceTimersByTime(60);
      });
      expect(player.play).toHaveBeenCalledTimes(1);
      expect(enqueued).toHaveLength(1);
      await unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pre-schedules prefetched sentences gaplessly instead of restarting audio at boundaries', async () => {
    vi.useFakeTimers();
    try {
      const cachedClip = { pcm: new Float32Array(44100 * 3), sampleRate: 44100 };
      adapter.getCached = vi.fn(() => cachedClip);
      const enqueued: Array<{ callbacks: NeuralAudioCallbacks }> = [];
      player.enqueue = vi.fn((_pcm, _rate, callbacks) => {
        enqueued.push({ callbacks });
        return true;
      });
      let hasScheduled = true;
      player.hasScheduled = vi.fn(() => hasScheduled);
      const { result, unmount } = await mountNeuralHook();
      await act(async () => {
        result.current!.start(0, 0);
      });
      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      // Both following sentences are already cached, so the whole chain is scheduled on the timeline.
      expect(player.enqueue).toHaveBeenCalledTimes(2);
      expect(synthesize).not.toHaveBeenCalled();
      // Ending the first clip must not restart playback while the next clip is scheduled.
      await act(async () => {
        activeCallbacks!.onEnded();
        await Promise.resolve();
      });
      expect(synthesize).not.toHaveBeenCalled();
      await act(async () => {
        enqueued[0].callbacks.onStart?.();
        enqueued[0].callbacks.onEnded();
        await Promise.resolve();
      });
      expect(synthesize).not.toHaveBeenCalled();
      hasScheduled = false;
      await act(async () => {
        enqueued[1].callbacks.onEnded();
        await Promise.resolve();
      });
      expect(result.current!.status).toBe('idle');
      await unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
