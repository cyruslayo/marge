// @vitest-environment happy-dom
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LandingPage } from './LandingPage';

vi.mock('animejs', () => ({
  spring: () => 'linear',
  createAnimatable: () => ({ x: vi.fn(), y: vi.fn() }),
  createScope: () => ({ add: () => ({ revert: vi.fn() }) }),
  onScroll: () => ({}),
  waapi: { animate: vi.fn() },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const norm = (value: string | null | undefined) =>
  (value ?? '').replace(/\s+/g, ' ').trim();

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

let container: HTMLDivElement;
let root: Root;
let onOpenLibrary: ReturnType<typeof vi.fn>;
let onTrySampleBook: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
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

async function renderLanding(bookCount: number) {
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

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('LandingPage', () => {
  it('renders the approved structure with one h1 and a display line that is not a heading', async () => {
    await renderLanding(0);
    const fullText = norm(container.textContent);

    const h1s = [...container.querySelectorAll('h1')];
    expect(h1s).toHaveLength(1);
    expect(norm(h1s[0].textContent)).toBe('You both stopped at the same sentence.');

    const h2s = [...container.querySelectorAll('h2')].map((h) => norm(h.textContent));
    expect(h2s).toEqual([
      '"Don\'t tell me. I\'m only on chapter four."',
      "For the line you'd send to the group chat.",
      'Two people and one book is enough.',
      'No feed. No followers. No strangers.',
      'Pick the book. Text one friend.',
    ]);

    const display = [...container.querySelectorAll('p')].find(
      (p) => norm(p.textContent) === 'Meet me in the margin.'
    );
    expect(display).toBeTruthy();
    expect(display?.closest('h1, h2, h3, h4, h5, h6')).toBeNull();
    expect(container.querySelectorAll('p.marge-landing-display')).toHaveLength(1);

    expect(fullText).toContain(
      'For the group chat that keeps saying "we should start a book club."'
    );
    expect(fullText).toContain(
      'Read a book with your friends, each at your own pace. Reach the line that got you, and find out it got them too: their highlight, their note, right there in the margin.'
    );
    expect(fullText).toContain('Free for you and two friends · No account to try');
    expect(fullText).toContain('Sample notes from The Glass Archipelago.');
    expect(fullText).toContain(
      "Your books stay on your device. Your notes reach your circle through Marge's server, and stay in the circle unless someone shares one as a card. Want them encrypted end to end? Tick the box when you start the circle."
    );
    expect(fullText).toContain("the quote, your note if you wrote one, and the book");
    expect(fullText).toContain('Read together on Marge.');
    expect(fullText).not.toContain('sound on');
  });

  it('omits retired lines from the page', async () => {
    await renderLanding(0);
    const fullText = norm(container.textContent);
    for (const oldLine of [
      'Try Chapter I Live',
      'Open Your Shelf',
      'Read the same book with friends—without a single spoiler',
      'No pings',
      'Start a circle',
    ]) {
      expect(fullText).not.toContain(oldLine);
    }
    expect(fullText).not.toContain('Open Your Library');
  });

  it('wires new-visitor button labels and handlers', async () => {
    await renderLanding(0);
    const expected: Array<[string, string, ReturnType<typeof vi.fn>]> = [
      ['nav-cta', 'Open Chapter I', onTrySampleBook],
      ['hero-primary', 'Open Chapter I — no account', onTrySampleBook],
      ['hero-secondary', 'Open your shelf', onOpenLibrary],
      ['start-primary', 'Open Chapter I — no account', onTrySampleBook],
      ['start-secondary', 'Open your shelf', onOpenLibrary],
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

  it('wires returning-reader button labels and handlers, including How it starts', async () => {
    await renderLanding(2);
    const expected: Array<[string, string, ReturnType<typeof vi.fn>]> = [
      ['nav-cta', 'Open your library', onOpenLibrary],
      ['hero-primary', 'Open your library', onOpenLibrary],
      ['hero-secondary', 'Open Chapter I — no account', onTrySampleBook],
      ['start-primary', 'Open your library', onOpenLibrary],
      ['start-secondary', 'Open Chapter I — no account', onTrySampleBook],
      ['closing-primary', 'Open your library', onOpenLibrary],
      ['closing-secondary', 'Open Chapter I — no account', onTrySampleBook],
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
    const buttonLabels = [...container.querySelectorAll('button')].map((b) => norm(b.textContent));
    expect(buttonLabels).not.toContain('Open your shelf');
  });

  it('disables sample buttons while loading and ignores repeat clicks', async () => {
    let resolveSample!: () => void;
    onTrySampleBook.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSample = resolve;
        })
    );
    await renderLanding(0);

    const heroPrimary = byTestId('hero-primary');
    await click(heroPrimary);

    expect(onTrySampleBook).toHaveBeenCalledTimes(1);
    expect(heroPrimary.disabled).toBe(true);
    expect(heroPrimary.getAttribute('aria-busy')).toBe('true');
    expect(byTestId('nav-cta').disabled).toBe(true);
    expect(norm(heroPrimary.textContent)).toBe('Open Chapter I — no account');

    await click(heroPrimary);
    expect(onTrySampleBook).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSample();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(heroPrimary.disabled).toBe(false);
    expect(heroPrimary.getAttribute('aria-busy')).toBeNull();
  });

  it('shows the sample error as an alert and re-enables the sample buttons', async () => {
    onTrySampleBook.mockRejectedValueOnce(new Error('Sample unavailable'));
    await renderLanding(0);

    const heroPrimary = byTestId('hero-primary');
    await click(heroPrimary);
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(norm(alert?.textContent)).toBe('Sample unavailable');
    expect(heroPrimary.disabled).toBe(false);
  });

  it('has working section anchors and the ruled footer links', async () => {
    await renderLanding(0);

    const desktopNav = container.querySelector('nav[aria-label="Landing page sections"]');
    expect(desktopNav).not.toBeNull();
    const navLinks = [...desktopNav!.querySelectorAll('a')].map((a) => [
      norm(a.textContent),
      a.getAttribute('href'),
    ]);
    expect(navLinks).toEqual([
      ["A friend's note", '#margin'],
      ['Share cards', '#cards'],
      ['How it starts', '#start'],
      ['Privacy', '#privacy'],
    ]);

    for (const id of ['margin', 'cards', 'start', 'privacy']) {
      expect(container.querySelector(`section#${id}`)).not.toBeNull();
    }

    const mobileNav = container.querySelector('nav[aria-label="Mobile sections"]');
    expect(mobileNav).not.toBeNull();
    const mobileLinks = [...mobileNav!.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(mobileLinks).toEqual(['#margin', '#cards', '#start', '#privacy']);

    const footer = container.querySelector('footer');
    expect(footer).not.toBeNull();
    const footerLinks = [...footer!.querySelectorAll('nav[aria-label="Footer"] a')].map((a) => [
      norm(a.textContent),
      a.getAttribute('href'),
    ]);
    expect(footerLinks).toEqual([
      ["A friend's note", '#margin'],
      ['Share cards', '#cards'],
      ['How it starts', '#start'],
      ['Privacy policy', '/privacy.html'],
      ['Terms', '/terms.html'],
    ]);
  });

  it('references the two static sample card images with alt text', async () => {
    await renderLanding(0);
    const imgs = [...container.querySelectorAll('img')];
    expect(imgs.map((img) => img.getAttribute('src'))).toEqual([
      '/previews/cards/margin-quote-only.png',
      '/previews/cards/margin-quote-with-note.png',
    ]);
    for (const img of imgs) {
      expect(img.getAttribute('alt')?.trim().length).toBeGreaterThan(20);
      const file = path.resolve(process.cwd(), 'public', img.getAttribute('src')!.slice(1));
      expect(existsSync(file)).toBe(true);
    }
  });

  it('updates the static HTML title, description and social metadata', () => {
    const html = readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    expect(html).toContain(
      '<title>Marge: read a book with your friends, at your own pace</title>'
    );
    expect(html).toContain(
      '<meta name="description" content="Reach the line that got you, and find out it got them too. Free for you and two friends." />'
    );
    expect(html).toContain('<meta property="og:title" content="Meet me in the margin" />');
    expect(html).toContain('<meta name="twitter:title" content="Meet me in the margin" />');
    expect(html).toContain('Read a book with your friends, each at your own pace. Their notes wait at the line.');
    expect(html).not.toContain('Read Together in the Margins');
    expect(html).not.toContain('Spoiler-shielded book clubs');
  });
});
