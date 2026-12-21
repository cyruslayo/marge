// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareCardsSection } from '../../ShareCardsSection';
import { liftShift } from './ShareCardDemo';
import { SHARE_CARD_DEMO_LABEL, SHARE_CARD_DEMO_QUOTE } from './shareCardDemoContent';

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
  return {
    timeline,
    createTimeline: vi.fn(() => timeline),
    renderMarginQuoteCard: vi.fn(async () => new Blob(['card'], { type: 'image/png' })),
  };
});

vi.mock('animejs', () => ({
  createTimeline: mocks.createTimeline,
  createAnimatable: () => ({ x: vi.fn(), y: vi.fn() }),
  createScope: () => ({ add: () => ({ revert: vi.fn() }) }),
  onScroll: () => ({}),
  waapi: { animate: vi.fn() },
}));

vi.mock('../../../core/quoteCard', () => ({
  renderMarginQuoteCard: mocks.renderMarginQuoteCard,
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
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  stubMatchMedia(false);
  mocks.createTimeline.mockClear();
  mocks.renderMarginQuoteCard.mockReset();
  mocks.renderMarginQuoteCard.mockImplementation(async () => new Blob(['card'], { type: 'image/png' }));
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => 'blob:mock-card'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: originalCreateObjectURL });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: originalRevokeObjectURL });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderSection() {
  await act(async () => {
    root.render(<ShareCardsSection />);
  });
  // Let the mocked card render settle.
  await act(async () => {
    await new Promise((done) => setTimeout(done, 0));
  });
}

function demoRoot(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="share-cards-demo"]');
}

/** Walks from an element up to the document, returning each element's inline opacity below 1. */
function inlineOpacityBelowOneOnPath(el: HTMLElement | null): string[] {
  const offenders: string[] = [];
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const value = node.style.opacity;
    if (value !== '' && Number(value) < 1) offenders.push(node.outerHTML.slice(0, 80));
  }
  return offenders;
}

describe('share-card demo section', () => {
  it('keeps the heading copy unchanged and exposes the demo as a labelled image', async () => {
    await renderSection();
    const heading = container.querySelector('#share-cards-heading');
    expect(norm(heading?.textContent)).toBe("For the line you'd send to the group chat.");
    expect(norm(container.textContent)).toContain('Share cards');
    expect(norm(container.textContent)).toContain(
      "Turn a highlight, or a note of your own, into a clean card: the quote, your note if you wrote one, and the book."
    );
    expect(norm(container.textContent)).toContain(
      'Sample card made by Marge from The Glass Archipelago.'
    );
    expect(container.querySelector('[data-testid="share-cards"]')).not.toBeNull();

    const stage = demoRoot()?.querySelector<HTMLElement>('[role="img"]');
    expect(stage).not.toBeNull();
    expect(stage?.getAttribute('aria-label')).toBe(SHARE_CARD_DEMO_LABEL);
  });

  it('references no static card PNG', async () => {
    await renderSection();
    const srcs = [...container.querySelectorAll('img')].map((img) => img.getAttribute('src') ?? '');
    expect(srcs.some((src) => src.startsWith('/previews/cards/'))).toBe(false);
  });

  it('static frame (reduced motion): sheet open, wash at full size, no controls or buttons', async () => {
    stubMatchMedia(true);
    await renderSection();
    expect(mocks.createTimeline).not.toHaveBeenCalled();

    const text = norm(demoRoot()?.textContent);
    expect(text).toContain('Share this passage');
    expect(text).toContain('Share Image');
    expect(text).toContain('Save PNG');
    expect(text).toContain('1080 × 1920 px · PNG');

    const quote = container.querySelector<HTMLElement>('[data-demo="sc-quote"]');
    expect(norm(quote?.textContent)).toBe(SHARE_CARD_DEMO_QUOTE);
    expect(quote?.style.backgroundSize).toBe('100% 100%');

    expect(container.querySelector('[data-demo="sc-bar"]')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[aria-label="Pause demo"]')).toBeNull();
    expect(container.querySelector('[aria-label="Replay demo"]')).toBeNull();
  });

  it('loop mode: controls exist and no book text has an inline opacity below 1', async () => {
    await renderSection();
    expect(container.querySelector('[aria-label="Pause demo"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Replay demo"]')).not.toBeNull();

    const quote = container.querySelector<HTMLElement>('[data-demo="sc-quote"]');
    const paragraphs = [...container.querySelectorAll<HTMLElement>('[data-demo="sc-page"] p')];
    expect(paragraphs.length).toBe(2);
    expect(inlineOpacityBelowOneOnPath(quote)).toEqual([]);
    for (const p of paragraphs) {
      expect(inlineOpacityBelowOneOnPath(p)).toEqual([]);
    }
  });

  it('renders the real card once and shows it as the preview image', async () => {
    await renderSection();
    expect(mocks.renderMarginQuoteCard).toHaveBeenCalledTimes(1);
    expect(mocks.renderMarginQuoteCard).toHaveBeenCalledWith(
      expect.objectContaining({
        quote: SHARE_CARD_DEMO_QUOTE,
        bookTitle: 'The Glass Archipelago',
        aspect: 'story',
        theme: 'paper',
        note: null,
      })
    );
    const img = container.querySelector<HTMLImageElement>('[data-demo="sc-preview"] img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('blob:mock-card');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Rendering your card…');
  });

  it('keeps the placeholder when rendering rejects', async () => {
    mocks.renderMarginQuoteCard.mockImplementation(async () => {
      throw new Error('canvas unavailable');
    });
    await renderSection();
    expect(container.querySelector('[data-demo="sc-preview"] img')).toBeNull();
    expect(norm(container.querySelector('[data-demo="sc-preview"]')?.textContent)).toBe(
      'Rendering your card…'
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('the scene never contains a button', async () => {
    await renderSection();
    expect(demoRoot()?.querySelectorAll('button').length).toBe(2);
    expect(demoRoot()?.querySelector('[aria-hidden="true"] button')).toBeNull();
  });

  it('uses the source file for the section to point at the demo root', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/ui/ShareCardsSection.tsx'), 'utf8');
    expect(source).toContain('lg:col-span-7');
    expect(source).toContain('lg:col-span-5');
    expect(source).not.toContain('previews/cards');
  });
});

describe('share-card lift guard', () => {
  // Preview box 230x409 as on desktop; the scene is 680 wide, 640 tall.
  it('needs no shift when the lifted card already sits inside the scene', () => {
    expect(liftShift({ left: 200, top: 190, width: 230, height: 409 }, 680, 640)).toEqual({ dx: 0, dy: 0 });
  });

  it('shifts right when the lifted card would cross the left edge', () => {
    const { dx } = liftShift({ left: 0, top: 190, width: 230, height: 409 }, 680, 640);
    expect(dx).toBeGreaterThan(50);
  });

  it('shifts left when the lifted card would cross the right edge', () => {
    const { dx } = liftShift({ left: 440, top: 190, width: 230, height: 409 }, 680, 640);
    expect(dx).toBeLessThan(0);
  });

  it('shifts down when the lifted card would cross the top edge', () => {
    const { dy } = liftShift({ left: 200, top: 0, width: 230, height: 409 }, 680, 640);
    expect(dy).toBeGreaterThan(0);
  });
});
