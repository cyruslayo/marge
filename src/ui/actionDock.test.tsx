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
});
