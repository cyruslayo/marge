import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { strToU8, zipSync } from 'fflate';
import { compileEpubToCTS } from './epubCompiler';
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
  it('Property 1: Sweep-Line Losslessness (200 runs)', () => {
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
      { numRuns: 200 }
    );
  });

  it('Property 2: Sweep-Line Order Independence (200 runs)', () => {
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
      { numRuns: 200 }
    );
  });

  it('Property 3: Edition-Drift Resilience (200 runs)', async () => {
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
      { numRuns: 200 }
    );
  }, 30_000);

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
