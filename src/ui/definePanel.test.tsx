// @vitest-environment happy-dom
/** Define asks before it downloads or goes online, then answers from the device. */
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const file = readFileSync('public/dictionary/en-v1.bin');
let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text);
// Updates only show once an act() ends, so wait in short ones.
async function until(check: () => void) {
  for (let i = 0; i < 100; i += 1) {
    await act(() => new Promise((ok) => setTimeout(ok, 20)));
    try {
      return check();
    } catch {
      // Not yet.
    }
  }
  check();
}

async function open(selection: string) {
  const { DefinePanel } = await import('./DefinePanel');
  await act(async () => root.render(<DefinePanel key={selection} selection={selection} onClose={vi.fn()} />));
}

beforeEach(async () => {
  // A fresh, empty device for each test; happy-dom has no IndexedDB.
  vi.resetModules();
  localStorage.clear();
  const data = new Map<string, unknown>();
  vi.doMock('../core/offlineDictionary', async (original) => {
    const real = await original<typeof import('../core/offlineDictionary')>();
    return {
      ...real,
      offlineDictionary: new real.OfflineDictionary({
        get: async (key) => data.get(key),
        putAll: async (entries) => entries.forEach(([key, value]) => data.set(key, value)),
      }),
    };
  });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('Define', () => {
  it('offers the download first, and sends nothing until the reader chooses', async () => {
    await open('noses');
    await until(() => expect(button('Download dictionary')).toBeDefined());
    expect(host.textContent).toContain('9.3 MB');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('opens the word by itself once downloaded, credits Wiktionary, then stays off the network', async () => {
    fetchMock.mockImplementation(async () => new Response(file));
    await open('noses');
    await until(() => expect(button('Download dictionary')).toBeDefined());
    act(() => button('Download dictionary')!.click());
    await until(() => expect(host.textContent).toContain('A form of nose'));
    expect(host.querySelector('a[href="https://en.wiktionary.org/wiki/nose"]')).not.toBeNull();
    expect(host.querySelector('a[href*="by-sa/4.0"]')).not.toBeNull();
    await open('quoth');
    await until(() => expect(host.textContent).toContain('archaic'));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/dictionary/en-v1.bin']);
  });

  it('says when the download fails and offers another go', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await open('nose');
    await until(() => expect(button('Download dictionary')).toBeDefined());
    act(() => button('Download dictionary')!.click());
    await until(() => expect(button('Try again')).toBeDefined());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("didn't finish");
  });

  it('looks online only when asked, and says where the word goes', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify([{ word: 'nose', meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'It smells.' }] }] }])
      )
    );
    await open('nose');
    await until(() => expect(button('Look up online')).toBeDefined());
    expect(host.textContent).toContain('dictionaryapi.dev');
    act(() => button('Look up online')!.click());
    await until(() => expect(host.textContent).toContain('It smells.'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
