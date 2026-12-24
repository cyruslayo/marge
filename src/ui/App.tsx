import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import { FEATURES } from '../config/features';
import { type InviteLink, invitePath } from '../core/inviteLink';
import { extractKeyFromHash, stripKeyFromHash } from '../core/e2ee';
import { extractVaultFromUrl } from '../core/qrSvg';
import { normalizeText } from '../core/textNormalize';
import { isUnsortedRecord } from './captureFlow';
import type {
  StorageStatus,
  StoredDocumentWithProgress,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import {
  getCachedMe,
  getClientUserId,
  getMe,
  getSavedGroupForDoc,
  isAccountCheckDue,
  SERVER_RESTING,
  setSavedGroupForDoc,
  verifyPaystackReference,
  type MeResponse,
} from '../workers/syncClient';
import { onBookDeleted, storageClient } from '../workers/workerClient';
import { linkRecordAndPlaceQuotes } from './CompanionBooks';
import type { LandingPageProps } from './LandingPage';
import { LibraryShelf } from './LibraryShelf';
import type { PendingJump } from './ReaderView';
import { loadSampleBook } from './sampleBook';
import { useLibrarySync } from './useLibrarySync';
import { detectStandalone } from './usePwaInstall';

const AllNotes = lazy(() => import('./AllNotes').then((m) => ({ default: m.AllNotes })));
const AuthSheet = lazy(() => import('./AuthSheet').then((m) => ({ default: m.AuthSheet })));
const GroupSheet = lazy(() => import('./GroupSheet').then((m) => ({ default: m.GroupSheet })));
const LandingPage = lazy(() =>
  import('./LandingPage')
    .then((m) => ({ default: m.LandingPage as ComponentType<LandingPageProps> }))
    // Offline before the welcome page was ever saved: the reader's books still open.
    .catch(() => ({ default: SkipToLibrary }))
);
const LibrarySyncSheet = lazy(() =>
  import('./LibrarySyncSheet').then((m) => ({ default: m.LibrarySyncSheet }))
);
const Notebook = lazy(() => import('./Notebook').then((m) => ({ default: m.Notebook })));
const ReaderView = lazy(() => import('./ReaderView').then((m) => ({ default: m.ReaderView })));
const UpgradeSheet = lazy(() =>
  import('./UpgradeSheet').then((m) => ({ default: m.UpgradeSheet }))
);

function SkipToLibrary({ onOpenLibrary }: { onOpenLibrary: () => void }) {
  useEffect(onOpenLibrary, [onOpenLibrary]);
  return null;
}

interface HistoryState {
  view?: 'landing' | 'shelf' | 'reader' | 'notes' | 'allnotes';
  cts_hash?: string;
  fromLanding?: boolean;
}

/** Links that only the shelf, or the sheets above it, can answer. */
const SHELF_PARAMS = [
  'join',
  'shared',
  'edition',
  'paystack_ref',
  'sponsor',
  'upgrade',
  'vault',
];

/**
 * The marketing page is the front door, in the browser and in the installed app alike,
 * unless a deep link asks for a specific view.
 */
function shouldStartOnLanding(): boolean {
  if (typeof window === 'undefined') return true;
  const params = new URLSearchParams(window.location.search);
  if (SHELF_PARAMS.some((name) => params.get(name)) || params.get('autostart') === '1') {
    return false;
  }
  const hash = window.location.hash;
  if (
    hash === '#shelf' ||
    hash.startsWith('#read/') ||
    hash === '#notes' ||
    hash.startsWith('#notes/')
  ) {
    return false;
  }
  return true;
}

/** Picks the first screen, and records it so Back returns to it. */
function launchOnLanding(): boolean {
  if (typeof window === 'undefined') return true;
  const { history, location } = window;
  // Icons added before December 2026 still launch "/#shelf". Moving to the shelf inside the
  // app always records a state, so an address without one is a fresh launch from such an icon.
  if (detectStandalone() && location.hash === '#shelf' && !history.state) {
    history.replaceState(
      { view: 'landing' } satisfies HistoryState,
      '',
      location.pathname + location.search
    );
  }
  const landing = shouldStartOnLanding();
  if (!landing && !history.state) {
    history.replaceState({ view: 'shelf' } satisfies HistoryState, '');
  }
  return landing;
}

/** The notebook on screen: one book (by hash) or every book. */
type NotesView = { kind: 'book'; ctsHash: string } | { kind: 'all' };

/**
 * Pick the single unlinked companion whose title AND known author both
 * match a new document. Title-only matches are never enough: both sides
 * must have a non-empty author that normalizes equal. Already-linked
 * records (any non-null linked_doc_hash) are never candidates.
 */
export function findAutoLinkCompanion(
  records: readonly StoredReadingRecord[],
  doc: StoredDocumentWithProgress
): StoredReadingRecord | null {
  const wantedTitle = normalizeText(typeof doc.title === 'string' ? doc.title : '');
  const docAuthor = typeof doc.author === 'string' ? doc.author.trim() : '';
  if (!wantedTitle || !docAuthor) return null;
  const wantedAuthor = normalizeText(docAuthor);
  const matches = records.filter((record) => {
    if (isUnsortedRecord(record)) return false;
    if (record.linked_doc_hash != null) return false;
    const title = typeof record.title === 'string' ? record.title : '';
    if (normalizeText(title) !== wantedTitle) return false;
    const recordAuthor = typeof record.author === 'string' ? record.author.trim() : '';
    if (!recordAuthor) return false;
    return normalizeText(recordAuthor) === wantedAuthor;
  });
  return matches.length === 1 ? matches[0] : null;
}

export interface AutoLinkCompanionOptions {
  doc: StoredDocumentWithProgress;
  authorId: string;
  /** Fresh storage read; defaults to storageClient.listReadingRecords. */
  listRecords?: () => Promise<unknown>;
  /** Link and place quotes; defaults to linkRecordAndPlaceQuotes. */
  linkRecord?: (args: {
    record: StoredReadingRecord;
    doc: StoredDocumentWithProgress;
    authorId: string;
  }) => Promise<unknown>;
  /** Checked before linking so cancelled effects never write. */
  isCancelled?: () => boolean;
}

export interface AutoLinkCompanionOutcome {
  linked: boolean;
  recordId: string | null;
  /** Fresh records from storage (with the linked record updated), or null. */
  records: StoredReadingRecord[] | null;
  reason: 'storage_unavailable' | 'cancelled' | 'no_unique_match' | 'link_failed' | null;
}

/**
 * Re-read reading records from storage immediately before deciding, so a
 * companion linked manually on the shelf (or by an earlier run) can never
 * be silently re-pointed at a newly added book. Best-effort: unavailable
 * storage or ambiguous matches skip linking and leave the records fresh
 * for the caller's local state.
 */
export async function autoLinkCompanionForDocument(
  options: AutoLinkCompanionOptions
): Promise<AutoLinkCompanionOutcome> {
  const { doc, authorId, isCancelled } = options;
  const listRecords =
    options.listRecords ??
    (() => {
      if (typeof storageClient.listReadingRecords !== 'function') {
        return Promise.reject(new Error('Reading records are unavailable.'));
      }
      return storageClient.listReadingRecords({});
    });
  let rows: unknown;
  try {
    rows = await listRecords();
  } catch {
    return { linked: false, recordId: null, records: null, reason: 'storage_unavailable' };
  }
  if (!Array.isArray(rows)) {
    return { linked: false, recordId: null, records: null, reason: 'storage_unavailable' };
  }
  const freshRecords = rows as StoredReadingRecord[];
  if (isCancelled?.()) {
    return { linked: false, recordId: null, records: freshRecords, reason: 'cancelled' };
  }
  const record = findAutoLinkCompanion(freshRecords, doc);
  if (!record) {
    return { linked: false, recordId: null, records: freshRecords, reason: 'no_unique_match' };
  }
  const linkRecord = options.linkRecord ?? linkRecordAndPlaceQuotes;
  try {
    await linkRecord({ record, doc, authorId });
  } catch {
    return { linked: false, recordId: null, records: freshRecords, reason: 'link_failed' };
  }
  const recordId = record.id;
  const records = freshRecords.map((r) =>
    r.id === recordId
      ? { ...r, linked_doc_hash: doc.cts_hash, linked_document_available: true }
      : r
  );
  return { linked: true, recordId, records, reason: null };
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
  const [notesView, setNotesView] = useState<NotesView | null>(null);
  const [showLanding, setShowLanding] = useState<boolean>(launchOnLanding);
  // A notebook entry asked the reader to jump to this block once the book is open.
  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [swUpdateApply, setSwUpdateApply] = useState<(() => void) | null>(null);
  // Cached at boot so a signed-in reader keeps their plan while the server is unreachable.
  const [me, setMe] = useState<MeResponse | null>(() => getCachedMe());
  const [authOpen, setAuthOpen] = useState(false);
  const [authReason, setAuthReason] = useState<string | null>(null);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [upgradeReason, setUpgradeReason] = useState<string | null>(null);
  const [upgradeGroupId, setUpgradeGroupId] = useState<string | null>(null);
  const [upgradeTier, setUpgradeTier] = useState<'book_club_pro' | 'author_pass'>(
    'book_club_pro'
  );
  const [upgradeSponsorGroupId, setUpgradeSponsorGroupId] = useState<string | null>(null);
  const [companionRecords, setCompanionRecords] = useState<StoredReadingRecord[]>([]);
  const [companionRecordsLoaded, setCompanionRecordsLoaded] = useState(false);
  const prevDocumentHashesRef = useRef<ReadonlySet<string> | null>(null);

  useEffect(() => {
    if (import.meta.env.MODE === 'test' || !isAccountCheckDue()) return;
    let active = true;
    void getMe()
      .then((next) => {
        if (active) setMe(next);
      })
      .catch(() => {
        // Offline: the cached account is good enough to stay unlocked.
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onResting = (event: Event) => setBannerMessage((event as CustomEvent<string>).detail);
    window.addEventListener(SERVER_RESTING, onResting);
    return () => window.removeEventListener(SERVER_RESTING, onResting);
  }, []);

  // Companion reading records, loaded once so a book ingested later can be
  // matched to its imported highlights without a manual re-import.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (typeof storageClient.listReadingRecords === 'function') {
          const rows = await storageClient.listReadingRecords({});
          if (active) setCompanionRecords(Array.isArray(rows) ? rows : []);
        }
      } catch {
        // Companion matching is best-effort; the shelf link picker still works.
      } finally {
        if (active) setCompanionRecordsLoaded(true);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // When a newly added book exactly matches one unlinked companion record
  // (title AND known author), link it and place its quotes right away.
  // Runs in App so it also fires while the newly added book opens straight
  // into the reader, where the shelf is unmounted. Reads records fresh from
  // storage before linking so a stale mount-time snapshot cannot re-point a
  // companion that was already linked manually.
  useEffect(() => {
    if (!companionRecordsLoaded) return;
    const hashes = new Set(documents.map((d) => d.cts_hash));
    const previous = prevDocumentHashesRef.current;
    prevDocumentHashesRef.current = hashes;
    if (!previous || storageMode !== 'opfs') return;
    const added = documents.filter((d) => !previous.has(d.cts_hash));
    if (added.length === 0) return;
    let cancelled = false;
    void (async () => {
      let latestRecords: StoredReadingRecord[] | null = null;
      for (const doc of added) {
        if (cancelled) break;
        const outcome = await autoLinkCompanionForDocument({
          doc,
          authorId: userId,
          isCancelled: () => cancelled,
        });
        if (outcome.records) latestRecords = outcome.records;
        if (cancelled) break;
      }
      if (!cancelled && latestRecords) {
        setCompanionRecords(latestRecords);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [documents, companionRecords, companionRecordsLoaded, storageMode, userId]);

  const openAccount = useCallback((reason?: string) => {
    setAuthReason(reason ?? null);
    setAuthOpen(true);
  }, []);

  const openUpgrade = useCallback(
    (
      reason?: string,
      groupId?: string | null,
      tier: 'book_club_pro' | 'author_pass' = 'book_club_pro',
      sponsorGroupId?: string | null
    ) => {
      setUpgradeReason(reason ?? null);
      setUpgradeGroupId(groupId ?? null);
      // Author Beta Pass is parked: fall back to Book Club Pro while its flag is off.
      setUpgradeTier(tier === 'author_pass' && !FEATURES.authorBeta ? 'book_club_pro' : tier);
      setUpgradeSponsorGroupId(sponsorGroupId ?? null);
      setUpgradeOpen(true);
    },
    []
  );

  const refreshMe = useCallback(async () => {
    try {
      const next = await getMe();
      setMe(next);
    } catch {
      // Keep the cached plan when the server is unreachable.
    }
  }, []);

  // Paystack redirects back with ?paystack_ref=...; sponsor links arrive as ?sponsor=...
  useEffect(() => {
    if (import.meta.env.MODE === 'test') return;
    const params = new URLSearchParams(window.location.search);
    const reference = params.get('paystack_ref');
    const sponsor = params.get('sponsor');
    const upgrade = params.get('upgrade');
    const upgradeGroup = params.get('group');
    if (!reference && !sponsor && upgrade !== 'circle') return;

    if (reference) {
      params.delete('paystack_ref');
      void verifyPaystackReference(reference)
        .then((result) => {
          if (result.verified) {
            setBannerMessage('Payment confirmed — your plan is active.');
            void refreshMe();
          } else {
            setBannerMessage(
              'We could not confirm that payment yet. If you were charged, it will reconcile shortly.'
            );
          }
        })
        .catch(() => {
          setBannerMessage(
            'We could not confirm that payment yet. If you were charged, it will reconcile shortly.'
          );
        });
    }
    if (sponsor) {
      params.delete('sponsor');
      openUpgrade(
        'Sponsor this Circle with 30 days of Book Club Pro — up to 50 seats, unlimited voice memos and Live Stage.',
        null,
        'book_club_pro',
        sponsor
      );
    }
    if (upgrade === 'circle') {
      params.delete('upgrade');
      params.delete('group');
      openUpgrade(
        'A reader tried to join your Circle — unlock up to 50 seats for ₦2,000/mo.',
        upgradeGroup,
        'book_club_pro'
      );
    }
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`
    );
  }, [openUpgrade, refreshMe]);

  /** A guest creating a brand-new circle is asked to sign in; existing circles stay open. */
  const requestShare = useCallback(
    (doc: StoredDocumentWithProgress) => {
      if (!me?.user && !getSavedGroupForDoc(doc.cts_hash)) {
        openAccount('Sign in free to create a Reading Circle');
        return;
      }
      setShareDoc(doc);
    },
    [me, openAccount]
  );

  useEffect(() => {
    const onSwUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ applyUpdate?: () => void }>).detail;
      if (typeof detail?.applyUpdate === 'function') {
        setSwUpdateApply(() => detail.applyUpdate);
      }
    };
    window.addEventListener('marge:sw-update', onSwUpdate);
    return () => window.removeEventListener('marge:sw-update', onSwUpdate);
  }, []);
  const [initError, setInitError] = useState<string | null>(null);

  const documentsRef = useRef<StoredDocumentWithProgress[]>([]);
  documentsRef.current = documents;
  // Counts taps that open a book, so one that finishes late does not override a newer one.
  const openTicketRef = useRef(0);
  const onShelfRef = useRef(false);
  onShelfRef.current =
    !activeBook && !notesView && !showLanding && !joinGroupId && !shareDoc;
  const activeBookRef = useRef<StoredDocumentWithProgress | null>(null);
  activeBookRef.current = activeBook;

  const refreshDocuments = useCallback(async () => {
    const list = await storageClient.listDocuments();
    setDocuments(list);
    return list;
  }, []);

  const librarySync = useLibrarySync({
    accountId: me?.user?.id ?? null,
    storageReady: storage?.storageMode === 'opfs' && !loading,
    documents,
    refreshDocuments,
  });
  const { settlePlace, dismissElsewhere, view: syncView } = librarySync;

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

  /** Shows a notebook for one book or for all books, from the address. Unknown books fall back to the shelf. */
  const openNotesFromHash = useCallback((docs: StoredDocumentWithProgress[]) => {
    const hash = window.location.hash;
    if (hash !== '#notes' && !hash.startsWith('#notes/')) return;
    if (hash === '#notes') {
      window.history.replaceState({ view: 'allnotes' } satisfies HistoryState, '', '#notes');
      setNotesView({ kind: 'all' });
      return;
    }
    const ctsHash = decodeURIComponent(hash.slice('#notes/'.length));
    if (!docs.some((d) => d.cts_hash === ctsHash)) {
      window.history.replaceState({ view: 'shelf' } satisfies HistoryState, '', '#shelf');
      return;
    }
    window.history.replaceState(
      { view: 'notes', cts_hash: ctsHash } satisfies HistoryState,
      '',
      window.location.hash
    );
    setNotesView({ kind: 'book', ctsHash });
  }, []);

  /** Opens a notebook as a new history entry, so Back returns to the library. */
  const openNotes = useCallback((ctsHash: string | null) => {
    const target = ctsHash ? '#notes/' + encodeURIComponent(ctsHash) : '#notes';
    const state: HistoryState = ctsHash
      ? { view: 'notes', cts_hash: ctsHash }
      : { view: 'allnotes' };
    if (window.location.hash !== target) {
      window.history.pushState(state, '', target);
    } else {
      window.history.replaceState(state, '', target);
    }
    setNotesView(ctsHash ? { kind: 'book', ctsHash } : { kind: 'all' });
  }, []);

  /** Leaves a notebook for the library: Back when the notebook was pushed, otherwise replace. */
  const closeNotes = useCallback(() => {
    const state = window.history.state as HistoryState | null;
    if (state?.view === 'notes' || state?.view === 'allnotes') {
      window.history.back();
      return;
    }
    if (window.location.hash.startsWith('#notes')) {
      window.history.replaceState({ view: 'shelf' } satisfies HistoryState, '', '#shelf');
    }
    setNotesView(null);
  }, []);

  /** Transitions from the landing page into the Library Shelf. */
  const openLibrary = useCallback(() => {
    setShowLanding(false);
    setNotesView(null);
    setActiveBook(null);
    if (window.location.hash !== '#shelf') {
      window.history.pushState({ view: 'shelf' } satisfies HistoryState, '', '#shelf');
    } else {
      window.history.replaceState({ view: 'shelf' } satisfies HistoryState, '', '#shelf');
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  /** Opens a pasted invite. The address carries it whole, as if the link itself had been tapped. */
  const openInvite = useCallback((invite: InviteLink) => {
    window.history.replaceState({ view: 'shelf' } satisfies HistoryState, '', invitePath(invite));
    setJoinGroupId(invite.groupId);
  }, []);

  /** Returns to the editorial landing page from the Library Shelf. */
  const openLanding = useCallback(() => {
    setActiveBook(null);
    setNotesView(null);
    setShowLanding(true);
    if (window.location.hash !== '' && window.location.hash !== '#') {
      window.history.pushState({ view: 'landing' } satisfies HistoryState, '', '#');
    } else {
      window.history.replaceState({ view: 'landing' } satisfies HistoryState, '', '#');
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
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

  const openBook = useCallback(
    (
      doc: StoredDocumentWithProgress,
      explicitGroupId?: string,
      options?: { fromLanding?: boolean }
    ) => {
      const resolvedGroupId = explicitGroupId ?? getSavedGroupForDoc(doc.cts_hash);
      if (explicitGroupId) {
        setSavedGroupForDoc(doc.cts_hash, explicitGroupId);
      }
      setActiveGroupId(resolvedGroupId);
      setShowLanding(false);
      openTicketRef.current += 1;
      // The book opens at the latest place, so an earlier offer to go there is spent.
      dismissElsewhere();

      const targetHash = '#read/' + encodeURIComponent(doc.cts_hash);
      const nextState: HistoryState = {
        view: 'reader',
        cts_hash: doc.cts_hash,
        fromLanding: options?.fromLanding,
      };
      if (window.location.hash !== targetHash) {
        window.history.pushState(nextState, '', targetHash);
      } else {
        window.history.replaceState(nextState, '', targetHash);
      }
      setActiveBook(doc);
    },
    [dismissElsewhere]
  );

  /** Opens a book from the shelf, at the page another device may have just left. */
  const openFromShelf = useCallback(
    async (doc: StoredDocumentWithProgress) => {
      const wait = settlePlace();
      if (!wait) {
        openBook(doc);
        return;
      }
      const ticket = ++openTicketRef.current;
      await wait;
      const docs = await refreshDocuments().catch(() => documentsRef.current);
      // Only the latest tap counts, and only if the reader is still on the shelf.
      if (ticket !== openTicketRef.current || !onShelfRef.current) return;
      openBook(docs.find((d) => d.cts_hash === doc.cts_hash) ?? doc);
    },
    [openBook, refreshDocuments, settlePlace]
  );

  /** Loads the sample book from the landing page and opens it, or falls back to the shelf. */
  const trySampleBook = useCallback(async () => {
    if (storageRef.current?.storageMode === 'memory') {
      openLibrary();
      return;
    }
    const hash = await loadSampleBook();
    const list = await refreshDocuments();
    const matched = list.find((d) => d.cts_hash === hash);
    if (matched) {
      openBook(matched, undefined, { fromLanding: true });
    } else {
      openLibrary();
    }
  }, [openBook, openLibrary, refreshDocuments]);

  const closeBook = useCallback(() => {
    setShowLanding(false);
    const state = window.history.state as HistoryState | null;
    if (state?.view === 'reader' && !state.fromLanding) {
      window.history.back();
      return;
    }
    if (window.location.hash.startsWith('#read/')) {
      window.history.replaceState({ view: 'shelf' } satisfies HistoryState, '', '#shelf');
    }
    setActiveBook(null);
    void refreshDocuments();
  }, [refreshDocuments]);

  /** Opens a book at a notebook entry's block. The reader pulses it without turning on debrief. */
  const openNoteInBook = useCallback(
    (doc: StoredDocumentWithProgress, blockIndex: number) => {
      setPendingJump({ blockIndex });
      openBook(doc);
    },
    [openBook]
  );

  useEffect(() => {
    let active = true;
    const unsubscribe = storageClient.onStatusChange((next) => {
      // The first answer belongs to boot below.
      if (active && storageRef.current) void applyStorageStatus(next);
    });
    async function boot() {
      try {
        const status = await storageClient.init();
        if (typeof window !== 'undefined' && typeof storageClient.saveVaultConfig === 'function') {
          const paired = extractVaultFromUrl(window.location.search, window.location.hash);
          if (paired) {
            await storageClient.saveVaultConfig({
              vault_id: paired.vaultId,
              key_b64: paired.keyB64,
              last_seq: 0,
            });
            window.history.replaceState(window.history.state, '', window.location.pathname);
            setBannerMessage('Paired with your personal sync vault.');
          }
        }
        const docs = await storageClient.listDocuments();
        if (active) {
          storageRef.current = status;
          setStorage(status);
          setDocuments(docs);
          setLoading(false);

          openFromHash(docs);
          openNotesFromHash(docs);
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
  }, [applyStorageStatus, openFromHash, openNotesFromHash]);

  // A book removed in another tab cannot stay open here.
  useEffect(() => {
    return onBookDeleted((ctsHash) => {
      const open = activeBookRef.current;
      if (open?.cts_hash === ctsHash) {
        setBannerMessage(`“${open.title}” was removed in another tab.`);
        closeBook();
      }
      void refreshDocuments().catch(() => {});
    });
  }, [closeBook, refreshDocuments]);

  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      const state = e.state as HistoryState | null;
      if (state?.view === 'reader' && state.cts_hash) {
        const matched = documentsRef.current.find((d) => d.cts_hash === state.cts_hash);
        if (matched) {
          setShowLanding(false);
          setActiveGroupId(getSavedGroupForDoc(matched.cts_hash));
          setActiveBook(matched);
          return;
        }
      }
      if (state?.view === 'notes' && state.cts_hash) {
        setShowLanding(false);
        setNotesView({ kind: 'book', ctsHash: state.cts_hash });
        setActiveBook(null);
        return;
      }
      if (state?.view === 'allnotes') {
        setShowLanding(false);
        setNotesView({ kind: 'all' });
        setActiveBook(null);
        return;
      }
      if (state?.view === 'shelf' || window.location.hash === '#shelf') {
        setShowLanding(false);
        setNotesView(null);
        setActiveBook(null);
        void refreshDocuments();
        return;
      }
      // A hand-typed or pasted #notes address carries no history state.
      if (!state && window.location.hash.startsWith('#notes')) {
        setShowLanding(false);
        setActiveBook(null);
        openNotesFromHash(documentsRef.current);
        return;
      }
      setNotesView(null);
      setActiveBook(null);
      setShowLanding(shouldStartOnLanding());
      void refreshDocuments();
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [refreshDocuments, openNotesFromHash]);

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

  const swToast = swUpdateApply ? (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-[60] flex items-center gap-2 rounded-2xl border border-stone-200 bg-stone-900 px-3.5 py-2 text-xs text-white shadow-lg"
    >
      <span>Update ready</span>
      <button
        type="button"
        onClick={() => swUpdateApply()}
        className="rounded-lg bg-white px-2.5 py-1 text-[11px] font-semibold text-stone-900 hover:bg-stone-100 cursor-pointer"
      >
        Reload
      </button>
      <button
        type="button"
        onClick={() => setSwUpdateApply(null)}
        aria-label="Dismiss update"
        className="px-1 text-stone-400 hover:text-white cursor-pointer"
      >
        ×
      </button>
    </div>
  ) : null;

  const accessSheets = (
    <Suspense fallback={null}>
      <AuthSheet
        open={authOpen}
        onClose={() => {
          setAuthOpen(false);
          setAuthReason(null);
        }}
        me={me}
        reason={authReason}
        onSignedIn={(next) => {
          setMe(next);
          setAuthReason(null);
        }}
        onSignedOut={() => setMe(null)}
      />
      <UpgradeSheet
        open={upgradeOpen}
        onClose={() => {
          setUpgradeOpen(false);
          setUpgradeSponsorGroupId(null);
        }}
        me={me}
        groupId={upgradeGroupId}
        sponsorGroupId={upgradeSponsorGroupId}
        reason={upgradeReason}
        tier={upgradeTier}
        onNeedSignIn={(reason) => {
          setUpgradeOpen(false);
          openAccount(reason);
        }}
        onUpgraded={() => {
          void refreshMe();
        }}
      />
    </Suspense>
  );

  const elsewhere = librarySync.elsewhere;
  const placeToast =
    activeBook && elsewhere?.cts_hash === activeBook.cts_hash ? (
      <div
        role="status"
        className="fixed inset-x-4 bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] z-[60] mx-auto flex max-w-sm items-center gap-2 rounded-2xl border border-stone-700 bg-stone-900 py-2 pl-4 pr-2 text-sm text-white shadow-lg"
      >
        <span className="min-w-0 flex-1">You read on in this book on another device.</span>
        <button
          type="button"
          onClick={() => {
            setPendingJump({ blockIndex: elsewhere.block_index });
            dismissElsewhere();
          }}
          className="min-h-[44px] shrink-0 rounded-xl bg-white px-3 text-xs font-semibold text-stone-900 hover:bg-stone-100 cursor-pointer"
        >
          Go there
        </button>
        <button
          type="button"
          onClick={dismissElsewhere}
          className="min-h-[44px] shrink-0 rounded-xl px-3 text-xs font-medium text-stone-200 hover:text-white cursor-pointer"
        >
          Stay
        </button>
      </div>
    ) : null;

  if (activeBook) {
    return (
      <>
        <Suspense fallback={null}>
          <ReaderView
            docMeta={activeBook}
            storageMode={storageMode ?? 'memory'}
            groupId={activeGroupId}
            onGroupChanged={(gid) => {
              setSavedGroupForDoc(activeBook.cts_hash, gid);
              setActiveGroupId(gid);
            }}
            onGroupCleared={() => setActiveGroupId(null)}
            onBack={closeBook}
            pendingJump={pendingJump}
            onPendingJumpHandled={() => setPendingJump(null)}
            me={me}
            isGuest={!me?.user}
            onRequireAuth={openAccount}
            onRequireUpgrade={openUpgrade}
          />
        </Suspense>
        {accessSheets}
        {placeToast}
        {swToast}
      </>
    );
  }

  if (notesView) {
    if (notesView.kind === 'all') {
      return (
        <>
          <Suspense fallback={null}>
            <AllNotes
              documents={documents}
              userId={userId}
              onBack={closeNotes}
              onOpenInBook={openNoteInBook}
            />
          </Suspense>
          {accessSheets}
          {swToast}
        </>
      );
    }
    const doc = documents.find((d) => d.cts_hash === notesView.ctsHash);
    if (doc) {
      return (
        <>
          <Suspense fallback={null}>
            <Notebook
              doc={doc}
              userId={userId}
              onBack={closeNotes}
              onOpenInBook={(blockIndex) => openNoteInBook(doc, blockIndex)}
              isGuest={!me?.user}
              onRequireAuth={openAccount}
            />
          </Suspense>
          {accessSheets}
          {swToast}
        </>
      );
    }
  }

  if (showLanding && !joinGroupId) {
    return (
      <Suspense fallback={null}>
        <LandingPage
          bookCount={documents.length}
          onOpenLibrary={openLibrary}
          onTrySampleBook={trySampleBook}
        />
      </Suspense>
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
        onOpenBook={(doc) => void openFromShelf(doc)}
        librarySync={syncView}
        onDownloadBook={(ctsHash) => void syncView?.download(ctsHash)}
        onOpenBookAtBlock={openNoteInBook}
        onOpenNotes={openNotes}
        onShareBook={requestShare}
        onJoinClub={(groupId) => setJoinGroupId(groupId)}
        onJoinInvite={openInvite}
        onOpenLanding={openLanding}
        onDocumentsChanged={refreshDocuments}
        bannerMessage={bannerMessage}
        onDismissBanner={() => setBannerMessage(null)}
        me={me}
        onOpenAccount={openAccount}
        onRequireUpgrade={openUpgrade}
        onRefreshMe={() => void refreshMe()}
      />

      {accessSheets}

      {librarySync.question && !authOpen && !upgradeOpen && !joinGroupId && !shareDoc && (
        <Suspense fallback={null}>
          <LibrarySyncSheet
            question={librarySync.question}
            onAnswer={librarySync.answer}
            onClose={librarySync.postpone}
          />
        </Suspense>
      )}

      {Boolean(joinGroupId || shareDoc) && (
        <Suspense fallback={null}>
          <GroupSheet
            // An invite always opens. Readers on a browser that cannot save books
            // see the Circle preview and a clear Chrome/Safari prompt instead.
            open
            onClose={() => {
              setShareDoc(null);
              if (joinGroupId) {
                setJoinGroupId(null);
                const params = new URLSearchParams(window.location.search);
                params.delete('join');
                params.delete('t');
                const nextSearch = params.toString();
                const { hash } = window.location;
                const nextHash = extractKeyFromHash(hash) ? stripKeyFromHash(hash) : hash;
                window.history.replaceState(
                  window.history.state,
                  '',
                  `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${nextHash}`
                );
              }
            }}
            userId={userId}
            documents={documents}
            targetDoc={shareDoc}
            activeGroupId={shareDoc ? getSavedGroupForDoc(shareDoc.cts_hash) : null}
            joinGroupId={joinGroupId}
            storageMode={storageMode}
            me={me}
            onRequireAuth={openAccount}
            onRequireUpgrade={openUpgrade}
            onDocumentsChanged={refreshDocuments}
            onJoinedBook={(doc, gid) => {
              setJoinGroupId(null);
              openBook(doc, gid);
            }}
          />
        </Suspense>
      )}
      {swToast}
    </>
  );
}
