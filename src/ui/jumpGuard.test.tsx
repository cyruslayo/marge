// @vitest-environment happy-dom
/**
 * Jumps from search and contents go through the shield guard. Only a reader in a circle is
 * asked, and only for a target ahead of the watermark. Solo readers and backward jumps never are.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShieldJumpPrompt } from './ShieldJumpPrompt';
import { useShieldGuardedFocus } from './useShieldGuardedFocus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HIGH_WATER = 1;

interface HarnessProps {
  inCircle: boolean;
  focus: (chapterIndex: number, blockIndex: number) => void;
}

function Harness({ inCircle, focus }: HarnessProps) {
  const guard = useShieldGuardedFocus({
    doc: null,
    shieldOn: true,
    highWaterBlock: HIGH_WATER,
    focus,
  });
  return (
    <div>
      <button type="button" onClick={() => guard.requestJump(3, inCircle, () => focus(1, 3))}>
        jump ahead
      </button>
      <button type="button" onClick={() => guard.requestJump(0, inCircle, () => focus(0, 0))}>
        jump back
      </button>
      <ShieldJumpPrompt
        open={guard.localPrompt !== null}
        onJump={() => guard.confirmLocalJump(() => {})}
        onStay={guard.stayLocal}
      />
    </div>
  );
}

describe('jump guard for search and contents', () => {
  let container: HTMLDivElement;
  let root: Root;
  let focus: ReturnType<typeof vi.fn>;

  function render(inCircle: boolean) {
    act(() => {
      root.render(<Harness inCircle={inCircle} focus={focus as HarnessProps['focus']} />);
    });
  }

  function button(label: string): HTMLButtonElement {
    const found = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === label
    );
    if (!found) throw new Error(`no button "${label}"`);
    return found;
  }

  function promptShown(): boolean {
    return container.querySelector('[role="alertdialog"]') !== null;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    focus = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('asks before a circle reader jumps ahead of the watermark, and goes on "Go anyway"', () => {
    render(true);
    act(() => button('jump ahead').click());
    expect(promptShown()).toBe(true);
    expect(focus).not.toHaveBeenCalled();

    act(() => button('Go anyway').click());
    expect(promptShown()).toBe(false);
    expect(focus).toHaveBeenCalledWith(1, 3);
  });

  it('stays put when the circle reader chooses "Stay here"', () => {
    render(true);
    act(() => button('jump ahead').click());
    act(() => button('Stay here').click());
    expect(promptShown()).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });

  it('never asks a solo reader, who jumps at once', () => {
    render(false);
    act(() => button('jump ahead').click());
    expect(promptShown()).toBe(false);
    expect(focus).toHaveBeenCalledWith(1, 3);
  });

  it('never asks for a jump back, even in a circle', () => {
    render(true);
    act(() => button('jump back').click());
    expect(promptShown()).toBe(false);
    expect(focus).toHaveBeenCalledWith(0, 0);
  });
});
