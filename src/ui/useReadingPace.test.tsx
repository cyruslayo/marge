// @vitest-environment happy-dom
/** What counts as reading, and what does not. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PACE_KEY, useReadingPace } from './useReadingPace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Options = Parameters<typeof useReadingPace>[0];
/** Three chapters of four 200-word pages. */
const PAGE = 200;
const START: Options = {
  ready: true,
  paused: false,
  unsure: false,
  mode: 'paginated',
  layout: 'a',
  chapter: 1,
  page: 0,
  pages: 4,
  ending: false,
  findWords: () => null,
};

let root: Root;
let options: Options;
let result: ReturnType<typeof useReadingPace>;
let wordsAt: ((o: Options) => number) | null;

function Probe(props: Options) {
  result = useReadingPace(props);
  return null;
}

const show = (patch: Partial<Options>) => {
  options = { ...options, ...patch };
  const shown = options;
  const findWords = () =>
    wordsAt ? wordsAt(shown) : ((shown.chapter - 1) * shown.pages + shown.page + (shown.ending ? 1 : 0)) * PAGE;
  act(() => root.render(<Probe {...shown} findWords={findWords} />));
};
const pass = (seconds: number) => act(() => void vi.advanceTimersByTime(seconds * 1000));
const learned = () => JSON.parse(window.localStorage.getItem(PACE_KEY) ?? 'null') as { words: number; ms: number } | null;
const scrollTo = (y: number) => {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true, writable: true });
  act(() => void window.dispatchEvent(new Event('scroll')));
};
const setVisible = (state: string) => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
};

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  wordsAt = null;
  options = START;
  root = createRoot(document.createElement('div'));
  scrollTo(0);
});
afterEach(() => {
  act(() => root.unmount());
  setVisible('visible');
  vi.useRealTimers();
});

describe('in Pages view', () => {
  it('learns from a page read and turned, and keeps the exact place', () => {
    show({});
    pass(100);
    expect(result.place).toEqual({ chapter: 1, words: 0 });
    show({ page: 1 });
    pass(1);
    expect(learned()).toEqual({ words: 200, ms: 100_000 });
    expect(result.place).toEqual({ chapter: 1, words: 200 });
    expect(result.wpm).toBeLessThan(230);
  });

  it('goes on into the next chapter and to the page after the last', () => {
    show({ page: 3 });
    pass(60);
    // The new chapter is counted a moment after it opens.
    show({ chapter: 2, page: 0, ready: false });
    show({ ready: true, layout: 'b' });
    pass(60);
    expect(learned()?.words).toBe(200);
    show({ page: 1 });
    pass(1);
    expect(learned()?.words).toBe(400);
    show({ page: 3 });
    pass(60);
    show({ ending: true, paused: true });
    pass(1);
    expect(learned()?.words).toBe(600);
  });

  it('does not learn from going back, jumping or flicking through', () => {
    show({ page: 2 });
    pass(60);
    show({ page: 1 });
    pass(60);
    show({ page: 3 });
    pass(60);
    show({ chapter: 3, page: 2 });
    pass(60);
    show({ chapter: 1, page: 0 });
    pass(2);
    show({ page: 1 });
    pass(2);
    show({ page: 2 });
    pass(1);
    expect(learned()).toBeNull();
  });

  it('takes several quick turns as one move, which is not reading', () => {
    show({});
    pass(60);
    show({ page: 1 });
    pass(0.1);
    show({ page: 2 });
    pass(1);
    expect(learned()).toBeNull();
  });

  it('leaves out time with something open over the page or the book out of sight', () => {
    show({});
    pass(30);
    show({ paused: true });
    pass(500);
    show({ paused: false });
    pass(10);
    setVisible('hidden');
    pass(500);
    setVisible('visible');
    pass(20);
    show({ page: 1 });
    pass(1);
    expect(learned()).toEqual({ words: 200, ms: 60_000 });
  });

  it('learns nothing while a voice is reading', () => {
    show({});
    pass(20);
    show({ unsure: true, paused: false });
    pass(40);
    show({ page: 1 });
    pass(60);
    show({ page: 2 });
    pass(30);
    expect(result.place?.words).toBe(400);
    show({ unsure: false });
    pass(30);
    show({ page: 3 });
    pass(1);
    expect(learned()).toBeNull();
  });

  it('skips a page with a note open beside it, and learns from the next', () => {
    show({});
    pass(25);
    show({ unsure: true });
    pass(40);
    show({ page: 1, unsure: false });
    pass(60);
    expect(learned()).toBeNull();
    show({ page: 2 });
    pass(1);
    expect(learned()).toEqual({ words: 200, ms: 60_000 });
  });

  it('spots a flicked page after a short one', () => {
    wordsAt = (o) => (o.page === 0 ? 0 : o.page * 200 - 160);
    show({});
    pass(20);
    show({ page: 1 });
    pass(2);
    show({ page: 2 });
    pass(1);
    expect(learned()).toBeNull();
  });

  it('starts a page again when new text sizes move the words, but not when only a picture loads', () => {
    show({});
    pass(30);
    show({ layout: 'picture' });
    pass(30);
    show({ page: 1 });
    pass(1);
    expect(learned()).toEqual({ words: 200, ms: 60_000 });
    pass(29);
    wordsAt = (o) => o.page * 150;
    show({ layout: 'bigger' });
    pass(60);
    expect(learned()?.words).toBe(200);
  });

  it('adds up short pages', () => {
    wordsAt = (o) => o.page * 30;
    show({});
    for (const page of [1, 2, 3]) {
      pass(10);
      show({ page });
    }
    pass(1);
    expect(learned()).toEqual({ words: 90, ms: 30_000 });
  });
});

describe('in Scroll view', () => {
  beforeEach(() => {
    wordsAt = () => Math.round(window.scrollY / 4);
    Object.defineProperty(document.documentElement, 'scrollHeight', { value: 50_000, configurable: true });
  });

  it('learns from reading down the page, small steps and glances back included', () => {
    show({ mode: 'scroll' });
    pass(20);
    scrollTo(200);
    pass(10);
    scrollTo(120);
    pass(10);
    scrollTo(500);
    pass(2);
    expect(learned()).toEqual({ words: 125, ms: 40_000 });
  });

  it('does not learn from scrolling far ahead', () => {
    show({ mode: 'scroll' });
    pass(600);
    scrollTo(1000);
    pass(0.2);
    scrollTo(9000);
    pass(5);
    expect(learned()).toBeNull();
  });
});
