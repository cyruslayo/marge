// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdReaderActive, noteReaderActivity, onReaderActive } from './readerActivity';

const MINUTE = 60_000;
let visibility: DocumentVisibilityState = 'visible';

function show(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('onReaderActive', () => {
  const seen: boolean[] = [];
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    seen.length = 0;
    stop = onReaderActive((active) => seen.push(active));
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('counts a page nobody touches for 15 minutes as left, and one touch as a return', () => {
    vi.advanceTimersByTime(14 * MINUTE);
    window.dispatchEvent(new Event('pointerdown'));
    vi.advanceTimersByTime(14 * MINUTE);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(MINUTE);
    expect(seen).toEqual([false]);
    window.dispatchEvent(new Event('scroll'));
    expect(seen).toEqual([false, true]);
  });

  it('forgives a short look at another app, not a long one', () => {
    show('hidden');
    vi.advanceTimersByTime(MINUTE - 1);
    show('visible');
    vi.advanceTimersByTime(MINUTE);
    expect(seen).toEqual([]);
    show('hidden');
    vi.advanceTimersByTime(MINUTE);
    expect(seen).toEqual([false]);
    show('visible');
    expect(seen).toEqual([false, true]);
  });

  it('never leaves during a conversation, and starts counting again after it', () => {
    const release = holdReaderActive();
    show('hidden');
    vi.advanceTimersByTime(120 * MINUTE);
    expect(seen).toEqual([]);
    release();
    release();
    expect(seen).toEqual([false]);
  });

  it('stays while the host turns the pages', () => {
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(10 * MINUTE);
      noteReaderActivity();
    }
    expect(seen).toEqual([]);
  });
});
