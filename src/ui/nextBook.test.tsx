// @vitest-environment happy-dom
/** Between books, the reader is asked once, quietly, about the people they last read with. */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppNotification } from '../workers/syncClient';
import { NextBookCard, NextBookOffer } from './NextBook';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const show = (node: ReactNode) => act(async () => root.render(node));
const said = () => document.body.textContent ?? '';
const press = (label: string) =>
  act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === label)!.click());

function circle(id: string, meta: object) {
  window.localStorage.setItem(`marge:doc-group:book-${id}`, id);
  window.localStorage.setItem(
    `marge:circle-visit:${id}`,
    JSON.stringify({
      roster: { me: { display_name: 'Me', color: '#000000' }, ada: { display_name: 'Ada', color: '#B45309' } },
      meta: { id, title: 'Emma', mode: 'byo_epub', created_at: 1, ...meta },
    })
  );
}
const offer = (props: object = {}, onChoose = () => {}) => (
  <NextBookOffer key={JSON.stringify(props)} ctsHash="next" userId="me" addedAt={1} begun={false} onChoose={onChoose} {...props} />
);

beforeEach(() => {
  window.localStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

it('offers the last circle’s people for a book just begun, once', async () => {
  circle('old', { set_down_at: 50 });
  await show(offer({ begun: true }));
  expect(said()).toBe('');
  const chose = vi.fn();
  await show(offer({}, chose));
  expect(said()).toContain('Read this one with Ada?');
  await press('Yes');
  expect(chose).toHaveBeenCalledTimes(1);
  await show(null);
  await show(offer());
  expect(said()).toBe('');
});

it('stays quiet while a book is still open, or once the next circle has started', async () => {
  circle('old', {});
  await show(offer());
  expect(said()).toBe('');
  await show(null);
  circle('old', { set_down_at: 50 });
  // In one tap, the next circle starts a moment before the last book is set down.
  circle('new', { created_at: 49 });
  await show(offer());
  expect(said()).toBe('');
});

it('shows a friend’s next book on the shelf until it is joined or put aside', async () => {
  const asked = [
    {
      id: 'n',
      kind: 'next_book',
      title: 'Ada saved you a seat in Persuasion',
      url: '/?join=new&t=tok#from=Ada&book=Persuasion',
      group_id: 'new',
    } as AppNotification,
  ];
  const open = vi.fn();
  const card = <NextBookCard asked={asked} onOpen={open} />;
  await show(card);
  expect(said()).toContain('Ada saved you a seat in Persuasion.');
  await press('See the invite');
  expect(open).toHaveBeenCalledWith(asked[0]);
  expect(said()).toContain('Persuasion');
  window.localStorage.setItem('marge:doc-group:p', 'new');
  await show(null);
  await show(card);
  expect(said()).toBe('');
  // Leaving that circle later does not bring its invite back.
  window.localStorage.removeItem('marge:doc-group:p');
  await show(null);
  await show(card);
  expect(said()).toBe('');
  const other = { ...asked[0], group_id: 'other' };
  await show(<NextBookCard asked={[other]} onOpen={open} />);
  expect(said()).toContain('Persuasion');
  await press('Not now');
  expect(said()).toBe('');
});
