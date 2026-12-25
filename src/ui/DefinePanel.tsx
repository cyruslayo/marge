import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  lookupOnline,
  lookupWord,
  NO_DEFINITION_FOUND,
  normalizeWordSelection,
  type DictionaryResult,
} from '../core/dictionary';
import { DICTIONARY_MEGABYTES, offlineDictionary } from '../core/offlineDictionary';

const quiet =
  'min-h-[44px] w-full rounded-xl px-3 text-xs font-medium marge-muted marge-hover cursor-pointer';
const primary =
  'min-h-[44px] w-full rounded-xl marge-primary px-3 text-xs font-medium transition-transform duration-100 ease-out active:scale-[0.97] cursor-pointer';

const RELATION = { form: 'A form of', spelling: 'Another spelling of', from: 'From' } as const;

function Meanings({ result }: { result: DictionaryResult }) {
  return (
    <>
      {result.formOf && (
        <p className="text-xs marge-muted">
          {RELATION[result.formOf.kind]} <strong className="font-semibold">{result.formOf.word}</strong>
        </p>
      )}
      {result.meanings.slice(0, 3).map((meaning, mi) => (
        <section key={`${meaning.partOfSpeech}-${mi}`} className="space-y-1">
          <p className="text-[11px] font-semibold uppercase tracking-wide marge-muted">{meaning.partOfSpeech}</p>
          <ol className="list-decimal space-y-1 pl-4 text-xs leading-snug">
            {meaning.definitions.slice(0, 3).map((def, di) => (
              <li key={di}>
                {def.label && <span className="italic marge-muted">{def.label} </span>}
                {def.definition}
                {def.example && <span className="mt-0.5 block italic marge-muted">“{def.example}”</span>}
              </li>
            ))}
          </ol>
        </section>
      ))}
    </>
  );
}

/** Wiktionary's licence asks for credit, a link and a note that the text was changed. */
function Credit({ word }: { word: string }) {
  return (
    <p className="text-[11px] marge-muted">
      Shortened from{' '}
      <a
        href={`https://en.wiktionary.org/wiki/${encodeURIComponent(word.replace(/ /g, '_'))}`}
        target="_blank"
        rel="noopener noreferrer"
        className="underline"
      >
        Wiktionary
      </a>
      ,{' '}
      <a
        href="https://creativecommons.org/licenses/by-sa/4.0/"
        target="_blank"
        rel="noopener noreferrer"
        className="underline"
      >
        CC BY-SA 4.0
      </a>
    </p>
  );
}

/** What "Define" opens: the meaning, or a choice of how to get one. */
export function DefinePanel({ selection, onClose }: { selection: string; onClose: () => void }) {
  const status = useSyncExternalStore(offlineDictionary.subscribe, offlineDictionary.getStatus);
  const ready = status.state === 'ready';
  // undefined while looking; null when there is no dictionary on this device yet.
  const [result, setResult] = useState<DictionaryResult | null | undefined>(undefined);
  const word = normalizeWordSelection(selection) ?? selection;

  // Runs again when a download finishes, so the word the reader asked about opens by itself.
  useEffect(() => {
    let current = true;
    void lookupWord(selection).then((found) => {
      if (current) setResult(found);
    });
    return () => {
      current = false;
    };
  }, [selection, ready]);

  async function searchOnline() {
    setResult(undefined);
    setResult(await lookupOnline(selection));
  }

  const online = (
    <div>
      <button type="button" onClick={() => void searchOnline()} className={quiet}>
        Look up online
      </button>
      <p className="text-center text-[11px] marge-muted">Sends “{word}” to dictionaryapi.dev.</p>
    </div>
  );

  return (
    <>
      <div className="flex items-start justify-between gap-2 px-1 pt-0.5">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{result?.word ?? word}</p>
          {result?.phonetic && (
            <p className="marge-muted truncate text-[11px] font-mono">{result.phonetic}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close dictionary"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-xs marge-muted marge-hover cursor-pointer"
        >
          ✕
        </button>
      </div>
      {result === undefined || (result === null && ready) ? (
        <p className="px-1 py-3 text-xs marge-muted">Looking up…</p>
      ) : result?.error ? (
        <div className="space-y-1 px-1 py-2">
          <p className="text-xs marge-muted" role="status">
            {result.error === NO_DEFINITION_FOUND && ready ? `“${word}” isn't in your dictionary.` : result.error}
          </p>
          {online}
        </div>
      ) : result ? (
        <div className="max-h-64 space-y-2.5 overflow-y-auto px-1 pb-1 pt-1.5">
          <Meanings result={result} />
          {result.also?.map((other, i) => (
            <div key={i} className="space-y-2.5 border-t pt-2">
              <p className="text-xs font-semibold">{other.word}</p>
              <Meanings result={other} />
            </div>
          ))}
          <Credit word={result.formOf?.word ?? result.word} />
        </div>
      ) : status.state === 'downloading' ? (
        <div className="space-y-2 px-1 py-2 text-xs">
          <p>Downloading your dictionary…</p>
          <progress
            aria-label="Dictionary download"
            className="block h-2 w-full accent-[var(--reader-accent)]"
            max={status.total}
            value={status.received}
          />
          <p className="marge-muted">
            {(status.received / 1e6).toFixed(1)} of {(status.total / 1e6).toFixed(1)} MB. You can keep reading while it
            finishes.
          </p>
        </div>
      ) : (
        <div className="space-y-2 px-1 py-2">
          {status.state === 'failed' ? (
            <p className="text-xs" role="alert">
              {status.message}
            </p>
          ) : (
            <p className="text-xs leading-snug">
              Keep a dictionary on this device? It’s one {DICTIONARY_MEGABYTES} MB download. After that, words open even
              offline, and what you look up stays here.
            </p>
          )}
          <button type="button" onClick={() => void offlineDictionary.install()} className={primary}>
            {status.state === 'failed' ? 'Try again' : 'Download dictionary'}
          </button>
          {online}
        </div>
      )}
    </>
  );
}
