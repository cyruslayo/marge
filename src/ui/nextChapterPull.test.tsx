// @vitest-environment happy-dom
/** Scrolling on past the end opens the next chapter; arriving there with momentum does not. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextChapterPull } from './NextChapterPull';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let left: number;
const onAdvance = vi.fn();

const render = (enabled = true) =>
  act(() => root.render(<NextChapterPull title="Two" enabled={enabled} onAdvance={onAdvance} />));

function wheel(at: number, deltaY = 100) {
  const e = new Event('wheel');
  Object.defineProperties(e, {
    deltaY: { value: deltaY },
    deltaMode: { value: 0 },
    timeStamp: { value: at },
  });
  act(() => void window.dispatchEvent(e));
}

function touch(type: string, y?: number) {
  const e = new Event(type);
  Object.defineProperty(e, 'touches', { value: y === undefined ? [] : [{ clientX: 100, clientY: y }] });
  act(() => void window.dispatchEvent(e));
}

beforeEach(() => {
  onAdvance.mockClear();
  left = 0;
  vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockImplementation(
    () => window.innerHeight + window.scrollY + left
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('NextChapterPull', () => {
  it('opens the next chapter when a finger that starts at the end pulls far enough', () => {
    render();
    touch('touchstart', 600);
    touch('touchmove', 560);
    touch('touchend');
    expect(onAdvance).not.toHaveBeenCalled();

    touch('touchstart', 600);
    touch('touchmove', 480);
    expect(host.textContent).toContain('Let go to open Two');
    expect(onAdvance).not.toHaveBeenCalled();
    touch('touchend');
    expect(onAdvance).toHaveBeenCalledTimes(1);
  });

  it('ignores the scroll that merely reaches the end', () => {
    render();
    left = 300;
    touch('touchstart', 600);
    left = 0;
    touch('touchmove', 100);
    touch('touchend');

    left = 300;
    wheel(1000);
    left = 0;
    for (let t = 1016; t < 1600; t += 16) wheel(t);
    expect(onAdvance).not.toHaveBeenCalled();

    // A pause, then scrolling on: this time the reader means it.
    for (const t of [2000, 2300, 2600]) wheel(t);
    expect(onAdvance).toHaveBeenCalledTimes(1);
  });

  it('does not skip a second, short chapter on the same scroll', () => {
    render();
    for (let t = 1000; t < 1800; t += 16) wheel(t);
    expect(onAdvance).toHaveBeenCalledTimes(1);
  });

  it('drops a scroll that turns back before the chapter opens', () => {
    render();
    wheel(1000);
    wheel(1016, -100);
    for (let t = 1032; t < 1300; t += 16) wheel(t);
    expect(onAdvance).not.toHaveBeenCalled();
  });

  it('stays out of the way while something else is open', () => {
    render(false);
    touch('touchstart', 600);
    touch('touchmove', 300);
    touch('touchend');
    expect(onAdvance).not.toHaveBeenCalled();
  });
});
