// @vitest-environment happy-dom
/** Spoiler shield guard: jumps past the watermark wait for the reader while the shield is on. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type { HostFocusPayload } from '../workers/syncClient';
import { HostJumpToast } from './HostJumpToast';
import { decideFocusJump, isAheadOfWatermark } from './readerHelpers';
import { ShieldJumpPrompt } from './ShieldJumpPrompt';
import { type FocusBroadcast, useShieldGuardedFocus } from './useShieldGuardedFocus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Blocks 0-1 are chapter 0, blocks 2-4 are chapter 1.
function makeDoc(ctsHash: string): CanonicalDocument {
  return {
    cts_hash: ctsHash,
    title: 'Shield',
    shingle_signature: [],
    total_blocks: 5,
    chapters: [
      { chapter_index: 0, title: 'One', start_block: 0 },
      { chapter_index: 1, title: 'Two', start_block: 2 },
    ],
    blocks: [0, 1, 2, 3, 4].map((i) => ({
      block_index: i,
      text: `Block ${i}.`,
      normalized_text: '',
      chapter_index: i < 2 ? 0 : 1,
    })),
  } as unknown as CanonicalDocument;
}

const DOC = makeDoc('doc_shield');
const OTHER_DOC = makeDoc('doc_other');

const HIGH_WATER = 1;
const PROMPT_COPY = "You're about to see notes from later in the book.";
const HOST_COPY = "Your host moved to a passage you haven't reached yet.";
const TARGETS = [0, 1, 3, 999];

interface HarnessProps {
  doc: CanonicalDocument;
  shieldOn: boolean;
  highWaterBlock: number;
  focus: (chapterIndex: number, blockIndex: number) => void;
  broadcast: FocusBroadcast;
}

/** The same wiring ReaderView uses, with buttons standing in for the Pulse sheet and the host. */
function Harness({ doc, shieldOn, highWaterBlock, focus, broadcast }: HarnessProps) {
  const guard = useShieldGuardedFocus({ doc, shieldOn, highWaterBlock, focus });
  return (
    <div>
      {TARGETS.map((n) => (
        <button
          key={`local-${n}`}
          type="button"
          onClick={() => guard.requestLocalFocus(n, `exact ${n}`, broadcast)}
        >
          {`local ${n}`}
        </button>
      ))}
      {TARGETS.map((n) => (
        <button
          key={`host-${n}`}
          type="button"
          onClick={() =>
            guard.receiveHostFocus({ chapterIndex: 1, blockIndex: n, exact: `exact ${n}` } as HostFocusPayload)
          }
        >
          {`host ${n}`}
        </button>
      ))}
      <HostJumpToast
        pending={guard.hostPrompt}
        raised={false}
        onJump={guard.jumpHostAhead}
        onDismiss={guard.dismissHostPrompt}
      />
      <ShieldJumpPrompt
        open={guard.localPrompt !== null}
        onJump={() => guard.confirmLocalJump(broadcast)}
        onStay={guard.stayLocal}
      />
    </div>
  );
}

describe('isAheadOfWatermark', () => {
  it('is true only for blocks past the watermark', () => {
    expect(isAheadOfWatermark(5, 3)).toBe(true);
    expect(isAheadOfWatermark(3, 3)).toBe(false);
    expect(isAheadOfWatermark(2, 3)).toBe(false);
  });

  it('treats block 0 as reached when the watermark is 0', () => {
    expect(isAheadOfWatermark(0, 0)).toBe(false);
    expect(isAheadOfWatermark(1, 0)).toBe(true);
  });
});

describe('decideFocusJump', () => {
  it('asks only when the shield is on and the target is ahead', () => {
    expect(decideFocusJump(true, 5, 3)).toBe('confirm');
  });

  it('jumps at or behind the watermark, even with the shield on', () => {
    expect(decideFocusJump(true, 3, 3)).toBe('jump');
    expect(decideFocusJump(true, 1, 3)).toBe('jump');
  });

  it('jumps ahead of the watermark when the shield is already off', () => {
    expect(decideFocusJump(false, 5, 3)).toBe('jump');
  });
});

describe('shield guard in the reader', () => {
  let container: HTMLDivElement;
  let root: Root;
  let focus: ReturnType<typeof vi.fn>;
  let broadcast: ReturnType<typeof vi.fn>;

  function render(shieldOn = true, highWaterBlock = HIGH_WATER, doc: CanonicalDocument = DOC) {
    act(() => {
      root.render(
        <Harness
          doc={doc}
          shieldOn={shieldOn}
          highWaterBlock={highWaterBlock}
          focus={focus as HarnessProps['focus']}
          broadcast={broadcast as FocusBroadcast}
        />
      );
    });
  }

  function button(label: string): HTMLButtonElement {
    const found = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === label || b.getAttribute('aria-label') === label
    );
    if (!found) throw new Error(`no button "${label}"`);
    return found;
  }

  function click(label: string) {
    act(() => button(label).click());
  }

  function pressEscape() {
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
  }

  function promptShown(): boolean {
    return container.querySelector('[role="alertdialog"]') !== null;
  }

  function hostToastShown(): boolean {
    return container.textContent?.includes(HOST_COPY) ?? false;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    focus = vi.fn();
    broadcast = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  describe('book changes', () => {
    it('clears a pending host toast when the document changes, and no jump follows', () => {
      render();
      click('host 3');
      expect(hostToastShown()).toBe(true);

      render(true, HIGH_WATER, OTHER_DOC);
      expect(hostToastShown()).toBe(false);
      expect(
        Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Go there')
      ).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('clears a pending local confirmation when the document changes, and no jump follows', () => {
      render();
      click('local 3');
      expect(promptShown()).toBe(true);

      render(true, HIGH_WATER, OTHER_DOC);
      expect(promptShown()).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('keeps a pending confirmation when only the shield changes', () => {
      render();
      click('local 3');
      render(false, HIGH_WATER, DOC);
      render(true, HIGH_WATER, DOC);
      expect(promptShown()).toBe(true);
    });
  });

  describe('local Zoom for Context', () => {
    it('shows the confirmation for a block ahead while the shield is on, and does not jump', () => {
      render();
      click('local 3');

      expect(promptShown()).toBe(true);
      expect(container.textContent).toContain(PROMPT_COPY);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('Stay changes nothing: no focus, no broadcast, and the prompt closes', () => {
      render();
      click('local 3');
      click('Stay here');

      expect(promptShown()).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('Escape counts as Stay', () => {
      render();
      click('local 3');
      pressEscape();

      expect(promptShown()).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('Jump focuses the block and broadcasts it, as before', () => {
      render();
      click('local 3');
      click('Go anyway');

      expect(promptShown()).toBe(false);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(focus).toHaveBeenCalledWith(1, 3);
      expect(broadcast).toHaveBeenCalledTimes(1);
      expect(broadcast).toHaveBeenCalledWith({ chapterIndex: 1, blockIndex: 3, exact: 'exact 3' });
    });

    it('jumps and broadcasts directly for a block behind the watermark', () => {
      render();
      click('local 0');

      expect(promptShown()).toBe(false);
      expect(focus).toHaveBeenCalledWith(0, 0);
      expect(broadcast).toHaveBeenCalledWith({ chapterIndex: 0, blockIndex: 0, exact: 'exact 0' });
    });

    it('jumps directly for the watermark block itself', () => {
      render();
      click('local 1');

      expect(promptShown()).toBe(false);
      expect(focus).toHaveBeenCalledWith(0, 1);
      expect(broadcast).toHaveBeenCalledTimes(1);
    });

    it('jumps directly for a block ahead when the shield is already off', () => {
      render(false);
      click('local 3');

      expect(promptShown()).toBe(false);
      expect(focus).toHaveBeenCalledWith(1, 3);
      expect(broadcast).toHaveBeenCalledTimes(1);
    });

    it('does nothing for a block that is not in the document', () => {
      render();
      click('local 999');

      expect(promptShown()).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  describe('incoming host focus', () => {
    it('shows a toast for a block ahead and does not jump until Jump is pressed', () => {
      render();
      click('host 3');

      expect(hostToastShown()).toBe(true);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('Jump focuses the block without re-broadcasting', () => {
      render();
      click('host 3');
      click('Go there');

      expect(hostToastShown()).toBe(false);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(focus).toHaveBeenCalledWith(1, 3);
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('dismissing the toast leaves the reader where it is', () => {
      render();
      click('host 3');
      click('Dismiss');

      expect(hostToastShown()).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('jumps directly, with no toast, for a block behind the watermark', () => {
      render();
      click('host 0');

      expect(hostToastShown()).toBe(false);
      expect(focus).toHaveBeenCalledWith(0, 0);
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('jumps directly for a block ahead when the shield is already off', () => {
      render(false);
      click('host 3');

      expect(hostToastShown()).toBe(false);
      expect(focus).toHaveBeenCalledWith(1, 3);
    });

    it('ignores a block that is not in the document', () => {
      render();
      click('host 999');

      expect(hostToastShown()).toBe(false);
      expect(focus).not.toHaveBeenCalled();
    });
  });
});
