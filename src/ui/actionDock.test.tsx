// @vitest-environment happy-dom
/** The passage menu: Highlight, Note (with a mic), Copy, Define and More. No top-level Voice. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionDock } from './ActionDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SELECTION = {
  anchor: { exact: 'quote', source_cts_hash: 'doc_menu', block_index: 0 },
  rect: { top: 200, bottom: 220, left: 20, right: 90, width: 70, height: 20 },
} as never;

describe('ActionDock passage menu', () => {
  let container: HTMLDivElement;
  let root: Root;

  function render(props: Record<string, unknown> = {}) {
    act(() => {
      root.render(
        <ActionDock
          selection={SELECTION}
          onSaved={vi.fn()}
          onCancel={vi.fn()}
          onShareCard={vi.fn()}
          {...props}
        />
      );
    });
  }

  function buttons(): HTMLButtonElement[] {
    return Array.from(container.querySelectorAll('button'));
  }

  function labelled(text: string): HTMLButtonElement | undefined {
    return buttons().find((b) => b.textContent?.trim() === text);
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows Highlight, Note, Copy, Define and More, and no top-level Voice', () => {
    render();
    expect(labelled('Highlight')).toBeDefined();
    expect(labelled('Note')).toBeDefined();
    expect(labelled('Copy')).toBeDefined();
    expect(labelled('Define')).toBeDefined();
    expect(container.querySelector('button[aria-label="More actions"]')).not.toBeNull();
    expect(labelled('Voice')).toBeUndefined();
    expect(labelled('Comment')).toBeUndefined();
  });

  it('puts Share image and Link passage under More', () => {
    render();
    expect(labelled('Share image')).toBeUndefined();
    act(() => {
      (container.querySelector('button[aria-label="More actions"]') as HTMLButtonElement).click();
    });
    expect(labelled('Share image')).toBeDefined();
    expect(labelled('Link passage')).toBeDefined();
    expect(labelled('Share Card')).toBeUndefined();
  });

  it('opens the note composer with a mic that records a voice note', () => {
    render();
    act(() => labelled('Note')!.click());
    const mic = container.querySelector('button[aria-label="Record a voice note"]') as HTMLButtonElement;
    expect(mic).not.toBeNull();
    act(() => mic.click());
    // The existing recorder UI is reused, with a way back to the note.
    expect(labelled('Back to note')).toBeDefined();
    expect(labelled('Start Mic')).toBeDefined();
  });

  it('prevents mousedown default on the menu dock so native selection stays alive', () => {
    render();
    const dock = container.querySelector('[data-action-dock="true"]') as HTMLDivElement;
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    dock.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('dismisses on a clean outside pointerdown+pointerup tap', () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();
    render({ onCancel });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    act(() => {
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50 }));
      outside.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 52, clientY: 51 }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    outside.remove();
    vi.useRealTimers();
  });

  it('does not dismiss on outside tap for native touch selections, but does for mouse selections', () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();
    render({
      onCancel,
      selection: {
        anchor: { exact: 'quote', source_cts_hash: 'doc_menu', block_index: 0 },
        rect: { top: 200, bottom: 220, left: 20, right: 90, width: 70, height: 20 },
        source: 'native',
      },
    });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    act(() => {
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50 }));
      outside.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 52, clientY: 51 }));
    });
    expect(onCancel).not.toHaveBeenCalled();

    render({
      onCancel,
      selection: {
        anchor: { exact: 'quote', source_cts_hash: 'doc_menu', block_index: 0 },
        rect: { top: 200, bottom: 220, left: 20, right: 90, width: 70, height: 20 },
        source: 'native',
        viaMouse: true,
      },
    });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    act(() => {
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50 }));
      outside.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 52, clientY: 51 }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    outside.remove();
    vi.useRealTimers();
  });

  it('reports mode changes when entering the note composer', () => {
    const onModeChange = vi.fn();
    render({ onModeChange });
    expect(onModeChange).toHaveBeenCalledWith('menu');
    act(() => labelled('Note')!.click());
    expect(onModeChange).toHaveBeenCalledWith('comment');
  });

  it('focuses the note textarea with preventScroll and never scrolls the background page', () => {
    vi.useFakeTimers();
    const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    const originalFocus = HTMLElement.prototype.focus;
    const focusCalls: Array<{ el: HTMLElement; options?: FocusOptions }> = [];
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (
      this: HTMLElement,
      options?: FocusOptions
    ) {
      focusCalls.push({ el: this, options });
      return originalFocus.call(this, options);
    });

    const vv = new EventTarget() as EventTarget & { height: number; offsetTop: number };
    vv.height = 420;
    vv.offsetTop = 0;
    const prevVv = window.visualViewport;
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });

    try {
      render({
        selection: {
          anchor: { exact: 'quote', source_cts_hash: 'doc_menu', block_index: 0 },
          rect: { top: 600, bottom: 640, left: 20, right: 90, width: 70, height: 40 },
        },
      });
      act(() => labelled('Note')!.click());
      act(() => {
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(250);
      });

      const textarea = container.querySelector('textarea');
      expect(textarea).not.toBeNull();
      expect(
        focusCalls.some((call) => call.el === textarea && call.options?.preventScroll === true)
      ).toBe(true);
      expect(scrollBySpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: prevVv });
      focusSpy.mockRestore();
      scrollBySpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
