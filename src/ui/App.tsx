import { useCallback, useEffect, useRef, useState } from 'react';
import type { StorageMode, StoredDocumentWithProgress } from '../workers/rpcTypes';
import { storageClient } from '../workers/workerClient';
import { LibraryShelf } from './LibraryShelf';
import { ReaderView } from './ReaderView';

interface HistoryState {
  view?: 'shelf' | 'reader';
  cts_hash?: string;
}

export default function App() {
  const [storageMode, setStorageMode] = useState<StorageMode>('memory');
  const [documents, setDocuments] = useState<StoredDocumentWithProgress[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeBook, setActiveBook] = useState<StoredDocumentWithProgress | null>(null);
  const [initError, setInitError] = useState<string | null>(null);

  const documentsRef = useRef<StoredDocumentWithProgress[]>([]);
  documentsRef.current = documents;

  const refreshDocuments = useCallback(async () => {
    const list = await storageClient.listDocuments();
    setDocuments(list);
    return list;
  }, []);

  const openBook = useCallback((doc: StoredDocumentWithProgress) => {
    const targetHash = '#read/' + encodeURIComponent(doc.cts_hash);
    if (window.location.hash !== targetHash) {
      window.history.pushState(
        { view: 'reader', cts_hash: doc.cts_hash } satisfies HistoryState,
        '',
        targetHash
      );
    } else {
      window.history.replaceState(
        { view: 'reader', cts_hash: doc.cts_hash } satisfies HistoryState,
        '',
        targetHash
      );
    }
    setActiveBook(doc);
  }, []);

  const closeBook = useCallback(() => {
    const state = window.history.state as HistoryState | null;
    if (state?.view === 'reader') {
      window.history.back();
      return;
    }
    if (window.location.hash.startsWith('#read/')) {
      window.history.replaceState({ view: 'shelf' } satisfies HistoryState, '', '#');
    }
    setActiveBook(null);
    void refreshDocuments();
  }, [refreshDocuments]);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const { storageMode: mode } = await storageClient.init();
        const docs = await storageClient.listDocuments();
        if (!cancelled) {
          setStorageMode(mode);
          setDocuments(docs);
          setLoading(false);

          if (window.location.hash.startsWith('#read/')) {
            const hashId = decodeURIComponent(window.location.hash.slice('#read/'.length));
            const matched = docs.find((d) => d.cts_hash === hashId);
            if (matched) {
              window.history.replaceState(
                { view: 'reader', cts_hash: matched.cts_hash } satisfies HistoryState,
                '',
                window.location.hash
              );
              setActiveBook(matched);
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          setInitError(
            err instanceof Error ? err.message : 'Failed to initialize storage'
          );
          setLoading(false);
        }
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      const state = e.state as HistoryState | null;
      if (state?.view === 'reader' && state.cts_hash) {
        const matched = documentsRef.current.find((d) => d.cts_hash === state.cts_hash);
        if (matched) {
          setActiveBook(matched);
          return;
        }
      }
      setActiveBook(null);
      void refreshDocuments();
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [refreshDocuments]);

  if (initError) {
    return (
      <main className="min-h-dvh bg-[#FAF8F4] p-6 safe-top safe-bottom text-stone-900">
        <div className="mx-auto max-w-lg rounded-2xl border border-rose-200 bg-rose-50 p-6 space-y-2">
          <h1 className="text-base font-semibold text-rose-900">
            Storage Initialization Error
          </h1>
          <p className="text-sm text-rose-800">{initError}</p>
        </div>
      </main>
    );
  }

  if (activeBook) {
    return (
      <ReaderView
        docMeta={activeBook}
        storageMode={storageMode}
        onBack={closeBook}
      />
    );
  }

  return (
    <LibraryShelf
      documents={documents}
      storageMode={storageMode}
      loading={loading}
      onOpenBook={openBook}
      onDocumentsChanged={refreshDocuments}
    />
  );
}
