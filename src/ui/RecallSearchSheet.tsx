/**
 * "Search your reading" (Recall): hybrid local search over the reader's
 * own highlights, notes, quotes and captures.
 *
 * Keyword search (core BM25 ranker) always works immediately. Smart
 * search is opt-in: enabling it downloads a quantized on-device
 * embedding model (~25 MB, one-time) inside a worker, builds the index
 * incrementally from any previously stored index, and persists the new
 * index only on success. Any model/embedder failure, cancellation, or
 * offline state falls back to keyword search with an honest status —
 * search is never blocked. Nothing leaves the device.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Feather, Search, Sparkles, X } from 'lucide-react';
import { rankRecall, tokenizeForRecall, type RecallSearchResult } from '../core/recall/rank';
import { planIndexUpdates, type RecallIndex } from '../core/recall/indexLifecycle';
import type { RecallItem } from '../core/recall/types';
import {
  buildRecallIndex,
  searchRecall,
  vectorsFromRecallIndex,
  type RecallBuildProgress,
  type RecallEmbedderInput,
  type SearchRecallResult,
} from '../workers/recallEngine';
import { EMBEDDING_MODEL_ID, embeddingClient } from '../workers/embeddingClient';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import {
  loadRecallCorpusEntries,
  recallItemsFromCorpus,
  type RecallCorpusEntry,
} from './recallCorpus';
import {
  createRecallIndexStore,
  type RecallIndexStore,
} from './recallIndexStore';
import {
  defaultStorage,
  loadSmartSearchPrefs,
  saveSmartSearchPrefs,
  type KeyValueStorageLike,
} from './recallPrefs';
import { sourceBadgeForKind } from './readingImportFlow';

const BUILTIN_MODEL_ID = EMBEDDING_MODEL_ID;

export interface RecallSearchSheetProps {
  open: boolean;
  onClose: () => void;
  documents: StoredDocumentWithProgress[];
  userId: string;
  viewerIds?: readonly string[];
  /** Opens the right place for a result (book block, notebook, companion). */
  onOpenItem?: (entry: RecallCorpusEntry) => void;
  /** Test seams (default to the real storage client / embedding client). */
  loadCorpus?: () => Promise<RecallCorpusEntry[]>;
  embedder?: RecallEmbedderInput | null;
  indexStore?: RecallIndexStore;
  storage?: KeyValueStorageLike;
  now?: () => number;
}

type BuildState =
  | { phase: 'idle' }
  | { phase: 'building'; progress: RecallBuildProgress | null }
  | { phase: 'failed'; message: string }
  | { phase: 'cancelled' };

function kindBadge(item: RecallItem): string {
  switch (item.kind) {
    case 'highlight':
      return 'Highlight';
    case 'note':
      return 'Note';
    case 'quote':
      return 'Quote';
    case 'capture':
      return 'Capture';
    case 'transcript':
      return 'Voice';
    default:
      return 'Note';
  }
}

function locatorLine(entry: RecallCorpusEntry): string {
  const parts = [entry.item.chapter, entry.item.location, entry.locator.chapter, entry.locator.location]
    .filter((p): p is string => Boolean(p && p.trim()))
    .filter((p, i, arr) => arr.indexOf(p) === i);
  return parts.join(' · ');
}

function renderSnippet(snippet: string, query: string) {
  const tokens = new Set(tokenizeForRecall(query));
  if (tokens.size === 0) return snippet;
  const parts = snippet.split(/(\s+)/);
  return parts.map((part, i) => {
    const clean = part.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
    return tokens.has(clean) ? (
      <mark key={i} className="rounded-sm bg-amber-200/70 px-0.5 font-medium text-stone-900">
        {part}
      </mark>
    ) : (
      <span key={i}>{part}</span>
    );
  });
}

export function RecallSearchSheet({
  open,
  onClose,
  documents,
  userId,
  viewerIds,
  onOpenItem,
  loadCorpus,
  embedder,
  indexStore,
  storage,
  now,
}: RecallSearchSheetProps) {
  const storageRef = useRef<KeyValueStorageLike>(storage ?? defaultStorage());
  const storeRef = useRef<RecallIndexStore>(indexStore ?? createRecallIndexStore());
  const nowRef = useRef<() => number>(now ?? (() => Date.now()));
  const embedderRef = useRef<RecallEmbedderInput | null | undefined>(embedder);
  embedderRef.current = embedder;
  const abortRef = useRef<AbortController | null>(null);

  const [entries, setEntries] = useState<RecallCorpusEntry[]>([]);
  const [corpusReady, setCorpusReady] = useState(false);
  const [corpusError, setCorpusError] = useState<string | null>(null);
  const [index, setIndex] = useState<RecallIndex | null>(null);
  const [smartEnabled, setSmartEnabled] = useState(false);
  const [consentDismissed, setConsentDismissed] = useState(false);
  const [build, setBuild] = useState<BuildState>({ phase: 'idle' });
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<RecallSearchResult[]>([]);
  const [usedVectors, setUsedVectors] = useState(false);
  const [searchFallback, setSearchFallback] = useState<string | null>(null);
  const [searchNonce, setSearchNonce] = useState(0);
  const [detail, setDetail] = useState<RecallCorpusEntry | null>(null);

  const items = useMemo(() => recallItemsFromCorpus(entries), [entries]);
  const entryById = useMemo(() => {
    const map = new Map<string, RecallCorpusEntry>();
    for (const entry of entries) map.set(entry.item.id, entry);
    return map;
  }, [entries]);

  const startBuild = useCallback(
    async (corpusItems: readonly RecallItem[], previous: RecallIndex | null) => {
      const activeEmbedder = embedderRef.current ?? embeddingClient;
      const controller = new AbortController();
      abortRef.current = controller;
      setBuild({ phase: 'building', progress: null });
      try {
        const outcome = await buildRecallIndex({
          items: corpusItems,
          previousIndex: previous,
          modelId: BUILTIN_MODEL_ID,
          embedder: activeEmbedder,
          signal: controller.signal,
          onProgress: (progress) => {
            setBuild((current) =>
              current.phase === 'building' ? { phase: 'building', progress } : current
            );
          },
        });
        if (outcome.ok) {
          setIndex(outcome.index);
          // Persist only on success; a failed save still leaves the
          // in-memory index usable for this session.
          void storeRef.current.save(outcome.index).catch(() => undefined);
          setBuild({ phase: 'idle' });
        } else if (outcome.error.code === 'cancelled') {
          setBuild({ phase: 'cancelled' });
        } else {
          setBuild({ phase: 'failed', message: outcome.error.message });
        }
      } catch (err) {
        setBuild({
          phase: controller.signal.aborted ? 'cancelled' : 'failed',
          message: err instanceof Error ? err.message : 'Smart search could not be built.',
        });
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    []
  );

  // Load corpus + stored index when opened.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCorpusReady(false);
    setCorpusError(null);
    setDetail(null);
    const prefs = loadSmartSearchPrefs(storageRef.current);
    setSmartEnabled(prefs.enabled);
    setConsentDismissed(false);

    void (async () => {
      let loaded: RecallCorpusEntry[] = [];
      try {
        loaded = loadCorpus
          ? await loadCorpus()
          : await loadRecallCorpusEntries({
              client: storageClient,
              documents,
              viewerIds: viewerIds ?? [userId],
            });
      } catch {
        if (!cancelled) setCorpusError('Could not read your notes on this device.');
      }
      if (cancelled) return;
      setEntries(loaded);
      setCorpusReady(true);

      const stored = prefs.enabled
        ? await storeRef.current.load(BUILTIN_MODEL_ID).catch(() => null)
        : null;
      if (cancelled) return;
      setIndex(stored);

      // Incremental refresh: consent was already given and a model index
      // exists, but the corpus moved since it was built.
      if (stored && prefs.enabled && (embedderRef.current ?? embeddingClient)) {
        const corpusItems = recallItemsFromCorpus(loaded);
        try {
          const plan = planIndexUpdates(stored, corpusItems, {
            modelId: BUILTIN_MODEL_ID,
            vectors: vectorsFromRecallIndex(stored, BUILTIN_MODEL_ID),
          });
          const missingVectors = Object.values(stored.entries).filter((e) => !e.hasVector).length;
          if (plan.stats.added + plan.stats.updated + plan.stats.deleted > 0 || missingVectors > 0) {
            void startBuild(corpusItems, stored);
          }
        } catch {
          // Staleness check is best-effort; keyword search still works.
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId]);

  // Cancel any in-flight build when the sheet closes.
  useEffect(() => {
    if (!open) abortRef.current?.abort();
  }, [open]);

  const smartReady = smartEnabled && index !== null && index.modelId === BUILTIN_MODEL_ID;

  // Debounced search: smart when ready, keyword otherwise (always).
  useEffect(() => {
    if (!open || !corpusReady) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setUsedVectors(false);
      setSearchFallback(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        if (smartReady && (embedderRef.current ?? embeddingClient)) {
          try {
            const outcome: SearchRecallResult = await searchRecall({
              query: trimmed,
              items,
              index,
              modelId: BUILTIN_MODEL_ID,
              embedder: embedderRef.current ?? embeddingClient,
              now: nowRef.current(),
              limit: 50,
            });
            if (cancelled) return;
            setResults(outcome.results);
            setUsedVectors(outcome.usedVectors);
            setSearchFallback(
              outcome.usedVectors
                ? null
                : outcome.fallbackReason === 'embedder-failed' || outcome.fallbackReason === 'cancelled'
                  ? 'Smart search unavailable — showing keyword results.'
                  : null
            );
            return;
          } catch {
            // searchRecall never throws by contract; fall through defensively.
          }
        }
        if (cancelled) return;
        setResults(rankRecall(trimmed, items, { now: nowRef.current(), limit: 50 }));
        setUsedVectors(false);
        setSearchFallback(null);
      })();
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, corpusReady, query, items, index, smartReady, searchNonce]);

  const handleEnableSmart = useCallback(() => {
    const prefs = { enabled: true, consentedAt: nowRef.current() };
    saveSmartSearchPrefs(prefs, storageRef.current);
    setSmartEnabled(true);
    setConsentDismissed(false);
    void startBuild(items, index);
  }, [items, index, startBuild]);

  const handleCancelBuild = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleRetry = useCallback(() => {
    setBuild({ phase: 'idle' });
    setSearchFallback(null);
    if (smartEnabled && (!index || searchFallback)) {
      void startBuild(items, index);
    } else {
      setSearchNonce((n) => n + 1);
    }
  }, [smartEnabled, index, searchFallback, items, startBuild]);

  const openEntry = useCallback(
    (entry: RecallCorpusEntry) => {
      const doc = entry.locator.docHash
        ? documents.find((d) => d.cts_hash === entry.locator.docHash)
        : undefined;
      const canJump =
        doc !== undefined &&
        entry.locator.blockIndex !== undefined &&
        entry.locator.blockIndex >= 0;
      if ((canJump && onOpenItem) || (entry.locator.docHash && doc && onOpenItem)) {
        onOpenItem(entry);
        onClose();
        return;
      }
      // Captures, quote-only and unlinked passages open a readable
      // detail card in place — never a dead end.
      setDetail(entry);
    },
    [documents, onOpenItem, onClose]
  );

  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const building = build.phase === 'building';
  const buildPercent =
    build.phase === 'building' && build.progress
      ? build.progress.percent ??
        (build.progress.totalTexts && build.progress.completedTexts !== undefined
          ? Math.round((build.progress.completedTexts / build.progress.totalTexts) * 100)
          : build.progress.totalItems > 0
            ? Math.round((build.progress.completedItems / build.progress.totalItems) * 100)
            : undefined)
      : undefined;

  const statusLine = building
    ? `Building smart search on this device…${buildPercent !== undefined ? ` ${buildPercent}%` : ''}`
    : usedVectors
      ? 'Smart search · on this device'
      : searchFallback ??
        (build.phase === 'failed'
          ? 'Keyword search · smart search unavailable'
          : offline && smartEnabled
            ? 'Keyword search · smart search offline'
            : smartReady
              ? 'Smart search ready · on this device'
              : 'Keyword search');

  const showConsentCard = smartEnabled && !index && !building;
  const showFirstConsent = !smartEnabled && !consentDismissed;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Search your reading"
      subtitle="Highlights, notes, quotes & captures"
      maxHeightClass="max-h-[86dvh]"
    >
      <div className="space-y-3 pb-2">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSearchNonce((n) => n + 1);
          }}
          role="search"
        >
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400"
              aria-hidden="true"
            />
            <input
              type="search"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search a phrase, idea, or half-remembered line…"
              aria-label="Search your reading"
              className="min-h-[46px] w-full rounded-xl border border-stone-300 bg-white py-2 pl-10 pr-10 text-sm text-stone-900 placeholder:text-stone-400 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear search"
                className="absolute right-1.5 top-1/2 flex min-h-[36px] min-w-[36px] -translate-y-1/2 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        </form>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500" role="status">
          <span>{statusLine}</span>
          <span aria-hidden="true">·</span>
          <span>Searching your notes on this device</span>
          {(build.phase === 'failed' || searchFallback) && !building && (
            <button
              type="button"
              onClick={handleRetry}
              className="min-h-[32px] rounded-lg px-2 font-medium text-amber-800 underline decoration-amber-300 underline-offset-4 hover:text-amber-900 cursor-pointer"
            >
              Retry smart search
            </button>
          )}
          {building && (
            <button
              type="button"
              onClick={handleCancelBuild}
              className="min-h-[32px] rounded-lg px-2 font-medium text-amber-800 underline decoration-amber-300 underline-offset-4 hover:text-amber-900 cursor-pointer"
            >
              Cancel build
            </button>
          )}
        </div>

        {building && (
          <div
            className="h-1.5 overflow-hidden rounded-full bg-stone-200"
            role="progressbar"
            aria-label="Building smart search index"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={buildPercent ?? 0}
          >
            <div
              className="h-full rounded-full bg-amber-700 transition-all"
              style={{ width: `${buildPercent ?? 5}%` }}
            />
          </div>
        )}

        {showFirstConsent && (
          <section
            aria-label="Enable smart search"
            className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3.5"
          >
            <p className="flex items-center gap-2 text-sm font-medium text-stone-900">
              <Sparkles className="h-4 w-4 text-amber-800" aria-hidden="true" />
              Try smart search
            </p>
            <p className="mt-1 text-xs leading-relaxed text-stone-600">
              Keyword search works right now. Smart search additionally understands meaning, so
              “grief” can find “mourning”. It downloads a small embedding model (about 25 MB,
              one-time) that stays on this device — your notes are never uploaded.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleEnableSmart}
                className="min-h-[40px] rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] cursor-pointer"
              >
                Enable smart search
              </button>
              <button
                type="button"
                onClick={() => setConsentDismissed(true)}
                className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
              >
                Not now
              </button>
            </div>
          </section>
        )}

        {showConsentCard && (
          <section
            aria-label="Build smart search"
            className="rounded-2xl border border-stone-200 bg-white px-4 py-3.5"
          >
            <p className="text-sm text-stone-700">
              {build.phase === 'cancelled'
                ? 'Smart search build cancelled — keyword search is unaffected.'
                : build.phase === 'failed'
                  ? 'Smart search could not be built on this device. Keyword search still works.'
                  : 'Smart search is on, but no index is built yet.'}
            </p>
            <button
              type="button"
              onClick={() => void startBuild(items, index)}
              className="mt-2 min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
            >
              Build smart search
            </button>
          </section>
        )}

        {detail ? (
          <article className="rounded-2xl border border-stone-200 bg-white p-4" aria-label="Passage details">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-stone-900">
                  {detail.item.bookTitle || 'Your reading'}
                </p>
                <p className="text-xs text-stone-500">
                  {[kindBadge(detail.item), locatorLine(detail)]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetail(null)}
                aria-label="Back to results"
                className="flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <blockquote className="marge-serif mt-3 whitespace-pre-wrap text-[15px] leading-relaxed text-stone-900">
              {detail.item.text}
            </blockquote>
            {detail.item.note && (
              <p className="mt-3 whitespace-pre-wrap rounded-xl bg-stone-50 px-3 py-2 text-sm leading-relaxed text-stone-700">
                <span className="font-medium text-stone-500">Your note: </span>
                {detail.item.note}
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              {onOpenItem && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenItem(detail);
                    onClose();
                  }}
                  className="min-h-[40px] rounded-xl bg-stone-900 px-4 text-sm font-medium text-white hover:bg-stone-800 cursor-pointer"
                >
                  Open in your notes
                </button>
              )}
              <button
                type="button"
                onClick={() => setDetail(null)}
                className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
              >
                Back to results
              </button>
            </div>
          </article>
        ) : (
          <>
            {!corpusReady && (
              <p className="py-6 text-center text-sm text-stone-500">Reading your notes on this device…</p>
            )}
            {corpusReady && corpusError && (
              <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {corpusError}
              </p>
            )}
            {corpusReady && entries.length === 0 && (
              <p className="rounded-2xl border border-dashed border-stone-300 px-4 py-5 text-center text-sm text-stone-600">
                Nothing to search yet — highlights, notes and captures you save will appear here.
              </p>
            )}
            {corpusReady && entries.length > 0 && !query.trim() && (
              <p className="px-1 py-2 text-sm leading-relaxed text-stone-600">
                <Feather className="mr-1 inline h-4 w-4 text-amber-800" aria-hidden="true" />
                Search {entries.length} {entries.length === 1 ? 'passage' : 'passages'} from your
                books, imports and captures. Try a word you remember, or a phrase.
              </p>
            )}
            {corpusReady && query.trim() && results.length === 0 && (
              <p className="py-6 text-center text-sm text-stone-500">
                No matches in your notes yet. Try fewer words, or a different spelling.
              </p>
            )}
            <ul className="space-y-2" aria-label="Search results">
              {results.map((result) => {
                const entry = entryById.get(result.item.id);
                if (!entry) return null;
                const matchedTerms = tokenizeForRecall(query).filter((t) =>
                  `${result.item.text} ${result.item.note ?? ''}`.toLowerCase().includes(t)
                );
                const sourceBadge = entry.locator.sourceKind
                  ? sourceBadgeForKind(entry.locator.sourceKind)
                  : entry.item.kind === 'capture'
                    ? 'Capture'
                    : null;
                const smartMatch = usedVectors && result.vectorScore !== null && result.vectorScore > 0;
                return (
                  <li key={result.item.id}>
                    <button
                      type="button"
                      onClick={() => openEntry(entry)}
                      className="w-full rounded-2xl border border-stone-200 bg-white p-3.5 text-left transition-colors hover:border-amber-300 hover:bg-amber-50/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700 cursor-pointer"
                    >
                      <span className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="min-w-0 truncate font-semibold text-stone-800">
                          {result.item.bookTitle || 'Your reading'}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {smartMatch && (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-900">
                              Smart match
                            </span>
                          )}
                          <span className="rounded-full border border-stone-200 px-2 py-0.5 text-stone-600">
                            {kindBadge(result.item)}
                          </span>
                          {sourceBadge && sourceBadge !== kindBadge(result.item) && (
                            <span className="rounded-full bg-stone-100 px-2 py-0.5 text-stone-600">
                              {sourceBadge}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="marge-serif mt-1.5 block text-sm leading-relaxed text-stone-900">
                        {renderSnippet(result.matchedSnippet, query)}
                      </span>
                      {result.item.note && result.item.note !== result.matchedSnippet && (
                        <span className="mt-1 block truncate text-xs text-stone-500">
                          Note: {result.item.note}
                        </span>
                      )}
                      <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-stone-500">
                        {locatorLine(entry) && <span>{locatorLine(entry)}</span>}
                        {matchedTerms.length > 0 && (
                          <span>
                            Matched: {[...new Set(matchedTerms)].join(', ')}
                          </span>
                        )}
                        {entry.locator.sourceRemoved && <span>Removed at source</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {results.length > 0 && (
              <p className="flex items-center gap-1.5 px-1 text-[11px] text-stone-400">
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                Tap a result to open it in its book or notebook.
              </p>
            )}
          </>
        )}
      </div>
    </BottomSheet>
  );
}