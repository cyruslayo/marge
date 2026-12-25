/**
 * The dictionary kept on the reader's device.
 *
 * One file (built by scripts/build-dictionary.mjs, which documents its layout) is
 * downloaded once, only when the reader asks, and unpacked into IndexedDB. It does not
 * use the Cache API: the service worker clears unknown caches on every release. A lookup
 * reads and inflates a single small block, and nothing about it leaves the device.
 */
import { inflateSync } from 'fflate';
import type { DictionaryDefinition, DictionaryMeaning, DictionaryResult } from './dictionary';

export const DICTIONARY_FILE = '/dictionary/en-v1.bin';
/** Shown before the download starts; a test keeps it true to the real file. */
export const DICTIONARY_MEGABYTES = 9.3;

const MAGIC = 'MARGEDIC';
const HEADER_KEY = 'header';

interface DictionaryHeader {
  version: number;
  keys: string[];
  sizes: number[];
}

export interface DictionaryStore {
  get(key: string): Promise<unknown>;
  /** Writes everything or nothing. */
  putAll(entries: Array<[string, unknown]>): Promise<void>;
}

export type DictionaryStatus =
  | { state: 'unknown' | 'absent' | 'ready' }
  | { state: 'downloading'; received: number; total: number }
  | { state: 'failed'; message: string };

const PARTS: Record<string, string> = {
  n: 'noun', v: 'verb', a: 'adjective', r: 'adverb', i: 'interjection', p: 'preposition', c: 'conjunction',
  o: 'pronoun', d: 'determiner', m: 'number', h: 'phrase', t: 'particle', e: 'article', x: 'contraction',
};
const OLD_LABELS = /\b(archaic|obsolete|dated|rare|dialectal|Scotland)\b/;
const SENSE_LABELS =
  /^((?:archaic|obsolete|dated|rare|dialectal|slang|informal|offensive|derogatory|vulgar|historical|poetic|literary|figuratively|nautical|UK|US|Scotland|Ireland)(?:,[A-Za-z]+)?):/;

export function parseDictionaryFile(file: Uint8Array): { header: DictionaryHeader; blocks: Uint8Array[] } {
  const text = new TextDecoder();
  if (file.length < 12 || text.decode(file.subarray(0, 8)) !== MAGIC) throw new Error('Not a dictionary file');
  const headerEnd = 12 + new DataView(file.buffer, file.byteOffset).getUint32(8, true);
  const header = JSON.parse(text.decode(file.subarray(12, headerEnd))) as DictionaryHeader;
  const blocks: Uint8Array[] = [];
  let at = headerEnd;
  for (const size of header.sizes) {
    blocks.push(file.slice(at, at + size));
    at += size;
  }
  if (at !== file.length || header.keys.length !== blocks.length) throw new Error('Incomplete dictionary file');
  return { header, blocks };
}

interface Entry {
  word: string;
  flag: string;
  phonetic?: string;
  meanings: DictionaryMeaning[];
}

function readSense(raw: string): DictionaryDefinition {
  const label = SENSE_LABELS.exec(raw)?.[1];
  return label
    ? { definition: raw.slice(label.length + 1), label: label.replace(',', ', ') }
    : { definition: raw };
}

function readLine(line: string): Entry {
  const [key, flag, sound, ...parts] = line.split('\t');
  return {
    word: flag === '^' ? key[0].toUpperCase() + key.slice(1) : key,
    flag: flag === '^' ? '' : flag,
    ...(sound ? { phonetic: `/${sound}/` } : {}),
    meanings: parts.map((part) => ({
      partOfSpeech: PARTS[part[0]] ?? 'definition',
      definitions: part.slice(1).split('|').map(readSense),
    })),
  };
}

const isOld = (meanings: DictionaryMeaning[]) =>
  meanings.every((m) => m.definitions.every((d) => OLD_LABELS.test(d.label ?? '')));

/** "odour" is explained by "odor", whose "US" label would only confuse. */
const withoutUs = (meanings: DictionaryMeaning[]) =>
  meanings.map((m) => ({
    ...m,
    definitions: m.definitions.map(({ label, ...d }) => {
      const rest = label?.split(', ').filter((l) => l !== 'US').join(', ');
      return rest ? { ...d, label: rest } : d;
    }),
  }));

/** Rare "-ly", "-ness" and "-ise" words are not in the file, but a plainer word usually is. */
function plainerWords(word: string): string[] {
  const own = /^(.+)'s?$/.exec(word);
  if (own) return [own[1]];
  const british = /^(.{3,})is(e|ed|es|ing|ation)$/.exec(word);
  if (british) return [`${british[1]}iz${british[2]}`];
  const made = /^(.{3,})(ly|ness)$/.exec(word);
  if (!made) return [];
  const [, stem, ending] = made;
  return [
    ...(stem.endsWith('i') ? [`${stem.slice(0, -1)}y`] : [stem]),
    ...(ending === 'ly' ? [`${stem}le`, `${stem}l`, stem.replace(/al$/, '')] : []),
  ];
}

export class OfflineDictionary {
  private status: DictionaryStatus = { state: 'unknown' };
  private header: DictionaryHeader | null = null;
  private opening: Promise<boolean> | null = null;
  private download: Promise<boolean> | null = null;
  private listeners = new Set<() => void>();

  constructor(private readonly store: DictionaryStore) {}

  getStatus = (): DictionaryStatus => this.status;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private setStatus(status: DictionaryStatus): void {
    this.status = status;
    for (const listener of this.listeners) listener();
  }

  /** True when the dictionary is on this device. Never throws. */
  isReady(): Promise<boolean> {
    if (this.header) return Promise.resolve(true);
    this.opening ??= this.store
      .get(HEADER_KEY)
      .catch(() => null)
      .then((found) => {
        this.opening = null;
        // A download that finished or started meanwhile knows better.
        if (this.header) return true;
        const header = found as DictionaryHeader | null | undefined;
        if (header && Array.isArray(header.keys)) {
          this.header = header;
          this.setStatus({ state: 'ready' });
          return true;
        }
        if (this.status.state === 'unknown') this.setStatus({ state: 'absent' });
        return false;
      });
    return this.opening;
  }

  /** Fetches the file once, whoever asks and however often. Carries on if the panel closes. */
  install(): Promise<boolean> {
    if (this.header) return Promise.resolve(true);
    this.download ??= this.fetchAndStore().finally(() => {
      this.download = null;
    });
    return this.download;
  }

  private async fetchAndStore(): Promise<boolean> {
    const expected = DICTIONARY_MEGABYTES * 1e6;
    this.setStatus({ state: 'downloading', received: 0, total: expected });
    let parsed: ReturnType<typeof parseDictionaryFile>;
    try {
      // The unpacked copy is the one to keep, so do not fill the browser's cache as well.
      const response = await fetch(DICTIONARY_FILE, { cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error('Download failed');
      const total = Number(response.headers.get('Content-Length')) || expected;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        this.setStatus({ state: 'downloading', received, total: Math.max(total, received) });
      }
      const file = new Uint8Array(received);
      let at = 0;
      for (const chunk of chunks) {
        file.set(chunk, at);
        at += chunk.length;
      }
      parsed = parseDictionaryFile(file);
    } catch {
      this.setStatus({
        state: 'failed',
        message: "The download didn't finish. Check your connection and try again.",
      });
      return false;
    }
    try {
      await this.store.putAll([
        ...parsed.blocks.map((block, i): [string, unknown] => [`block-${i}`, block]),
        [HEADER_KEY, parsed.header],
      ]);
    } catch {
      this.setStatus({
        state: 'failed',
        message: "There wasn't room to keep the dictionary on this device. Your books and notes are safe.",
      });
      return false;
    }
    this.header = parsed.header;
    this.setStatus({ state: 'ready' });
    return true;
  }

  private async find(word: string): Promise<Entry | null> {
    const header = this.header;
    if (!header || word < header.keys[0]) return null;
    let low = 0;
    let high = header.keys.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (header.keys[middle] <= word) low = middle;
      else high = middle - 1;
    }
    const block = await this.store.get(`block-${low}`);
    if (!(block instanceof Uint8Array)) throw new Error('Dictionary block missing');
    const text = `\n${new TextDecoder().decode(inflateSync(block))}\n`;
    const start = text.indexOf(`\n${word}\t`);
    return start < 0 ? null : readLine(text.slice(start + 1, text.indexOf('\n', start + 1)));
  }

  private async defineOne(word: string): Promise<DictionaryResult | null> {
    const entry = await this.find(word);
    if (!entry) {
      for (const plainer of plainerWords(word)) {
        const base = await this.defineOne(plainer);
        if (base) return { ...base, word, phonetic: undefined, formOf: base.formOf ?? { word: base.word, kind: 'from' } };
      }
      return null;
    }
    const own: DictionaryResult = { word: entry.word, phonetic: entry.phonetic, meanings: entry.meanings };
    const base = entry.flag ? await this.find(entry.flag.slice(1)) : null;
    if (!base || base.meanings.length === 0) return own.meanings.length > 0 ? own : null;
    const kind = entry.flag[0] === '~' ? 'spelling' : 'form';
    const meanings = kind === 'spelling' ? withoutUs(base.meanings) : base.meanings;
    const formOf = { word: base.word, kind } as const;
    if (own.meanings.length === 0) return { ...own, formOf, meanings };
    // "went" is nearly always "go", not the obsolete noun; "saw" may well be either.
    return isOld(own.meanings)
      ? { ...own, formOf, meanings, also: [{ word: own.word, meanings: own.meanings }] }
      : { ...own, also: [{ word: own.word, formOf, meanings }] };
  }

  /** Defines one word, or each part of "sea-stacks" or "gossamer lamp". Null when the dictionary does not know it. */
  async define(selection: string): Promise<DictionaryResult | null> {
    const words = selection.replace(/’/g, "'").split(' ');
    const found: DictionaryResult[] = [];
    for (const word of words) {
      const result = await this.defineOne(word);
      if (result) {
        found.push(result);
        continue;
      }
      for (const part of word.includes('-') ? word.split('-') : []) {
        const known = await this.defineOne(part);
        if (known) found.push(known);
      }
    }
    const [first, ...rest] = found;
    if (!first) return null;
    return rest.length > 0 ? { ...first, also: [...(first.also ?? []), ...rest] } : first;
  }
}

/** IndexedDB, opened on first use. */
export function createDictionaryStore(): DictionaryStore {
  let opened: Promise<IDBDatabase> | null = null;
  const open = () => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('marge-dictionary', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('en');
      request.onsuccess = () => {
        // The browser can close it, as when site data is cleared; open again next time.
        request.result.onclose = () => {
          opened = null;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    }).catch((err: unknown) => {
      opened = null;
      throw err;
    });
    return opened;
  };
  return {
    async get(key) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const request = db.transaction('en').objectStore('en').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },
    async putAll(entries) {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('en', 'readwrite');
        const store = tx.objectStore('en');
        store.clear();
        for (const [key, value] of entries) store.put(value, key);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    },
  };
}

export const offlineDictionary = new OfflineDictionary(createDictionaryStore());
