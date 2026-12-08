// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CircleIndicator } from './CircleIndicator';
import type { CircleSummary } from './useLibraryCircles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const member = (userId: string, name: string, progressPct: number | null = null) => ({
  userId,
  name,
  color: '#047857',
  progressPct,
  online: false,
});

function circle(overrides: Partial<CircleSummary> = {}): CircleSummary {
  return {
    groupId: 'circle-1',
    memberCount: 7,
    members: [member('u1', 'Ada', 40), member('u2', 'Ben'), member('u3', 'Cy'), member('u4', 'Di'), member('u5', 'Ed')],
    othersOnline: 2,
    newNotes: 3,
    ...overrides,
  };
}

describe('CircleIndicator', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem('marge:user-id', 'me-1');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify([
            { user_id: 'me-1', display_name: 'Me', color: '#0369a1', joined_at: 1, last_seen_at: null, progress_pct: 10, high_water_block: 1, total_blocks: 10, online: false },
            { user_id: 'u2', display_name: 'Ben', color: '#be123c', joined_at: 1, last_seen_at: Date.now() - 3_600_000, progress_pct: 80, high_water_block: 8, total_blocks: 10, online: false },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(circleValue: CircleSummary | undefined) {
    await act(async () => {
      root.render(createElement(CircleIndicator, { circle: circleValue }));
    });
  }

  function button(): HTMLButtonElement {
    const el = container.querySelector('button');
    if (!el) throw new Error('indicator button missing');
    return el;
  }

  it('renders nothing without a summary', async () => {
    await render(undefined);
    expect(container.innerHTML).toBe('');
  });

  it('shows at most three avatars with a +N overflow', async () => {
    await render(circle());
    const avatars = button().querySelectorAll('[aria-hidden="true"] > span');
    // Three avatars plus the overflow chip.
    expect(avatars).toHaveLength(4);
    expect(avatars[3].textContent).toBe('+4');
  });

  it('labels the live dot with the number of readers online', async () => {
    await render(circle());
    const dot = container.querySelector('[role="img"]');
    expect(dot?.getAttribute('aria-label')).toBe('2 reading now');
  });

  it('shows a new-notes pill and a full accessible name', async () => {
    await render(circle());
    expect(button().textContent).toContain('3 new notes');
    expect(button().getAttribute('aria-label')).toBe(
      'Circle: 7 readers, 2 reading now, 3 new notes'
    );
  });

  it('omits the live dot and pill when nobody is online or nothing is new', async () => {
    await render(circle({ othersOnline: 0, newNotes: 0, memberCount: 1, members: [member('u1', 'Ada')] }));
    expect(container.querySelector('[role="img"]')).toBeNull();
    expect(button().textContent).not.toContain('new note');
    expect(button().getAttribute('aria-label')).toBe('Circle: 1 reader');
  });

  it('opens a popover listing every member, with "You" for this device', async () => {
    await render(circle({ memberCount: 2, members: [member('u2', 'Ben', 80), member('me-1', 'Me', 10)] }));
    await act(async () => {
      button().click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const text = dialog?.textContent ?? '';
    expect(text).toContain('Ben');
    expect(text).toContain('You');
    expect(text).not.toContain('Me');
    expect(text).toContain('80%');
    expect(text).toContain('Last read');
  });

  it('closes on Escape', async () => {
    await render(circle({ memberCount: 1, members: [member('u1', 'Ada')] }));
    await act(async () => button().click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes on a press outside the indicator', async () => {
    await render(circle({ memberCount: 1, members: [member('u1', 'Ada')] }));
    await act(async () => button().click());
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
