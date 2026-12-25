/**
 * Builds public/dictionary/en-v1.bin, the dictionary behind "Define".
 *
 * Source: English Wiktionary (CC BY-SA 4.0), as extracted by kaikki.org. The full
 * file is 534 MB compressed, so it is streamed and only the needed fields are kept:
 *
 *   curl -f https://kaikki.org/dictionary/English/kaikki.org-dictionary-English.jsonl.gz \
 *     | node scripts/build-dictionary.mjs trim small.jsonl.gz
 *   node --max-old-space-size=3000 scripts/build-dictionary.mjs pack small.jsonl.gz public/dictionary/en-v1.bin
 *
 * File layout, read by src/core/offlineDictionary.ts:
 *   "MARGEDIC", a uint32 (little-endian) header length, a JSON header, then blocks.
 *   Each block is raw-deflated text, one word per line, sorted by UTF-16 code unit:
 *   word \t flag \t sound \t part+sense|sense \t part+sense...
 *   flag: "" | "^" (a capitalised word) | "=base" (a form of) | "~base" (a spelling of)
 *   sense: "label,label:text"; the first character of each part is its part of speech.
 */
import { createReadStream, createWriteStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip, createGzip, deflateRawSync } from 'node:zlib';

const WORDS = 150_000;
/** On top of WORDS, so rare names of peoples and places do not crowd out ordinary words. */
const CAPITALISED = 5_000;
const BLOCK_BYTES = 32_000;
const MAX_SENSE = 220;

const lines = (stream) => createInterface({ input: stream.pipe(createGunzip()), crlfDelay: Infinity });

async function trim(outFile) {
  const out = createGzip({ level: 5 });
  out.pipe(createWriteStream(outFile));
  for await (const line of lines(process.stdin)) {
    const d = JSON.parse(line);
    if (!/^[A-Za-z]+(?:[-'\u2019][A-Za-z]+)*$/.test(d.word ?? '') || d.word.length > 32) continue;
    const senses = (d.senses ?? [])
      .filter((s) => s.glosses)
      .map((s) => [
        s.glosses,
        s.tags ?? [],
        [...(s.form_of ?? []), ...(s.alt_of ?? [])].map((f) => f.word).filter(Boolean).slice(0, 1),
        s.examples?.length ?? 0,
      ]);
    if (senses.length === 0) continue;
    const translations =
      (d.translations?.length ?? 0) + (d.senses ?? []).reduce((n, s) => n + (s.translations?.length ?? 0), 0);
    const sound = d.sounds?.find((s) => s.ipa)?.ipa ?? '';
    const row = [d.word, d.pos ?? '', senses.slice(0, 12), senses.length, translations, d.derived?.length ?? 0, sound];
    if (!out.write(`${JSON.stringify(row)}\n`)) await new Promise((ok) => out.once('drain', ok));
  }
  out.end();
}

const SKIP_PARTS = new Set(
  'name symbol character letter suffix prefix infix interfix affix circumfix punct proverb'.split(' ')
);
const SKIP_TAGS = new Set(['misspelling', 'pronunciation-spelling', 'eye-dialect']);
const LABELS =
  'archaic obsolete dated rare dialectal slang informal offensive derogatory vulgar historical poetic literary figuratively nautical UK US Scotland Ireland'.split(' ');
const OLD = new Set(['archaic', 'obsolete', 'dated', 'rare', 'dialectal', 'Scotland']);
const PARTS = {
  noun: 'n', verb: 'v', adj: 'a', adv: 'r', intj: 'i', prep: 'p', conj: 'c', pron: 'o',
  det: 'd', num: 'm', phrase: 'h', particle: 't', article: 'e', contraction: 'x',
};
const SPELLING = /(?:spelling|form) of ([A-Za-z'-]+?)\.?$/;

function sense(glosses, tags) {
  let text = glosses.at(-1).replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  if (text.length > MAX_SENSE) text = `${text.slice(0, text.lastIndexOf(' ', MAX_SENSE - 2))}\u2026`;
  const labels = LABELS.filter((l) => tags.includes(l)).slice(0, 2);
  return { text, labels, old: labels.some((l) => OLD.has(l)) };
}

async function pack(inFile, outFile) {
  const lower = new Map();
  const capital = new Map();
  for await (const line of lines(createReadStream(inFile))) {
    const [word, pos, senses, total, translations, derived, sound] = JSON.parse(line);
    if (SKIP_PARTS.has(pos) || !PARTS[pos] || !/^[A-Za-z]+(?:[-'\u2019][A-Za-z]+)*$/.test(word)) continue;
    const isCapital = word !== 'I' && /[A-Z]/.test(word);
    // "Indian" and "Sunday" are worth knowing; acronyms are not.
    if (isCapital && !/^[A-Z][a-z]{2,}(?:-[A-Za-z][a-z]+)*$/.test(word)) continue;
    const words = isCapital ? capital : lower;
    const key = word.toLowerCase().replace(/\u2019/g, "'");
    const own = [];
    const bases = [];
    for (const [glosses, tags, formOf] of senses) {
      if (tags.some((t) => SKIP_TAGS.has(t))) continue;
      const s = sense(glosses, tags);
      if (!s.text) continue;
      const spelling = SPELLING.exec(s.text);
      const base = (formOf[0] ?? spelling?.[1])?.toLowerCase().replace(/\u2019/g, "'");
      const pointer = base && (spelling || tags.includes('form-of') || tags.includes('alt-of'));
      if (!pointer) own.push(s);
      else if (base !== key) bases.push([/spelling/i.test(s.text) || tags.includes('alt-of') ? '~' : '=', base, s.old]);
    }
    if (own.length === 0 && bases.length === 0) continue;
    let entry = words.get(key);
    if (!entry) words.set(key, (entry = { score: 0, sound: '', parts: [], bases: [] }));
    entry.bases.push(...bases);
    entry.sound ||= sound.replace(/^[/[]|[/\]]$/g, '');
    if (own.length === 0) continue;
    const examples = senses.reduce((n, s) => n + s[3], 0);
    entry.score +=
      3 * Math.log1p(translations) + Math.log1p(derived) + Math.log1p(total) + 0.5 * Math.log1p(examples);
    if (entry.parts.length >= 4) continue;
    own.sort((a, b) => a.old - b.old);
    entry.parts.push(
      PARTS[pos] +
        own.slice(0, 3).map((s) => `${s.labels.length ? `${s.labels.join(',')}:` : ''}${s.text}`).join('|')
    );
  }
  for (const [key, entry] of capital) {
    if (!lower.has(key)) lower.set(key, { ...entry, capital: true });
  }
  // How often other definitions use a word stands in for how common it is.
  const uses = new Map();
  for (const { parts } of lower.values()) {
    for (const w of new Set(parts.join(' ').toLowerCase().match(/[a-z]{3,}/g) ?? [])) uses.set(w, (uses.get(w) ?? 0) + 1);
  }
  const rank = (key) => lower.get(key).score + 1.5 * Math.log1p(uses.get(key) ?? 0);
  const ranked = [...lower.keys()]
    .filter((k) => lower.get(k).parts.length > 0)
    .map((k) => [k, rank(k)])
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([k]) => k);
  const kept = new Set([
    ...ranked.filter((k) => !lower.get(k).capital).slice(0, WORDS),
    ...ranked.filter((k) => lower.get(k).capital).slice(0, CAPITALISED),
  ]);
  // Follow "noses" to "nose", and "honours" through "honour" to "honor".
  const resolve = (key, seen = new Set([key])) => {
    const bases = [...lower.get(key).bases].sort((a, b) => a[2] - b[2]);
    for (const [flag, base] of bases) {
      if (seen.has(base) || !lower.has(base)) continue;
      if (kept.has(base)) return flag + base;
      const next = resolve(base, new Set([...seen, base]));
      if (next) return (flag === '=' ? '=' : next[0]) + next.slice(1);
    }
    return '';
  };
  const rows = [];
  let forms = 0;
  for (const [key, entry] of lower) {
    const pointer = resolve(key);
    if (!kept.has(key) && !pointer) continue;
    if (!kept.has(key)) forms += 1;
    const flag = pointer || (entry.capital ? '^' : '');
    rows.push([key, [key, flag, entry.sound, ...(kept.has(key) ? entry.parts : [])].join('\t')]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const blocks = [];
  let from = '';
  let pending = [];
  let bytes = 0;
  const flush = () => {
    if (pending.length) blocks.push([from, deflateRawSync(pending.join('\n'), { level: 9 })]);
    pending = [];
    bytes = 0;
  };
  for (const [key, row] of rows) {
    if (!pending.length) from = key;
    pending.push(row);
    bytes += Buffer.byteLength(row) + 1;
    if (bytes >= BLOCK_BYTES) flush();
  }
  flush();
  const header = Buffer.from(
    JSON.stringify({
      version: 1,
      source: 'English Wiktionary, shortened. CC BY-SA 4.0. https://en.wiktionary.org',
      words: kept.size,
      forms,
      keys: blocks.map(([key]) => key),
      sizes: blocks.map(([, block]) => block.length),
    })
  );
  const size = Buffer.alloc(4);
  size.writeUInt32LE(header.length);
  const file = Buffer.concat([Buffer.from('MARGEDIC'), size, header, ...blocks.map(([, block]) => block)]);
  writeFileSync(outFile, file);
  console.log(`${kept.size} words, ${forms} forms and spellings, ${blocks.length} blocks, ${file.length} bytes`);
}

const [step, a, b] = process.argv.slice(2);
if (step === 'trim' && a) await trim(a);
else if (step === 'pack' && a && b) await pack(a, b);
else throw new Error('Usage: build-dictionary.mjs trim <out> | pack <in> <out>');
