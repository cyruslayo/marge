// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivacyClosingSection } from '../PrivacyClosingSection';
import { LandingPage } from '../LandingPage';

vi.mock('animejs', () => ({
  spring: () => 'linear',
  createAnimatable: () => ({ x: vi.fn(), y: vi.fn() }),
  createScope: () => ({ add: () => ({ revert: vi.fn() }) }),
  onScroll: () => ({}),
  waapi: { animate: vi.fn() },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const norm = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();

class MockIntersectionObserver {
  root = null;
  rootMargin = '';
  thresholds = [];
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
let onOpenLibrary: ReturnType<typeof vi.fn>;
let onTrySampleBook: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  stubMatchMedia(false);
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    writable: true,
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
    writable: true,
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    writable: true,
    configurable: true,
    value: vi.fn(),
  });

  onOpenLibrary = vi.fn();
  onTrySampleBook = vi.fn().mockResolvedValue(undefined);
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

async function renderSection(bookCount = 0) {
  await act(async () => {
    root.render(
      <PrivacyClosingSection
        bookCount={bookCount}
        loadingSample={false}
        onOpenLibrary={onOpenLibrary}
        onTrySampleBook={onTrySampleBook}
      />
    );
  });
}

async function renderFullPage(bookCount = 0) {
  await act(async () => {
    root.render(
      <LandingPage
        bookCount={bookCount}
        onOpenLibrary={onOpenLibrary}
        onTrySampleBook={onTrySampleBook}
      />
    );
  });
}

function byTestId(id: string): HTMLButtonElement {
  const el = container.querySelector(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing test id ${id}`);
  return el as HTMLButtonElement;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function underlinePath(): SVGPathElement {
  const path = container.querySelector('svg.marge-landing-finale-underline path');
  if (!path) throw new Error('Missing underline path');
  return path as SVGPathElement;
}

describe('PrivacyClosingSection finale', () => {
  it('keeps every line of copy exactly as it was', async () => {
    await renderSection(0);
    const text = norm(container.textContent);

    for (const line of [
      'Private by default',
      'No feed. No followers. No strangers.',
      "Your books stay on your device. Your notes reach your circle through Marge's server, and stay in the circle unless someone shares one as a card. Want them encrypted end to end? Tick the box when you start the circle.",
      'Pick the book. Text one friend.',
      "Tell them where you're up to. Leave something on the line that got you. Then send the link, and say it plainly:",
      'Meet me in the margin.',
      'Read together on Marge.',
    ]) {
      expect(text).toContain(line);
    }

    const headings = [...container.querySelectorAll('h2')].map((h) => norm(h.textContent));
    expect(headings).toEqual(['No feed. No followers. No strangers.', 'Pick the book. Text one friend.']);
  });

  it('keeps the section, heading and footer ids and test ids', async () => {
    await renderSection(0);
    const section = container.querySelector('section#privacy');
    expect(section).not.toBeNull();
    expect(section?.getAttribute('aria-labelledby')).toBe('privacy-heading');
    expect(section?.getAttribute('data-testid')).toBe('privacy-closing');
    expect(container.querySelector('h2#privacy-heading')).not.toBeNull();
    expect(container.querySelector('footer nav[aria-label="Footer"]')).not.toBeNull();
  });

  it('renders the closing line as a display paragraph, not a heading', async () => {
    await renderSection(0);
    const display = container.querySelector('p.marge-landing-display');
    expect(norm(display?.textContent)).toBe('Meet me in the margin.');
    expect(display?.closest('h1, h2, h3, h4, h5, h6')).toBeNull();
  });

  it('keeps the page to one h1 when rendered inside LandingPage', async () => {
    await renderFullPage(0);
    expect(container.querySelectorAll('h1')).toHaveLength(1);
  });

  it('dark-tone closing CTAs keep their labels and handlers', async () => {
    await renderSection(0);
    const expected: Array<[string, string, ReturnType<typeof vi.fn>]> = [
      ['closing-primary', 'Open Chapter I — no account', onTrySampleBook],
      ['closing-secondary', 'Open your shelf', onOpenLibrary],
    ];
    for (const [id, label, handler] of expected) {
      const button = byTestId(id);
      expect(norm(button.textContent)).toBe(label);
      onOpenLibrary.mockClear();
      onTrySampleBook.mockClear();
      await click(button);
      expect(handler).toHaveBeenCalledTimes(1);
      const other = handler === onOpenLibrary ? onTrySampleBook : onOpenLibrary;
      expect(other).not.toHaveBeenCalled();
    }
  });

  it('dark-tone CTAs use the paper primary and the outlined secondary classes', async () => {
    await renderSection(0);
    expect(byTestId('closing-primary').className).toContain('bg-[#FAF8F5]');
    expect(byTestId('closing-primary').className).toContain('text-[#1C1917]');
    expect(byTestId('closing-secondary').className).toContain('bg-transparent');
    expect(byTestId('closing-secondary').className).toContain('focus-visible:ring-[#d97706]');
  });

  it('draws the underline from the start when reduced motion is on', async () => {
    stubMatchMedia(true);
    await renderSection(0);
    const path = underlinePath();
    expect(path.getAttribute('stroke-dashoffset')).toBe('0');
    expect(container.querySelector('svg.marge-landing-finale-underline')?.getAttribute('data-drawn')).toBe('true');
  });

  it('starts the underline undrawn when motion is allowed, until it is 40% in view', async () => {
    await renderSection(0);
    expect(underlinePath().getAttribute('stroke-dashoffset')).toBe('1');
  });

  it('marks the where-things-live row aria-hidden and keeps its three cards', async () => {
    await renderSection(0);
    const row = container.querySelector('[data-testid="where-things-live"]');
    expect(row?.getAttribute('aria-hidden')).toBe('true');
    expect(row?.children).toHaveLength(3);
    expect(norm(row?.textContent)).toContain('stay on your device');
    expect(norm(row?.textContent)).toContain("reach your circle through Marge's server");
    expect(norm(row?.textContent)).toContain('Tick the box when you start the circle.');
  });

  it('marks the underline svg aria-hidden', async () => {
    await renderSection(0);
    expect(container.querySelector('svg.marge-landing-finale-underline')?.getAttribute('aria-hidden')).toBe('true');
  });
});
