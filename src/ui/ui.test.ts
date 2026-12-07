import { readFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { Window } from 'happy-dom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  compileEpubPackage,
  compileEpubToCTS,
  flattenInlineText,
} from '../core/epubCompiler';
import { CTS_SCHEMA_VERSION, type CanonicalDocument } from '../core/types';
import {
  classifyTapZone,
  computeKeyboardScrollDelta,
  computePageCount,
  downsampleWaveformPeaks,
  extractCtsAnchor,
  sanitizeChapterTitle,
  sniffAudioMimeType,
  synthesizeWavVoiceNote,
} from './readerHelpers';
import { computeOffsetInBlock, contentTextNodes } from './domOffsets';
import { ReaderCanvas } from './ReaderCanvas';
import { ActionDock } from './ActionDock';
import { prefersReducedMotion, scrollBehavior } from './motion';
import { TocSheet } from './TocSheet';
import { TypographySheet } from './TypographySheet';
import { trapTarget } from './useFocusTrap';
import { seekTarget } from './VoicePill';
import { applyDocumentTheme, DEFAULT_READER_PREFS } from './readerPrefs';
import { blockPageSpan, computeProgressPct, pickRestorePosition } from './readingPosition';
import { buildSampleBookEpub } from './sampleBook';

describe('UI Pure Helpers', () => {
  it('computeKeyboardScrollDelta returns 0 when selection is above the keyboard/dock safe zone', () => {
    // visualViewport: height=500, offsetTop=0, dockHeight=200, padding=16 => safeBottom=284
    expect(computeKeyboardScrollDelta(250, 500, 0, 200, 16)).toBe(0);
    expect(computeKeyboardScrollDelta(284, 500, 0, 200, 16)).toBe(0);
  });

  it('computeKeyboardScrollDelta returns exact positive scroll delta when occluded', () => {
    // safeBottom = 40 + 420 - 180 - 16 = 264; selectionBottom = 340 => delta = 76
    expect(computeKeyboardScrollDelta(340, 420, 40, 180, 16)).toBe(76);
  });

  it('downsampleWaveformPeaks converts Float32Array to 64-byte Uint8Array with clamped peaks', () => {
    const empty = downsampleWaveformPeaks(new Float32Array(0));
    expect(empty).toBeInstanceOf(Uint8Array);
    expect(empty.length).toBe(64);
    expect(Array.from(empty).every((v) => v === 0)).toBe(true);

    const samples = new Float32Array(256);
    samples[0] = 0.5;
    samples[128] = -1.5; // should clamp to 1.0 -> 255
    samples[255] = 0.25;
    const peaks = downsampleWaveformPeaks(samples, 64);
    expect(peaks.length).toBe(64);
    expect(peaks[0]).toBe(128);
    expect(peaks[32]).toBe(255);
    expect(peaks[63]).toBe(64);
  });

  it('extractCtsAnchor extracts exact, prefix, suffix, and normalizes reversed/clamped offsets', () => {
    const doc: CanonicalDocument = {
      cts_hash: 'hash-123',
      shingle_signature: [1, 2, 3],
      title: 'Test Book',
      total_blocks: 4,
      blocks: [
        {
          block_index: 0,
          text: 'Chapter I',
          normalized_text: 'chapter i',
          chapter_index: 0,
        },
        {
          block_index: 1,
          text: 'At low tide the causeway emerged like wet slate.',
          normalized_text: 'at low tide the causeway emerged like wet slate',
          chapter_index: 0,
        },
      ],
    };

    const anchor = extractCtsAnchor(doc, 1, 16, 24, 6);
    expect(anchor).toEqual({
      source_cts_hash: 'hash-123',
      block_index: 1,
      start_offset: 16,
      end_offset: 24,
      relative_progress: 0.25,
      exact: 'causeway',
      prefix: 'e the ',
      suffix: ' emerg',
    });

    // Reversed and out-of-bounds offsets
    const clamped = extractCtsAnchor(doc, 1, 100, -5, 4);
    expect(clamped?.start_offset).toBe(0);
    expect(clamped?.end_offset).toBe(doc.blocks[1].text.length);

    // Empty/collapsed range returns null
    expect(extractCtsAnchor(doc, 1, 5, 5)).toBeNull();
    expect(extractCtsAnchor(doc, 99, 0, 5)).toBeNull();
  });

  it('synthesizeWavVoiceNote produces a valid WAV buffer and 64-byte peaks', () => {
    const note = synthesizeWavVoiceNote(3, 8000);
    expect(note.mimeType).toBe('audio/wav');
    expect(note.durationMs).toBe(3000);
    expect(note.waveformPeaks.length).toBe(64);
    expect(note.buffer.byteLength).toBe(44 + 3 * 8000 * 2);
    expect(sniffAudioMimeType(note.buffer)).toBe('audio/wav');
  });

  it('buildSampleBookEpub compiles cleanly into a 3-chapter CanonicalDocument', async () => {
    const epub = buildSampleBookEpub();
    const doc = await compileEpubToCTS(epub);
    expect(doc.title).toBe('The Glass Archipelago');

    expect(doc.total_blocks).toBeGreaterThanOrEqual(14);
    const chapters = new Set(doc.blocks.map((b) => b.chapter_index));
    expect(chapters.has(0)).toBe(true);
    expect(chapters.has(1)).toBe(true);
    expect(doc.chapters?.length).toBe(3);
    expect(doc.blocks[0].kind).toBe('heading');
    expect(doc.blocks[0].heading_level).toBe(1);
  });

  it('compileEpubToCTS handles div paragraphs, hr scene breaks, br line breaks, prefixed OPF, toc.ncx, and avoids front-matter false positives', async () => {
    const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

    const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <opf:metadata>
    <dc:title>Caf&eacute; &mdash; Draft</dc:title>
  </opf:metadata>
  <opf:manifest>
    <opf:item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <opf:item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <opf:item id="ch_discovery" href="discovery.xhtml" media-type="application/xhtml+xml"/>
    <opf:item id="ch_aristocracy" href="aristocracy.xhtml" media-type="application/xhtml+xml"/>
  </opf:manifest>
  <opf:spine toc="ncx">
    <opf:itemref idref="cover-page"/>
    <opf:itemref idref="ch_discovery"/>
    <opf:itemref idref="ch_aristocracy"/>
  </opf:spine>
</opf:package>`;

    const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Part One: Discovery</text></navLabel>
      <content src="discovery.xhtml"/>
    </navPoint>
    <navPoint id="np2" playOrder="2">
      <navLabel><text>Part Two: Aristocracy</text></navLabel>
      <content src="aristocracy.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`;

    const coverHtml = `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Cover Page</p></body></html>`;
    const ch1Html = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <div class="wrapper">
        <h2>Section Heading</h2>
        <div class="para">First div paragraph with caf&eacute; entity.</div>
        <hr class="sep"/>
        <blockquote>Line one<br/>Line two</blockquote>
      </div>
    </body></html>`;
    const ch2Html = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <p>Aristocracy chapter body text.</p>
    </body></html>`;

    const epub = zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(containerXml),
      'OEBPS/content.opf': strToU8(contentOpf),
      'OEBPS/toc.ncx': strToU8(tocNcx),
      'OEBPS/cover.xhtml': strToU8(coverHtml),
      'OEBPS/discovery.xhtml': strToU8(ch1Html),
      'OEBPS/aristocracy.xhtml': strToU8(ch2Html),
    });

    const doc = await compileEpubToCTS(epub);
    // Pinned before the DOM parser rewrite: annotations are matched by this hash.
    expect(doc.cts_hash).toBe('2938c3e090093b4d40207cf000ad946ac0f1fe16501f2e7cbbec032da4fa5253');
    expect(doc.title).toBe('Café — Draft');
    // cover.xhtml skipped, discovery.xhtml + aristocracy.xhtml preserved
    expect(doc.chapters).toHaveLength(2);
    expect(doc.chapters?.[0].title).toBe('Part One: Discovery');
    expect(doc.chapters?.[1].title).toBe('Part Two: Aristocracy');

    expect(doc.blocks.map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'scene_break',
      'blockquote',
      'paragraph',
    ]);
    expect(doc.blocks[0].heading_level).toBe(2);
    expect(doc.blocks[1].text).toBe('First div paragraph with café entity.');
    expect(doc.blocks[3].text).toBe('Line one\nLine two');
    expect(doc.blocks[4].chapter_title).toBe('Part Two: Aristocracy');
  });

  it('compileEpubPackage preserves inline markup, extracts images, resolves internal links, and builds nested TOC', async () => {
    const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

    const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Illustrated Treatise</dc:title>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="img1" href="images/diagram.png" media-type="image/png"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

    const navHtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="ch1.xhtml">Chapter I</a></li>
        <li>
          <a href="ch2.xhtml">Chapter II</a>
          <ol>
            <li><a href="ch2.xhtml#sec2">Section 2.1</a></li>
          </ol>
        </li>
      </ol>
    </nav>
  </body>
</html>`;

    const ch1Html = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <h1>Chapter I</h1>
      <p>Read <em>carefully</em> and see <strong>note<sup>1</sup></strong> in <a href="ch2.xhtml#sec2">Section 2.1</a>.</p>
      <figure><img src="images/diagram.png" alt="Compass diagram"/><figcaption>Figure 1</figcaption></figure>
    </body></html>`;

    const ch2Html = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <h1>Chapter II</h1>
      <h2 id="sec2">Section 2.1</h2>
      <p>Details on the compass.</p>
    </body></html>`;

    // Minimal 1x1 PNG bytes
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const epub = zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(containerXml),
      'OEBPS/content.opf': strToU8(contentOpf),
      'OEBPS/nav.xhtml': strToU8(navHtml),
      'OEBPS/images/diagram.png': pngBytes,
      'OEBPS/ch1.xhtml': strToU8(ch1Html),
      'OEBPS/ch2.xhtml': strToU8(ch2Html),
    });

    const pkg = await compileEpubPackage(epub);
    // Pinned before the DOM parser rewrite: annotations are matched by this hash.
    expect(pkg.doc.cts_hash).toBe('6c636ce84f752507bb9fb094a5c19fe1f7f1da455db6f366c3ddb1804586dd0c');
    expect(pkg.assets).toHaveLength(1);
    expect(pkg.assets[0].mime_type).toBe('image/png');
    expect(pkg.doc.assets?.[pkg.assets[0].id]?.opfs_path).toContain('/assets/');

    const pBlock = pkg.doc.blocks[1];
    expect(pBlock.text).toBe('Read carefully and see note1 in Section 2.1.');
    expect(pBlock.inlines).toBeDefined();
    expect(flattenInlineText(pBlock.inlines!)).toBe(pBlock.text);

    const linkNode = pBlock.inlines!.find((n) => n.type === 'link');
    expect(linkNode).toBeDefined();
    if (linkNode?.type === 'link') {
      expect(linkNode.target_chapter).toBe(1);
      expect(linkNode.target_anchor).toBe('sec2');
      expect(linkNode.target_block).toBe(4);
    }

    const imgBlock = pkg.doc.blocks[2];
    expect(imgBlock.kind).toBe('image');
    expect(imgBlock.image?.asset_id).toBe(pkg.assets[0].id);
    expect(imgBlock.image?.caption).toBe('Figure 1');

    expect(pkg.doc.toc).toEqual([
      {
        label: 'Chapter I',
        href: 'ch1.xhtml',
        chapter_index: 0,
        anchor_id: undefined,
        block_index: 0,
        depth: 0,
      },
      {
        label: 'Chapter II',
        href: 'ch2.xhtml',
        chapter_index: 1,
        anchor_id: undefined,
        block_index: 3,
        depth: 0,
      },
      {
        label: 'Section 2.1',
        href: 'ch2.xhtml#sec2',
        chapter_index: 1,
        anchor_id: 'sec2',
        block_index: 4,
        depth: 1,
      },
    ]);
  });

  it('compileEpubPackage applies guardrails for untitled epigraphs, container IDs, SVG images, case-insensitive paths, and diagnostics', async () => {
    const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

    const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Design Monograph</dc:title>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
    <item id="epigraph" href="epigraph.xhtml" media-type="application/xhtml+xml"/>
    <item id="part1" href="part1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="epigraph"/>
    <itemref idref="part1"/>
  </spine>
</package>`;

    const navHtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li>
          <a href="part1.xhtml">Part One</a>
          <ol>
            <li><a href="part1.xhtml#sub-essay">Sub Essay</a></li>
          </ol>
        </li>
      </ol>
    </nav>
  </body>
</html>`;

    const epigraphHtml = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <p>“An artist digests subjective impressions.” — M. Gorky</p>
    </body></html>`;

    const part1Html = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><body>
      <h1>Part One</h1>
      <section id="sub-essay">
        <h3>Sub Essay</h3>
        <p>Illustration below:</p>
        <svg viewBox="0 0 100 100"><image xlink:href="images/FIG1.PNG" width="100" height="100"/></svg>
      </section>
    </body></html>`;

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const epub = zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(containerXml),
      'OEBPS/content.opf': strToU8(contentOpf),
      'OEBPS/nav.xhtml': strToU8(navHtml),
      'OEBPS/images/fig1.png': pngBytes,
      'OEBPS/epigraph.xhtml': strToU8(epigraphHtml),
      'OEBPS/part1.xhtml': strToU8(part1Html),
    });

    const pkg = await compileEpubPackage(epub);
    // Pinned before the DOM parser rewrite: annotations are matched by this hash.
    expect(pkg.doc.cts_hash).toBe('e97e63c46323a27f3d4ccbde58ff5528ff85c95c7d5890b224f9a52831541655');
    expect(pkg.doc.cts_version).toBe(CTS_SCHEMA_VERSION);
    expect(pkg.doc.chapters?.[0].title).toBe('Epigraph');
    expect(pkg.doc.chapters?.[0].title).not.toMatch(/^Chapter\s+\d+$/);

    // Container <section id="sub-essay"> passes anchor_id to its inner <h3>
    const subEssayToc = pkg.doc.toc?.find((t) => t.label === 'Sub Essay');
    expect(subEssayToc).toBeDefined();
    expect(subEssayToc?.anchor_id).toBe('sub-essay');
    expect(pkg.doc.blocks[subEssayToc!.block_index].text).toBe('Sub Essay');

    // SVG-wrapped image with mismatched case ("FIG1.PNG" -> "fig1.png") extracted
    expect(pkg.assets).toHaveLength(1);
    const svgImgBlock = pkg.doc.blocks.find((b) => b.kind === 'image');
    expect(svgImgBlock).toBeDefined();
    expect(svgImgBlock?.image?.asset_id).toBe(pkg.assets[0].id);

    expect(pkg.doc.diagnostics).toEqual({
      spine_items_total: 2,
      spine_items_skipped_frontmatter: 0,
      spine_items_empty: 0,
      untitled_sections: 1,
      unresolved_links: 0,
      unresolved_toc_entries: 0,
      missing_images: 0,
    });
  });

  it('computePageCount computes exact multi-column page counts with subpixel guard', () => {
    expect(computePageCount(0, 0, 32)).toBe(1);
    expect(computePageCount(360, 360, 32)).toBe(1);
    expect(computePageCount(361, 360, 32)).toBe(1); // subpixel tolerance
    // 2 pages: 360 + 32 + 360 = 752
    expect(computePageCount(752, 360, 32)).toBe(2);
    // 5 pages: 5 * 360 + 4 * 32 = 1928
    expect(computePageCount(1928, 360, 32)).toBe(5);
  });

  it('classifyTapZone maps left 22% to prev, center 56% to center, and right 22% to next', () => {
    expect(classifyTapZone(0, 1000)).toBe('prev');
    expect(classifyTapZone(219, 1000)).toBe('prev');
    expect(classifyTapZone(220, 1000)).toBe('center');
    expect(classifyTapZone(500, 1000)).toBe('center');
    expect(classifyTapZone(780, 1000)).toBe('center');
    expect(classifyTapZone(781, 1000)).toBe('next');
    expect(classifyTapZone(1000, 1000)).toBe('next');
    expect(classifyTapZone(100, 0)).toBe('center');
  });

  it('sanitizeChapterTitle preserves clean titles and replaces prose-stuffed titles', () => {
    expect(sanitizeChapterTitle('Chapter I: The Island', 0)).toBe('Chapter I: The Island');
    expect(
      sanitizeChapterTitle(
        '“An artist digests subjective impressions and finds in them what is of general significance.” — Maxim Gorky',
        0
      )
    ).toBe('Epigraph');
    expect(
      sanitizeChapterTitle(
        'At low tide the wet basalt causeway emerged from the fog like a dark spine connecting the outer rocks to the harbor.',
        2
      )
    ).toBe('Chapter 3');
    expect(sanitizeChapterTitle('', 0)).toBe('Chapter 1');
  });
});

type CanvasProps = Parameters<typeof ReaderCanvas>[0];

function canvasProps(doc: CanonicalDocument, overrides: Partial<CanvasProps> = {}): CanvasProps {
  const noop = () => {};
  return {
    loading: false,
    loadError: null,
    hasDoc: true,
    activeChapterIndex: 0,
    chapterBlocks: doc.blocks.filter((b) => b.chapter_index === 0),
    prefs: DEFAULT_READER_PREFS,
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
    wasRecentSwipe: () => false,
    onCanvasRef: noop,
    onCenterTap: noop,
    onTurnPage: noop,
    onPageMetricsChange: noop,
    onAdvanceProgress: noop,
    onToggleThread: noop,
    onJumpToLocation: noop,
    onOpenLightbox: noop,
    onOpenNote: noop,
    onDismissLegacyBanner: noop,
    onDismissHint: noop,
    positionRef: { current: null },
    onPositionChange: noop,
    prevChapter: null,
    nextChapter: null,
    onGoToChapter: noop,
    onSelectBlock: noop,
    ...overrides,
  };
}

function renderCanvas(doc: CanonicalDocument, overrides: Partial<CanvasProps> = {}) {
  const window = new Window();
  window.document.body.innerHTML = renderToStaticMarkup(
    createElement(ReaderCanvas, canvasProps(doc, overrides))
  );
  return window.document;
}

describe('Reading surface typography', () => {
  it('renders consecutive body paragraphs as DOM siblings so the indent selector matches', async () => {
    const doc = await compileEpubToCTS(buildSampleBookEpub());
    const dom = renderCanvas(doc);
    const matches = dom.querySelectorAll(
      '.marge-book-indent-enabled p.marge-body-p + p.marge-body-p'
    );
    expect(matches.length).toBe(5);
  });

  it('puts the reading font and size on the ch-measure wrapper in both modes', async () => {
    const doc = await compileEpubToCTS(buildSampleBookEpub());
    for (const readingMode of ['paginated', 'scroll'] as const) {
      const dom = renderCanvas(doc, {
        prefs: { ...DEFAULT_READER_PREFS, readingMode, fontSize: 24 },
      });
      const measure = dom.querySelector('[data-measure]')!;
      expect(measure.className).toContain('max-w-[64ch]');
      expect(measure.className).toContain('marge-font-newsreader');
      expect(measure.getAttribute('style')).toContain('font-size:24px');
      expect(dom.querySelector('article')!.getAttribute('style') ?? '').not.toContain('font-size');
    }
  });

  it('applyDocumentTheme syncs color scheme, backgrounds and meta tags', () => {
    const window = new Window();
    window.document.head.innerHTML =
      '<meta name="theme-color" content="#FAF8F5"><meta name="color-scheme" content="light">';
    const target = window.document as unknown as Document;
    applyDocumentTheme('night', target);
    expect(target.documentElement.style.colorScheme).toBe('dark');
    expect(target.body.style.backgroundColor).toBe('#121214');
    expect(target.querySelector('meta[name="color-scheme"]')!.getAttribute('content')).toBe('dark');
    expect(target.querySelector('meta[name="theme-color"]')!.getAttribute('content')).toBe('#121214');
  });

  it('keeps muted text at WCAG AA contrast on both theme backgrounds', () => {
    const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const v = parseInt(hex.slice(i, i + 2), 16) / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const theme of ['paper', 'sepia', 'night']) {
      const body = new RegExp(`\.marge-theme-${theme} \{([^}]*)\}`).exec(css)![1];
      const token = (name: string) => new RegExp(`--reader-${name}: (#[0-9A-Fa-f]{6})`).exec(body)![1];
      for (const bg of ['bg', 'surface']) {
        const [hi, lo] = [luminance(token('muted')), luminance(token(bg))].sort((a, b) => b - a);
        expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('Rich structure rendering', () => {
  it('renders semantic lists, tables, quotes and languages with DOM text matching block text', () => {
    const level = (list_id: number, item: number, ordered = false) => ({ list_id, item, ordered });
    const base = { chapter_index: 0, normalized_text: 'x' };
    const doc = {
      blocks: [
        { ...base, block_index: 0, kind: 'list_item', text: 'One', list: [level(1, 0)] },
        {
          ...base,
          block_index: 1,
          kind: 'list_item',
          text: 'Nested',
          list: [level(1, 0), level(2, 0, true)],
        },
        { ...base, block_index: 2, kind: 'list_item', text: 'Two', list: [level(1, 1)] },
        { ...base, block_index: 3, kind: 'blockquote', text: 'Said', quote: { path: [3] }, lang: 'fr' },
        {
          ...base,
          block_index: 4,
          kind: 'blockquote',
          text: 'Who',
          quote: { path: [3], attribution: true },
        },
        {
          ...base,
          block_index: 5,
          kind: 'table',
          text: 'A\tB',
          table: {
            headers: [],
            rows: [[{ inlines: [{ type: 'text', text: 'A' }] }, { inlines: [{ type: 'text', text: 'B' }] }]],
          },
        },
      ],
    } as unknown as CanonicalDocument;

    const dom = renderCanvas(doc, { language: 'en' });
    expect(dom.querySelector('article')!.getAttribute('lang')).toBe('en');
    expect(dom.querySelectorAll('ul > li')).toHaveLength(2);
    expect(dom.querySelector('ul > li > ol > li')!.textContent).toBe('Nested');
    expect(dom.querySelectorAll('blockquote')).toHaveLength(1);
    expect(dom.querySelector('blockquote > p[lang="fr"]')!.textContent).toBe('Said');
    expect(dom.querySelector('blockquote > footer > cite')!.textContent).toBe('Who');
    expect(dom.querySelector('td[data-cts-start="2"]')!.textContent).toBe('B');
    for (const index of [0, 1, 2, 3, 4]) {
      expect(dom.querySelector(`[data-block-index="${index}"]`)!.textContent).toBe(
        doc.blocks[index].text
      );
    }
  });

  it('renders books stored before list metadata as one bulleted list', () => {
    const doc = {
      blocks: [0, 1].map((i) => ({
        block_index: i,
        chapter_index: 0,
        kind: 'list_item',
        text: `Item ${i}`,
        normalized_text: `item ${i}`,
      })),
    } as unknown as CanonicalDocument;
    expect(renderCanvas(doc).querySelectorAll('ul > li')).toHaveLength(2);
  });
});

describe('Annotation offsets and marks', () => {
  const annotation = (id: string, type: string, start: number, end: number, block = 0) =>
    ({
      id,
      type,
      author_id: 'user-local',
      local_block_index: block,
      local_start_offset: start,
      local_end_offset: end,
      created_at: 0,
      anchor: { exact: '' },
    }) as never;

  function annotate(...anns: Array<{ id: string; local_block_index: number }>) {
    const byBlock = new Map<number, never[]>();
    for (const a of anns) {
      byBlock.set(a.local_block_index, [...(byBlock.get(a.local_block_index) ?? []), a as never]);
    }
    return {
      annotationsById: new Map(anns.map((a) => [a.id, a as never])),
      annotationsByBlock: byBlock,
    };
  }

  /** Select `phrase` in the rendered block the way a swipe would, and map it back. */
  function selectInDom(el: Element, phrase: string): [number, number] {
    const node = contentTextNodes(el as unknown as Node).find((t) => t.data.includes(phrase))!;
    const at = node.data.indexOf(phrase);
    return [
      computeOffsetInBlock(el as unknown as Element, node, at),
      computeOffsetInBlock(el as unknown as Element, node, at + phrase.length),
    ];
  }

  const poem = 'Roses at the gate,\nsalt upon the stair,\nlanterns burning late,\nnobody is there.';
  const poemDoc = {
    blocks: [
      {
        block_index: 0,
        chapter_index: 0,
        kind: 'paragraph',
        text: poem,
        normalized_text: poem,
        inlines: poem
          .split('\n')
          .flatMap((text, i) => (i ? [{ type: 'br' }, { type: 'text', text }] : [{ type: 'text', text }])),
      },
    ],
  } as unknown as CanonicalDocument;

  it('maps selections on lines 2, 3 and 4 of a <br> poem without drift', () => {
    const el = renderCanvas(poemDoc).querySelector('[data-block-index="0"]')!;
    for (const phrase of ['salt upon', 'burning late', 'nobody is there.']) {
      const [start, end] = selectInDom(el as unknown as Element, phrase);
      expect(poem.slice(start, end)).toBe(phrase);
    }
    const whole = el as unknown as Element;
    expect(computeOffsetInBlock(whole, whole, whole.childNodes.length)).toBe(poem.length);
  });

  it('keeps zero drift in a split "Chapter N: Title" heading, with and without annotations', () => {
    const text = 'Chapter IV: The Long Ebb';
    const doc = {
      blocks: [
        { block_index: 0, chapter_index: 0, kind: 'heading', heading_level: 1, text, normalized_text: text },
      ],
    } as unknown as CanonicalDocument;

    for (const overrides of [{}, annotate(annotation('a', 'highlight', 8, 15))]) {
      const el = renderCanvas(doc, overrides).querySelector('[data-block-index="0"]')!;
      expect(el.querySelector('h1')!.textContent!.startsWith(text)).toBe(true);
      const [start, end] = selectInDom(el as unknown as Element, 'Long');
      expect(text.slice(start, end)).toBe('Long');
    }
    const marked = renderCanvas(doc, annotate(annotation('a', 'highlight', 8, 15)));
    expect([...marked.querySelectorAll('mark')].map((m) => m.textContent).join('')).toBe(
      text.slice(8, 15)
    );
  });

  it('marks highlights and threads differently and offers one button per annotated block', () => {
    const dom = renderCanvas(
      poemDoc,
      annotate(annotation('h', 'highlight', 0, 5), annotation('c', 'comment', 19, 23))
    );
    const [highlight, thread] = [...dom.querySelectorAll('mark')];
    expect(highlight.getAttribute('data-threaded')).toBeNull();
    expect(thread.getAttribute('data-threaded')).toBe('true');
    expect(dom.querySelector('[role="button"]')).toBeNull();
    expect(dom.querySelectorAll('button.marge-thread-trigger')).toHaveLength(1);

    // The trigger is reader UI and must not count toward offsets.
    const el = dom.querySelector('[data-block-index="0"]')! as unknown as Element;
    expect(computeOffsetInBlock(el, el, el.childNodes.length)).toBe(poem.length);
  });

  it('never inserts a thread into the paginated column track', () => {
    const overrides = {
      ...annotate(annotation('c', 'comment', 0, 5)),
      activeThread: { blockIndex: 0, annotationIds: ['c'] },
    };
    const paged = renderCanvas(poemDoc, {
      ...overrides,
      prefs: { ...DEFAULT_READER_PREFS, readingMode: 'paginated' },
    });
    expect(paged.querySelector('article aside')).toBeNull();
    const scrolled = renderCanvas(poemDoc, {
      ...overrides,
      prefs: { ...DEFAULT_READER_PREFS, readingMode: 'scroll' },
    });
    expect(scrolled.querySelector('article aside')).not.toBeNull();
  });
});

describe('Current position and progress', () => {
  const blocks = [
    { chapter_index: 0, text: 'x'.repeat(300) },
    { chapter_index: 1, text: 'x'.repeat(100) },
  ] as unknown as CanonicalDocument['blocks'];

  it('reports where the reader is now, weighted by chapter length', () => {
    expect(computeProgressPct(blocks, 0, 0)).toBe(0);
    expect(computeProgressPct(blocks, 0, 0.5)).toBe(37);
    expect(computeProgressPct(blocks, 1, 0)).toBe(75);
    expect(computeProgressPct(blocks, 1, 1)).toBe(100);
    // Paging back lowers it, unlike the high-water mark.
    expect(computeProgressPct(blocks, 0, 0.1)).toBeLessThan(computeProgressPct(blocks, 1, 0));
  });

  it('restores the exact spot inside the saved block and falls back to the block start', () => {
    expect(pickRestorePosition(4, 3, 6)).toBe(4);
    expect(pickRestorePosition(9, 3, 6)).toBe(3);
    expect(pickRestorePosition(1, 3, 6)).toBe(3);
    // Columns are 400px wide with a 32px gap; the block covers the 2nd and 3rd.
    expect(blockPageSpan({ left: 432, right: 1264 }, 0, 432)).toEqual([1, 2]);
  });

  it('offers chapter controls above and below the text in scroll mode only', () => {
    const doc = { blocks: [{ block_index: 0, chapter_index: 0, kind: 'paragraph', text: 'a', normalized_text: 'a' }] } as unknown as CanonicalDocument;
    const nextChapter = { chapter_index: 1, title: 'Two', start_block: 1 };
    const prefs = { ...DEFAULT_READER_PREFS, readingMode: 'scroll' as const };
    expect(renderCanvas(doc, { prefs, nextChapter }).querySelectorAll('nav button')).toHaveLength(2);
    expect(
      renderCanvas(doc, { prefs: { ...prefs, readingMode: 'paginated' }, nextChapter }).querySelector('nav')
    ).toBeNull();
  });
});

describe('Typographic specimen and accessibility', () => {
  const specimen = async () => compileEpubToCTS(buildSampleBookEpub());

  it('compiles every structure in the specimen chapter', async () => {
    const doc = await specimen();
    const blocks = doc.blocks.filter((b) => b.chapter_index === 2);
    expect(new Set(blocks.map((b) => b.kind))).toEqual(
      new Set(['heading', 'paragraph', 'blockquote', 'list_item', 'table', 'pre', 'scene_break', 'image'])
    );
    expect(doc.language).toBe('en');
    expect(blocks.find((b) => b.kind === 'pre')!.text.startsWith('    high water')).toBe(true);
    expect(blocks.some((b) => b.quote?.attribution)).toBe(true);
    expect(Object.values(doc.notes!)[0].kind).toBe('footnote');
    expect(JSON.stringify(blocks)).toContain('« L’art typographique »');
  });

  it('renders every specimen block with DOM text equal to block text', async () => {
    const doc = await specimen();
    for (const chapter of [0, 1, 2]) {
      const chapterBlocks = doc.blocks.filter((b) => b.chapter_index === chapter);
      const dom = renderCanvas(doc, { activeChapterIndex: chapter, chapterBlocks, language: 'en' });
      expect(dom.querySelectorAll('h1')).toHaveLength(1);
      for (const block of chapterBlocks) {
        if (block.kind === 'image' || block.kind === 'scene_break' || block.kind === 'table') continue;
        const el = dom.querySelector(`[data-block-index="${block.block_index}"]`) as unknown as Element;
        expect(computeOffsetInBlock(el, el, el.childNodes.length)).toBe(block.text.length);
        expect(contentTextNodes(el).map((t) => t.data).join('')).toBe(block.text.replace(/\n/g, block.kind === 'pre' ? '\n' : ''));
      }
    }
    const last = renderCanvas(doc, {
      activeChapterIndex: 2,
      chapterBlocks: doc.blocks.filter((b) => b.chapter_index === 2),
    });
    expect(last.querySelector('hr.marge-scene-break')).not.toBeNull();
    expect(last.querySelector('a[role="doc-noteref"]')!.textContent).toBe('1');
    expect(last.querySelector('span[lang="fr"]')).not.toBeNull();
    expect(last.querySelector('article')!.getAttribute('tabindex')).toBe('0');
  });

  it('marks the current chapter and pressed display choices', () => {
    const noop = () => {};
    const toc = renderToStaticMarkup(
      createElement(TocSheet, {
        open: true,
        bookTitle: 'B',
        chapters: [
          { chapter_index: 0, title: 'One', start_block: 0 },
          { chapter_index: 1, title: 'Two', start_block: 5 },
        ],
        activeChapterIndex: 1,
        highWaterBlock: 0,
        progressPct: 0,
        onClose: noop,
        onSelectEntry: noop,
      })
    );
    expect(toc.match(/aria-current="page"/g)).toHaveLength(1);
    const display = renderToStaticMarkup(
      createElement(TypographySheet, {
        open: true,
        prefs: DEFAULT_READER_PREFS,
        onClose: noop,
        onUpdatePrefs: noop,
      })
    );
    // One pressed choice for each of the six option groups.
    const pressed = display.match(/aria-pressed="true"/g)!.length;
    expect(pressed).toBe(DEFAULT_READER_PREFS.bookIndent ? 7 : 6);
  });

  it('offers Copy quote in the action menu', () => {
    const html = renderToStaticMarkup(
      createElement(ActionDock, {
        selection: {
          anchor: { exact: 'quote' } as never,
          rect: { top: 200, bottom: 220, left: 20, right: 90, width: 70, height: 20 },
        },
        onSaved: () => {},
        onCancel: () => {},
      })
    );
    expect(html).toContain('aria-label="Copy quote"');
  });

  it('wraps Tab inside a dialog, seeks by keyboard and honours reduced motion', () => {
    const window = new Window();
    window.document.body.innerHTML = '<div id="d"><button>a</button><button>b</button></div>';
    const dialog = window.document.querySelector('#d') as unknown as Element;
    const [a, b] = Array.from(dialog.querySelectorAll('button'));
    expect(trapTarget(dialog, b, false)).toBe(a);
    expect(trapTarget(dialog, a, true)).toBe(b);
    expect(trapTarget(dialog, a, false)).toBeNull();

    expect(seekTarget('ArrowRight', 61, 62)).toBe(62);
    expect(seekTarget('ArrowLeft', 1, 62)).toBe(0);
    expect(seekTarget('PageUp', 5, 62)).toBe(15);
    expect(seekTarget('End', 5, 62)).toBe(62);
    expect(seekTarget('a', 5, 62)).toBeNull();

    const original = globalThis.window;
    try {
      globalThis.window = { matchMedia: () => ({ matches: true }) } as never;
      expect(prefersReducedMotion()).toBe(true);
      expect(scrollBehavior()).toBe('auto');
    } finally {
      globalThis.window = original;
    }
    expect(scrollBehavior()).toBe('smooth');
  });
});

describe('Scene break ornament', () => {
  it('is not clipped by the browser defaults for <hr>', () => {
    const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
    const rule = /\.marge-scene-break \{([^}]*)\}/.exec(css)![1];
    expect(rule).toContain('height: auto');
    expect(rule).toContain('overflow: visible');
  });
});
