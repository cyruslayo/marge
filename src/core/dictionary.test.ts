// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDictionaryCache,
  DICTIONARY_OFFLINE,
  isDictionaryCandidate,
  lookupOnline,
  lookupWord,
  NO_DEFINITION_FOUND,
  normalizeWordSelection,
} from './dictionary';

const payload = [
  {
    word: 'serendipity',
    phonetic: '/ˌserənˈdɪpɪti/',
    phonetics: [{ text: '/ˌserənˈdɪpɪti/' }],
    meanings: [
      {
        partOfSpeech: 'noun',
        definitions: [
          { definition: 'The occurrence of happy events by chance.' },
          {
            definition: 'A fortunate discovery made while looking for something else.',
            example: 'A serendipity of the archive.',
          },
          { definition: 'Unexpected good fortune.' },
          { definition: 'A fourth definition that the card leaves out.' },
        ],
      },
      {
        partOfSpeech: 'adjective',
        definitions: [{ definition: 'Characterised by happy accidents.' }],
      },
    ],
  },
];

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('dictionary lookup', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    clearDictionaryCache();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalises a short selection to one or two words', () => {
    expect(normalizeWordSelection('  “Serendipity,”  ')).toBe('serendipity');
    expect(normalizeWordSelection('cold-blooded')).toBe('cold-blooded');
    expect(normalizeWordSelection('two words')).toBe('two words');
    expect(normalizeWordSelection('three whole words')).toBeNull();
    expect(normalizeWordSelection('a phrase with far too many letters to be a dictionary word')).toBeNull();
    expect(isDictionaryCandidate('quick')).toBe(true);
    expect(isDictionaryCandidate('quick, brown fox')).toBe(false);
  });

  it('goes online only when asked, then keeps the answer on the device', async () => {
    fetchMock.mockResolvedValueOnce(response(payload));

    expect(await lookupWord('serendipity')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    const first = await lookupOnline('Serendipity');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.dictionaryapi.dev/api/v2/entries/en/serendipity'
    );
    expect(first.error).toBeUndefined();
    expect(first.word).toBe('serendipity');
    expect(first.phonetic).toBe('/ˌserənˈdɪpɪti/');
    expect(first.meanings[0].partOfSpeech).toBe('noun');
    expect(first.meanings[0].definitions).toHaveLength(3);
    expect(first.meanings[0].definitions[1].example).toBe('A serendipity of the archive.');
    expect(first.cached).toBeUndefined();

    const second = await lookupWord('serendipity');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second?.cached).toBe(true);
    expect(second?.meanings).toEqual(first.meanings);
  });

  it('reads a cached answer from localStorage without the network', async () => {
    localStorage.setItem(
      'marge:dict:v1',
      JSON.stringify({
        harbour: {
          entry: {
            word: 'harbour',
            phonetic: '/ˈhɑːbə/',
            meanings: [
              {
                partOfSpeech: 'noun',
                definitions: [{ definition: 'A sheltered place for ships.' }],
              },
            ],
          },
          at: Date.now(),
        },
      })
    );

    const result = await lookupWord('harbour');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result?.cached).toBe(true);
    expect(result?.meanings[0].definitions[0].definition).toBe('A sheltered place for ships.');
  });

  it('returns clean states for missing words and offline readers', async () => {
    fetchMock.mockResolvedValueOnce(response({}, 404));
    const missing = await lookupOnline('zzzznotaword');
    expect(missing.error).toBe(NO_DEFINITION_FOUND);
    expect(missing.meanings).toEqual([]);

    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const offline = await lookupOnline('newlycoined');
    expect(offline.error).toBe(DICTIONARY_OFFLINE);
    expect(offline.meanings).toEqual([]);
  });
});
