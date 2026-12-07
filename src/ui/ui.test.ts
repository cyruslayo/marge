import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  compileEpubPackage,
  compileEpubToCTS,
  flattenInlineText,
} from '../core/epubCompiler';
import { CTS_SCHEMA_VERSION, type CanonicalDocument } from '../core/types';
import {
  computeKeyboardScrollDelta,
  downsampleWaveformPeaks,
  extractCtsAnchor,
  sniffAudioMimeType,
  synthesizeWavVoiceNote,
} from './readerHelpers';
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

  it('buildSampleBookEpub compiles cleanly into a 2-chapter CanonicalDocument', async () => {
    const epub = buildSampleBookEpub();
    const doc = await compileEpubToCTS(epub);
    expect(doc.title).toBe('The Glass Archipelago');
    expect(doc.total_blocks).toBeGreaterThanOrEqual(14);
    const chapters = new Set(doc.blocks.map((b) => b.chapter_index));
    expect(chapters.has(0)).toBe(true);
    expect(chapters.has(1)).toBe(true);
    expect(doc.chapters?.length).toBe(2);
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
});
