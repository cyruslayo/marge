import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { strToU8, zipSync } from 'fflate';
import { PBT_HEAVY_OPTIONS, PBT_OPTIONS } from '../test/pbt';
import { compileEpubToCTS, flattenInlineText } from './epubCompiler';
import { resolveEditionAnchor } from './editionMatcher';
import { partitionBlockIntervals } from './intervalPartitioner';
import {
  computeMinHashSignature,
  computeSha256,
  jaccardSimilarity,
  normalizeText,
} from './textNormalize';
import type { CanonicalBlock, CanonicalDocument, SyncedAnnotationAnchor } from './types';

function makeAnchor(
  doc: CanonicalDocument,
  blockIndex: number,
  startOffset: number,
  endOffset: number
): SyncedAnnotationAnchor {
  const block = doc.blocks[blockIndex];
  const exact = block.text.slice(startOffset, endOffset);
  const prefix = block.text.slice(Math.max(0, startOffset - 24), startOffset);
  const suffix = block.text.slice(endOffset, Math.min(block.text.length, endOffset + 24));
  return {
    source_cts_hash: doc.cts_hash,
    block_index: blockIndex,
    start_offset: startOffset,
    end_offset: endOffset,
    relative_progress: blockIndex / Math.max(1, doc.total_blocks),
    exact,
    prefix,
    suffix,
  };
}

describe('Core Engine Property-Based & Integration Tests', () => {
  it('Property 1: Sweep-Line Losslessness', () => {
    const spanArb = fc.record({
      id: fc.stringOf(fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f'), {
        minLength: 1,
        maxLength: 4,
      }),
      start: fc.integer({ min: -10, max: 120 }),
      end: fc.integer({ min: -10, max: 120 }),
    });

    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 100 }),
        fc.array(spanArb, { minLength: 0, maxLength: 25 }),
        (blockText, spans) => {
          const partitioned = partitionBlockIntervals(blockText, spans);

          // Concatenating all span.text reconstructs blockText character-for-character
          const reconstructed = partitioned.map((s) => s.text).join('');
          expect(reconstructed).toBe(blockText);

          if (blockText.length === 0) {
            expect(partitioned).toEqual([]);
            return;
          }

          // Spans must be non-overlapping, contiguous, and cover [0, blockText.length]
          expect(partitioned[0].start).toBe(0);
          expect(partitioned[partitioned.length - 1].end).toBe(blockText.length);

          for (let i = 0; i < partitioned.length; i++) {
            const cur = partitioned[i];
            expect(cur.start).toBeLessThan(cur.end);
            expect(cur.text).toBe(blockText.slice(cur.start, cur.end));

            // annotation_ids must be sorted and deduplicated
            const sortedUnique = Array.from(new Set(cur.annotation_ids)).sort((a, b) =>
              a < b ? -1 : a > b ? 1 : 0
            );
            expect(cur.annotation_ids).toEqual(sortedUnique);

            if (i > 0) {
              expect(cur.start).toBe(partitioned[i - 1].end);
            }
          }
        }
      ),
      PBT_OPTIONS
    );
  });

  it('Property 2: Sweep-Line Order Independence', () => {
    const spanArb = fc.record({
      id: fc.stringOf(fc.constantFrom('x', 'y', 'z', 'w'), {
        minLength: 1,
        maxLength: 3,
      }),
      start: fc.integer({ min: -5, max: 90 }),
      end: fc.integer({ min: -5, max: 90 }),
    });

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 80 }),
        fc.array(spanArb, { minLength: 0, maxLength: 20 }),
        fc.infiniteStream(fc.nat()),
        (blockText, spans, randStream) => {
          const iter = randStream[Symbol.iterator]();
          const shuffled = [...spans];
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = (iter.next().value ?? 0) % (i + 1);
            const tmp = shuffled[i];
            shuffled[i] = shuffled[j];
            shuffled[j] = tmp;
          }

          const outA = partitionBlockIntervals(blockText, spans);
          const outB = partitionBlockIntervals(blockText, shuffled);
          expect(outA).toEqual(outB);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('Property 3: Edition-Drift Resilience', async () => {
    const wordArb = fc.stringOf(
      fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'.split('')),
      { minLength: 4, maxLength: 9 }
    );
    const sentenceArb = fc
      .array(wordArb, { minLength: 12, maxLength: 16 })
      .map((words) => words.join(' '));

    await fc.assert(
      fc.asyncProperty(
        fc.array(sentenceArb, { minLength: 260, maxLength: 260 }),
        fc.array(sentenceArb, { minLength: 5, maxLength: 20 }),
        fc.integer({ min: 20, max: 220 }),
        fc.integer({ min: 0, max: 2 }),
        async (baseSentences, frontMatterSentences, targetIdx, typoMode) => {
          const sourceBlocks: CanonicalBlock[] = baseSentences.map((s, idx) => {
            const raw = `“${s}”`;
            return {
              block_index: idx,
              text: raw,
              normalized_text: normalizeText(raw),
              chapter_index: Math.floor(idx / 20),
            };
          });

          const sourceJoined = sourceBlocks.map((b) => b.normalized_text).join('\n');
          const sourceDoc: CanonicalDocument = {
            cts_hash: await computeSha256(sourceJoined),
            shingle_signature: computeMinHashSignature(sourceJoined),
            title: 'Source Edition',
            total_blocks: sourceBlocks.length,
            blocks: sourceBlocks,
          };

          // Pick a substantial substring in the middle of the target block
          const targetBlock = sourceBlocks[targetIdx];
          const words = targetBlock.text.split(' ');
          const anchorPhrase = words.slice(3, 8).join(' ');
          const startOffset = targetBlock.text.indexOf(anchorPhrase);
          const endOffset = startOffset + anchorPhrase.length;

          const anchor = makeAnchor(sourceDoc, targetIdx, startOffset, endOffset);

          // Build drifted edition: prepend 5-20 front-matter blocks, mutate quotes/whitespace, and optionally inject 1-2 typos
          const driftedSentences = [...frontMatterSentences, ...baseSentences];
          const driftedTargetIdx = targetIdx + frontMatterSentences.length;

          const driftedBlocks: CanonicalBlock[] = driftedSentences.map((s, idx) => {
            let text = `  "${s.replace(/ /g, '   ')}"  `;
            if (idx === driftedTargetIdx && typoMode > 0) {
              // Mutate 1 or 2 characters inside the target phrase without destroying length
              const phrasePos = text.indexOf(words[4]);
              if (phrasePos !== -1 && words[4].length >= 4) {
                const chars = text.split('');
                chars[phrasePos + 1] = chars[phrasePos + 1] === 'z' ? 'q' : 'z';
                if (typoMode === 2 && words[6].length >= 4) {
                  const p2 = text.indexOf(words[6]);
                  if (p2 !== -1) {
                    chars[p2 + 1] = chars[p2 + 1] === 'x' ? 'k' : 'x';
                  }
                }
                text = chars.join('');
              }
            }
            return {
              block_index: idx,
              text,
              normalized_text: normalizeText(text),
              chapter_index: Math.floor(idx / 20),
            };
          });

          const driftedJoined = driftedBlocks.map((b) => b.normalized_text).join('\n');
          const driftedDoc: CanonicalDocument = {
            cts_hash: await computeSha256(driftedJoined),
            shingle_signature: computeMinHashSignature(driftedJoined),
            title: 'Drifted Edition',
            total_blocks: driftedBlocks.length,
            blocks: driftedBlocks,
          };

          const similarity = jaccardSimilarity(
            sourceDoc.shingle_signature,
            driftedDoc.shingle_signature
          );
          expect(similarity).toBeGreaterThanOrEqual(0.85);

          const resolved = resolveEditionAnchor(anchor, driftedDoc);
          expect(resolved.block_index).toBe(driftedTargetIdx);
          expect(['exact', 'fuzzy']).toContain(resolved.status);
          expect(resolved.end_offset).toBeGreaterThan(resolved.start_offset);
        }
      ),
      PBT_HEAVY_OPTIONS
    );
  }, 180_000);

  it('Integration 4: EPUB Compiler produces valid CTS from in-memory zip', async () => {
    const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

    const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Parallel &amp; Canonical Test</dc:title>
  </metadata>
  <manifest>
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="chapters/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="chapters/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="cover"/>
    <itemref idref="toc"/>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

    const coverHtml = `<html><body><h1>Cover Page Should Be Skipped</h1></body></html>`;
    const tocHtml = `<html><body><p>Table of Contents Should Be Skipped</p></body></html>`;
    const ch1Html = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title><style>p { color: black; }</style></head>
  <body>
    <h1>Chapter One: Arrival</h1>
    <p>It was a <em>bright</em> &ldquo;morning&rdquo; in November&#8212;cold and clear.</p>
    <blockquote><p>A nested quote paragraph &amp; entity test.</p></blockquote>
  </body>
</html>`;
    const ch2Html = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h2>Chapter Two: Departure</h2>
    <p>They boarded the train at dawn&hellip; never looking back.</p>
  </body>
</html>`;

    const epubBytes = zipSync({
      'mimetype': strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(containerXml),
      'OEBPS/content.opf': strToU8(contentOpf),
      'OEBPS/cover.xhtml': strToU8(coverHtml),
      'OEBPS/toc.xhtml': strToU8(tocHtml),
      'OEBPS/chapters/ch1.xhtml': strToU8(ch1Html),
      'OEBPS/chapters/ch2.xhtml': strToU8(ch2Html),
    });

    const doc = await compileEpubToCTS(epubBytes);

    expect(doc.title).toBe('The Parallel & Canonical Test');
    // Pinned before the DOM parser rewrite: annotations are matched by this hash.
    expect(doc.cts_hash).toBe('94311e975bc8b9624346c17d2ca3e1405f92f88ae05d3a3e7f87ed5dc72a4b80');
    expect(doc.total_blocks).toBe(5);
    expect(doc.blocks.length).toBe(5);
    expect(doc.cts_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.shingle_signature.length).toBe(128);

    expect(doc.blocks[0]).toMatchObject({
      block_index: 0,
      text: 'Chapter One: Arrival',
      normalized_text: 'chapter one: arrival',
      chapter_index: 0,
      kind: 'heading',
      heading_level: 1,
    });
    expect(doc.blocks[1].text).toBe(
      'It was a bright \u201Cmorning\u201D in November\u2014cold and clear.'
    );
    expect(doc.blocks[1].normalized_text).toBe(
      'it was a bright "morning" in november\u2014cold and clear.'
    );
    expect(doc.blocks[2].text).toBe('A nested quote paragraph & entity test.');
    expect(doc.blocks[3].chapter_index).toBe(1);
    expect(doc.blocks[4].chapter_index).toBe(1);
  });

  it('EditionMatcher unit tests: O(1) fast path, duplicate disambiguation, and Tier 3 orphan', async () => {
    const rawBlocks = [
      'First context says the door opened slowly.',
      'Second context says the door opened quickly.',
      'Unrelated closing paragraph with different words.',
    ];
    const blocks: CanonicalBlock[] = rawBlocks.map((t, i) => ({
      block_index: i,
      text: t,
      normalized_text: normalizeText(t),
      chapter_index: 0,
    }));
    const joined = blocks.map((b) => b.normalized_text).join('\n');
    const doc: CanonicalDocument = {
      cts_hash: await computeSha256(joined),
      shingle_signature: computeMinHashSignature(joined),
      title: 'Unit Test Book',
      total_blocks: blocks.length,
      blocks,
    };

    // O(1) fast path
    const fastAnchor = makeAnchor(doc, 1, 20, 28);
    expect(resolveEditionAnchor(fastAnchor, doc)).toEqual({
      block_index: 1,
      start_offset: 20,
      end_offset: 28,
      status: 'exact',
    });

    // Duplicate phrase disambiguation via prefix/suffix on different hash
    const disambigAnchor: SyncedAnnotationAnchor = {
      ...makeAnchor(doc, 1, 20, 28),
      source_cts_hash: 'different_hash',
      exact: 'the door',
      prefix: 'second context says ',
      suffix: ' opened quickly.',
      relative_progress: 0.1,
    };
    const resolvedDup = resolveEditionAnchor(disambigAnchor, doc);
    expect(resolvedDup.block_index).toBe(1);
    expect(resolvedDup.status).toBe('exact');

    // Tier 3 graceful orphan
    const orphanAnchor: SyncedAnnotationAnchor = {
      source_cts_hash: 'other_hash',
      block_index: 0,
      start_offset: 0,
      end_offset: 10,
      relative_progress: 0.5,
      exact: 'completely nonexistent quantum astrophysics passage',
      prefix: 'nowhere to be found',
      suffix: 'never appeared in text',
    };
    const resolvedOrphan = resolveEditionAnchor(orphanAnchor, doc);
    expect(resolvedOrphan.status).toBe('orphaned');
    expect(resolvedOrphan.start_offset).toBe(0);
    expect(resolvedOrphan.end_offset).toBe(0);
  });
});

async function compileBody(body: string, metadata = '', extraBody?: string) {
  const files: Record<string, Uint8Array> = {
    'META-INF/container.xml': strToU8(
      '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'
    ),
    'content.opf': strToU8(`<package xmlns:dc="http://purl.org/dc/elements/1.1/">
      <metadata><dc:title>Fixture</dc:title>${metadata}</metadata>
      <manifest>
        <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        <item id="pic" href="pic.png" media-type="image/png"/>
      </manifest>
      <spine><itemref idref="a"/>${extraBody ? '<itemref idref="b"/>' : ''}</spine>
    </package>`),
    'a.xhtml': strToU8(`<?xml version="1.0"?><html><head><title>x</title></head><body>${body}</body></html>`),
    'pic.png': new Uint8Array([137, 80, 78, 71]),
  };
  if (extraBody) files['b.xhtml'] = strToU8(`<html><body>${extraBody}</body></html>`);
  const doc = await compileEpubToCTS(zipSync(files));
  // The reader maps DOM offsets onto block.text, so inlines must always flatten back to it.
  for (const block of doc.blocks) {
    if (block.inlines) expect(flattenInlineText(block.inlines)).toBe(block.text);
  }
  return doc;
}

const textsOf = (doc: CanonicalDocument) => doc.blocks.map((b) => b.text);

describe('EPUB DOM compiler', () => {
  it('does not close nested same-name containers early', async () => {
    const doc = await compileBody(`
      <div><div><p>Inner</p></div><p>Still inside</p></div>
      <blockquote><blockquote><p>Deep</p></blockquote><p>Shallow</p></blockquote>
      <ul><li>One<ol start="3"><li>Nested</li></ol></li><li>Two</li></ul>`);

    expect(textsOf(doc)).toEqual(['Inner', 'Still inside', 'Deep', 'Shallow', 'One', 'Nested', 'Two']);
    const [, , deep, shallow, one, nested, two] = doc.blocks;
    expect(deep.quote!.path).toHaveLength(2);
    expect(shallow.quote!.path).toEqual(deep.quote!.path.slice(0, 1));
    expect(one.list).toMatchObject([{ ordered: false, item: 0 }]);
    expect(nested.list).toMatchObject([{ ordered: false }, { ordered: true, start: 3, item: 0 }]);
    expect(two.list).toMatchObject([{ item: 1 }]);
  });

  it('keeps non-breaking spaces and first-line <pre> indentation', async () => {
    const doc = await compileBody(`<p>M.&nbsp;Dupont\n   said&#160;no</p><pre>\n    indented\n  less\n</pre>`);
    // The hash is built from normalized text, which must match what the old compiler produced.
    expect(doc.blocks.map((b) => b.normalized_text)).toEqual(
      ['M. Dupont said no', 'indented\n  less'].map(normalizeText)
    );
    expect(textsOf(doc)).toEqual(['M. Dupont said no', '    indented\n  less']);
  });

  it('reads an XHTML <br></br> pair as one line break', async () => {
    const doc = await compileBody('<p>a<br></br>b<br/>c<BR></BR>d</p>');
    expect(textsOf(doc)).toEqual(['a\nb\nc\nd']);
  });

  it('records dc:language, dc:creator and element languages without inventing any', async () => {
    const doc = await compileBody(
      `<p lang="fr">Bonjour</p><p>She said <span xml:lang="de">ja</span>.</p>`,
      '<dc:language>en-GB</dc:language><dc:creator>A. Writer</dc:creator>'
    );
    expect(doc.language).toBe('en-GB');
    expect(doc.author).toBe('A. Writer');
    expect(doc.blocks[0].lang).toBe('fr');
    expect(doc.blocks[1].lang).toBeUndefined();
    expect(doc.blocks[1].inlines).toContainEqual({
      type: 'span',
      lang: 'de',
      children: [{ type: 'text', text: 'ja' }],
    });

    const bare = await compileBody('<p>Text</p>');
    expect(bare.language).toBeUndefined();
    expect(bare.author).toBeUndefined();
  });

  it('keeps foreword and dedication documents', async () => {
    const doc = await compileEpubToCTS(
      zipSync({
        'META-INF/container.xml': strToU8(
          '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'
        ),
        'content.opf': strToU8(`<package><manifest>
          <item id="dedication" href="dedication.xhtml"/><item id="foreword" href="foreword.xhtml"/>
        </manifest><spine><itemref idref="dedication"/><itemref idref="foreword"/></spine></package>`),
        'dedication.xhtml': strToU8('<html><body><p>For Ada.</p></body></html>'),
        'foreword.xhtml': strToU8('<html><body><p>Before we begin.</p></body></html>'),
      })
    );
    expect(textsOf(doc)).toEqual(['For Ada.', 'Before we begin.']);
    expect(doc.chapters).toHaveLength(2);
  });

  it('preserves tables, attributions, inline semantics and images in source order', async () => {
    const doc = await compileBody(`
      <table><thead><tr><th>Year</th><th>Tide</th></tr></thead>
        <tbody><tr><td>1894</td><td><em>High</em></td></tr></tbody></table>
      <blockquote><p>Quoted.</p><cite>Maren</cite></blockquote>
      <blockquote><p>Again.</p><footer>— Ellis</footer></blockquote>
      <p><small>Small</small> <u>under</u> <s>struck</s> <span class="smallcaps">caps</span></p>
      <p>Before <img src="pic.png" alt="mid"/> after</p>
      <h2><img src="pic.png" alt="ornament"/> Heading</h2>`);

    const [table, quoted, cite, again, footer, inline, ...rest] = doc.blocks;
    expect(table.kind).toBe('table');
    expect(table.text).toBe('Year\tTide\n1894\tHigh');
    expect(table.table!.headers[0][0].header).toBe(true);
    expect(table.table!.rows[0][1].inlines[0].type).toBe('em');
    expect(quoted.quote!.attribution).toBeUndefined();
    expect([cite.text, cite.quote!.attribution]).toEqual(['Maren', true]);
    expect(again.quote!.path).not.toEqual(quoted.quote!.path);
    expect([footer.text, footer.quote!.attribution]).toEqual(['— Ellis', true]);
    expect(inline.inlines!.map((n) => n.type).filter((t) => t !== 'text')).toEqual([
      'small_caps',
      'u',
      's',
      'small_caps',
    ]);
    expect(rest.map((b) => [b.kind, b.text])).toEqual([
      ['paragraph', 'Before'],
      ['image', 'mid'],
      ['paragraph', 'after'],
      ['image', 'ornament'],
      ['heading', 'Heading'],
    ]);
  });

  it('lands links to empty anchors on the following block', async () => {
    const doc = await compileBody(
      '<p><a href="#spot">go</a></p><p>skip</p><a id="spot"></a><p>here</p>'
    );
    const link = doc.blocks[0].inlines![0];
    expect(link).toMatchObject({ type: 'link', target_block: 2 });
    expect(doc.blocks[2].anchor_ids).toEqual(['spot']);
  });

  it('lifts referenced footnotes out of the body and leaves unreferenced ones in place', async () => {
    const doc = await compileBody(
      `<p>Claim<a epub:type="noteref" href="#fn1">1</a> and<a href="b.xhtml#en1">2</a></p>
       <aside epub:type="footnote" id="fn1"><p><a role="doc-backlink" href="#top">↩</a> The source.</p></aside>
       <aside epub:type="footnote" id="orphan"><p>Nothing links here.</p></aside>`,
      '',
      '<h1>Notes</h1><ol><li role="doc-endnote" id="en1">An endnote.</li></ol>'
    );

    expect(textsOf(doc)).toEqual(['Claim1 and2', 'Nothing links here.']);
    expect(doc.chapters).toHaveLength(1);
    expect(doc.notes!['a.xhtml#fn1']).toMatchObject({
      kind: 'footnote',
      paragraphs: [[{ type: 'text', text: 'The source.' }]],
    });
    expect(doc.notes!.en1.kind).toBe('endnote');
    const links = doc.blocks[0].inlines!.filter((n) => n.type === 'link');
    expect(links).toMatchObject([
      { noteref: true, note_key: 'a.xhtml#fn1' },
      { noteref: true, note_key: 'b.xhtml#en1' },
    ]);
  });

  it('lifts class-marked converter notes so their files never become chapters', async () => {
    // Calibre output: one file per note, a "[←N]" backlink, classes instead of epub:type.
    const doc = await compileBody(
      `<p>Claim<sup><a id="back_note_1" href="b.xhtml#note_1" class="noteref">1</a></sup></p>`,
      '',
      `<dl id="note_1" class="footnote1"><dt>[<a href="a.xhtml#back_note_1">←1</a>]</dt>
         <dd><p> The source.</p></dd></dl>`
    );

    expect(textsOf(doc)).toEqual(['Claim1']);
    expect(doc.chapters).toHaveLength(1);
    expect(doc.notes!['b.xhtml#note_1']).toMatchObject({
      kind: 'footnote',
      paragraphs: [[{ type: 'text', text: 'The source.' }]],
    });
    const link = doc.blocks[0].inlines!.find((n) => n.type === 'sup');
    expect(JSON.stringify(link)).toContain('"noteref":true');
  });
});
