import { useCallback, useEffect, useRef, useState } from 'react';
import type { StorageStatus, StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  getClientUserId,
  getSavedGroupForDoc,
  setSavedGroupForDoc,
  verifyPaystack,
} from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { GroupSheet } from './GroupSheet';
import { LibraryShelf } from './LibraryShelf';
import { ReaderView } from './ReaderView';

interface HistoryState {
  view?: 'shelf' | 'reader';
  cts_hash?: string;
}

export default function App() {
  const [userId] = useState(() => getClientUserId());
  // Unknown until storage answers, so the warning does not flash on every start.
  const [storage, setStorage] = useState<StorageStatus | null>(null);
  const [retrying, setRetrying] = useState(false);
  const storageRef = useRef<StorageStatus | null>(null);
  const storageMode = storage?.storageMode ?? null;
  const [documents, setDocuments] = useState<StoredDocumentWithProgress[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeBook, setActiveBook] = useState<StoredDocumentWithProgress | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [shareDoc, setShareDoc] = useState<StoredDocumentWithProgress | null>(null);
  const [joinGroupId, setJoinGroupId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('join');
  });
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [initError, setInitError] = useState<string | null>(null);

  const documentsRef = useRef<StoredDocumentWithProgress[]>([]);
  documentsRef.current = documents;

  const refreshDocuments = useCallback(async () => {
    const list = await storageClient.listDocuments();
    setDocuments(list);
    return list;
  }, []);

  /** Reopens the book named in the address, if it is on the shelf. */
  const openFromHash = useCallback((docs: StoredDocumentWithProgress[]) => {
    if (!window.location.hash.startsWith('#read/')) return;
    const hashId = decodeURIComponent(window.location.hash.slice('#read/'.length));
    const matched = docs.find((d) => d.cts_hash === hashId);
    if (!matched) return;
    setActiveGroupId(getSavedGroupForDoc(matched.cts_hash));
    window.history.replaceState(
      { view: 'reader', cts_hash: matched.cts_hash } satisfies HistoryState,
      '',
      window.location.hash
    );
    setActiveBook(matched);
  }, []);

  /** Follows storage changing hands after startup. */
  const applyStorageStatus = useCallback(
    async (next: StorageStatus) => {
      const regained =
        storageRef.current?.storageMode === 'memory' && next.storageMode === 'opfs';
      storageRef.current = next;
      setStorage(next);
      // Nothing written to a temporary database survives, so do not leave a book open on it.
      if (next.storageMode === 'memory') setActiveBook(null);
      const docs = await refreshDocuments();
      if (regained) openFromHash(docs);
    },
    [refreshDocuments, openFromHash]
  );

  async function retryStorage() {
    setRetrying(true);
    try {
      // The status listener applies the answer.
      await storageClient.retryStorage();
    } catch (err) {
      console.warn('Retrying storage failed:', err);
    } finally {
      setRetrying(false);
    }
  }

  const openBook = useCallback((doc: StoredDocumentWithProgress, explicitGroupId?: string) => {
    const resolvedGroupId = explicitGroupId ?? getSavedGroupForDoc(doc.cts_hash);
    if (explicitGroupId) {
      setSavedGroupForDoc(doc.cts_hash, explicitGroupId);
    }
    setActiveGroupId(resolvedGroupId);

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
    let active = true;
    const unsubscribe = storageClient.onStatusChange((next) => {
      // The first answer belongs to boot below.
      if (active && storageRef.current) void applyStorageStatus(next);
    });
    async function boot() {
      try {
        const status = await storageClient.init();
        const docs = await storageClient.listDocuments();
        if (active) {
          storageRef.current = status;
          setStorage(status);
          setDocuments(docs);
          setLoading(false);

          const params = new URLSearchParams(window.location.search);
          const payRef = params.get('reference') ?? params.get('trxref');
          if (payRef) {
            verifyPaystack(payRef)
              .then((res) => {
                if (res.verified) {
                  setBannerMessage(
                    `Payment verified — circle upgraded to ${res.plan_tier.replace(/_/g, ' ')}.`
                  );
                }
              })
              .catch(() => {});
            params.delete('reference');
            params.delete('trxref');
            const nextSearch = params.toString();
            window.history.replaceState(
              window.history.state,
              '',
              `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
            );
          }

          openFromHash(docs);
        }
      } catch (err) {
        if (active) {
          setInitError(
            err instanceof Error ? err.message : 'Failed to initialize storage'
          );
          setLoading(false);
        }
      }
    }
    void boot();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [applyStorageStatus, openFromHash]);

  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      const state = e.state as HistoryState | null;
      if (state?.view === 'reader' && state.cts_hash) {
        const matched = documentsRef.current.find((d) => d.cts_hash === state.cts_hash);
        if (matched) {
          setActiveGroupId(getSavedGroupForDoc(matched.cts_hash));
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
        storageMode={storageMode ?? 'memory'}
        groupId={activeGroupId}
        onGroupChanged={(gid) => {
          setSavedGroupForDoc(activeBook.cts_hash, gid);
          setActiveGroupId(gid);
        }}
        onBack={closeBook}
      />
    );
  }

  return (
    <>
      <LibraryShelf
        documents={documents}
        storageMode={storageMode}
        storageReason={storage?.storageReason}
        retrying={retrying}
        onRetryStorage={() => void retryStorage()}
        loading={loading}
        onOpenBook={(doc) => openBook(doc)}
        onShareBook={(doc) => setShareDoc(doc)}
        onDocumentsChanged={refreshDocuments}
        bannerMessage={bannerMessage}
        onDismissBanner={() => setBannerMessage(null)}
      />

      <GroupSheet
        // Joining imports a book, so an invite waits until it can be saved.
        open={storageMode === 'opfs' && Boolean(joinGroupId || shareDoc)}
        onClose={() => {
          setShareDoc(null);
          if (joinGroupId) {
            setJoinGroupId(null);
            const params = new URLSearchParams(window.location.search);
            params.delete('join');
            const nextSearch = params.toString();
            window.history.replaceState(
              window.history.state,
              '',
              `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
            );
          }
        }}
        userId={userId}
        documents={documents}
        targetDoc={shareDoc}
        activeGroupId={shareDoc ? getSavedGroupForDoc(shareDoc.cts_hash) : null}
        joinGroupId={joinGroupId}
        onDocumentsChanged={refreshDocuments}
        onJoinedBook={(doc, gid) => {
          setJoinGroupId(null);
          openBook(doc, gid);
        }}
      />
    </>
  );
}
