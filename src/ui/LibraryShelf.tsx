import { useMemo, useRef, useState } from 'react';
import type {
  StorageMode,
  StorageReason,
  StoredDocumentWithProgress,
} from '../workers/rpcTypes';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import { scrollBehavior } from './motion';
import { loadSampleBook } from './sampleBook';
import { StorageBanner } from './StorageBanner';

interface LibraryShelfProps {
  documents: StoredDocumentWithProgress[];
  /** Null until storage has answered. */
  storageMode: StorageMode | null;
  storageReason?: StorageReason;
  retrying: boolean;
  onRetryStorage: () => void;
  loading: boolean;
  onOpenBook: (doc: StoredDocumentWithProgress) => void;
  onShareBook: (doc: StoredDocumentWithProgress) => void;
  onDocumentsChanged: () => Promise<StoredDocumentWithProgress[]>;
  bannerMessage?: string | null;
  onDismissBanner?: () => void;
}

function getProgressPercent(doc: StoredDocumentWithProgress): number {
  if (doc.total_blocks <= 0) return 0;
  return Math.min(
    100,
    Math.round(((doc.high_water_block + 1) / doc.total_blocks) * 100)
  );
}

function formatProgressLabel(doc: StoredDocumentWithProgress): string {
  const pct = getProgressPercent(doc);
  if (doc.high_water_block <= 0 && pct <= 10) return 'Just started';
  if (pct >= 100) return 'Finished';
  return `${pct}% read`;
}

export function LibraryShelf({
  documents,
  storageMode,
  storageReason,
  retrying,
  onRetryStorage,
  loading,
  onOpenBook,
  onShareBook,
  onDocumentsChanged,
  bannerMessage,
  onDismissBanner,
}: LibraryShelfProps) {
  const [ingesting, setIngesting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const sortedDocs = useMemo(() => {
    return [...documents].sort(
      (a, b) =>
        (b.progress_updated_at || b.created_at) -
        (a.progress_updated_at || a.created_at)
    );
  }, [documents]);

  const heroDoc = sortedDocs[0] ?? null;
  const remainingDocs = sortedDocs.slice(1);
  // A book imported into a temporary database would vanish on reload.
  const canImport = storageMode === 'opfs';
  const temporary = storageMode === 'memory';
  const importDisabled = ingesting || !canImport;
  const openPicker = () => {
    if (canImport) fileInputRef.current?.click();
  };

  async function openSample() {
    if (!canImport) return;
    setIngesting(true);
    setError(null);
    setInfoOpen(false);
    try {
      const ctsHash = await loadSampleBook();
      const updatedDocs = await onDocumentsChanged();
      const opened = updatedDocs.find((d) => d.cts_hash === ctsHash);
      if (opened) onOpenBook(opened);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the sample book');
    } finally {
      setIngesting(false);
    }
  }

  async function ingestAndOpen(bytes: Uint8Array) {
    setIngesting(true);
    setError(null);
    setInfoOpen(false);
    try {
      // Note: ingestEpub transfers/detaches bytes.buffer — never reuse `bytes` after this call
      const ingested = await mediaClient.ingestEpub(bytes);
      await storageClient.upsertDocument({
        cts_hash: ingested.cts_hash,
        title: ingested.title,
        opfs_cts_path: ingested.opfs_cts_path,
        total_blocks: ingested.total_blocks,
        shingle_signature: ingested.shingle_signature,
      });

      const updatedDocs = await onDocumentsChanged();
      const opened =
        updatedDocs.find((d) => d.cts_hash === ingested.cts_hash) ?? {
          cts_hash: ingested.cts_hash,
          title: ingested.title,
          opfs_cts_path: ingested.opfs_cts_path,
          total_blocks: ingested.total_blocks,
          shingle_signature: ingested.shingle_signature,
          created_at: Date.now(),
          high_water_block: 0,
          high_water_offset: 0,
          progress_updated_at: Date.now(),
        };
      onOpenBook(opened);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import EPUB');
    } finally {
      setIngesting(false);
    }
  }

  async function handleFile(file: File) {
    if (!canImport) return;
    if (!file.name.toLowerCase().endsWith('.epub')) {
      setError('Please select a valid .epub file.');
      return;
    }
    const arrayBuf = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    await ingestAndOpen(bytes);
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleFile(file);
    }
  }

  return (
    <div className="min-h-dvh bg-[#FAF8F4] text-stone-900">
      <input
        ref={fileInputRef}
        type="file"
        accept=".epub,application/epub+zip"
        className="hidden"
        disabled={!canImport}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleFile(file);
          e.target.value = '';
        }}
      />

      {/* Compact Sticky Top Bar */}
      <header className="sticky top-0 z-20 safe-top border-b border-stone-200/80 bg-[#FAF8F4]/95 backdrop-blur-md">
        {temporary && (
          <StorageBanner reason={storageReason} retrying={retrying} onRetry={onRetryStorage} />
        )}
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <h1 className="marge-serif text-2xl font-semibold tracking-tight text-stone-900">
              Marge
            </h1>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={importDisabled}
              onClick={openPicker}
              className="flex min-h-[44px] items-center gap-1.5 rounded-xl bg-stone-900 px-3.5 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
            >
              <span>+</span>
              <span>{ingesting ? 'Importing...' : 'Import'}</span>
            </button>
            <button
              type="button"
              onClick={() => setInfoOpen(true)}
              aria-label="Library info and settings"
              className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-stone-600 transition-transform duration-100 ease-out hover:bg-stone-200/50 hover:text-stone-900 active:scale-95 active:bg-stone-200/70 cursor-pointer"
            >
              <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.7">
                <circle cx="10" cy="10" r="7.5" />
                <path d="M10 9v4.5M10 6.5h.01" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-7 px-4 pt-6 pb-24 sm:px-6 sm:pb-12">
        {/* Desktop-only drag-and-drop zone */}
        <section
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
          onClick={openPicker}
          role="button"
          aria-disabled={!canImport}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openPicker();
            }
          }}
          className={`hidden sm:block rounded-2xl border-2 border-dashed p-6 text-center transition-colors ${
            temporary ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
          } ${
            dragActive && canImport
              ? 'border-amber-600 bg-amber-50/70'
              : 'border-stone-300 bg-white/70 hover:border-stone-400 hover:bg-white'
          }`}
        >
          <p className="text-sm font-medium text-stone-800">
            {temporary ? (
              'Importing is off while books cannot be saved'
            ) : (
              <>
                Drop an <code className="font-mono text-xs">.epub</code> file here, or click to
                browse
              </>
            )}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {temporary
              ? 'See the notice at the top of the page.'
              : 'Stored privately on this device with spoiler-shielded margin notes & voice memos.'}
          </p>
        </section>

        {bannerMessage && (
          <div className="flex items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            <span>{bannerMessage}</span>
            {onDismissBanner && (
              <button
                type="button"
                onClick={onDismissBanner}
                aria-label="Dismiss message"
                className="min-h-[36px] min-w-[36px] rounded-xl text-xs font-semibold hover:bg-emerald-100 cursor-pointer"
              >
                ✕
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {error}
          </div>
        )}

        {loading ? (
          <p className="py-12 text-center text-sm text-stone-500">
            Opening your local library...
          </p>
        ) : !heroDoc ? (
          <section className="rounded-3xl border border-stone-200 bg-white p-7 text-center shadow-xs space-y-5">
            <div className="space-y-2">
              <h2 className="marge-serif text-2xl font-semibold text-stone-900">
                {temporary ? 'Importing is paused' : 'Your shelf is empty'}
              </h2>
              <p className="mx-auto max-w-md text-sm leading-relaxed text-stone-600">
                {temporary ? (
                  'A book added now would be lost on reload. See the notice at the top of the page.'
                ) : (
                  <>
                    Import any DRM-free <code className="font-mono text-xs">.epub</code> or load
                    the sample book to try swipe annotations, voice memos, and Spoiler Shield.
                  </>
                )}
              </p>
            </div>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-2.5">
              <button
                type="button"
                disabled={importDisabled}
                onClick={() => void openSample()}
                className="min-h-[44px] rounded-xl bg-stone-900 px-5 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                {ingesting ? 'Loading...' : 'Load Sample Book'}
              </button>
              <button
                type="button"
                disabled={importDisabled}
                onClick={openPicker}
                className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-5 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                Import EPUB
              </button>
            </div>
          </section>
        ) : (
          <>
            {/* Continue Reading Hero Card */}
            <section className="space-y-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-500">
                Continue Reading
              </h2>
              <div className="group flex w-full flex-col justify-between rounded-2xl border border-stone-200 bg-white p-5 text-left shadow-xs transition-all duration-100 ease-out hover:border-stone-300 hover:shadow-md">
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onOpenBook(heroDoc)}
                    className="min-w-0 flex-1 space-y-1 text-left cursor-pointer"
                  >
                    <h3 className="marge-serif text-xl font-semibold leading-snug text-stone-900 group-hover:text-amber-900">
                      {heroDoc.title}
                    </h3>
                    <p className="text-xs text-stone-500">
                      {formatProgressLabel(heroDoc)}
                    </p>
                  </button>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onShareBook(heroDoc)}
                      className="min-h-[36px] rounded-full border border-stone-200 bg-stone-50 px-3 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100 active:scale-95 cursor-pointer"
                    >
                      Circle
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenBook(heroDoc)}
                      className="min-h-[36px] rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-900 active:scale-95 cursor-pointer"
                    >
                      Resume
                    </button>
                  </div>
                </div>

                <div className="mt-5 space-y-1.5">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-stone-100">
                    <div
                      style={{ width: `${getProgressPercent(heroDoc)}%` }}
                      className="h-full rounded-full bg-amber-700 transition-all"
                    />
                  </div>
                </div>
              </div>
            </section>

            {remainingDocs.length > 0 && (
              <section className="space-y-2.5">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-500">
                  Your Shelf ({remainingDocs.length})
                </h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  {remainingDocs.map((doc) => {
                    const pct = getProgressPercent(doc);
                    return (
                      <div
                        key={doc.cts_hash}
                        className="group flex flex-col justify-between rounded-2xl border border-stone-200 bg-white p-5 text-left shadow-xs transition-all duration-100 ease-out hover:border-stone-300 hover:shadow-md"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => onOpenBook(doc)}
                            className="min-w-0 flex-1 space-y-1.5 text-left cursor-pointer"
                          >
                            <h3 className="marge-serif text-lg font-semibold leading-snug text-stone-900 group-hover:text-amber-900">
                              {doc.title}
                            </h3>
                            <p className="text-xs text-stone-500">
                              {formatProgressLabel(doc)}
                            </p>
                          </button>
                          <button
                            type="button"
                            onClick={() => onShareBook(doc)}
                            className="min-h-[34px] shrink-0 rounded-full border border-stone-200 bg-stone-50 px-2.5 text-[11px] font-medium text-stone-700 hover:bg-stone-100 active:scale-95 cursor-pointer"
                          >
                            Circle
                          </button>
                        </div>

                        <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                          <div
                            style={{ width: `${pct}%` }}
                            className="h-full rounded-full bg-amber-700 transition-all"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </main>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Library navigation"
        className="sm:hidden fixed inset-x-0 bottom-0 z-20 safe-bottom border-t border-stone-200/80 bg-[#FAF8F4]/95 backdrop-blur-md"
      >
        <div className="grid grid-cols-3 gap-1 px-2 py-1">
          <button
            type="button"
            onClick={() => window.scrollTo({ top: 0, behavior: scrollBehavior() })}
            className="flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-semibold text-amber-900 active:scale-[0.97] cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
              <path d="M4 4.5h4.5v11H4zM8.5 4.5h3v11h-3zM12 5l4 10.5" strokeLinejoin="round" strokeLinecap="round" />
            </svg>
            <span>Shelf</span>
          </button>

          <button
            type="button"
            disabled={importDisabled}
            onClick={openPicker}
            className="flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-medium text-stone-700 active:scale-[0.97] active:bg-stone-200/60 disabled:opacity-50 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
              <path d="M10 4v12M4 10h12" strokeLinecap="round" />
            </svg>
            <span>{ingesting ? 'Importing...' : 'Import'}</span>
          </button>

          <button
            type="button"
            onClick={() => setInfoOpen(true)}
            className="flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-medium text-stone-700 active:scale-[0.97] active:bg-stone-200/60 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
              <circle cx="10" cy="10" r="7" />
              <path d="M10 9v4M10 6.8h.01" strokeLinecap="round" />
            </svg>
            <span>Info</span>
          </button>
        </div>
      </nav>

      {/* Library Info Bottom Sheet */}
      <BottomSheet
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
        title="Library & Storage"
        subtitle="Local-first reader"
      >
        <div className="space-y-4 pb-2">
          <div className="rounded-2xl border border-stone-200 bg-white p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-stone-800">Device Storage</span>
              <span
                className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  canImport
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-amber-200 bg-amber-50 text-amber-800'
                }`}
              >
                {canImport ? 'Offline Ready (OPFS)' : 'Temporary Session (Memory)'}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-stone-600">
              {canImport
                ? 'Books, margin notes, and voice memos are saved privately in your browser’s local storage and work offline.'
                : 'Persistent offline storage is unavailable in this browser context. Data will reset when you close the tab.'}
            </p>
          </div>

          <button
            type="button"
            disabled={importDisabled}
            onClick={() => void openSample()}
            className="flex min-h-[44px] w-full items-center justify-center rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
          >
            {ingesting ? 'Loading Sample Book...' : 'Load Sample Book'}
          </button>
        </div>
      </BottomSheet>
    </div>
  );
}
