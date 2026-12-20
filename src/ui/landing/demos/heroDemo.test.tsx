// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParallaxHero } from '../../ParallaxHero';
import { HeroSameSentenceDemo } from './HeroSameSentenceDemo';
import { HERO_DEMO_LABEL, HERO_DEMO_NOTES, HERO_DEMO_PARAGRAPHS } from './heroDemoContent';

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

async function renderDemo() {
  await act(async () => {
    root.render(<HeroSameSentenceDemo />);
  });
}

async function renderHero() {
  await act(async () => {
    root.render(
      <ParallaxHero
        bookCount={0}
        loadingSample={false}
        sampleError={null}
        onOpenLibrary={vi.fn()}
        onTrySampleBook={vi.fn().mockResolvedValue(undefined)}
      />
    );
  });
}

function noteBody(demoKey: string): string {
  return norm(container.querySelector(`[data-demo="${demoKey}"] .marge-demo-note-body`)?.textContent);
}

describe('hero demo', () => {
  it('renders the hero without any <video> element', async () => {
    await renderHero();
    const hero = container.querySelector('[data-testid="parallax-hero"]');
    expect(hero).not.toBeNull();
    expect(container.querySelector('video')).toBeNull();
    expect(hero?.querySelector('video')).toBeNull();
  });

  it('shows paragraphs two to four of the sample excerpt, and not paragraph one', async () => {
    await renderDemo();
    const fullText = norm(container.textContent);
    for (const paragraph of [HERO_DEMO_PARAGRAPHS.p2, HERO_DEMO_PARAGRAPHS.p3, HERO_DEMO_PARAGRAPHS.p4]) {
      expect(fullText).toContain(norm(paragraph));
    }
    expect(fullText).not.toContain(norm(HERO_DEMO_PARAGRAPHS.p1));
  });

  it("shows Clara and Marcus exact note bodies", async () => {
    await renderDemo();
    expect(noteBody('note-clara')).toBe(HERO_DEMO_NOTES.clara.body);
    expect(noteBody('note-marcus')).toBe(HERO_DEMO_NOTES.marcus.body);
    expect(norm(container.textContent)).toContain('Clara highlighted this too');
  });

  it('exposes pause and replay controls with the right labels', async () => {
    await renderDemo();
    const pause = container.querySelector<HTMLButtonElement>('button[aria-label="Pause demo"]');
    const replay = container.querySelector<HTMLButtonElement>('button[aria-label="Replay demo"]');
    expect(pause).not.toBeNull();
    expect(replay).not.toBeNull();
    expect(pause?.type).toBe('button');
    expect(replay?.type).toBe('button');
    // Controls must stay outside the role="img" card so assistive tech still exposes them.
    expect(pause?.closest('[role="img"]')).toBeNull();
    expect(replay?.closest('[role="img"]')).toBeNull();
  });

  it('keeps the phrase text at full opacity before the timeline runs (loop mode)', async () => {
    await renderDemo();
    // Loop mode: the timeline has not been built yet, so no inline opacity should be set on the text path.
    const textHosts = [
      container.querySelector<HTMLElement>('[data-demo="hl"]'),
      container.querySelector<HTMLElement>('[data-demo="cl-rose"]'),
      container.querySelector<HTMLElement>('[data-demo="hl-rose"]'),
      container.querySelector<HTMLElement>('[data-demo="marcus-anchor"]'),
    ];
    for (const host of textHosts) {
      expect(host).not.toBeNull();
      let node: HTMLElement | null = host;
      while (node && node !== container) {
        const opacity = node.style.opacity;
        expect(opacity === '' || Number(opacity) >= 1).toBe(true);
        node = node.parentElement;
      }
    }
    expect(container.querySelector<HTMLElement>('[data-demo="hl-rose"]')?.style.opacity).toBe('');
  });

  it('marks the stage as an image with a non-empty label, and hides the scene from assistive tech', async () => {
    await renderDemo();
    const stage = container.querySelector<HTMLElement>('[role="img"]');
    expect(stage).not.toBeNull();
    expect(stage?.getAttribute('aria-label')).toBe(HERO_DEMO_LABEL);
    expect(norm(stage?.getAttribute('aria-label')).length).toBeGreaterThan(0);
    const scene = container.querySelector('[aria-hidden="true"].marge-demo-scene');
    expect(scene).not.toBeNull();
    expect(scene?.hasAttribute('inert')).toBe(true);
  });

  it('shows the final frame statically under reduced motion, without building a timeline', async () => {
    stubMatchMedia(true);
    await renderDemo();
    expect(mocks.createTimeline).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLElement>('[data-demo="note-clara"]')?.style.opacity
    ).toBe('1');
    expect(
      container.querySelector<HTMLElement>('[data-demo="note-marcus"]')?.style.opacity
    ).toBe('1');
    expect(container.querySelector<HTMLElement>('[data-demo="chip"]')?.style.opacity).toBe('1');
    expect(container.querySelector<HTMLElement>('[data-demo="hl"]')?.style.backgroundSize).toBe(
      '100% 100%'
    );
    const anchor = container.querySelector<HTMLElement>('[data-demo="marcus-anchor"]');
    expect(anchor?.style.getPropertyValue('--sky-a')).toBe('1');
    expect(anchor?.style.opacity).toBe('');
    expect(container.querySelector('button')).toBeNull();
  });

  it('shows only Clara docked on a phone in the static frame', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    try {
      stubMatchMedia(true);
      await renderDemo();
      expect(
        container.querySelector<HTMLElement>('[data-demo="note-clara"]')?.style.opacity
      ).toBe('1');
      expect(
        container.querySelector<HTMLElement>('[data-demo="note-marcus"]')?.style.opacity
      ).toBe('');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('shows the final frame statically when matchMedia is unavailable', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: undefined,
    });
    await renderDemo();
    expect(mocks.createTimeline).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLElement>('[data-demo="note-marcus"]')?.style.opacity
    ).toBe('1');
  });

  it('shows the final frame statically when IntersectionObserver is unavailable', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    await renderDemo();
    expect(mocks.createTimeline).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLElement>('[data-demo="note-clara"]')?.style.opacity
    ).toBe('1');
    expect(
      container.querySelector<HTMLElement>('[data-demo="note-marcus"]')?.style.opacity
    ).toBe('1');
    expect(container.querySelector('button')).toBeNull();
  });
});
