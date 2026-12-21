// @vitest-environment happy-dom
import { existsSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalBlock } from '../core/types';
import { ReaderCanvas } from './ReaderCanvas';
import { ReaderChrome } from './ReaderChrome';
import { isTitleEchoOfOpening } from './readerHelpers';
import { DEFAULT_READER_PREFS, loadReaderPrefs, READER_FONTS } from './readerPrefs';

const css = readFileSync('src/index.css', 'utf8');

describe('Font shelf', () => {
  afterEach(() => window.localStorage.clear());

  const stored = (fontFamily: string) => {
    window.localStorage.setItem('marge:reader-prefs', JSON.stringify({ fontFamily }));
    return loadReaderPrefs().fontFamily;
  };

  it('defaults to Newsreader and migrates retired choices', () => {
    expect(DEFAULT_READER_PREFS.fontFamily).toBe('newsreader');
    for (const legacy of ['serif', 'book', 'editorial', 'mono', 'nonsense']) {
      expect(stored(legacy)).toBe('newsreader');
    }
    expect(stored('sans')).toBe('atkinson');
    for (const { id } of READER_FONTS) expect(stored(id)).toBe(id);
  });

  it('ships every font file the stylesheet names, and no Literata', () => {
    const files = [...css.matchAll(/url\("\/fonts\/([^"]+)"\)/g)].map((m) => m[1]);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect(existsSync(`public/fonts/${file}`), file).toBe(true);
    for (const family of ['Newsreader', 'Source Serif 4', 'Charter']) {
      expect(css).toContain(`font-family: "${family}";`);
    }
    for (const { className } of READER_FONTS) expect(css).toContain(`.${className} {`);
    expect(css).not.toContain('Literata');
  });
});

describe('Touch and WebKit reading surface', () => {
  it('keeps book prose selectable for long-press selection and WebKit highlights', () => {
    const canvas = css.match(/\.marge-reader-canvas\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(canvas).toMatch(/user-select:\s*text;/);
    expect(canvas).toMatch(/-webkit-user-select:\s*text;/);
    expect(canvas).not.toMatch(/user-select:\s*none/);
    expect(canvas).not.toMatch(/-webkit-touch-callout:\s*none/);
  });

  it('keeps touch form fields at 16px so mobile Safari does not zoom the page', () => {
    const touchFields = css.match(/@media \(any-pointer: coarse\)\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(touchFields).toContain('font-size: 16px;');
    expect(touchFields).toContain('textarea');
    expect(touchFields).toContain('select');
  });
});

const noop = () => {};

function block(index: number, text: string, kind: CanonicalBlock['kind'] = 'paragraph'): CanonicalBlock {
  return { block_index: index, chapter_index: 0, kind, text, normalized_text: text.toLowerCase() };
}

function render(
  chapterTitle: string,
  chapterBlocks: CanonicalBlock[],
  prefs: Partial<typeof DEFAULT_READER_PREFS> = {}
): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    createElement(ReaderCanvas, {
      loading: false,
      loadError: null,
      hasDoc: true,
      chapterTitle,
      activeChapterIndex: 0,
      chapterBlocks,
      prefs: { ...DEFAULT_READER_PREFS, ...prefs },
      assetUrls: {},
      annotationsById: new Map(),
      annotationsByBlock: new Map(),
      activeThread: null,
      hasSelection: false,
      isLegacyDoc: false,
      legacyBannerDismissed: true,
      hintDismissed: true,
      currentPage: 0,
      animateTurn: false,
      keyboardEnabled: true,
      pendingPageTargetRef: { current: null },
      positionRef: { current: null },
      prevChapter: null,
      nextChapter: null,
      wasRecentSwipe: () => false,
      onCanvasRef: noop,
      onCenterTap: noop,
      onTurnPage: noop,
      onPageMetricsChange: noop,
      onAdvanceProgress: noop,
      onPositionChange: noop,
      onGoToChapter: noop,
      onSelectBlock: noop,
      onToggleThread: noop,
      onJumpToLocation: noop,
      onOpenLightbox: noop,
      onOpenNote: noop,
      onDismissLegacyBanner: noop,
      onDismissHint: noop,
    })
  );
  return host;
}

describe('Margins and front matter', () => {
  const prose = [block(0, 'A line of ordinary prose that is long enough to read. '.repeat(8))];
  const quotation =
    'One must make an effort to understand the people who lived on that street.';
  const epigraph = [block(0, quotation), block(1, 'MAXIM GORKY')];

  it('pads every margin setting and keeps the page clear of the running lines', () => {
    for (const [margins, classes] of [
      ['tight', ['max-w-[70ch]', 'px-5', 'sm:px-7']],
      ['standard', ['max-w-[64ch]', 'px-7', 'sm:px-10']],
      ['wide', ['max-w-[56ch]', 'px-9', 'sm:px-14']],
    ] as const) {
      const measure = render('Chapter 1', prose, { margins }).querySelector('[data-measure]')!;
      for (const cls of [...classes, 'pt-6', 'pb-5']) {
        expect(measure.classList.contains(cls), `${margins} ${cls}`).toBe(true);
      }
    }
  });

  it('puts every block of a title page on one centred, unindented axis', () => {
    const host = render('Title Page', [
      block(0, 'THE LOWER DEPTHS', 'heading'),
      block(1, 'Translated by A. Writer'),
      block(2, 'The Harbour Press'),
    ]);
    expect(host.querySelector('article')!.classList.contains('marge-title-page')).toBe(true);
    expect(css).toMatch(/\.marge-title-page \[data-block-index\],[\s\S]*?text-align: center;/);
    expect(css).toMatch(/\.marge-title-page[\s\S]*?text-indent: 0 !important;/);
  });

  it('sets an epigraph attribution apart without a book indent', () => {
    const host = render('Epigraph', epigraph);
    expect(host.querySelector('article')!.classList.contains('marge-epigraph-page')).toBe(true);
    const [quote, source] = host.querySelectorAll('p[data-block-index]');
    expect(quote.classList.contains('marge-epigraph-attribution')).toBe(false);
    expect(source.classList.contains('marge-epigraph-attribution')).toBe(true);
    expect(source.classList.contains('marge-body-p')).toBe(false);
    expect(css).toMatch(/\.marge-epigraph-page \[data-block-index\] \{\s*text-indent: 0 !important;/);
  });

  it('recognises an epigraph that has no quotation marks or dash', () => {
    const lone = [
      block(0, 'One must respect man, not pity him, not degrade him with pity.'),
      block(1, 'MAXIM GORKY'),
    ];
    const article = (title: string) => render(title, lone).querySelector('article')!;
    expect(article('One must respect man, not pity him, not…').className).toContain(
      'marge-epigraph-page'
    );
    // The same blocks under a real title stay front matter.
    expect(article('Title Page').className).toContain('marge-title-page');
  });

  it('hides a running title that only repeats the opening sentence', () => {
    expect(isTitleEchoOfOpening('One must make an effort…', epigraph)).toBe(true);
    expect(isTitleEchoOfOpening(`“${quotation}”`, epigraph)).toBe(true);
    expect(isTitleEchoOfOpening('Epigraph', epigraph)).toBe(false);
    expect(isTitleEchoOfOpening('The Lower Depths', epigraph)).toBe(false);

    const chrome = (hideRunningTitle: boolean) =>
      renderToStaticMarkup(
        createElement(ReaderChrome, {
          visible: false,
          selectionActive: false,
          readingMode: 'scroll',
          bookTitle: 'The Book',
          chapterTitle: 'One must make an effort',
          hideRunningTitle,
          currentPage: 0,
          totalPages: 1,
          progressPct: 1,
          chapterNumber: 1,
          chapterFraction: 0,
          hasChapters: true,
          onBack: noop,
          onOpenToc: noop,
          onOpenTypography: noop,
          onScrubPage: noop,
        })
      );
    const quietBands = (html: string) => html.slice(0, html.indexOf('<header'));
    expect(quietBands(chrome(false))).toContain('One must make an effort');
    expect(quietBands(chrome(true))).not.toContain('One must make an effort');
  });

  it('keeps read aloud one tap away in the top bar, and says so when it is unsupported', () => {
    const listenButton = (props: { listening?: boolean; readAloudSupported?: boolean }) => {
      const html = renderToStaticMarkup(
        createElement(ReaderChrome, {
          visible: true,
          selectionActive: false,
          readingMode: 'paginated',
          bookTitle: 'The Book',
          currentPage: 0,
          totalPages: 1,
          progressPct: 1,
          chapterNumber: 1,
          chapterFraction: 0,
          hasChapters: true,
          onBack: noop,
          onOpenToc: noop,
          onOpenTypography: noop,
          onScrubPage: noop,
          onToggleListen: noop,
          ...props,
        })
      );
      const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
      return header.match(/<button[^>]*aria-label="[^"]*(?:Listen|alou)[^"]*"[^>]*>/i)?.[0] ?? '';
    };
    expect(listenButton({})).toContain('aria-label="Listen to this book"');
    expect(listenButton({})).not.toContain('disabled=""');
    expect(listenButton({ listening: true })).toContain('aria-label="Stop reading aloud"');
    expect(listenButton({ listening: true })).toContain('aria-pressed="true"');
    const unsupported = listenButton({ readAloudSupported: false });
    expect(unsupported).toContain('aria-label="Read aloud is not supported in this browser"');
    expect(unsupported).toContain('disabled=""');
  });
});
