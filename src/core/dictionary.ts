/**
 * Dictionary lookup for the action dock.
 *
 * `lookupWord` answers from this device: the downloaded dictionary, or an answer
 * kept from an earlier online lookup. It never touches the network. Only
 * `lookupOnline`, which the reader has to ask for, sends a word to the free
 * Dictionary API. Failures resolve to a reader-friendly message, never a throw.
 */
import { offlineDictionary } from './offlineDictionary';

export const DICTIONARY_CACHE_KEY = 'marge:dict:v1';
export const DICTIONARY_MAX_CACHE_ENTRIES = 200;
export const DICTIONARY_ENDPOINT = 'https://api.dictionaryapi.dev/api/v2/entries/en';

export const NO_DEFINITION_FOUND = 'No definition found';
export const DICTIONARY_OFFLINE =
  "Couldn't reach the online dictionary. Check your connection and try again.";

export interface DictionaryDefinition {
  definition: string;
  example?: string;
  /** How the word is used, such as "archaic, literary". */
  label?: string;
}

export interface DictionaryMeaning {
  partOfSpeech: string;
  definitions: DictionaryDefinition[];
}

export interface DictionaryEntry {
  word: string;
  phonetic?: string;
  meanings: DictionaryMeaning[];
}

/** A lookup answer. `error` is set instead of meanings when nothing was found. */
export interface DictionaryResult {
  word: string;
  phonetic?: string;
  meanings: DictionaryMeaning[];
  cached?: boolean;
  error?: string;
  /** Set when the meanings belong to another word: "noses" to "nose", "odour" to "odor". */
  formOf?: { word: string; kind: 'form' | 'spelling' | 'from' };
  /** Other answers worth showing: "saw" is a tool, and also a form of "see". */
  also?: DictionaryResult[];
}

interface CachedEntry {
  entry: DictionaryEntry;
  at: number;
}

type DictionaryCache = Record<string, CachedEntry>;

const memoryCache = new Map<string, DictionaryEntry>();

/**
 * A selection is worth defining when it is at most 32 characters and one or
 * two words made only of letters, hyphens and the usual apostrophes.
 */
const WORD_PATTERN = /^[a-z]+(?:[-'’][a-z]+)*(?:\s+[a-z]+(?:[-'’][a-z]+)*)?$/;

/** Trim, drop wrapping punctuation, lower-case, and collapse whitespace. */
export function normalizeWordSelection(raw: string): string | null {
  let word = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!word) return null;
  // Quotes, dashes and ellipses are selection artefacts, not part of the word.
  word = word.replace(/^[^a-z]+/i, '').replace(/[^a-z'’]+$/i, '');
  if (!word || word.length > 32) return null;
  if (word.split(' ').length > 2) return null;
  if (!WORD_PATTERN.test(word)) return null;
  return word;
}

export function isDictionaryCandidate(raw: string): boolean {
  return normalizeWordSelection(raw) !== null;
}

function readCache(): DictionaryCache {
  try {
    const raw = globalThis.localStorage?.getItem(DICTIONARY_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as DictionaryCache;
  } catch {
    return {};
  }
}

function writeCache(cache: DictionaryCache): void {
  try {
    const entries = Object.entries(cache);
    if (entries.length > DICTIONARY_MAX_CACHE_ENTRIES) {
      // Oldest answers leave first; the cap keeps localStorage small.
      entries.sort(([, a], [, b]) => a.at - b.at);
      const kept = entries.slice(entries.length - DICTIONARY_MAX_CACHE_ENTRIES);
      cache = Object.fromEntries(kept);
    }
    globalThis.localStorage?.setItem(DICTIONARY_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Storage can be full or blocked; the in-memory map still serves this session.
  }
}

function cacheLookup(word: string): DictionaryEntry | null {
  const inMemory = memoryCache.get(word);
  if (inMemory) return inMemory;
  const entry = readCache()[word]?.entry;
  if (entry) memoryCache.set(word, entry);
  return entry ?? null;
}

function cacheStore(word: string, entry: DictionaryEntry): void {
  memoryCache.set(word, entry);
  const cache = readCache();
  cache[word] = { entry, at: Date.now() };
  writeCache(cache);
}

/** Test seam: empty both the in-memory map and the persisted cache. */
export function clearDictionaryCache(): void {
  memoryCache.clear();
  try {
    globalThis.localStorage?.removeItem(DICTIONARY_CACHE_KEY);
  } catch {
    // Nothing to clear.
  }
}

function phoneticOf(entry: Record<string, unknown>): string | undefined {
  const direct = entry.phonetic;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const phonetics = Array.isArray(entry.phonetics) ? entry.phonetics : [];
  for (const item of phonetics) {
    if (!item || typeof item !== 'object') continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return undefined;
}

function parseEntry(raw: unknown, fallbackWord: string): DictionaryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const rawMeanings = Array.isArray(record.meanings) ? record.meanings : [];
  const meanings: DictionaryMeaning[] = [];
  for (const item of rawMeanings) {
    if (!item || typeof item !== 'object') continue;
    const meaning = item as Record<string, unknown>;
    const definitions: DictionaryDefinition[] = [];
    const rawDefinitions = Array.isArray(meaning.definitions) ? meaning.definitions : [];
    for (const def of rawDefinitions) {
      if (!def || typeof def !== 'object') continue;
      const definition = (def as { definition?: unknown }).definition;
      if (typeof definition !== 'string' || !definition.trim()) continue;
      const example = (def as { example?: unknown }).example;
      definitions.push({
        definition: definition.trim(),
        ...(typeof example === 'string' && example.trim() ? { example: example.trim() } : {}),
      });
      if (definitions.length >= 3) break;
    }
    if (definitions.length === 0) continue;
    meanings.push({
      partOfSpeech:
        typeof meaning.partOfSpeech === 'string' && meaning.partOfSpeech.trim()
          ? meaning.partOfSpeech.trim()
          : 'definition',
      definitions,
    });
    if (meanings.length >= 4) break;
  }
  if (meanings.length === 0) return null;
  return {
    word:
      typeof record.word === 'string' && record.word.trim()
        ? record.word.trim()
        : fallbackWord,
    ...(phoneticOf(record) ? { phonetic: phoneticOf(record) } : {}),
    meanings,
  };
}

/**
 * Look a word up on this device. Null means there is no dictionary here yet, so
 * the reader can choose what to do. Never throws and never uses the network.
 */
export async function lookupWord(raw: string): Promise<DictionaryResult | null> {
  const word = normalizeWordSelection(raw);
  if (!word) {
    return { word: String(raw ?? '').trim(), meanings: [], error: NO_DEFINITION_FOUND };
  }
  const installed = await offlineDictionary.isReady();
  if (installed) {
    const found = await offlineDictionary.define(word).catch(() => null);
    if (found) return found;
  }
  const cached = cacheLookup(word);
  if (cached) return { ...cached, cached: true };
  return installed ? { word, meanings: [], error: NO_DEFINITION_FOUND } : null;
}

/** Ask the free Dictionary API. Only call this when the reader chose to. */
export async function lookupOnline(raw: string): Promise<DictionaryResult> {
  const word = normalizeWordSelection(raw);
  if (!word) {
    return { word: String(raw ?? '').trim(), meanings: [], error: NO_DEFINITION_FOUND };
  }

  let response: Response;
  try {
    response = await fetch(`${DICTIONARY_ENDPOINT}/${encodeURIComponent(word)}`);
  } catch {
    return { word, meanings: [], error: DICTIONARY_OFFLINE };
  }

  if (response.status === 404) {
    return { word, meanings: [], error: NO_DEFINITION_FOUND };
  }
  if (!response.ok) {
    return { word, meanings: [], error: DICTIONARY_OFFLINE };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { word, meanings: [], error: DICTIONARY_OFFLINE };
  }

  const entries = Array.isArray(payload) ? payload : [];
  for (const candidate of entries) {
    const entry = parseEntry(candidate, word);
    if (!entry) continue;
    cacheStore(word, entry);
    return entry;
  }
  return { word, meanings: [], error: NO_DEFINITION_FOUND };
}
