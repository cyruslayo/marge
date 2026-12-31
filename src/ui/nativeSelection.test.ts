// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import { selectionResultFromRange, useNativeSelection } from './useNativeSelection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(...texts: string[]): CanonicalDocument {
  return {
    cts_hash: 'native-selection-test',
    title: 'Test',
    author: 'Tester',
    total_blocks: texts.length,
    blocks: texts.map((text, index) => ({
      block_index: index,
      chapter_index: 0,
      kind: 'paragraph',
      text,
      normalized_text: text.toLowerCase(),
    })),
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
  afterEach(() => {
    vi.useRealTimers();
    window.getSelection()?.removeAllRanges();
  });

  it('maps a word selected inside a block to the same anchor a swipe produces', () => {
    const text = 'At low tide the causeway between two sea-stacks.';
    const { article, p } = mountArticle(text);
    const node = p.firstChild as Text;
    const range = document.createRange();
    range.setStart(node, text.indexOf('causeway'));
    range.setEnd(node, text.indexOf('causeway') + 'causeway'.length);
    const result = selectionResultFromRange(article, makeDoc(text), range);
    expect(result?.source).toBe('native');
    expect(result?.anchor).toMatchObject({
      block_index: 0,
      start_offset: 16,
      end_offset: 24,
      exact: 'causeway',
    });
    expect(result?.rect.width).toBeGreaterThanOrEqual(0);
    article.remove();
  });

  it('rejects collapsed and outside selections, and keeps a forward cross-block selection', () => {
    const text = 'First paragraph. Second paragraph.';
    const { article, p } = mountArticle(text);
    const node = p.firstChild as Text;
    const doc = makeDoc(text, 'Another block.');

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
    expect(selectionResultFromRange(article, doc, cross)).toMatchObject({
      anchor: { block_index: 0, start_offset: 0, end_offset: text.length, exact: text },
      continuation: [{ block_index: 1, start_offset: 0, end_offset: 5, exact: 'Anoth' }],
    });

    outside.remove();
    article.remove();
  });

  it('debounces selectionchange, emits onClear on collapse, and suppresses onClear when disabled', () => {
    vi.useFakeTimers();
    const text = 'At low tide the causeway appeared.';
    const { article, p } = mountArticle(text);
    const doc = makeDoc(text);
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    function Harness({ enabled }: { enabled: boolean }) {
      useNativeSelection({ container: article, doc, enabled, onSelect, onClear });
      return null;
    }

    act(() => root.render(createElement(Harness, { enabled: true })));

    const sel = window.getSelection()!;
    const setWord = (word: string) => {
      const start = text.indexOf(word);
      const range = document.createRange();
      range.setStart(p.firstChild as Text, start);
      range.setEnd(p.firstChild as Text, start + word.length);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    };

    // Rapid handle updates settle to a single emission.
    act(() => {
      setWord('low');
      setWord('tide');
      vi.advanceTimersByTime(59);
    });
    expect(onSelect).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0]).toMatchObject({
      source: 'native',
      anchor: { exact: 'tide' },
    });

    // Collapsing the native selection clears the active native dock immediately.
    act(() => {
      sel.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(onClear).toHaveBeenCalledTimes(1);

    // Emit again, then disable (e.g. Note composer opened) and confirm collapse does not clear.
    act(() => {
      setWord('causeway');
      vi.advanceTimersByTime(60);
    });
    expect(onSelect).toHaveBeenCalledTimes(2);

    act(() => root.render(createElement(Harness, { enabled: false })));
    act(() => {
      sel.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(onClear).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    host.remove();
    article.remove();
  });

  it.each(['mouse', 'touch'])('times and labels a %s selection for the right menu', (pointerType) => {
    vi.useFakeTimers();
    const text = 'At low tide the causeway appeared.';
    const { article, p } = mountArticle(text);
    const onSelect = vi.fn();
    const host = document.createElement('div');
    const root: Root = createRoot(host);
    const doc = makeDoc(text);
    function Harness() {
      useNativeSelection({ container: article, doc, enabled: true, onSelect });
      return null;
    }
    act(() => root.render(createElement(Harness)));

    act(() => {
      if (pointerType === 'touch') {
        document.dispatchEvent(new Event('touchstart'));
      } else {
        document.dispatchEvent(new PointerEvent('pointerdown', { pointerType }));
      }
      const range = document.createRange();
      range.setStart(p.firstChild as Text, 3);
      range.setEnd(p.firstChild as Text, 11);
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(500);
    });
    // Touch handles update the menu as they move; a mouse drag waits for release.
    expect(onSelect).toHaveBeenCalledTimes(pointerType === 'touch' ? 1 : 0);

    act(() => {
      if (pointerType === 'touch') {
        document.dispatchEvent(new Event('touchend'));
      } else {
        document.dispatchEvent(new PointerEvent('pointerup', { pointerType }));
      }
      vi.advanceTimersByTime(80);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].viaMouse).toBe(pointerType === 'mouse' ? true : undefined);

    act(() => root.unmount());
    article.remove();
  });

  it('ignores touch pointercancel while tracking touchstart/touchend dragging', () => {
    vi.useFakeTimers();
    const text = 'At low tide the causeway appeared.';
    const { article, p } = mountArticle(text);
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const host = document.createElement('div');
    const root: Root = createRoot(host);
    const doc = makeDoc(text);
    function Harness() {
      useNativeSelection({ container: article, doc, enabled: true, onSelect, onClear });
      return null;
    }
    act(() => root.render(createElement(Harness)));

    act(() => {
      document.dispatchEvent(new Event('touchstart'));
      const range = document.createRange();
      range.setStart(p.firstChild as Text, 3);
      range.setEnd(p.firstChild as Text, 11);
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(160);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);

    // WebKit fires pointercancel when native selection takes over; it must not end touchDragging
    // and cause a transient collapse during handle adjustment to dismiss immediately.
    act(() => {
      document.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch' }));
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(onClear).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(160);
    });
    expect(onClear).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    article.remove();
  });

  it('clips paginated touch selections to the visible column', () => {
    vi.useFakeTimers();
    const text = 'First paragraph.';
    const { article, p } = mountArticle(text);
    article.className = 'marge-reader-canvas marge-paginated-track';
    const viewport = document.createElement('div');
    document.body.appendChild(viewport);
    viewport.appendChild(article);
    const second = document.createElement('p');
    second.dataset.blockIndex = '1';
    second.textContent = 'Second block.';
    article.appendChild(second);

    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      right: 200,
      top: 0,
      bottom: 400,
      width: 100,
      height: 400,
    } as DOMRect);
    vi.spyOn(p, 'getClientRects').mockReturnValue([
      { left: -500, right: -400, top: 100, bottom: 140, width: 100, height: 40 } as DOMRect,
    ] as unknown as DOMRectList);
    vi.spyOn(second, 'getClientRects').mockReturnValue([
      { left: 100, right: 200, top: 100, bottom: 140, width: 100, height: 40 } as DOMRect,
    ] as unknown as DOMRectList);

    const onSelect = vi.fn();
    const host = document.createElement('div');
    const root: Root = createRoot(host);
    const doc = makeDoc(text, 'Second block.');
    function Harness() {
      useNativeSelection({ container: article, doc, enabled: true, onSelect });
      return null;
    }
    act(() => root.render(createElement(Harness)));

    act(() => {
      document.dispatchEvent(new Event('touchstart'));
      const range = document.createRange();
      range.setStart(p.firstChild as Text, 0);
      range.setEnd(second.firstChild as Text, 6);
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('touchend'));
      vi.advanceTimersByTime(80);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].anchor).toMatchObject({
      block_index: 1,
      start_offset: 0,
      end_offset: 6,
      exact: 'Second',
    });

    act(() => root.unmount());
    viewport.remove();
  });
});
