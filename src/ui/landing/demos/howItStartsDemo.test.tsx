// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HowItStartsSection } from '../../HowItStartsSection';
import { HOW_IT_STARTS_DEMO_LABEL } from './howItStartsDemoContent';

vi.mock('animejs', () => ({
  createTimeline: () => {
    const tl = {
      set: () => tl,
      add: () => tl,
      call: () => tl,
      play: () => undefined,
      pause: () => undefined,
      restart: () => undefined,
      revert: () => undefined,
      seek: () => undefined,
      currentTime: 0,
    };
    return tl;
  },
  createAnimatable: () => ({ x: () => undefined, y: () => undefined }),
  createScope: () => ({ add: () => ({ revert: () => undefined }) }),
  onScroll: () => ({}),
  waapi: { animate: () => undefined },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const norm = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
/** Whitespace-free text, so the step tests compare words; the step markup has no space after the number. */
const squash = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, '');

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
    root.render(
      <HowItStartsSection
        bookCount={0}
        loadingSample={false}
        onOpenLibrary={() => undefined}
        onTrySampleBook={() => undefined}
      />
    );
  });
}

function section(): HTMLElement {
  const el = container.querySelector<HTMLElement>('[data-testid="how-it-starts"]');
  if (!el) throw new Error('how-it-starts section not rendered');
  return el;
}

function demoRoot(): HTMLElement {
  const el = container.querySelector<HTMLElement>('[data-testid="how-it-starts-demo"]');
  if (!el) throw new Error('how-it-starts-demo not rendered');
  return el;
}

function stepItems(): HTMLElement[] {
  return Array.from(section().querySelectorAll<HTMLElement>('ol > li'));
}

describe('how-it-starts section copy', () => {
  it('keeps the heading, the three steps and the good-to-know text unchanged', async () => {
    stubMatchMedia(true);
    await renderSection();
    const s = section();

    expect(norm(s.querySelector('h2')?.textContent)).toBe('Two people and one book is enough.');
    expect(norm(s.textContent)).toContain('How it starts');

    const steps = stepItems();
    expect(steps).toHaveLength(3);
    expect(squash(steps[0].textContent)).toBe(
      squash('1. Pick a book. Open your shelf and tap Circle on the book. Sign in free to host.')
    );
    expect(squash(steps[1].textContent)).toBe(
      squash("2. Send the link. WhatsApp, text, wherever your people are. Friends add their copy of the book and they're in, no account needed.")
    );
    expect(squash(steps[2].textContent)).toBe(
      squash('3. Start reading. Each at your own pace. Leave something on the line that gets you.')
    );

    expect(norm(s.textContent)).toContain('Good to know before you start');
    expect(norm(s.textContent)).toContain('Friends can read and highlight without an account.');
    expect(norm(s.textContent)).toContain('Book Club Pro is ₦2,000 a month for up to 50 readers.');
  });

  it('exposes the demo as a labelled image with a caption', async () => {
    stubMatchMedia(true);
    await renderSection();
    const img = demoRoot().querySelector('[role="img"]');
    expect(img?.getAttribute('aria-label')).toBe(HOW_IT_STARTS_DEMO_LABEL);
    expect(norm(demoRoot().textContent)).toContain('Sample circle for The Glass Archipelago.');
  });
});

describe('how-it-starts static frame', () => {
  it('shows the created state with Copied, the invite link and both roster rows', async () => {
    stubMatchMedia(true);
    await renderSection();
    const demo = demoRoot();

    expect(demo.textContent).toContain('Copied');
    expect(demo.textContent).toContain('Book Club');
    const url = demo.querySelector('.marge-demo-hs-url')?.textContent ?? '';
    expect(url).toContain('?join=');
    expect(demo.textContent).toContain('You · Host · Online');
    expect(demo.textContent).toContain('Clara · Reader · Online');
  });

  it('has no buttons inside the demo, and no controls', async () => {
    stubMatchMedia(true);
    await renderSection();
    expect(demoRoot().querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelector('[aria-label="Pause demo"]')).toBeNull();
    expect(container.querySelector('[aria-label="Replay demo"]')).toBeNull();
  });

  it('keeps every step at full ink (no dimmed data-active state)', async () => {
    stubMatchMedia(true);
    await renderSection();
    const list = section().querySelector<HTMLElement>('ol');
    expect(list?.hasAttribute('data-active')).toBe(false);
    for (const step of stepItems()) {
      expect(step.hasAttribute('data-active')).toBe(false);
      expect(step.querySelector<HTMLElement>('.marge-demo-hs-title')?.style.opacity).toBe('');
    }
  });
});

describe('how-it-starts loop mode', () => {
  it('shows the pause and replay controls, and never sets an inline opacity on step text', async () => {
    stubMatchMedia(false);
    await renderSection();
    expect(container.querySelector('[aria-label="Pause demo"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Replay demo"]')).not.toBeNull();

    for (const step of stepItems()) {
      for (const el of step.querySelectorAll<HTMLElement>('.marge-demo-hs-n, .marge-demo-hs-title')) {
        expect(el.style.opacity).toBe('');
      }
    }
  });
});

describe('how-it-starts media', () => {
  it('has no video and no external images in the section', async () => {
    stubMatchMedia(true);
    await renderSection();
    expect(section().querySelector('video')).toBeNull();
    const srcs = Array.from(section().querySelectorAll('img')).map((img) => img.getAttribute('src') ?? '');
    expect(srcs.filter((src) => /^https?:/i.test(src))).toEqual([]);
  });
});
