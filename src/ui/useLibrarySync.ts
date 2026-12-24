import { useCallback, useEffect, useRef, useState } from 'react';
import { FEATURES } from '../config/features';
import { createLibraryApi } from '../workers/libraryApi';
import {
  createLibrarySync,
  type LibraryQuestion,
  type LibrarySync,
  type LibrarySyncState,
} from '../workers/librarySync';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  ApiError,
  getClientUserId,
  getGroup,
  getOwnUserIds,
  getSavedGroupForDoc,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { indexDocumentText } from './documentIndex';
import { latestActivityAt } from './libraryProgress';

/** How often to look for unsent changes while the app is on screen. */
const TICK_MS = 30_000;
/** Without the place relay, a sync this recent is current enough to open a book on. */
const FRESH_MS = 20_000;
const OPEN_WAIT_MS = 1_500;
const LOCK_NAME = 'marge-library-sync';

/** Only one tab syncs at a time. The others see the result through the shared database. */
async function exclusive<T>(work: () => Promise<T>): Promise<T | null> {
  if (!navigator.locks) return work();
  return navigator.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) =>
    lock ? work() : null
  );
}

/** A manuscript downloaded from a circle host is the host's, not the reader's to store. */
async function isFromCircleHost(ctsHash: string, accountId: string): Promise<boolean | null> {
  const groupId = getSavedGroupForDoc(ctsHash);
  if (!groupId || groupId === 'local-circle') return false;
  try {
    const group = await getGroup(groupId);
    if (group.mode !== 'author_beta') return false;
    return ![accountId, getClientUserId(), ...getOwnUserIds()].includes(group.host_user_id);
  } catch (err) {
    return err instanceof ApiError && err.status === 404 ? false : null;
  }
}

function savesData(): boolean {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}

export interface LibrarySyncView {
  state: LibrarySyncState;
  download(ctsHash: string): Promise<boolean>;
  putBack(ctsHash: string): Promise<void>;
  addBook(ctsHash: string): Promise<void>;
  syncNow(): void;
  /** Opens the question again, for a reader who said "Not now". */
  askToTurnOn(): Promise<void>;
  turnOff(deleteCopy: boolean): Promise<void>;
}

interface UseLibrarySyncOptions {
  /** The signed-in account, or null. */
  accountId: string | null;
  storageReady: boolean;
  documents: StoredDocumentWithProgress[];
  refreshDocuments: () => Promise<unknown>;
}

export function useLibrarySync({
  accountId,
  storageReady,
  documents,
  refreshDocuments,
}: UseLibrarySyncOptions) {
  const [state, setState] = useState<LibrarySyncState | null>(null);
  const [question, setQuestion] = useState<LibraryQuestion | null>(null);
  const [elsewhere, setElsewhere] = useState<{ cts_hash: string; block_index: number } | null>(null);
  const engineRef = useRef<LibrarySync | null>(null);
  const refreshRef = useRef(refreshDocuments);
  refreshRef.current = refreshDocuments;
  const autoTried = useRef(new Set<string>());

  const active = FEATURES.librarySync && storageReady && accountId !== null;

  useEffect(() => {
    if (!active || !accountId) return;
    const refresh = () =>
      void refreshRef.current().catch((err) => console.warn('Could not reload the shelf:', err));
    const engine = createLibrarySync({
      userId: accountId,
      storage: storageClient,
      media: mediaClient,
      api: createLibraryApi(),
      isFromCircleHost: (id) => isFromCircleHost(id, accountId),
      onLibraryChanged: refresh,
      onElsewhere: (places) => setElsewhere(places[places.length - 1]),
      onInstalled: (id, path) => {
        void mediaClient
          .readCanonicalDocument(path)
          .then((doc) => indexDocumentText(storageClient, id, doc))
          .catch(() => {});
      },
      onState: setState,
      exclusive,
    });
    engineRef.current = engine;
    let current = true;

    void (async () => {
      try {
        await engine.open();
        // Quick, and does not wait for the server to start.
        void engine.exchangePlaces();
        const asked = await engine.question();
        if (!current) return;
        // They already agreed on another device, and there is nothing here to decide about.
        if (asked?.existing && asked.books.length + asked.unsettled.length === 0) {
          await engine.turnOn(asked, 'add');
        }
        else if (asked) setQuestion(asked);
        else await engine.sync();
      } catch (err) {
        // Offline, or not available on this server. The next visit asks.
        console.warn('Library sync did not start:', err);
      }
    })();

    const onVisibility = () => {
      // After the reader's own listeners, so the page they just left is already saved.
      const leaving = document.visibilityState === 'hidden';
      window.setTimeout(() => void engine.tick(leaving ? 'leaving' : 'back').catch(() => {}), 0);
    };
    const onOnline = () => void engine.sync();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void engine.tick().catch(() => {});
    }, TICK_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    return () => {
      current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      engine.stop();
      engineRef.current = null;
      setState(null);
      setQuestion(null);
      setElsewhere(null);
    };
  }, [active, accountId]);

  // A book added, edited or finished on the shelf goes out without waiting for the timer.
  const enabled = state?.account?.enabled === true;
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => {
      const engine = engineRef.current;
      // Closing a book lands here too: its last page goes out now, not with the next timer.
      void engine?.exchangePlaces(true).then(() => engine.tick()).catch(() => {});
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [enabled, documents]);

  // The book being read comes down by itself.
  const cloud = state?.shelf?.cloud;
  useEffect(() => {
    if (!enabled || !cloud || cloud.length === 0 || savesData()) return;
    const latest = [...cloud].sort((a, b) => latestActivityAt(b) - latestActivityAt(a))[0];
    if (
      !latest.package_id ||
      latest.last_opened_at === null ||
      latest.finished_at !== null ||
      autoTried.current.has(latest.cts_hash) ||
      documents.some((d) => (d.last_opened_at ?? 0) > (latest.last_opened_at ?? 0))
    ) {
      return;
    }
    autoTried.current.add(latest.cts_hash);
    void engineRef.current?.download(latest.cts_hash);
  }, [enabled, cloud, documents]);

  const answer = useCallback(
    async (choice: 'add' | 'keep' | 'later') => {
      const engine = engineRef.current;
      if (!engine || !question) return;
      if (choice === 'later') await engine.decline();
      else await engine.turnOn(question, choice);
      setQuestion(null);
    },
    [question]
  );

  /**
   * Waits a moment for the latest place before a book opens, when ours may be out of date.
   * Null when there is nothing to wait for.
   */
  const settlePlace = useCallback((): Promise<void> | null => {
    const engine = engineRef.current;
    const account = engine?.state().account;
    if (!engine || !account?.enabled || !navigator.onLine) return null;
    const fresh = Date.now() - (account.last_synced_at ?? 0) < FRESH_MS;
    return Promise.race([
      engine.exchangePlaces().then((done) => (done || fresh ? undefined : engine.sync())),
      new Promise<void>((resolve) => window.setTimeout(resolve, OPEN_WAIT_MS)),
    ]);
  }, []);

  const viewRef = useRef<Omit<LibrarySyncView, 'state'> | null>(null);
  viewRef.current ??= {
    download: async (id) => (await engineRef.current?.download(id)) ?? false,
    putBack: async (id) => engineRef.current?.putBack(id),
    addBook: async (id) => engineRef.current?.addBook(id),
    syncNow: () => void engineRef.current?.sync(),
    askToTurnOn: async () => {
      const next = await engineRef.current?.describe();
      if (next) setQuestion(next);
    },
    turnOff: async (deleteCopy) => engineRef.current?.turnOff(deleteCopy),
  };

  return {
    view: state ? ({ ...viewRef.current, state } satisfies LibrarySyncView) : null,
    question,
    answer,
    /** Closing the sheet is not an answer: Marge asks again on the next visit. */
    postpone: useCallback(() => setQuestion(null), []),
    elsewhere,
    dismissElsewhere: useCallback(() => setElsewhere(null), []),
    settlePlace,
  };
}
