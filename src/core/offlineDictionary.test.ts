/** Reads the real file that readers download, so a bad rebuild fails here. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DictionaryResult } from './dictionary';
import { DICTIONARY_MEGABYTES, OfflineDictionary, type DictionaryStore } from './offlineDictionary';

const file = readFileSync('public/dictionary/en-v1.bin');

function memoryStore() {
  const data = new Map<string, unknown>();
  const store: DictionaryStore = {
    get: async (key) => data.get(key),
    putAll: async (entries) => entries.forEach(([key, value]) => data.set(key, value)),
  };
  return { data, store };
}

const serve = (body: BodyInit, status = 200) => {
  const fetchMock = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

async function installed() {
  serve(file);
  const { data, store } = memoryStore();
  const dictionary = new OfflineDictionary(store);
  expect(await dictionary.install()).toBe(true);
  vi.stubGlobal('fetch', () => {
    throw new Error('a lookup must not use the network');
  });
  return { data, store, dictionary };
}

const first = (result: DictionaryResult | null) => result?.meanings[0]?.definitions[0]?.definition ?? '';

afterEach(() => vi.unstubAllGlobals());

describe('the dictionary on the device', () => {
  it('states the size of the file truthfully', () => {
    expect(Math.round(file.length / 1e5) / 10).toBe(DICTIONARY_MEGABYTES);
  });

  it('knows everyday, old, little and modern words without the network', async () => {
    const { dictionary } = await installed();
    const words =
      'house melancholy reluctant vernier palimpsest gossamer whence thither prithee methinks quoth whom although lest geese wept slain selfie smartphone blog hashtag trousers honourable gaol absently gently happily sunday aardvark zymurgy';
    for (const word of words.split(' ')) {
      expect(first(await dictionary.define(word)), word).not.toBe('');
    }
    expect(await dictionary.define('zzzznotaword')).toBeNull();
    expect(first(await dictionary.define('reluctant'))).toMatch(/unwilling/i);
    expect((await dictionary.define('quoth'))?.meanings[0].definitions[0].label).toMatch(/archaic/);
  });

  it('explains a form or spelling through the word it comes from', async () => {
    const { dictionary } = await installed();
    expect((await dictionary.define('noses'))?.formOf).toEqual({ word: 'nose', kind: 'form' });
    const went = await dictionary.define('went');
    expect(went?.formOf).toEqual({ word: 'go', kind: 'form' });
    expect(first(went)).toMatch(/move/i);
    const odour = await dictionary.define('odour');
    expect(odour?.formOf).toEqual({ word: 'odor', kind: 'spelling' });
    expect(JSON.stringify(odour)).not.toContain('"US');
    expect((await dictionary.define('absently'))?.formOf).toEqual({ word: 'absent', kind: 'from' });
    expect((await dictionary.define('whale’s'))?.formOf?.word).toBe('whale');
    for (const word of ['laughingly', 'doubtingly', 'neighbour’s', 'children’s', 'colourfully', 'hypnotised']) {
      expect(first(await dictionary.define(word)), word).not.toBe('');
    }
    // A saw is a tool, and "saw" is also what someone did.
    expect((await dictionary.define('saw'))?.also?.[0].formOf?.word).toBe('see');
  });

  it('answers two words one at a time', async () => {
    const { dictionary } = await installed();
    const result = await dictionary.define('gossamer lamp');
    expect([result?.word, result?.also?.at(-1)?.word]).toEqual(['gossamer', 'lamp']);
    const stacks = await dictionary.define('sea-stacks');
    expect([stacks?.word, stacks?.also?.at(-1)?.word]).toEqual(['sea', 'stacks']);
  });

  it('is still there when Marge opens again', async () => {
    const { store } = await installed();
    const reopened = new OfflineDictionary(store);
    expect(await reopened.isReady()).toBe(true);
    expect(reopened.getStatus()).toEqual({ state: 'ready' });
    expect(first(await reopened.define('whale'))).not.toBe('');
  });

  it('downloads once however often it is asked, and reports progress', async () => {
    const fetchMock = serve(file);
    const dictionary = new OfflineDictionary(memoryStore().store);
    const seen: string[] = [];
    dictionary.subscribe(() => seen.push(dictionary.getStatus().state));
    await Promise.all([dictionary.install(), dictionary.install()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen[0]).toBe('downloading');
    expect(seen.at(-1)).toBe('ready');
  });

  it.each([
    ['a missing file', () => serve('', 404)],
    ['a web page in its place', () => serve('<!doctype html><title>Marge</title>')],
    ['a file cut short', () => serve(file.subarray(0, 500_000))],
  ])('keeps nothing from %s, and lets the reader try again', async (_, arrange) => {
    arrange();
    const { data, store } = memoryStore();
    const dictionary = new OfflineDictionary(store);
    expect(await dictionary.install()).toBe(false);
    expect(dictionary.getStatus().state).toBe('failed');
    expect(data.size).toBe(0);
    serve(file);
    expect(await dictionary.install()).toBe(true);
  });

  it('says so when the device is full', async () => {
    serve(file);
    const { store } = memoryStore();
    const dictionary = new OfflineDictionary({ ...store, putAll: () => Promise.reject(new Error('quota')) });
    expect(await dictionary.install()).toBe(false);
    expect(dictionary.getStatus()).toMatchObject({ state: 'failed', message: expect.stringMatching(/room/) });
  });
});
