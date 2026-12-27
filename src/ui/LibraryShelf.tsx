import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type {
  Bookmark,
  ReadingStats,
  Shelf,
  StorageMode,
  StorageReason,
  StoredDocumentWithProgress,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import {
  getClientUserId,
  getNotifications,
  getOwnUserIds,
  getProfile,
  getSavedGroupForDoc,
  type AppNotification,
  type MeResponse,
  type ReaderProfile,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BillingSheet } from './BillingSheet';
import { BookCard, progressAndRecency } from './BookCard';
import { BookmarkRibbons } from './BookmarkRibbons';
import { BookCover } from './BookCover';
import { BookListRow } from './BookListRow';
import { BookMenu } from './BookMenu';
import { BottomSheet } from './BottomSheet';
import {
  CompanionBookCard,
  CompanionNotebookSheet,
  filterCompanionRecords,
  visibleCompanionRecords,
} from './CompanionBooks';
import { ImportReadingSheet } from './ImportReadingSheet';
import { CaptureSheet } from './CaptureSheet';
import { tryCreateInboxItem } from '../core/capture';
import { isUnsortedRecord, isUnsortedRecordId } from './captureFlow';
import { ProfileEditor } from './ProfileEditor';
import { removeBlockedUser, useBlockedUsers } from './SafetyActions';
import {
  isFinished,
  progressOf,
} from './libraryProgress';
import {
  DEFAULT_LIBRARY_PREFS,
  filterDocs,
  loadLibraryPrefs,
  matchDoc,
  queryLibrary,
  saveLibraryPrefs,
  type LibraryFilter,
  type LibraryPrefs,
  type QueryContext,
} from './libraryQuery';
import { scrollBehavior } from './motion';
import {
  FILTER_OPTIONS,
  ImportMenu,
  LibrarySearch,
  NotesSearchRow,
  SelectionBar,
  ViewMenu,
} from './LibraryToolbar';
import { loadSampleBook } from './sampleBook';
import { NextBookCard } from './NextBook';
import { FULL_VISIT_MS, isRecent, keepArchivedMargin, readMarkers, sameMarkers } from './circleMemory';
import { isFresh, readSavedAnswer, saveAnswer } from './savedAnswer';
import { CircleIndicator } from './CircleIndicator';
import { useLibraryCircles } from './useLibraryCircles';
import { localPassageFields, resolvePassage } from '../core/passage';
import { importMargeArchive } from '../core/margeArchive';
import { jaccardSimilarity } from '../core/textNormalize';
import { StorageBanner } from './StorageBanner';
import { UndoToast } from './UndoToast';
import { InviteLinkSheet } from './InviteLinkSheet';
import { type InviteLink, readInvite } from '../core/inviteLink';
import { usePwaInstall } from './usePwaInstall';

const CommonplaceSheet = lazy(() =>
  import('./CommonplaceSheet').then((m) => ({ default: m.CommonplaceSheet }))
);
const EditionsSheet = lazy(() =>
  import('./EditionsSheet').then((m) => ({ default: m.EditionsSheet }))
);
const DiscoverSheet = lazy(() =>
  import('./DiscoverSheet').then((m) => ({ default: m.DiscoverSheet }))
);
const SearchSheet = lazy(() => import('./SearchSheet').then((m) => ({ default: m.SearchSheet })));
const NotificationsSheet = lazy(() =>
  import('./NotificationsSheet').then((m) => ({ default: m.NotificationsSheet }))
);
const VaultSyncSheet = lazy(() =>
  import('./VaultSyncSheet').then((m) => ({ default: m.VaultSyncSheet }))
);
const BookMetaSheet = lazy(() =>
  import('./BookMetaSheet').then((m) => ({ default: m.BookMetaSheet }))
);
const BookShelfPicker = lazy(() =>
  import('./BookShelfPicker').then((m) => ({ default: m.BookShelfPicker }))
);
const RecallSearchSheet = lazy(() =>
  import('./RecallSearchSheet').then((m) => ({ default: m.RecallSearchSheet }))
);
const FromYourMarginsSheet = lazy(() =>
  import('./FromYourMarginsSheet').then((m) => ({ default: m.FromYourMarginsSheet }))
);
import type { CloudBook } from '../workers/librarySyncStorage';
import { CloudBookCard } from './CloudBookCard';
import { LibrarySyncPanel } from './LibrarySyncPanel';
import type { LibrarySyncView } from './useLibrarySync';
import { useBookDelete, useFinishPendingBookDeletions } from './useBookDelete';
import { useMetaBackfill } from './useMetaBackfill';
import { FEATURES } from '../config/features';
import { countVisibleUnread } from './notificationVisibility';

/** Discover (clubs and commentary tracks) is parked unless one of its parts is on. */
const DISCOVER_ENABLED = FEATURES.discoverClubs || FEATURES.editionsMarketplace;

/** The toast reads reader theme variables, which only the reader defines. */
const TOAST_THEME = {
  '--reader-surface': '#ffffff',
  '--reader-border': '#e7e5e4',
  '--reader-text': '#1c1917',
  '--reader-accent': '#92400e',
} as CSSProperties;

const NO_CLOUD_BOOKS: CloudBook[] = [];

/** When the inbox was last asked about, and the circles' news markers just before. */
interface BellVisit {
  at: number;
  markers: Record<string, string> | null;
}

/** A book kept with the account that is not on this device. */
function isCloudBook(doc: StoredDocumentWithProgress): doc is CloudBook {
  return 'package_id' in doc;
}

interface LibraryShelfProps {
  documents: StoredDocumentWithProgress[];
  /** Null until storage has answered. */
  storageMode: StorageMode | null;
  storageReason?: StorageReason;
  retrying: boolean;
  onRetryStorage: () => void;
  loading: boolean;
  onOpenBook: (doc: StoredDocumentWithProgress) => void;
  onOpenBookAtBlock?: (doc: StoredDocumentWithProgress, blockIndex: number) => void;
  /** Library sync, when the reader is signed in and it is available. */
  librarySync?: LibrarySyncView | null;
  onDownloadBook?: (ctsHash: string) => void;
  onShareBook: (doc: StoredDocumentWithProgress) => void;
  /** Starts the normal join flow for a Discover club. */
  onJoinClub?: (groupId: string) => void;
  /** Opens an invite the reader pasted in. */
  onJoinInvite?: (invite: InviteLink) => void;
  /** Opens one book's notebook (by hash), or all notes (null). */
  onOpenNotes?: (ctsHash: string | null) => void;
  onDocumentsChanged: () => Promise<StoredDocumentWithProgress[]>;
  bannerMessage?: string | null;
  onDismissBanner?: () => void;
  /** Signed-in account, when the app has one. Guests see a Sign in button. */
  me?: MeResponse | null;
  onOpenAccount?: (reason?: string) => void;
  onRequireUpgrade?: (
    reason?: string,
    groupId?: string | null,
    tier?: 'book_club_pro' | 'author_pass'
  ) => void;
  /** Open the marketing landing page from the shelf header. */
  onOpenLanding?: () => void;
  /** Re-read the account after a renewal or promo redemption. */
  onRefreshMe?: () => void;
}

function accountPlanLabel(me?: MeResponse | null): string {
  return me?.entitlements.tier === 'book_club_pro' ? 'Book Club Pro' : 'Free plan';
}

/** Compact total reading time: `45s`, `12m`, `3.5h`. */
function formatReadingTotal(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = seconds / 3600;
  return `${hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10}h`;
}

/** "3-day streak · 2 finished · 4.5h of reading". Leaves out anything still at zero. */
function formatReadingSummary(stats: ReadingStats | null): string {
  if (!stats) return '';
  return [
    stats.currentStreak > 0 && `${stats.currentStreak}-day streak`,
    stats.booksFinished > 0 && `${stats.booksFinished} finished`,
    stats.totalSeconds >= 60 && `${formatReadingTotal(stats.totalSeconds)} of reading`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function LibraryShelf({
  documents,
  storageMode,
  storageReason,
  retrying,
  onRetryStorage,
  loading,
  onOpenBook,
  onOpenBookAtBlock,
  librarySync,
  onDownloadBook,
  onShareBook,
  onJoinClub,
  onJoinInvite,
  onOpenNotes,
  onDocumentsChanged,
  bannerMessage,
  onDismissBanner,
  me,
  onOpenAccount,
  onRequireUpgrade,
  onOpenLanding,
  onRefreshMe,
}: LibraryShelfProps) {
  const [ingesting, setIngesting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [billingOpen, setBillingOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [ftsSearchOpen, setFtsSearchOpen] = useState(false);
  const [notesSearchQuery, setNotesSearchQuery] = useState('');
  const [recallOpen, setRecallOpen] = useState(false);
  const [marginsOpen, setMarginsOpen] = useState(false);
  const recallViewerIds = useMemo(
    () => [getClientUserId(), ...getOwnUserIds()],
    []
  );
  const [vaultOpen, setVaultOpen] = useState(false);
  const [inviteLinkOpen, setInviteLinkOpen] = useState(false);
  const openInviteLink = onJoinInvite ? () => setInviteLinkOpen(true) : undefined;
  const [editionsOpen, setEditionsOpen] = useState(false);
  // A bookmarked commentary track opens Discover straight on the Tracks tab.
  const [initialEditionId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('edition');
  });
  const [discoverOpen, setDiscoverOpen] = useState(
    () => DISCOVER_ENABLED && Boolean(initialEditionId)
  );
  const [commonplaceOpen, setCommonplaceOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readerId] = useState(() => getClientUserId());
  const [profile, setProfileState] = useState<ReaderProfile | null>(() => getProfile());
  const [editingProfile, setEditingProfile] = useState(false);
  const { blockedIds } = useBlockedUsers();
  const [unblockingId, setUnblockingId] = useState<string | null>(null);
  const [safetyError, setSafetyError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<LibraryPrefs>(() => loadLibraryPrefs());
  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [bookShelfMap, setBookShelfMap] = useState<Record<string, string[]>>({});
  const [activeShelf, setActiveShelf] = useState<string | null>(null);
  const [shelfManagerOpen, setShelfManagerOpen] = useState(false);
  const [newShelfName, setNewShelfName] = useState('');
  const [shelfBusy, setShelfBusy] = useState(false);
  const [shelfError, setShelfError] = useState<string | null>(null);
  const [shelfPickerDoc, setShelfPickerDoc] = useState<StoredDocumentWithProgress | null>(null);
  const [metaDoc, setMetaDoc] = useState<StoredDocumentWithProgress | null>(null);
  const [readingRecords, setReadingRecords] = useState<StoredReadingRecord[]>([]);
  const [readingImportOpen, setReadingImportOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [sharedCapture, setSharedCapture] = useState<{
    quote: string;
    url: string | null;
    title: string | null;
  } | null>(null);
  const [companionRecord, setCompanionRecord] = useState<StoredReadingRecord | null>(null);
  const circles = useLibraryCircles(documents);
  // Visible note totals per book, for the chips. Offline or failing storage shows none.
  const [noteCounts, setNoteCounts] = useState<Record<string, number>>({});
  const [bookmarksByDoc, setBookmarksByDoc] = useState<Record<string, Bookmark[]>>({});
  const [readingStats, setReadingStats] = useState<ReadingStats | null>(null);
  const { canInstall, isIosHint, isStandalone, install, dismiss: dismissInstall } = usePwaInstall();
  // On iPhone the installed app has its own storage, so books only reach it through the account.
  const booksTravel = librarySync?.state.account?.enabled === true;
  const offerBooksBack = FEATURES.librarySync && isStandalone && !me?.user && Boolean(onOpenAccount);
  // A file handed over by the OS share sheet is opened once, on the boot that receives it.
  const sharedBootHandled = useRef(false);

  const loadShelves = useCallback(async () => {
    if (
      typeof storageClient.listShelves !== 'function' ||
      typeof storageClient.listBookShelfMap !== 'function'
    ) {
      return;
    }
    try {
      const [list, map] = await Promise.all([
        storageClient.listShelves(),
        storageClient.listBookShelfMap(),
      ]);
      setShelves(list);
      setBookShelfMap(map);
    } catch {
      // Storage busy or offline: keep whatever chip strip is already shown.
    }
  }, []);

  useEffect(() => {
    void loadShelves();
  }, [loadShelves, documents.length]);

  const loadReadingRecords = useCallback(async (): Promise<StoredReadingRecord[]> => {
    if (typeof storageClient.listReadingRecords !== 'function') return [];
    try {
      const rows = await storageClient.listReadingRecords({});
      const list = Array.isArray(rows) ? rows : [];
      setReadingRecords(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    void loadReadingRecords();
  }, [loadReadingRecords, documents.length, storageMode]);

  // A shelf deleted in another tab should not leave the shelf view empty.
  useEffect(() => {
    if (activeShelf && !shelves.some((shelf) => shelf.id === activeShelf)) {
      setActiveShelf(null);
    }
  }, [activeShelf, shelves]);
  // The streak strip refreshes when the shelf mounts, when books change, and on return
  // from the reader.
  useEffect(() => {
    if (documents.length === 0) {
      setReadingStats(null);
      return;
    }
    let cancelled = false;
    const load = () => {
      if (typeof storageClient.getReadingStats !== 'function') return;
      void storageClient
        .getReadingStats()
        .then((stats) => {
          if (!cancelled) setReadingStats(stats);
        })
        .catch(() => {
          // Leave the last calm totals in place when storage is busy.
        });
    };
    load();
    window.addEventListener('focus', load);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', load);
    };
  }, [documents.length]);
  useEffect(() => {
    let cancelled = false;
    const viewerIds = [readerId, ...getOwnUserIds()];
    void (async () => {
      try {
        const counts = await storageClient.countVisibleAnnotationsByDoc({ viewer_ids: viewerIds });
        if (!cancelled) setNoteCounts(counts);
      } catch {
        if (!cancelled) setNoteCounts({});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [documents, readerId]);
  // Bookmarks show on their books, so a ribbon set in the reader is waiting here on return.
  useEffect(() => {
    if (typeof storageClient.listAllBookmarks !== 'function') return;
    let cancelled = false;
    void storageClient
      .listAllBookmarks()
      .then((all) => {
        if (cancelled) return;
        const grouped: Record<string, Bookmark[]> = {};
        for (const bookmark of all) (grouped[bookmark.cts_hash] ??= []).push(bookmark);
        setBookmarksByDoc(grouped);
      })
      .catch(() => {
        // Keep the last ribbons in place when storage is busy.
      });
    return () => {
      cancelled = true;
    };
  }, [documents]);
  const openBookmark = useCallback(
    (doc: StoredDocumentWithProgress, bookmark: Bookmark) => {
      if (onOpenBookAtBlock) onOpenBookAtBlock(doc, bookmark.block_index);
      else onOpenBook(doc);
    },
    [onOpenBook, onOpenBookAtBlock]
  );
  /** Friends from another circle asking this reader into their next book. */
  const [nextBooks, setNextBooks] = useState<AppNotification[]>([]);
  const circleIdsRef = useRef<string[]>([]);
  circleIdsRef.current = [...new Set([...circles.values()].map((c) => c.groupId))]
    .filter((id) => id !== 'local-circle')
    .sort();
  // The bell badge refreshes when the app regains focus after a while, or the inbox closes.
  const inboxWasOpen = useRef(false);
  useEffect(() => {
    const inboxClosed = inboxWasOpen.current && !notificationsOpen;
    inboxWasOpen.current = notificationsOpen;
    if (!me?.user) {
      setUnreadNotifications(0);
      setNextBooks([]);
      return;
    }
    let cancelled = false;
    const key = `marge:unread:${me.user.id}`;
    const saved = readSavedAnswer<number>(key);
    if (saved) setUnreadNotifications(saved.value);
    setNextBooks(readSavedAnswer<AppNotification[]>(`${key}:next-books`)?.value ?? []);
    const refresh = () => {
      const last = readSavedAnswer<number>(key);
      if (!inboxClosed && isFresh(last)) return;
      void (async () => {
        // Friends' notes are what the bell mostly rings for. With none, the server sleeps on.
        const markers = await readMarkers(circleIdsRef.current);
        const seen = readSavedAnswer<BellVisit>(`${key}:asked`)?.value;
        if (
          !inboxClosed &&
          last &&
          seen &&
          isRecent(seen.at, FULL_VISIT_MS) &&
          sameMarkers(markers, seen.markers)
        ) {
          saveAnswer(key, last.value);
          return;
        }
        const list = await getNotifications();
        saveAnswer<BellVisit>(`${key}:asked`, { at: Date.now(), markers });
        return list;
      })()
        .then((list) => {
          if (!list) return;
          // Count only what the inbox shows, so hidden kinds never inflate the bell.
          const unread = countVisibleUnread(list.notifications);
          saveAnswer(key, unread);
          const asked = list.notifications.filter((item) => item.kind === 'next_book').slice(0, 5);
          saveAnswer(`${key}:next-books`, asked);
          if (cancelled) return;
          setUnreadNotifications(unread);
          setNextBooks(asked);
        })
        .catch(() => {
          // Offline: keep the last badge count.
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
  }, [me?.user?.id, notificationsOpen]);
  // The search text is deliberately not persisted.
  const [search, setSearch] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const dragFromPage = useRef(false);
  const dragEndTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(dragEndTimer.current), []);
  const { removeBooks, pendingHidden, toast, undo, dismiss } = useBookDelete({
    onChanged: onDocumentsChanged,
    synced: librarySync?.state.account?.enabled === true,
  });
  const { sort, filter, view } = prefs;
  const cloudBooks = librarySync?.state.shelf?.cloud ?? NO_CLOUD_BOOKS;

  const personalBookCount = documents.filter((doc) => !doc.sample_id).length;
  const guestBookLimitReached = !me?.user && personalBookCount >= 2;

  const blockedJoinRequest = useMemo(() => {
    const seen = new Set<string>();
    for (const circle of circles.values()) {
      if (circle.archivedAt != null) continue;
      for (const request of circle.blockedJoinRequests ?? []) {
        if (seen.has(request.id)) continue;
        seen.add(request.id);
        return { request, groupId: circle.groupId };
      }
    }
    return null;
  }, [circles]);

  // An archived Circle belongs to no shelf row any more. Clear the stale mapping so the
  // book opens privately next time; its notes stay on this device.
  const archivedCircleHashes = useMemo(
    () =>
      documents
        .filter((doc) => circles.get(doc.cts_hash)?.archivedAt != null)
        .map((doc) => doc.cts_hash),
    [documents, circles]
  );
  const archivedCircleKey = archivedCircleHashes.join(',');
  useEffect(() => {
    if (!archivedCircleKey) return;
    for (const ctsHash of archivedCircleKey.split(',')) {
      const circle = circles.get(ctsHash);
      if (!circle) continue;
      const names = circle.members.map(
        (m) => [m.userId, { display_name: m.name, color: m.color }] as const
      );
      keepArchivedMargin(ctsHash, circle.groupId, Object.fromEntries(names));
    }
    // Keyed by the archived books alone: the map is new on every render.
  }, [archivedCircleKey]);

  useEffect(() => {
    saveLibraryPrefs(prefs);
  }, [prefs]);

  const queryCtx = useMemo<QueryContext<StoredDocumentWithProgress>>(
    () => ({
      // A finished book counts as 100% even when only its finished_at is set.
      progressOf: (doc) => (isFinished(doc) ? 100 : progressOf(doc)),
      inCircle: (ctsHash) => !!getSavedGroupForDoc(ctsHash),
    }),
    []
  );

  const shelfDocs = useMemo(() => {
    const live = documents.filter((doc) => !pendingHidden.has(doc.cts_hash));
    if (activeShelf) {
      return live.filter((doc) => (bookShelfMap[doc.cts_hash] ?? []).includes(activeShelf));
    }
    // Nothing here can be removed or sorted onto a shelf until it is on this device.
    if (selecting || cloudBooks.length === 0) return live;
    const here = new Set(documents.map((doc) => doc.cts_hash));
    return [...live, ...cloudBooks.filter((book) => !here.has(book.cts_hash))];
  }, [documents, pendingHidden, activeShelf, bookShelfMap, cloudBooks, selecting]);

  // Circle membership lives in localStorage and changes without a reload of the documents, so
  // it is read on every render. The key makes the memos below notice a book joining a circle.
  const circleKey = shelfDocs.map((doc) => (getSavedGroupForDoc(doc.cts_hash) ? '1' : '0')).join('');

  const visible = useMemo(
    () => queryLibrary(shelfDocs, { search, sort, filter }, queryCtx),
    [shelfDocs, search, sort, filter, queryCtx, circleKey]
  );

  // Companion records (imported books with no available Marge document) ride
  // alongside the shelf docs without duplicating a linked book's card.
  const companionRecords = useMemo(
    () => visibleCompanionRecords(readingRecords, documents),
    [readingRecords, documents]
  );
  const visibleCompanions = useMemo(
    () =>
      filterCompanionRecords(companionRecords, { search, filter, sort, activeShelf }),
    [companionRecords, search, filter, sort, activeShelf]
  );

  // Unsorted captures belong in All Notes, never as a linkable companion
  // notebook. Guard every path that opens a companion record.
  const openCompanionRecord = useCallback(
    (record: StoredReadingRecord) => {
      if (isUnsortedRecord(record)) {
        setCompanionRecord(null);
        onOpenNotes?.(null);
        return;
      }
      setCompanionRecord(record);
    },
    [onOpenNotes]
  );

  // Chip counts follow the search, but not the active filter.
  const counts = useMemo(() => {
    const searched = shelfDocs.filter((doc) => matchDoc(doc, search));
    return Object.fromEntries(
      FILTER_OPTIONS.map((option) => [
        option.value,
        filterDocs(searched, option.value as LibraryFilter, queryCtx).length,
      ])
    ) as Record<LibraryFilter, number>;
  }, [shelfDocs, search, queryCtx, circleKey]);

  // The default screen: Continue Reading on top, the rest below it.
  const defaultMode =
    !search.trim() && filter === DEFAULT_LIBRARY_PREFS.filter && sort === DEFAULT_LIBRARY_PREFS.sort;
  const showHero = defaultMode && !selecting;
  // A book still to be downloaded leads the list instead: there is nothing to resume yet.
  const heroDoc = showHero && visible[0] && !isCloudBook(visible[0]) ? visible[0] : null;
  const listDocs = heroDoc ? visible.slice(1) : visible;
  const heroProgress = heroDoc ? progressOf(heroDoc) : 0;
  const readingSummary = formatReadingSummary(readingStats);
  const libraryCount = documents.length + cloudBooks.length + companionRecords.length;
  // Arranging one or two books is noise, but a saved sort, filter or shelf must stay reachable.
  const showViewMenu = libraryCount >= 3 || shelves.length > 0 || !defaultMode || selecting;
  const listedCount = listDocs.length + visibleCompanions.length;
  // Books and notes-only companions share one grid or list.
  const shownCount = visible.length + visibleCompanions.length;
  const selectedDocs = visible.filter((doc) => selected.has(doc.cts_hash));
  const filterHeading =
    filter === 'all'
      ? 'All books'
      : (FILTER_OPTIONS.find((o) => o.value === filter)?.label ?? 'Books');
  const activeShelfName = activeShelf
    ? (shelves.find((shelf) => shelf.id === activeShelf)?.name ?? null)
    : null;

  const toggleSelected = useCallback((ctsHash: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(ctsHash)) next.delete(ctsHash);
      else next.add(ctsHash);
      return next;
    });
  }, []);

  const exitSelecting = useCallback(() => {
    setSelecting(false);
    setSelected(new Set());
  }, []);

  function cloudCard(book: CloudBook, cardView: 'grid' | 'list') {
    return (
      <CloudBookCard
        key={book.cts_hash}
        book={book}
        view={cardView}
        progress={librarySync?.state.downloads[book.cts_hash]}
        failed={librarySync?.state.failed[book.cts_hash]}
        onDownload={(b) => onDownloadBook?.(b.cts_hash)}
      />
    );
  }

  function shelfCount(shelfId: string): number {
    return documents.filter((doc) => (bookShelfMap[doc.cts_hash] ?? []).includes(shelfId)).length;
  }

  async function createShelf(name: string): Promise<Shelf | null> {
    const clean = name.trim();
    if (!clean) return null;
    try {
      const shelf = await storageClient.createShelf({ name: clean });
      await loadShelves();
      return shelf;
    } catch (err) {
      setShelfError(err instanceof Error ? err.message : 'Could not create this shelf.');
      return null;
    }
  }

  async function handleCreateShelfFromManager() {
    setShelfBusy(true);
    setShelfError(null);
    const shelf = await createShelf(newShelfName);
    if (shelf) {
      setNewShelfName('');
      setActiveShelf(shelf.id);
    }
    setShelfBusy(false);
  }

  async function handleDeleteShelf(id: string) {
    if (!window.confirm('Delete this shelf? The books stay in your library.')) return;
    setShelfBusy(true);
    setShelfError(null);
    try {
      await storageClient.deleteShelf({ id });
      if (activeShelf === id) setActiveShelf(null);
      await loadShelves();
    } catch (err) {
      setShelfError(err instanceof Error ? err.message : 'Could not delete this shelf.');
    } finally {
      setShelfBusy(false);
    }
  }

  async function handleSaveBookShelves(ctsHash: string, shelfIds: string[]) {
    await storageClient.setBookShelves({ cts_hash: ctsHash, shelf_ids: shelfIds });
    await loadShelves();
  }

  function removeSelected() {
    if (selectedDocs.length === 0) return;
    const docs = selectedDocs;
    exitSelecting();
    void removeBooks(docs);
  }

  useMetaBackfill(storageMode === 'opfs' && !loading, onDocumentsChanged);
  useFinishPendingBookDeletions(storageMode === 'opfs' && !loading, onDocumentsChanged);

  // "/" focuses search, Escape leaves selection mode. Neither fires while typing or while
  // the info sheet is open.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if (typing || infoOpen) return;
      if (event.key === '/' && searchRef.current) {
        event.preventDefault();
        searchRef.current.focus();
        searchRef.current.select();
      } else if (event.key === 'Escape' && selecting) {
        exitSelecting();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [infoOpen, selecting, exitSelecting]);
  // A book imported into a temporary database would vanish on reload.
  const canImport = storageMode === 'opfs';
  const temporary = storageMode === 'memory';
  const importDisabled = ingesting || !canImport;

  /** Guests can keep two personal books plus the Sample Book. */
  function guestImportAllowed(): boolean {
    if (!guestBookLimitReached) return true;
    onOpenAccount?.('Sign in free to add unlimited books.');
    return false;
  }

  const openPicker = () => {
    if (!canImport) return;
    if (!guestImportAllowed()) return;
    fileInputRef.current?.click();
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

  async function handleUnblock(userId: string) {
    if (unblockingId) return;
    setUnblockingId(userId);
    setSafetyError(null);
    try {
      await removeBlockedUser(userId);
    } catch (err) {
      setSafetyError(err instanceof Error ? err.message : 'Could not unblock this reader');
    } finally {
      setUnblockingId(null);
    }
  }

  async function ingestAndOpen(bytes: Uint8Array, filename: string) {
    setIngesting(true);
    setError(null);
    setInfoOpen(false);
    try {
      // Note: ingestDocument transfers/detaches bytes.buffer — never reuse `bytes` after this call
      const ingested = await mediaClient.ingestDocument(bytes, filename);
      await storageClient.upsertDocument({
        cts_hash: ingested.cts_hash,
        title: ingested.title,
        opfs_cts_path: ingested.opfs_cts_path,
        total_blocks: ingested.total_blocks,
        shingle_signature: ingested.shingle_signature,
      });
      await storageClient.upsertDocumentMeta({
        cts_hash: ingested.cts_hash,
        author: ingested.author ?? null,
        language: ingested.language ?? null,
        cover_asset_id: ingested.cover_asset_id ?? null,
      });
      if (typeof storageClient.indexDocumentBlocks === 'function') {
        void mediaClient
          .readCanonicalDocument(ingested.opfs_cts_path)
          .then((canon) =>
            storageClient.indexDocumentBlocks({
              cts_hash: ingested.cts_hash,
              blocks: canon.blocks.map((b) => ({
                block_index: b.block_index,
                chapter_index: b.chapter_index,
                text: b.text,
              })),
            })
          )
          .catch(() => {});
      }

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
          author: ingested.author ?? null,
          language: ingested.language ?? null,
          cover_asset_id: ingested.cover_asset_id ?? null,
          progress_pct: null,
          finished_at: null,
          last_opened_at: null,
        };
      onOpenBook(opened);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import document');
    } finally {
      setIngesting(false);
    }
  }

  async function importMargeFile(file: File) {
    setIngesting(true);
    setError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const archive = importMargeArchive(bytes);
      const matched =
        documents.find((d) => d.cts_hash === archive.manifest.cts_hash) ??
        documents.find(
          (d) => jaccardSimilarity(d.shingle_signature, archive.manifest.shingle_signature) >= 0.85
        );
      if (!matched) {
        setError(`Import “${archive.manifest.title}” as an EPUB first before importing its .marge notes.`);
        return;
      }
      const targetDoc = await mediaClient.readCanonicalDocument(matched.opfs_cts_path);
      let importedCount = 0;
      for (const raw of archive.annotations) {
        const resolved = resolvePassage(raw.anchor, raw.continuation, targetDoc);
        let audioOpfsPath = raw.audio_opfs_path;
        const safeId = raw.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const audioBytes = archive.audioBlobs[raw.id] ?? archive.audioBlobs[safeId];
        if (raw.type === 'voice' && audioBytes) {
          const copy = new Uint8Array(audioBytes.byteLength);
          copy.set(audioBytes);
          const written = await mediaClient.writeAudioBlob(raw.id, copy.buffer);
          audioOpfsPath = written.audio_opfs_path;
        }
        await storageClient.saveAnnotation({
          ...raw,
          waveform_peaks: raw.waveform_peaks ? new Uint8Array(raw.waveform_peaks) : undefined,
          audio_opfs_path: audioOpfsPath,
          local_doc_hash: matched.cts_hash,
          ...localPassageFields(resolved),
          sync_status: 'local',
        });
        importedCount++;
      }
      setError(null);
      onOpenBook(matched);
      void importedCount;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import .marge archive');
    } finally {
      setIngesting(false);
    }
  }

  async function handleFile(file: File) {
    if (!canImport) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.marge')) {
      await importMargeFile(file);
      return;
    }
    const supported =
      lower.endsWith('.epub') ||
      lower.endsWith('.pdf') ||
      lower.endsWith('.docx') ||
      lower.endsWith('.md') ||
      lower.endsWith('.markdown') ||
      lower.endsWith('.txt');
    if (!supported) {
      setError('Please select a valid EPUB, PDF, DOCX, Markdown, TXT, or .marge file.');
      return;
    }
    if (!guestImportAllowed()) return;
    const arrayBuf = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    await ingestAndOpen(bytes, file.name);
  }

  // The whole page takes a dropped file. Sheets keep their own drop areas, and dragging a
  // cover image that is already on the page is not an import.
  const isPageFileDrag = (e: React.DragEvent<HTMLDivElement>) =>
    !dragFromPage.current &&
    Array.from(e.dataTransfer.types).includes('Files') &&
    !(e.target as Element).closest('[role="dialog"]');

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    if (!isPageFileDrag(e)) return;
    e.preventDefault();
    window.clearTimeout(dragEndTimer.current);
    setDragActive(true);
  }

  function handleDragLeave(e: React.DragEvent<HTMLDivElement>) {
    // Moving between children also fires dragleave, and Safari does not say where the drag
    // went. While it is still over the page, the next dragover cancels this.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    window.clearTimeout(dragEndTimer.current);
    dragEndTimer.current = window.setTimeout(() => setDragActive(false), 200);
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    window.clearTimeout(dragEndTimer.current);
    setDragActive(false);
    if (!isPageFileDrag(e)) return;
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    // Import errors show at the top of the page.
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
    void handleFile(file);
  }

  // "Share to Marge": the service worker parks the shared file (or text/link)
  // in its own cache and sends the browser back to /?shared=1. Pick it up
  // once storage is ready — files open as books, text/link opens Capture.
  useEffect(() => {
    if (sharedBootHandled.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') !== '1') return;
    // Wait for the storage answer so OPFS imports are allowed (and cannot flash an error).
    if (storageMode === null) return;
    sharedBootHandled.current = true;

    const clearShareParam = () => {
      const next = new URL(window.location.href);
      next.searchParams.delete('shared');
      window.history.replaceState(
        window.history.state,
        '',
        `${next.pathname}${next.search}${next.hash}`
      );
    };

    if (storageMode !== 'opfs' || typeof caches === 'undefined') {
      clearShareParam();
      if (storageMode !== 'opfs') {
        setError('Shared books need a browser that can save them. Try Chrome or Safari.');
      }
      return;
    }

    const sharedUrl = new URL('/__shared-file', window.location.origin).href;
    const sharedTextUrl = new URL('/__shared-text', window.location.origin).href;
    void (async () => {
      try {
        const cache = await caches.open('marge-share-v1');
        const cached = await cache.match(sharedUrl).catch(() => undefined);
        const textCached = await cache.match(sharedTextUrl).catch(() => undefined);
        clearShareParam();
        if (!cached && !textCached) return;

        // A text/URL share (no file) opens the capture sheet prefilled.
        // Validate the parked payload before consuming the slot: invalid or
        // oversized shares stay parked and surface an error instead of being
        // silently dropped. Only an unreadable payload is discarded.
        // Capture Anywhere is parked: with the flag off, a text/URL share is
        // dropped rather than opening the capture sheet.
        if (textCached && !cached && !FEATURES.captureAnywhere) {
          await cache.delete(sharedTextUrl).catch(() => false);
          return;
        }

        if (textCached && !cached) {
          let payload: { title?: unknown; text?: unknown; url?: unknown } | null = null;
          try {
            const raw =
              typeof textCached.text === 'function'
                ? await textCached.text()
                : typeof textCached.json === 'function'
                  ? JSON.stringify(await textCached.json())
                  : '';
            const parsed = JSON.parse(raw) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('Shared text payload is not an object');
            }
            payload = parsed as { title?: unknown; text?: unknown; url?: unknown };
          } catch {
            await cache.delete(sharedTextUrl).catch(() => false);
            setError('Could not read the shared text. Try sharing it again.');
            return;
          }
          const itemResult = tryCreateInboxItem({
            text: typeof payload.text === 'string' ? payload.text : '',
            url: typeof payload.url === 'string' ? payload.url : null,
            title: typeof payload.title === 'string' ? payload.title : null,
            receivedAt: Date.now(),
          });
          if (!itemResult.ok) {
            setError(`Could not use the shared text: ${itemResult.error.message}.`);
            return;
          }
          await cache.delete(sharedTextUrl).catch(() => false);
          setSharedCapture({
            quote: itemResult.item.text,
            url: itemResult.item.url,
            title: itemResult.item.title,
          });
          setCaptureOpen(true);
          return;
        }

        // File shares keep their existing behaviour and take precedence
        // when a share somehow carries both.
        if (textCached) {
          await cache.delete(sharedTextUrl).catch(() => false);
        }
        if (!cached) return;

        const blob = await cached.blob();
        await cache.delete(sharedUrl);

        const rawName = cached.headers.get('X-Shared-Filename') ?? '';
        let name = 'shared-book.epub';
        if (rawName) {
          try {
            name = decodeURIComponent(rawName);
          } catch {
            name = rawName;
          }
        }
        const type = cached.headers.get('Content-Type') ?? blob.type;
        const file = new File([blob], name, { type });
        await handleFile(file);
      } catch (err) {
        clearShareParam();
        setError(err instanceof Error ? err.message : 'Could not open the shared file.');
      }
    })();
  }, [storageMode]);

  /** Opens a notification's target in place, without a full page reload. */
  function openNotification(notification: AppNotification) {
    setNotificationsOpen(false);
    const target = new URL(notification.url || '/', window.location.origin);
    if (target.searchParams.get('upgrade') === 'circle') {
      onRequireUpgrade?.(
        'A reader tried to join your Circle. Unlock up to 50 seats with Book Club Pro.',
        target.searchParams.get('group'),
        'book_club_pro'
      );
      return;
    }
    const invite = readInvite(target);
    if (invite && onJoinInvite) {
      onJoinInvite(invite);
      return;
    }
    const hash = target.hash;
    if (hash === '#notes') {
      onOpenNotes?.(null);
      return;
    }
    if (hash.startsWith('#notes/')) {
      onOpenNotes?.(decodeURIComponent(hash.slice('#notes/'.length)));
      return;
    }
    if (hash.startsWith('#read/')) {
      const ctsHash = decodeURIComponent(hash.slice('#read/'.length));
      const doc = documents.find((d) => d.cts_hash === ctsHash);
      if (doc) {
        onOpenBook(doc);
        return;
      }
    }
    window.location.assign(`${target.pathname}${target.search}${target.hash}`);
  }

  return (
    <div
      className="min-h-dvh bg-[#FAF8F4] text-stone-900"
      onDragStart={() => {
        dragFromPage.current = true;
      }}
      onDragEnd={() => {
        dragFromPage.current = false;
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragActive && (
        <div className="pointer-events-none fixed inset-0 z-40 bg-[#FAF8F4]/90 p-4">
          <div className="flex h-full w-full flex-col items-center justify-center rounded-3xl border-2 border-dashed border-amber-700 px-6 text-center">
            <p className="marge-serif text-3xl font-semibold text-stone-900">
              {canImport ? 'Drop it here to add it to your shelf' : 'Importing is off right now'}
            </p>
            <p className="mt-2 text-sm text-stone-600">
              {canImport
                ? `EPUB, PDF, DOCX, Markdown or text. ${
                    booksTravel
                      ? 'It is saved here and kept with your account.'
                      : 'It stays on this device.'
                  }`
                : 'This browser cannot save books. See the notice at the top of the page.'}
            </p>
          </div>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept=".epub,.pdf,.docx,.md,.txt,.marge,application/epub+zip,application/pdf,application/octet-stream"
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
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-x-3 px-4 py-1.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            {onOpenLanding ? (
              <button
                type="button"
                onClick={onOpenLanding}
                aria-label="Back to the Marge landing page"
                className="marge-serif inline-flex min-h-[44px] items-center px-0.5 text-2xl font-semibold tracking-tight text-stone-900 transition-colors hover:text-amber-900 cursor-pointer"
              >
                Marge
              </button>
            ) : (
              <h1 className="marge-serif text-2xl font-semibold tracking-tight text-stone-900">
                Marge
              </h1>
            )}
          </div>

          {onOpenNotes && (
            <nav aria-label="Library sections" className="hidden items-center text-sm sm:flex">
              <span
                aria-current="page"
                className="flex min-h-[44px] items-center px-2.5 font-semibold text-stone-900 underline decoration-amber-700 decoration-2 underline-offset-8"
              >
                Shelf
              </span>
              <button
                type="button"
                onClick={() => onOpenNotes(null)}
                className="flex min-h-[44px] items-center rounded-xl px-2.5 font-medium text-stone-600 transition-colors hover:text-stone-900 cursor-pointer"
              >
                All notes
              </button>
            </nav>
          )}

          {!loading && libraryCount > 0 && (
            <LibrarySearch
              searchRef={searchRef}
              search={search}
              onSearchChange={setSearch}
              className="order-last mb-1 basis-full md:order-none md:mb-0 md:flex-1 md:basis-0"
            />
          )}

          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => setNotificationsOpen(true)}
              aria-label={
                unreadNotifications > 0
                  ? `Notifications, ${unreadNotifications} unread`
                  : 'Notifications'
              }
              className="relative flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-stone-700 transition-colors hover:bg-stone-200/50 cursor-pointer"
            >
              <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.7">
                <path
                  d="M5 8a5 5 0 0 1 10 0c0 3 .8 4.2 1.5 5h-13C4.2 12.2 5 11 5 8Z"
                  strokeLinejoin="round"
                />
                <path d="M8 15.5a2 2 0 0 0 4 0" strokeLinecap="round" />
              </svg>
              {unreadNotifications > 0 && (
                <span className="absolute right-1 top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-700 px-1 text-[10px] font-semibold leading-none text-white">
                  {unreadNotifications > 9 ? '9+' : unreadNotifications}
                </span>
              )}
            </button>
            <div className="hidden sm:block">
              <ImportMenu
                placement="below"
                disabled={importDisabled}
                buttonClassName="flex min-h-[44px] items-center gap-1.5 rounded-xl bg-stone-900 px-3.5 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
                label={
                  <>
                    <span>+</span>
                    <span>{ingesting ? 'Importing...' : 'Import'}</span>
                  </>
                }
                onBookFile={openPicker}
                onReadingHistory={() => setReadingImportOpen(true)}
                onInviteLink={openInviteLink}
              />
            </div>
            <button
              type="button"
              onClick={() => onOpenAccount?.()}
              aria-label={me?.user ? `Account: ${me.user.email}` : 'Sign in'}
              className="flex min-h-[44px] items-center gap-1.5 rounded-xl px-1.5 text-stone-700 transition-colors hover:bg-stone-200/50 cursor-pointer"
            >
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white"
                style={{ backgroundColor: me?.user?.color ?? '#78716c' }}
                aria-hidden="true"
              >
                {me?.user ? (
                  (me.user.display_name ?? me.user.email).slice(0, 1).toUpperCase()
                ) : (
                  <svg viewBox="0 0 20 20" className="h-4 w-4 stroke-current" fill="none" strokeWidth="1.8">
                    <circle cx="10" cy="7" r="3.2" />
                    <path d="M4.2 16.5c.8-2.8 3-4.2 5.8-4.2s5 1.4 5.8 4.2" strokeLinecap="round" />
                  </svg>
                )}
              </span>
              {!me?.user && <span className="hidden text-sm font-medium sm:inline">Sign in</span>}
            </button>
            <button
              type="button"
              onClick={() => setInfoOpen(true)}
              aria-label="Library info and settings"
              className="hidden sm:flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-stone-600 transition-transform duration-100 ease-out hover:bg-stone-200/50 hover:text-stone-900 active:scale-95 active:bg-stone-200/70 cursor-pointer"
            >
              <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.7">
                <circle cx="10" cy="10" r="7.5" />
                <path d="M10 9v4.5M10 6.5h.01" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <main
        className={`mx-auto max-w-4xl space-y-7 px-4 pt-5 sm:px-6 sm:pt-8 ${
          // The selection bar sits above the tab bar and needs room to scroll past.
          selecting ? 'pb-40 sm:pb-28' : 'pb-24 sm:pb-12'
        }`}
      >
        <NextBookCard asked={nextBooks} onOpen={openNotification} />

        {blockedJoinRequest && (
          <section className="flex flex-col gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3.5 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between">
            <p className="leading-relaxed">
              <strong>
                {blockedJoinRequest.request.display_name?.trim() || 'A reader'}
              </strong>{' '}
              tried to join your Circle — unlock up to 50 seats for ₦2,000/mo
            </p>
            <button
              type="button"
              onClick={() =>
                onRequireUpgrade?.(
                  'A reader tried to join your Circle. Unlock up to 50 seats with Book Club Pro.',
                  blockedJoinRequest.groupId,
                  'book_club_pro'
                )
              }
              className="min-h-[40px] shrink-0 rounded-xl bg-amber-700 px-4 text-xs font-semibold text-white hover:bg-amber-800 active:scale-95 cursor-pointer"
            >
              Upgrade
            </button>
          </section>
        )}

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
          <div
            role="alert"
            className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
          >
            {error}
          </div>
        )}

        {!loading && libraryCount > 0 && search.trim() && (
          <NotesSearchRow
            query={search.trim()}
            onSearchNotes={(query) => {
              setNotesSearchQuery(query);
              setFtsSearchOpen(true);
            }}
          />
        )}

        {heroDoc && (
          <section className="space-y-3">
            <h2 className="marge-serif text-xl font-semibold text-stone-900">Continue reading</h2>
            <div className="group rounded-3xl border border-stone-200 bg-white p-5 shadow-xs sm:p-7">
              <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-5 sm:gap-x-8">
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden="true"
                  onClick={() => onOpenBook(heroDoc)}
                  className="self-start cursor-pointer sm:row-span-2"
                >
                  <BookCover
                    ctsHash={heroDoc.cts_hash}
                    title={heroDoc.title}
                    author={heroDoc.author}
                    coverAssetId={heroDoc.cover_asset_id}
                    className="w-24 sm:w-40"
                  />
                </button>

                <div className="min-w-0 sm:self-end">
                  <button
                    type="button"
                    onClick={() => onOpenBook(heroDoc)}
                    className="block w-full space-y-1 text-left cursor-pointer"
                  >
                    <h3 className="marge-serif line-clamp-4 text-2xl font-semibold leading-tight tracking-tight text-stone-900 transition-colors [overflow-wrap:anywhere] group-hover:text-amber-900 sm:text-3xl">
                      {heroDoc.title}
                    </h3>
                    {heroDoc.author && (
                      <p className="truncate text-sm text-stone-600">{heroDoc.author}</p>
                    )}
                  </button>
                  <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                    <div
                      style={{ width: `${heroProgress}%` }}
                      className="h-full rounded-full bg-amber-700"
                    />
                  </div>
                  <p className="mt-2 text-sm text-stone-600">{progressAndRecency(heroDoc)}</p>
                  {readingSummary && <p className="text-sm text-stone-600">{readingSummary}</p>}
                </div>

                <div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-1 sm:col-start-2 sm:self-start">
                  <button
                    type="button"
                    onClick={() => onOpenBook(heroDoc)}
                    className="min-h-[44px] flex-1 rounded-xl bg-amber-800 px-6 text-sm font-semibold text-white transition-transform duration-100 ease-out hover:bg-amber-900 active:scale-[0.97] sm:flex-none cursor-pointer"
                  >
                    {heroProgress > 0 ? 'Resume' : 'Start reading'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onShareBook(heroDoc)}
                    className="min-h-[44px] rounded-xl px-3 text-sm font-medium text-stone-700 hover:bg-stone-100 active:scale-95 cursor-pointer"
                  >
                    Circle
                  </button>
                  <CircleIndicator circle={circles.get(heroDoc.cts_hash)} />
                  <BookMenu
                    title={heroDoc.title}
                    onRemove={() => void removeBooks([heroDoc])}
                    onNotes={() => onOpenNotes?.(heroDoc.cts_hash)}
                    onEditDetails={() => setMetaDoc(heroDoc)}
                    onAddToShelf={() => setShelfPickerDoc(heroDoc)}
                  />
                </div>
              </div>

              {(bookmarksByDoc[heroDoc.cts_hash]?.length ?? 0) > 0 && (
                <div className="mt-5">
                  <BookmarkRibbons
                    bookmarks={bookmarksByDoc[heroDoc.cts_hash]}
                    onOpen={(b) => openBookmark(heroDoc, b)}
                  />
                </div>
              )}
            </div>
          </section>
        )}

        {!loading && libraryCount > 0 && (listedCount > 0 || showViewMenu) && (
          <div className="space-y-3">
            <div className="flex min-h-[40px] items-center justify-between gap-3">
              <h2 className="marge-serif min-w-0 truncate text-xl font-semibold text-stone-900">
                {search.trim() ? (
                  `${shownCount} ${shownCount === 1 ? 'result' : 'results'}`
                ) : (
                  <>
                    {activeShelfName ?? (showHero ? 'Your shelf' : filterHeading)}{' '}
                    <span className="font-sans text-sm font-normal tabular-nums text-stone-600">
                      {showHero ? listedCount : shownCount}
                    </span>
                  </>
                )}
              </h2>
              {showViewMenu && (
                <ViewMenu
                  sort={sort}
                  onSortChange={(next) => setPrefs((p) => ({ ...p, sort: next }))}
                  filter={filter}
                  onFilterChange={(next) => setPrefs((p) => ({ ...p, filter: next }))}
                  counts={counts}
                  view={view}
                  onViewChange={(next) => setPrefs((p) => ({ ...p, view: next }))}
                  onManageShelves={() => {
                    setShelfError(null);
                    setShelfManagerOpen(true);
                  }}
                  selecting={selecting}
                  onToggleSelecting={() => (selecting ? exitSelecting() : setSelecting(true))}
                />
              )}
            </div>
            {shelves.length > 0 && (
              <div
                role="group"
                aria-label="Custom shelves"
                className="-mx-4 flex items-center gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0"
              >
                <button
                  type="button"
                  aria-pressed={activeShelf === null}
                  onClick={() => setActiveShelf(null)}
                  className={`flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium cursor-pointer ${
                    activeShelf === null
                      ? 'border-amber-700 bg-amber-50 text-amber-900'
                      : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  All
                  <span className="tabular-nums text-stone-600">
                    {documents.length}
                  </span>
                </button>
                {shelves.map((shelf) => {
                  const pressed = activeShelf === shelf.id;
                  return (
                    <button
                      key={shelf.id}
                      type="button"
                      aria-pressed={pressed}
                      onClick={() => setActiveShelf(pressed ? null : shelf.id)}
                      className={`flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium cursor-pointer ${
                        pressed
                          ? 'border-amber-700 bg-amber-50 text-amber-900'
                          : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                      }`}
                    >
                      <span className="max-w-[10rem] truncate">{shelf.name}</span>
                      <span className="tabular-nums text-stone-600">{shelfCount(shelf.id)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {loading ? (
          <p className="py-12 text-center text-sm text-stone-500">
            Opening your local library...
          </p>
        ) : libraryCount === 0 ? (
          <section className="rounded-3xl border border-stone-200 bg-white p-6 shadow-xs sm:p-8">
            <h2 className="marge-serif text-3xl font-semibold leading-[1.1] tracking-tight text-stone-900 sm:text-4xl">
              Your book club, inside the margins.
            </h2>
            <p className="mt-3 max-w-md text-base leading-relaxed text-stone-600">
              Highlight a line, leave a note, and read along with friends. You only see their
              notes once you reach the page, so nothing gets spoiled.
            </p>
            {offerBooksBack && (
              <div className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4">
                <p className="text-sm leading-relaxed text-amber-950">
                  <span className="font-semibold">Already have books in Marge?</span> Sign in to
                  bring them here. Turn on library sync where you added them first.
                </p>
                <button
                  type="button"
                  onClick={() => onOpenAccount?.('Sign in to bring your books here')}
                  className="mt-3 min-h-[44px] w-full rounded-xl bg-amber-800 px-5 text-sm font-semibold text-white transition-transform duration-100 ease-out hover:bg-amber-900 active:scale-[0.97] sm:w-auto cursor-pointer"
                >
                  Sign in
                </button>
              </div>
            )}
            {temporary && (
              <p className="mt-2.5 rounded-xl bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">
                This browser cannot save books right now, so the sample and imports are paused.
                See the notice at the top of the page.
              </p>
            )}
            <div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
              <button
                type="button"
                disabled={importDisabled}
                onClick={() => void openSample()}
                className="min-h-[44px] rounded-xl bg-stone-900 px-5 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                {ingesting ? 'Opening...' : 'Try the sample circle'}
              </button>
              <button
                type="button"
                disabled={importDisabled}
                onClick={openPicker}
                className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-5 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                Import a book
              </button>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm font-medium">
              <button
                type="button"
                disabled={importDisabled}
                onClick={() => setReadingImportOpen(true)}
                className="min-h-[44px] text-left text-stone-700 underline decoration-stone-300 underline-offset-4 hover:text-stone-900 disabled:opacity-50 cursor-pointer"
              >
                Bring your Kindle or Readwise highlights
              </button>
              {openInviteLink && (
                <button
                  type="button"
                  onClick={openInviteLink}
                  className="min-h-[44px] text-left text-stone-700 underline decoration-stone-300 underline-offset-4 hover:text-stone-900 cursor-pointer"
                >
                  Join with an invite link
                </button>
              )}
              {FEATURES.captureAnywhere && (
                <button
                  type="button"
                  disabled={!canImport}
                  onClick={() => {
                    setSharedCapture(null);
                    setCaptureOpen(true);
                  }}
                  className="min-h-[44px] text-left text-stone-700 underline decoration-stone-300 underline-offset-4 hover:text-stone-900 disabled:opacity-50 cursor-pointer"
                >
                  Capture a quote
                </button>
              )}
              {DISCOVER_ENABLED && (
                <button
                  type="button"
                  onClick={() => setDiscoverOpen(true)}
                  className="min-h-[32px] text-amber-800 underline decoration-amber-300 underline-offset-4 hover:text-amber-900 cursor-pointer"
                >
                  Explore Open Clubs
                </button>
              )}
            </div>
          </section>
        ) : documents.length > 0 && shelfDocs.length === 0 && visibleCompanions.length === 0 ? (
          <section className="rounded-2xl border border-stone-200 bg-white p-6 text-center space-y-3">
            <h2 className="marge-serif text-xl font-semibold text-stone-900">
              No books on this shelf
            </h2>
            <p className="text-sm text-stone-600">
              Add books from any book&apos;s <span className="font-medium">⋯</span> menu, or
              switch back to the whole shelf.
            </p>
            <button
              type="button"
              onClick={() => setActiveShelf(null)}
              className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
            >
              Show all books
            </button>
          </section>
        ) : (
          <>
            <section className="space-y-2.5">
              {listDocs.length === 0 && visibleCompanions.length === 0 && !showHero ? (
                <div className="rounded-2xl border border-stone-200 bg-white p-6 text-center space-y-3">
                  <p className="text-sm text-stone-700">
                    {search.trim() ? (
                      <>No books match “{search.trim()}”</>
                    ) : (
                      'No books match this filter'
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearch('');
                      setPrefs((p) => ({ ...p, filter: DEFAULT_LIBRARY_PREFS.filter }));
                    }}
                    className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                  >
                    Clear search &amp; filters
                  </button>
                </div>
              ) : view === 'list' ? (
                <div className="space-y-2.5">
                  {listDocs.map((doc) =>
                    isCloudBook(doc) ? (
                      cloudCard(doc, 'list')
                    ) : (
                    <BookListRow
                      key={doc.cts_hash}
                      doc={doc}
                      circle={circles.get(doc.cts_hash)}
                      selecting={selecting}
                      selected={selected.has(doc.cts_hash)}
                      onToggleSelected={toggleSelected}
                      onOpen={onOpenBook}
                      onShare={onShareBook}
                      noteCount={noteCounts[doc.cts_hash] ?? 0}
                      onNotes={(d) => onOpenNotes?.(d.cts_hash)}
                      onRemove={(d) => void removeBooks([d])}
                      onEditDetails={setMetaDoc}
                      onAddToShelf={setShelfPickerDoc}
                      bookmarks={bookmarksByDoc[doc.cts_hash]}
                      onOpenBookmark={openBookmark}
                    />
                    )
                  )}
                  {visibleCompanions.map((record) => (
                    <CompanionBookCard
                      key={`companion-${record.id}`}
                      record={record}
                      view="list"
                      onOpen={openCompanionRecord}
                    />
                  ))}
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {listDocs.map((doc) =>
                    isCloudBook(doc) ? (
                      cloudCard(doc, 'grid')
                    ) : (
                    <BookCard
                      key={doc.cts_hash}
                      doc={doc}
                      circle={circles.get(doc.cts_hash)}
                      selecting={selecting}
                      selected={selected.has(doc.cts_hash)}
                      onToggleSelected={toggleSelected}
                      onOpen={onOpenBook}
                      onShare={onShareBook}
                      noteCount={noteCounts[doc.cts_hash] ?? 0}
                      onNotes={(d) => onOpenNotes?.(d.cts_hash)}
                      onRemove={(d) => void removeBooks([d])}
                      onEditDetails={setMetaDoc}
                      onAddToShelf={setShelfPickerDoc}
                      bookmarks={bookmarksByDoc[doc.cts_hash]}
                      onOpenBookmark={openBookmark}
                    />
                    )
                  )}
                  {visibleCompanions.map((record) => (
                    <CompanionBookCard
                      key={`companion-${record.id}`}
                      record={record}
                      onOpen={openCompanionRecord}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {!loading && libraryCount === 1 && heroDoc && canImport && (
          <p className="hidden text-center text-sm text-stone-600 sm:block">
            Have another book? Drop the file anywhere on this page.
          </p>
        )}

        {!loading && (FEATURES.smartSearch || FEATURES.resurfacing) && (
          <section
            aria-label="Recall and resurface"
            className="flex flex-col gap-3 rounded-2xl border border-stone-200 bg-white/85 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <p className="text-sm font-medium text-stone-800">Search your reading</p>
              <p className="mt-0.5 text-xs leading-relaxed text-stone-600">
                Find any highlight, note, quote or capture — searching happens on this device.
                Revisit a saved passage whenever you like with From your margins.
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-1.5">
              {FEATURES.smartSearch && (
                <button
                  type="button"
                  onClick={() => setRecallOpen(true)}
                  className="min-h-[40px] rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] cursor-pointer"
                >
                  Recall search
                </button>
              )}
              {FEATURES.resurfacing && (
                <button
                  type="button"
                  onClick={() => setMarginsOpen(true)}
                  className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.97] cursor-pointer"
                >
                  From your margins
                </button>
              )}
            </div>
          </section>
        )}

        {!loading && (canInstall || isIosHint) && (
          <section
            aria-label="Install Marge"
            className="flex items-center gap-3 border-t border-stone-200 pt-5"
          >
            <p className="min-w-0 flex-1 text-sm leading-relaxed text-stone-600">
              <span className="font-medium text-stone-900">Install Marge</span>{' '}
              {isIosHint
                ? !FEATURES.librarySync
                  ? 'to read offline: tap Share, then “Add to Home Screen”.'
                  : booksTravel
                    ? 'to read offline: tap Share, then “Add to Home Screen”. Sign in there and your books will follow.'
                    : 'to read offline. To take your books with you, sign in and turn on library sync first. Then tap Share and “Add to Home Screen”.'
                : 'to read offline and share books straight to it.'}
            </p>
            {canInstall && (
              <button
                type="button"
                onClick={() => void install()}
                className="min-h-[44px] shrink-0 rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 active:scale-[0.97] cursor-pointer"
              >
                Install
              </button>
            )}
            <button
              type="button"
              onClick={dismissInstall}
              aria-label="Dismiss install prompt"
              className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 hover:text-stone-900 cursor-pointer"
            >
              ✕
            </button>
          </section>
        )}
      </main>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Library navigation"
        className="sm:hidden fixed inset-x-0 bottom-0 z-20 safe-bottom border-t border-stone-200/80 bg-[#FAF8F4]/95 backdrop-blur-md"
      >
        <div className="grid grid-cols-4 gap-1 px-2 py-1">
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

          <ImportMenu
            placement="above"
            disabled={importDisabled}
            buttonClassName="flex w-full min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-medium text-stone-700 active:scale-[0.97] active:bg-stone-200/60 disabled:opacity-50 cursor-pointer"
            label={
              <>
                <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
                  <path d="M10 4v12M4 10h12" strokeLinecap="round" />
                </svg>
                <span>{ingesting ? 'Importing...' : 'Import'}</span>
              </>
            }
            onBookFile={openPicker}
            onReadingHistory={() => setReadingImportOpen(true)}
            onInviteLink={openInviteLink}
          />

          {onOpenNotes && (
            <button
              type="button"
              onClick={() => onOpenNotes(null)}
              className="flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] font-medium text-stone-700 active:scale-[0.97] active:bg-stone-200/60 cursor-pointer"
            >
              <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
                <path d="M5 3.5h10v13H5zM7.5 7.5h5M7.5 10.5h5" strokeLinecap="round" />
              </svg>
              <span>All notes</span>
            </button>
          )}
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

      {selecting && (
        <SelectionBar
          count={selectedDocs.length}
          onRemove={removeSelected}
          onCancel={exitSelecting}
        />
      )}

      <div style={TOAST_THEME}>
        <UndoToast toast={toast} raised onUndo={() => void undo()} onDismiss={dismiss} />
      </div>

      {/* Library Info Bottom Sheet */}
      <BottomSheet
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
        title="Library & Storage"
        subtitle="Local-first reader"
      >
        <div className="space-y-4 pb-2">
          <button
            type="button"
            onClick={() => {
              if (!onOpenAccount) return;
              setInfoOpen(false);
              onOpenAccount();
            }}
            className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white p-4 text-left transition-colors hover:bg-stone-50 cursor-pointer"
          >
            <span className="min-w-0">
              <span className="block text-sm font-medium text-stone-800">
                {me?.user ? 'Marge account' : 'Sign in to Marge'}
              </span>
              <span className="block truncate text-xs text-stone-500">
                {me?.user?.email ?? 'Email or Google, no password'}
              </span>
            </span>
            {me?.user && (
              <span
                className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                  me?.entitlements.tier === 'book_club_pro'
                    ? 'border-amber-200 bg-amber-50 text-amber-900'
                    : 'border-stone-200 bg-stone-50 text-stone-700'
                }`}
              >
                {accountPlanLabel(me)}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setInfoOpen(false);
              setBillingOpen(true);
            }}
            className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white p-4 text-left transition-colors hover:bg-stone-50 cursor-pointer"
          >
            <span className="min-w-0">
              <span className="block text-sm font-medium text-stone-800">Billing &amp; Receipts</span>
              <span className="block truncate text-xs text-stone-500">
                Plan, expiry date and payment history
              </span>
            </span>
            <span className="shrink-0 text-stone-400" aria-hidden="true">
              →
            </span>
          </button>

          {(canInstall || isIosHint) && (
            <div className="rounded-2xl border border-stone-200 bg-white p-4 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium text-stone-800">Install App</span>
                {canInstall ? (
                  <button
                    type="button"
                    onClick={() => void install()}
                    className="min-h-[36px] shrink-0 rounded-xl bg-stone-900 px-3.5 text-xs font-semibold text-white hover:bg-stone-800 active:scale-[0.97] cursor-pointer"
                  >
                    Install
                  </button>
                ) : (
                  <span className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900">
                    Add to Home Screen
                  </span>
                )}
              </div>
              <p className="text-xs leading-relaxed text-stone-600">
                {canInstall
                  ? 'Run Marge full screen, offline, and share books to it from any app.'
                  : !FEATURES.librarySync
                    ? 'Tap the Share button in Safari, then choose “Add to Home Screen” to install Marge.'
                    : booksTravel
                      ? 'Tap the Share button in Safari, then choose “Add to Home Screen”. Sign in there and your books will follow.'
                      : 'To take your books with you, sign in and turn on library sync first. Then tap the Share button in Safari and choose “Add to Home Screen”.'}
              </p>
            </div>
          )}

          {librarySync && (
            <LibrarySyncPanel
              sync={{
                ...librarySync,
                // The question is a sheet of its own.
                askToTurnOn: async () => {
                  await librarySync.askToTurnOn();
                  setInfoOpen(false);
                },
              }}
              onSignIn={
                onOpenAccount &&
                (() => {
                  setInfoOpen(false);
                  onOpenAccount('Sign in again to keep your library in sync');
                })
              }
            />
          )}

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
                ? librarySync?.state.account?.enabled
                  ? 'Everything is saved in this browser and works offline. Your books and page are also kept with your account.'
                  : 'Books, margin notes, and voice memos are saved privately in your browser’s local storage and work offline.'
                : 'Persistent offline storage is unavailable in this browser context. Data will reset when you close the tab.'}
            </p>
          </div>

          <div className="rounded-2xl border border-stone-200 bg-white p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-stone-800">Your reader name</span>
              {profile && !editingProfile && (
                <button
                  type="button"
                  onClick={() => setEditingProfile(true)}
                  className="min-h-[44px] min-w-[44px] px-2 text-xs font-medium text-amber-800 underline cursor-pointer"
                >
                  Edit
                </button>
              )}
            </div>
            {profile && !editingProfile ? (
              <p className="flex items-center gap-2 text-xs text-stone-600">
                <span
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ backgroundColor: profile.color }}
                />
                <span className="truncate">
                  Shown to your reading circle as <strong>{profile.display_name}</strong>
                </span>
              </p>
            ) : (
              <>
                <p className="text-xs leading-relaxed text-stone-600">
                  Shown to your reading circle next to your margin notes.
                </p>
                <ProfileEditor
                  userId={readerId}
                  saveLabel="Save name"
                  onSaved={(saved) => {
                    setProfileState(saved);
                    setEditingProfile(false);
                  }}
                  onCancel={profile ? () => setEditingProfile(false) : undefined}
                />
              </>
            )}
          </div>

          <div className="rounded-2xl border border-stone-200 bg-white p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-stone-800">Blocked users</span>
              <span className="rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-[11px] font-semibold text-stone-700">
                {blockedIds.length}
              </span>
            </div>
            {blockedIds.length === 0 ? (
              <p className="text-xs leading-relaxed text-stone-600">
                No one is blocked. You can block a reader from the ⋯ menu on their notes, Lounge
                messages, or a Discover club.
              </p>
            ) : (
              <ul className="space-y-2">
                {blockedIds.map((userId) => (
                  <li
                    key={userId}
                    className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs font-medium text-stone-800">
                        Blocked reader ···{userId.slice(-6)}
                      </span>
                      <span className="block truncate text-[11px] text-stone-500">
                        Their notes and Lounge messages are hidden.
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleUnblock(userId)}
                      disabled={unblockingId === userId}
                      className="min-h-[36px] shrink-0 rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
                    >
                      {unblockingId === userId ? 'Unblocking…' : 'Unblock'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {safetyError && (
              <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {safetyError}
              </p>
            )}
          </div>

          {FEATURES.captureAnywhere && (
            <button
              type="button"
              disabled={!canImport}
              onClick={() => {
                setInfoOpen(false);
                setSharedCapture(null);
                setCaptureOpen(true);
              }}
              className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
            >
              Capture a quote
            </button>
          )}

          {DISCOVER_ENABLED && (
            <button
              type="button"
              onClick={() => {
                setInfoOpen(false);
                setDiscoverOpen(true);
              }}
              className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
            >
              Explore open clubs
            </button>
          )}

          {FEATURES.editionsMarketplace && (
            <button
              type="button"
              onClick={() => {
                setInfoOpen(false);
                setEditionsOpen(true);
              }}
              className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
            >
              Commentary Tracks (Living Editions)
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setInfoOpen(false);
              setCommonplaceOpen(true);
            }}
            className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
          >
            Commonplace Graph
          </button>

          <button
            type="button"
            onClick={() => {
              setInfoOpen(false);
              setVaultOpen(true);
            }}
            className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
          >
            Sync My Devices (QR Vault)
          </button>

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

      {ftsSearchOpen && (
        <Suspense fallback={null}>
          <SearchSheet
            open
            initialQuery={notesSearchQuery}
            onClose={() => setFtsSearchOpen(false)}
            onJumpToBlock={(ctsHash, blockIndex) => {
              const target = documents.find((d) => d.cts_hash === ctsHash);
              if (!target) return;
              if (onOpenBookAtBlock) onOpenBookAtBlock(target, blockIndex);
              else onOpenBook(target);
            }}
          />
        </Suspense>
      )}

      {recallOpen && FEATURES.smartSearch && (
        <Suspense fallback={null}>
          <RecallSearchSheet
            open
            onClose={() => setRecallOpen(false)}
            documents={documents}
            userId={readerId}
            viewerIds={recallViewerIds}
            onOpenItem={(entry) => {
              const loc = entry.locator;
              if (loc.docHash) {
                const target = documents.find((d) => d.cts_hash === loc.docHash);
                if (target) {
                  if (loc.blockIndex !== undefined && loc.blockIndex >= 0 && onOpenBookAtBlock) {
                    onOpenBookAtBlock(target, loc.blockIndex);
                  } else {
                    onOpenBook(target);
                  }
                  return;
                }
              }
              if (loc.recordId && !isUnsortedRecordId(loc.recordId)) {
                const record = readingRecords.find((r) => r.id === loc.recordId);
                if (record && !isUnsortedRecord(record)) {
                  openCompanionRecord(record);
                  return;
                }
              }
              onOpenNotes?.(null);
            }}
          />
        </Suspense>
      )}

      {marginsOpen && FEATURES.resurfacing && (
        <Suspense fallback={null}>
          <FromYourMarginsSheet
            open
            onClose={() => setMarginsOpen(false)}
            documents={documents}
            userId={readerId}
            viewerIds={recallViewerIds}
            onOpenItem={(entry) => {
              const loc = entry.locator;
              if (loc.docHash) {
                const target = documents.find((d) => d.cts_hash === loc.docHash);
                if (target) {
                  if (loc.blockIndex !== undefined && loc.blockIndex >= 0 && onOpenBookAtBlock) {
                    onOpenBookAtBlock(target, loc.blockIndex);
                  } else {
                    onOpenBook(target);
                  }
                  return;
                }
              }
              if (loc.recordId && !isUnsortedRecordId(loc.recordId)) {
                const record = readingRecords.find((r) => r.id === loc.recordId);
                if (record && !isUnsortedRecord(record)) {
                  openCompanionRecord(record);
                  return;
                }
              }
              onOpenNotes?.(null);
            }}
          />
        </Suspense>
      )}

      {inviteLinkOpen && onJoinInvite && (
        <InviteLinkSheet
          onClose={() => setInviteLinkOpen(false)}
          onInvite={(invite) => {
            setInviteLinkOpen(false);
            onJoinInvite(invite);
          }}
        />
      )}

      {vaultOpen && (
        <Suspense fallback={null}>
          <VaultSyncSheet
            open
            onClose={() => setVaultOpen(false)}
            onSynced={() => void onDocumentsChanged()}
            me={me}
            onRequireAuth={onOpenAccount}
          />
        </Suspense>
      )}

      {discoverOpen && DISCOVER_ENABLED && (
        <Suspense fallback={null}>
          <DiscoverSheet
            open
            onClose={() => setDiscoverOpen(false)}
            documents={documents}
            me={me}
            onNeedSignIn={onOpenAccount}
            onJoinClub={onJoinClub}
            onAttached={(target) => {
              setDiscoverOpen(false);
              onOpenBook(target);
            }}
            onPurchased={onRefreshMe}
            initialEditionId={initialEditionId}
          />
        </Suspense>
      )}

      {editionsOpen && FEATURES.editionsMarketplace && (
        <Suspense fallback={null}>
          <EditionsSheet
            open
            onClose={() => setEditionsOpen(false)}
            documents={documents}
            onAttached={(target) => onOpenBook(target)}
            me={me}
            onNeedSignIn={onOpenAccount}
            onPurchased={onRefreshMe}
          />
        </Suspense>
      )}

      {notificationsOpen && (
        <Suspense fallback={null}>
          <NotificationsSheet
            open
            onClose={() => setNotificationsOpen(false)}
            me={me ?? null}
            onNeedSignIn={() => {
              setNotificationsOpen(false);
              onOpenAccount?.();
            }}
            onOpenNotification={openNotification}
            onUnreadChange={setUnreadNotifications}
          />
        </Suspense>
      )}

      <BillingSheet
        open={billingOpen}
        onClose={() => setBillingOpen(false)}
        me={me ?? null}
        onNeedSignIn={onOpenAccount}
        onUpgraded={onRefreshMe}
      />

      {commonplaceOpen && (
        <Suspense fallback={null}>
          <CommonplaceSheet
            open
            onClose={() => setCommonplaceOpen(false)}
            documents={documents}
            onJumpToBlock={(ctsHash, blockIndex) => {
              const target = documents.find((d) => d.cts_hash === ctsHash);
              if (!target) return;
              if (onOpenBookAtBlock) onOpenBookAtBlock(target, blockIndex);
              else onOpenBook(target);
            }}
          />
        </Suspense>
      )}

      {shelfPickerDoc && (
        <Suspense fallback={null}>
          <BookShelfPicker
            open
            doc={shelfPickerDoc}
            shelves={shelves}
            assigned={bookShelfMap[shelfPickerDoc.cts_hash] ?? []}
            onClose={() => setShelfPickerDoc(null)}
            onSave={(ids) => handleSaveBookShelves(shelfPickerDoc.cts_hash, ids)}
            onCreateShelf={async (name) => {
              const shelf = await createShelf(name);
              if (!shelf) throw new Error('Could not create this shelf.');
              return shelf;
            }}
          />
        </Suspense>
      )}

      {metaDoc && (
        <Suspense fallback={null}>
          <BookMetaSheet
            open
            doc={metaDoc}
            onClose={() => setMetaDoc(null)}
            onChanged={async () => {
              await onDocumentsChanged();
            }}
          />
        </Suspense>
      )}

      <BottomSheet
        open={shelfManagerOpen}
        onClose={() => setShelfManagerOpen(false)}
        title="Shelves"
        subtitle="Group books your way"
      >
        <div className="space-y-4 pb-2">
          {shelves.length === 0 ? (
            <p className="rounded-xl border border-dashed border-stone-300 px-3.5 py-3 text-sm text-stone-600">
              No shelves yet. Name one below, then add books from their <span className="font-medium">⋯</span> menu.
            </p>
          ) : (
            <ul className="divide-y divide-stone-100 rounded-2xl border border-stone-200 bg-white">
              {shelves.map((shelf) => (
                <li key={shelf.id} className="flex min-h-[48px] items-center gap-3 px-3">
                  <span className="min-w-0 flex-1 truncate text-sm text-stone-800">{shelf.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-stone-500">
                    {shelfCount(shelf.id)} {shelfCount(shelf.id) === 1 ? 'book' : 'books'}
                  </span>
                  <button
                    type="button"
                    disabled={shelfBusy}
                    onClick={() => void handleDeleteShelf(shelf.id)}
                    className="min-h-[36px] shrink-0 rounded-lg px-2 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="space-y-2 rounded-2xl border border-stone-200 bg-white p-3">
            <span className="block text-xs font-semibold uppercase tracking-wide text-stone-500">
              New shelf
            </span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={newShelfName}
                onChange={(e) => setNewShelfName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCreateShelfFromManager();
                  }
                }}
                maxLength={80}
                placeholder="e.g. Favourites"
                className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
              />
              <button
                type="button"
                disabled={shelfBusy || !newShelfName.trim()}
                onClick={() => void handleCreateShelfFromManager()}
                className="min-h-[40px] shrink-0 rounded-xl bg-stone-900 px-3.5 text-sm font-semibold text-white hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
              >
                {shelfBusy ? 'Creating…' : 'Create'}
              </button>
            </div>
            {shelfError && (
              <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                {shelfError}
              </p>
            )}
          </div>
        </div>
      </BottomSheet>

      {captureOpen && FEATURES.captureAnywhere && (
        <CaptureSheet
          open
          onClose={() => {
            setCaptureOpen(false);
            setSharedCapture(null);
          }}
          documents={documents}
          records={readingRecords}
          initialMode={sharedCapture ? 'share' : undefined}
          initialQuote={sharedCapture?.quote}
          sourceUrl={sharedCapture?.url ?? null}
          sourceTitle={sharedCapture?.title ?? null}
          onSaved={async () => {
            await loadReadingRecords();
          }}
        />
      )}

      {readingImportOpen && (
        <ImportReadingSheet
          open
          onClose={() => setReadingImportOpen(false)}
          documents={documents}
          onImported={async () => {
            await loadReadingRecords();
            await onDocumentsChanged();
          }}
        />
      )}

      {companionRecord && (
        <CompanionNotebookSheet
          open
          record={companionRecord}
          records={readingRecords}
          documents={documents}
          onClose={() => setCompanionRecord(null)}
          onLinked={() => {
            void (async () => {
              const rows = await loadReadingRecords();
              const updated = rows.find((r) => r.id === companionRecord.id);
              if (updated && !isUnsortedRecord(updated)) setCompanionRecord(updated);
            })();
          }}
          onAddEpub={() => {
            setCompanionRecord(null);
            openPicker();
          }}
        />
      )}
    </div>
  );
}
