// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import { selectionResultFromRange } from './useNativeSelection';

function makeDoc(text: string): CanonicalDocument {
  return {
    cts_hash: 'native-selection-test',
    title: 'Test',
    author: 'Tester',
    total_blocks: 1,
    blocks: [
      {
        block_index: 0,
        chapter_index: 0,
        kind: 'paragraph',
        text,
        normalized_text: text.toLowerCase(),
      },
    ],
  } as unknown as CanonicalDocument;
}

function mountArticle(text: string): { article: HTMLElement; p: HTMLElement } {
  const article = document.createElement('article');
  article.className = 'marge-reader-canvas';
  const p = document.createElement('p');
  p.dataset.blockIndex = '0';
  p.textContent = text;
  article.appendChild(p);
  document.body.appendChild(article);
  return { article, p };
}

describe('native touch selection', () => {
  it('maps a word selected inside a block to the same anchor a swipe produces', () => {
    const text = 'At low tide the causeway between two sea-stacks.';
    const { article, p } = mountArticle(text);
    const node = p.firstChild as Text;
    const range = document.createRange();
    range.setStart(node, text.indexOf('causeway'));
    range.setEnd(node, text.indexOf('causeway') + 'causeway'.length);
    const result = selectionResultFromRange(article, makeDoc(text), range);
    expect(result?.anchor).toMatchObject({
      block_index: 0,
      start_offset: 16,
      end_offset: 24,
      exact: 'causeway',
    });
    expect(result?.rect.width).toBeGreaterThanOrEqual(0);
    article.remove();
  });

  it('rejects collapsed, outside and cross-block selections', () => {
    const text = 'First paragraph. Second paragraph.';
    const { article, p } = mountArticle(text);
    const node = p.firstChild as Text;
    const doc = makeDoc(text);

    const collapsed = document.createRange();
    collapsed.setStart(node, 2);
    collapsed.collapse(true);
    expect(selectionResultFromRange(article, doc, collapsed)).toBeNull();

    const outside = document.createElement('p');
    outside.textContent = 'Not book text';
    document.body.appendChild(outside);
    const outsideRange = document.createRange();
    outsideRange.selectNodeContents(outside);
    expect(selectionResultFromRange(article, doc, outsideRange)).toBeNull();

    const second = document.createElement('p');
    second.dataset.blockIndex = '1';
    second.textContent = 'Another block.';
    article.appendChild(second);
    const cross = document.createRange();
    cross.setStart(node, 0);
    cross.setEnd(second.firstChild as Text, 5);
    expect(selectionResultFromRange(article, doc, cross)).toBeNull();

    outside.remove();
    article.remove();
  });
});
