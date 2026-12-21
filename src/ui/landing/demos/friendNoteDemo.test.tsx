// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FriendNoteSection } from '../../FriendNoteSection';
import { FRIEND_NOTE_DEMO_LABEL, FRIEND_NOTE_DEMO_PARAGRAPHS } from './friendNoteDemoContent';

const mocks = vi.hoisted(() => {
  const timeline = {
    set() {
      return this;
    },
    add() {
      return this;
    },
    call() {
      return this;
    },
    play: vi.fn(),
    pause: vi.fn(),
    restart: vi.fn(),
    revert: vi.fn(),
  };
  return { timeline, createTimeline: vi.fn(() => timeline) };
});

vi.mock('animejs', () => ({
  createTimeline: mocks.createTimeline,
  createAnimatable: () => ({ x: vi.fn(), y: vi.fn() }),
  createScope: () => ({ add: () => ({ revert: vi.fn() }) }),
  onScroll: () => ({}),
  waapi: { animate: vi.fn() },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const norm = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function stubMatchMedia(reduced: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: reduced && query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  stubMatchMedia(false);
  mocks.createTimeline.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderSection() {
  await act(async () => {
    root.render(<FriendNoteSection />);
  });
}

function demoRoot(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="friend-note-demo"]');
}

describe('friend-note demo section', () => {
  it('keeps the heading copy unchanged and exposes the demo as a labelled image', async () => {
    await renderSection();
    const heading = container.querySelector('#friend-note-heading');
    expect(norm(heading?.textContent)).toBe(`"Don't tell me. I'm only on chapter four."`);
    expect(norm(container.textContent)).toContain('Some notes you can hear.');
    expect(norm(container.textContent)).toContain('Sample notes from The Glass Archipelago.');

    const stage = demoRoot()?.querySelector<HTMLElement>('[role="img"]');
    expect(stage).not.toBeNull();
    expect(stage?.getAttribute('aria-label')).toBe(FRIEND_NOTE_DEMO_LABEL);
    expect(norm(stage?.getAttribute('aria-label')).length).toBeGreaterThan(0);
    expect(container.querySelector('[data-testid="friend-note"]')).not.toBeNull();
  });

  it('renders no <video> element in the section', async () => {
    await renderSection();
    expect(container.querySelector('video')).toBeNull();
  });

  it('shows the paragraphs of the scene in the track', async () => {
    await renderSection();
    const fullText = norm(container.textContent);
    expect(fullText).toContain(norm(FRIEND_NOTE_DEMO_PARAGRAPHS.p2));
    expect(fullText).toContain(norm(FRIEND_NOTE_DEMO_PARAGRAPHS.p3));
  });

  it('static frame (reduced motion): both marks on, Clara thread open, no controls', async () => {
    stubMatchMedia(true);
    await renderSection();
    expect(mocks.createTimeline).not.toHaveBeenCalled();

    const clara = container.querySelector<HTMLElement>('[data-demo="fn-mark-clara"]');
    const marcus = container.querySelector<HTMLElement>('[data-demo="fn-mark-marcus"]');
    expect(clara?.style.getPropertyValue('--rose-a')).toBe('1');
    expect(marcus?.style.getPropertyValue('--sky-a')).toBe('1');

    const thread = container.querySelector<HTMLElement>('[data-demo="fn-thread-clara"]');
    expect(thread?.style.opacity).toBe('1');
    expect(container.querySelector<HTMLElement>('[data-demo="fn-wrap-clara"]')?.style.height).toBe(
      'auto'
    );
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[aria-label="Pause demo"]')).toBeNull();
    expect(container.querySelector('[aria-label="Replay demo"]')).toBeNull();
  });

  it('static frame on phone: Marcus mark only, no Marcus thread', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    try {
      stubMatchMedia(true);
      await renderSection();
      expect(
        container.querySelector<HTMLElement>('[data-demo="fn-mark-marcus"]')?.style.getPropertyValue(
          '--sky-a'
        )
      ).toBe('1');
      expect(container.querySelector<HTMLElement>('[data-demo="fn-thread-marcus"]')?.style.opacity).toBe(
        ''
      );
      expect(container.querySelector<HTMLElement>('[data-demo="fn-wrap-marcus"]')?.style.height).toBe(
        ''
      );
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('loop mode: controls exist, and no book text or ancestor has an inline opacity below 1', async () => {
    await renderSection();
    expect(container.querySelector('button[aria-label="Pause demo"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Replay demo"]')).not.toBeNull();

    const bookHosts = [
      container.querySelector<HTMLElement>('[data-demo="fn-track"]'),
      container.querySelector<HTMLElement>('[data-demo="fn-p2"]'),
      container.querySelector<HTMLElement>('[data-demo="fn-mark-clara"]'),
      container.querySelector<HTMLElement>('[data-demo="fn-p3"]'),
      container.querySelector<HTMLElement>('[data-demo="fn-mark-marcus"]'),
    ];
    for (const host of bookHosts) {
      expect(host).not.toBeNull();
      let node: HTMLElement | null = host;
      while (node && node !== container) {
        const opacity = node.style.opacity;
        expect(opacity === '' || Number(opacity) >= 1).toBe(true);
        node = node.parentElement;
      }
    }
    // Threads stay collapsed through CSS until the timeline runs.
    expect(container.querySelector<HTMLElement>('[data-demo="fn-wrap-clara"]')?.style.height).toBe('');
    expect(container.querySelector<HTMLElement>('[data-demo="fn-thread-clara"]')?.style.opacity).toBe('');
  });
});

describe('reading-line gutter (read from landing.css)', () => {
  // The marker must sit fully inside the viewport's padding, so no glyph can overlap it.
  const css = readFileSync(resolve(process.cwd(), 'src/ui/landing.css'), 'utf8');

  function declared(selector: string, prop: string): number[] {
    const values: number[] = [];
    const rule = new RegExp(`${selector.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`, 'g');
    for (const block of css.matchAll(rule)) {
      const hit = new RegExp(`(?:^|[\\s;{])${prop}:\\s*(-?\\d+(?:\\.\\d+)?)(?:px)?;`).exec(block[1]);
      if (hit) values.push(Number(hit[1]));
    }
    return values;
  }

  it('keeps the marker (left + width) at least 6px left of the text column, on phone and desktop', () => {
    const left = declared('.marge-demo-fn-readline', 'left');
    const width = declared('.marge-demo-fn-readline', 'width');
    expect(left).toEqual([0]);
    expect(width).toEqual([8]);
    const gutters = declared('.marge-demo-fn-viewport', 'padding-left');
    expect(gutters).toEqual([14, 20]);
    for (const gutter of gutters) {
      expect(left[0] + width[0]).toBeLessThan(gutter);
      expect(gutter - (left[0] + width[0])).toBeGreaterThanOrEqual(6);
    }
  });
});
