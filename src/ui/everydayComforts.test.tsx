// @vitest-environment happy-dom
/** Small courtesies: the screen stays on, the theme follows the device, one flick is one page. */
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteSheet } from './NoteSheet';
import { DEFAULT_READER_PREFS, loadReaderPrefs, saveReaderPrefs, useShownTheme } from './readerPrefs';
import { usePageWheel } from './usePageWheel';
import { useWakeLock } from './useWakeLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const render = (node: React.ReactNode) => act(async () => root.render(node));

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the wheel in Pages view', () => {
  const turn = vi.fn();
  let clock = 0;
  function Pages({ enabled = true, page = 0 }: { enabled?: boolean; page?: number }) {
    const ref = useRef<HTMLElement | null>(null);
    // A new callback each time, as after a real turn.
    usePageWheel(ref, true, enabled, (delta) => turn(delta, page));
    return (
      <main ref={ref}>
        <div data-overflowing="" />
      </main>
    );
  }
  const wheel = (after: number, init: { deltaY?: number; deltaX?: number; ctrlKey?: boolean }, on = 'main') => {
    clock += after;
    const e = new Event('wheel', { bubbles: true, cancelable: true });
    const values = { deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, ...init, timeStamp: clock };
    for (const [key, value] of Object.entries(values)) Object.defineProperty(e, key, { value });
    host.querySelector(on)!.dispatchEvent(e);
    return e;
  };
  beforeEach(() => {
    turn.mockClear();
    clock += 10_000;
  });

  it('turns one page for a flick, even as it coasts on over the new page', async () => {
    await render(<Pages />);
    for (let delta = 60, i = 0; delta > 1; delta *= 0.93, i += 1) {
      wheel(delta > 4 ? 16 : 200, { deltaY: delta });
      if (i === 5) await render(<Pages page={1} />);
    }
    expect(turn).toHaveBeenCalledExactlyOnceWith(1, 0);
    for (const _ of [1, 2, 3]) wheel(turn.mock.calls.length > 1 ? 16 : 400, { deltaY: -60 });
    expect(turn.mock.calls).toEqual([[1, 0], [-1, 1]]);
  });

  it('turns one page for a hard flick whose events pile up while the page is busy', async () => {
    await render(<Pages />);
    for (let i = 0; i < 5; i += 1) wheel(16, { deltaY: 150 });
    wheel(200, { deltaY: 400 });
    expect(turn).toHaveBeenCalledTimes(1);
  });

  it('turns a page for each separate step of a mouse wheel', async () => {
    await render(<Pages />);
    for (const _ of [1, 2, 3]) wheel(200, { deltaY: 100 });
    expect(turn).toHaveBeenCalledTimes(3);
  });

  it('leaves zooming, wide tables and open sheets alone', async () => {
    await render(<Pages />);
    expect(wheel(500, { deltaY: 100, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(wheel(500, { deltaX: 100 }, '[data-overflowing]').defaultPrevented).toBe(false);
    await render(<Pages enabled={false} />);
    wheel(500, { deltaY: 100 });
    // Closing the sheet mid-flick does not let the rest of it through.
    await render(<Pages />);
    wheel(16, { deltaY: 60 });
    expect(turn).not.toHaveBeenCalled();
  });
});

describe('keeping the screen awake', () => {
  const locks: Array<{ released: boolean; release: () => Promise<void> }> = [];
  const request = vi.fn(async () => {
    const lock = { released: false, release: async () => void (lock.released = true) };
    locks.push(lock);
    return lock;
  });
  const show = (state: 'visible' | 'hidden') =>
    act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
  function Awake({ on = true, busy = false }: { on?: boolean; busy?: boolean }) {
    useWakeLock(on, busy);
    return null;
  }
  beforeEach(() => {
    locks.length = 0;
    request.mockClear();
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
  });

  it('asks again after a brief look at another app, and lets go when the book closes', async () => {
    await render(<Awake />);
    expect(request).toHaveBeenCalledTimes(1);
    await show('hidden');
    await show('visible');
    expect(request).toHaveBeenCalledTimes(2);
    expect(locks.map((l) => l.released)).toEqual([true, false]);
    await render(null);
    expect(locks[1].released).toBe(true);
  });

  it('lets the screen sleep on a forgotten book, unless it is being read aloud', async () => {
    vi.useFakeTimers();
    await render(<Awake busy />);
    await act(async () => void vi.advanceTimersByTime(16 * 60_000));
    expect(locks[0].released).toBe(false);
    await render(<Awake />);
    expect(locks[0].released).toBe(true);
    await act(async () => void window.dispatchEvent(new Event('pointerdown')));
    expect(locks.at(-1)!.released).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('tries again on the next touch when refused', async () => {
    request.mockRejectedValueOnce(new Error('low battery'));
    await render(<Awake />);
    expect(locks).toHaveLength(0);
    await act(async () => void window.dispatchEvent(new Event('pointerdown')));
    expect(locks).toHaveLength(1);
  });
});

it('the Auto theme is remembered and follows the device while the book is open', async () => {
  let dark = false;
  const listeners = new Set<() => void>();
  vi.spyOn(window, 'matchMedia').mockImplementation(
    () =>
      ({
        get matches() {
          return dark;
        },
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      }) as unknown as MediaQueryList
  );
  saveReaderPrefs({ ...DEFAULT_READER_PREFS, theme: 'auto' });
  const choice = loadReaderPrefs().theme;
  window.localStorage.clear();
  expect(choice).toBe('auto');
  function Theme({ pick = choice }: { pick?: typeof choice }) {
    return <p>{useShownTheme(pick)}</p>;
  }
  await render(<Theme />);
  expect(host.textContent).toBe('paper');
  dark = true;
  await act(async () => listeners.forEach((fn) => fn()));
  expect(host.textContent).toBe('night');
  await render(<Theme pick="sepia" />);
  expect(host.textContent).toBe('sepia');
});

it('sets footnotes in the font and size the reader chose', async () => {
  await render(
    <NoteSheet
      note={{ kind: 'footnote', paragraphs: [[{ type: 'text', text: 'A note.' }]] } as never}
      prefs={{ fontFamily: 'atkinson', fontSize: 24, lineHeight: 'airy' }}
      onClose={() => {}}
      onJumpToLocation={() => {}}
    />
  );
  const set = document.querySelector<HTMLElement>('.marge-font-atkinson')!;
  expect([set.style.fontSize, set.style.lineHeight]).toEqual(['24px', '1.82']);
  expect(set.querySelector('.marge-prose')?.textContent).toBe('A note.');
});
