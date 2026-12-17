/**
 * "Bring Your Reading" import wizard.
 *
 * Local-file flow in a BottomSheet: choose a Kindle/Readwise export,
 * parse it on this device, review each book against the local shelf
 * (quote-verified candidates, explicit choice required), then commit
 * one atomic, undoable batch. Source progress is shown as source data
 * only — it never moves the reader's Marge position.
 *
 * Readwise account refresh (fourth source) is the only network-using
 * option and needs explicit consent: the reader pastes a Readwise
 * access token that is kept only in this tab (sessionStorage; see
 * readwiseUiStore) and is used to fetch books/highlights directly from
 * Readwise (or a configured same-origin relay). Nothing is committed
 * until the same review/commit flow as files completes, and the
 * refresh cursor is persisted ONLY after that commit succeeds — see
 * handleReadwiseRefresh/handleCommit. Undoing a Readwise import
 * restores the pre-refresh cursor (handoff in readwiseUiStore).
 */

import { useEffect, useRef, useState } from 'react';
import {
  alignBookHighlights,
  rankBookCandidates,
  type BookCandidate,
  type ParsedImport,
  type SourceKind,
} from '../core/readingImport';
import type { CanonicalDocument } from '../core/types';
import type {
  ReadingImportCommitResult,
  StoredDocumentWithProgress,
  StoredImportedHighlight,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import {
  createReadwiseClient,
  normalizeReadwiseCursor,
  ReadwiseAuthError,
  type ReadwiseCursorState,
} from '../workers/readwiseClient';
import { getClientUserId } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import {
  initialChoiceForBook,
  newImportBatchId,
  parseReadingImportFile,
  prepareReadingImport,
  rehomeUntitledReadwisePlaceholders,
  resolveExistingRecordForBook,
  sourceLabelForKind,
  summarizeParsedBook,
  summarizeParsedImport,
  formatSourceProgressLabel,
  type BookChoiceState,
} from './readingImportFlow';
import {
  clearStoredReadwiseToken,
  disconnectReadwiseUiState,
  getReadwiseRelayBaseUrl,
  getStoredReadwiseCursor,
  getStoredReadwiseToken,
  restoreReadwiseCursorForBatch,
  resolveReadwiseBaseUrl,
  saveStoredReadwiseCursor,
  saveStoredReadwiseCursorHandoff,
  saveStoredReadwiseToken,
} from './readwiseUiStore';

interface ImportReadingSheetProps {
  open: boolean;
  onClose: () => void;
  documents: readonly StoredDocumentWithProgress[];
  /** Refresh shelf documents + companion records after commit/undo. */
  onImported?: () => void | Promise<void>;
}

type Stage = 'source' | 'review' | 'done';

/** File sources keep their SourceKind; the account refresh is its own option. */
type SourceSelection = SourceKind | 'readwise-account';
const READWISE_ACCOUNT_SELECTION: SourceSelection = 'readwise-account';

/**
 * A fetched Readwise refresh awaiting review. The proposed cursor is
 * held here (memory only) and persisted to storage only after the
 * review commit succeeds; cancelling review or a failed commit keeps
 * the previous cursor, so no highlights are skipped.
 */
interface PendingReadwiseRefresh {
  previousCursor: ReadwiseCursorState | null;
  nextCursor: ReadwiseCursorState;
  full: boolean;
}

/** A committed Readwise refresh, kept for the done screen / undo rollback. */
interface CommittedReadwiseRefresh extends PendingReadwiseRefresh {
  batchId: string;
  cursorPersistedDurably: boolean;
}

const SOURCE_OPTIONS: Array<{
  kind: SourceKind;
  name: string;
  instructions: string;
  accept: string;
}> = [
  {
    kind: 'kindle-notebook-html',
    name: 'Kindle Notebook export',
    instructions:
      'On kindle.com or in the Kindle app, open a book\u2019s notebook and export/print it as an HTML file, then choose that .html file here.',
    accept: '.html,.htm,text/html',
  },
  {
    kind: 'kindle-clippings',
    name: 'My Clippings.txt',
    instructions:
      'Connect your Kindle over USB and pick documents/My Clippings.txt from the Kindle drive.',
    accept: '.txt,text/plain',
  },
  {
    kind: 'readwise-csv',
    name: 'Readwise CSV export',
    instructions:
      'In Readwise, export your highlights as CSV (Settings \u2192 Export), then choose that .csv file here.',
    accept: '.csv,text/csv',
  },
];

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  const buffer = await file.arrayBuffer();
  return new TextDecoder('utf-8').decode(buffer);
}

/** Error text for the Readwise card, with any token substring redacted. */
function safeReadwiseErrorMessage(err: unknown, token: string): string {
  const raw = err instanceof Error ? err.message : 'Could not refresh from Readwise.';
  const clean = token ? raw.split(token).join('[redacted]') : raw;
  return clean.trim() === '' ? 'Could not refresh from Readwise.' : clean;
}

function isReadwiseAuthFailure(err: unknown): boolean {
  if (err instanceof ReadwiseAuthError) return true;
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; status?: unknown; name?: unknown };
  return (
    record.code === 'auth-failed' ||
    record.name === 'ReadwiseAuthError' ||
    record.status === 401 ||
    record.status === 403
  );
}

function canonicalLoadFailureMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : '';
  const trimmed = raw.trim();
  return trimmed === '' ? 'The book file could not be read.' : trimmed;
}

function tierLabel(tier: BookCandidate['tier']): string {
  switch (tier) {
    case 'high':
      return 'Strong match';
    case 'medium':
      return 'Possible match';
    case 'low':
      return 'Weak match';
    default:
      return 'No match';
  }
}

export function ImportReadingSheet({ open, onClose, documents, onImported }: ImportReadingSheetProps) {
  const [stage, setStage] = useState<Stage>('source');
  const [selectedKind, setSelectedKind] = useState<SourceSelection>('kindle-notebook-html');
  const [parsed, setParsed] = useState<ParsedImport | null>(null);
  const [batchId, setBatchId] = useState('');
  const [sourceFileName, setSourceFileName] = useState<string | undefined>(undefined);
  const [choices, setChoices] = useState<Map<number, BookChoiceState>>(new Map());
  const [candidatesByBook, setCandidatesByBook] = useState<Map<number, BookCandidate[]>>(new Map());
  const [canonByHash, setCanonByHash] = useState<Map<string, CanonicalDocument>>(new Map());
  // Failed canonical-document reads, keyed by cts_hash. A failed read is
  // never treated as a missing document: existing placements must not be
  // silently downgraded to quote-only copies.
  const [canonFailuresByHash, setCanonFailuresByHash] = useState<Map<string, string>>(new Map());
  const [retryingCanon, setRetryingCanon] = useState(false);
  const [existingRecords, setExistingRecords] = useState<StoredReadingRecord[]>([]);
  const [existingHighlights, setExistingHighlights] = useState<
    Map<string, StoredImportedHighlight[]>
  >(new Map());
  const [loadingShelf, setLoadingShelf] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [result, setResult] = useState<ReadingImportCommitResult | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoNotice, setUndoNotice] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Readwise account state. The token is never rendered back; the
  // connected flag is the only UI reflection of it.
  const [readwiseTokenInput, setReadwiseTokenInput] = useState('');
  const [readwiseRememberInTab, setReadwiseRememberInTab] = useState(true);
  const [readwiseConnected, setReadwiseConnected] = useState(false);
  const [readwiseEphemeralToken, setReadwiseEphemeralToken] = useState('');
  const [readwiseStoredCursor, setReadwiseStoredCursor] =
    useState<ReadwiseCursorState | null>(null);
  const [readwiseRefreshing, setReadwiseRefreshing] = useState(false);
  const [readwiseProgress, setReadwiseProgress] = useState<string | null>(null);
  const [readwiseError, setReadwiseError] = useState<string | null>(null);
  const [readwiseNotice, setReadwiseNotice] = useState<string | null>(null);
  const [pendingReadwise, setPendingReadwise] = useState<PendingReadwiseRefresh | null>(null);
  const [committedReadwise, setCommittedReadwise] =
    useState<CommittedReadwiseRefresh | null>(null);
  // Untitled-placeholder handling for the refresh currently under review.
  const [rehomedPlaceholderByIndex, setRehomedPlaceholderByIndex] = useState<
    ReadonlyMap<number, StoredReadingRecord>
  >(new Map());
  const [unmatchedUntitledIndexes, setUnmatchedUntitledIndexes] = useState<ReadonlySet<number>>(
    new Set()
  );

  // Fresh wizard state each time the sheet opens; records load in the
  // background and are re-read authoritatively before choices are made.
  useEffect(() => {
    if (!open) return;
    setStage('source');
    setParsed(null);
    setBatchId('');
    setSourceFileName(undefined);
    setChoices(new Map());
    setCandidatesByBook(new Map());
    setCanonByHash(new Map());
    setCanonFailuresByHash(new Map());
    setRetryingCanon(false);
    setParseError(null);
    setCommitError(null);
    setResult(null);
    setUndoNotice(null);
    setUndoError(null);
    setReadwiseTokenInput('');
    setReadwiseRememberInTab(true);
    setReadwiseEphemeralToken('');
    setReadwiseRefreshing(false);
    setReadwiseProgress(null);
    setReadwiseError(null);
    setReadwiseNotice(null);
    setPendingReadwise(null);
    setCommittedReadwise(null);
    setRehomedPlaceholderByIndex(new Map());
    setUnmatchedUntitledIndexes(new Set());
    // Refresh shortcut: a token remembered in this tab opens the sheet
    // straight on the connected Readwise account card.
    const tabToken = getStoredReadwiseToken();
    setReadwiseConnected(tabToken !== '');
    setReadwiseStoredCursor(getStoredReadwiseCursor());
    setSelectedKind(tabToken !== '' ? READWISE_ACCOUNT_SELECTION : 'kindle-notebook-html');
    let cancelled = false;
    void (async () => {
      const loaded = await loadExisting();
      if (!cancelled) {
        setExistingRecords(loaded.records);
        setExistingHighlights(loaded.highlights);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function loadExisting(): Promise<{
    records: StoredReadingRecord[];
    highlights: Map<string, StoredImportedHighlight[]>;
  }> {
    const empty = { records: [] as StoredReadingRecord[], highlights: new Map<string, StoredImportedHighlight[]>() };
    if (typeof storageClient.listReadingRecords !== 'function') return empty;
    try {
      const records = await storageClient.listReadingRecords({});
      const highlights = new Map<string, StoredImportedHighlight[]>();
      if (typeof storageClient.listImportedHighlights === 'function') {
        const settled = await Promise.allSettled(
          records.map((r) => storageClient.listImportedHighlights(r.id))
        );
        records.forEach((r, i) => {
          const outcome = settled[i];
          if (outcome.status === 'fulfilled') highlights.set(r.id, outcome.value);
        });
      }
      return { records, highlights };
    } catch {
      return empty;
    }
  }

  const selectedOption = SOURCE_OPTIONS.find((o) => o.kind === selectedKind) ?? SOURCE_OPTIONS[0];


  /** Shared review entry for files and Readwise refreshes. */
  async function enterReview(
    nextParsed: ParsedImport,
    loaded: {
      records: StoredReadingRecord[];
      highlights: Map<string, StoredImportedHighlight[]>;
    },
    options?: { undecidedIndexes?: ReadonlySet<number> }
  ): Promise<void> {
    setParsed(nextParsed);
    setBatchId(newImportBatchId());
    setStage('review');
    setLoadingShelf(true);
    setCanonByHash(new Map());
    setCanonFailuresByHash(new Map());
    try {
      const settled = await Promise.allSettled(
        documents.map((d) => mediaClient.readCanonicalDocument(d.opfs_cts_path))
      );
      const canon = new Map<string, CanonicalDocument>();
      const failures = new Map<string, string>();
      documents.forEach((d, i) => {
        const outcome = settled[i];
        if (outcome.status === 'fulfilled') {
          canon.set(d.cts_hash, outcome.value);
        } else {
          failures.set(d.cts_hash, canonicalLoadFailureMessage(outcome.reason));
        }
      });
      setCanonByHash(canon);
      setCanonFailuresByHash(failures);
      const canonList = [...canon.values()];

      const nextCandidates = new Map<number, BookCandidate[]>();
      const nextChoices = new Map<number, BookChoiceState>();
      nextParsed.books.forEach((book, index) => {
        const candidates = rankBookCandidates(book, canonList);
        nextCandidates.set(index, candidates);
        let choice: BookChoiceState = options?.undecidedIndexes?.has(index)
          ? null
          : initialChoiceForBook({ book, candidates, existingRecords: loaded.records });
        // Never fall back to companion when the existing record is linked
        // to a document whose canonical read just failed: that would let a
        // commit rewrite every placed highlight as document_unavailable /
        // quote-only while leaving the old annotations orphaned.
        if (choice?.kind !== 'document') {
          const existing = resolveExistingRecordForBook({
            book,
            existingRecords: loaded.records,
          });
          const linkedHash = existing?.linked_doc_hash ?? null;
          if (linkedHash && failures.has(linkedHash)) {
            choice = { kind: 'document', docHash: linkedHash };
          }
        }
        nextChoices.set(index, choice);
      });
      setCandidatesByBook(nextCandidates);
      setChoices(nextChoices);
    } finally {
      setLoadingShelf(false);
    }
  }

  /** Retry canonical-document reads that failed, then refresh candidates. */
  async function retryCanonicalLoads() {
    if (retryingCanon) return;
    const failedHashes = new Set(canonFailuresByHash.keys());
    if (failedHashes.size === 0) return;
    setRetryingCanon(true);
    setCommitError(null);
    try {
      const targets = documents.filter((d) => failedHashes.has(d.cts_hash));
      const settled = await Promise.allSettled(
        targets.map((d) => mediaClient.readCanonicalDocument(d.opfs_cts_path))
      );
      const nextCanon = new Map(canonByHash);
      const nextFailures = new Map(canonFailuresByHash);
      targets.forEach((d, i) => {
        const outcome = settled[i];
        if (outcome.status === 'fulfilled') {
          nextCanon.set(d.cts_hash, outcome.value);
          nextFailures.delete(d.cts_hash);
        } else {
          nextFailures.set(d.cts_hash, canonicalLoadFailureMessage(outcome.reason));
        }
      });
      setCanonByHash(nextCanon);
      setCanonFailuresByHash(nextFailures);
      if (parsed) {
        const canonList = [...nextCanon.values()];
        const nextCandidates = new Map<number, BookCandidate[]>();
        parsed.books.forEach((book, index) => {
          nextCandidates.set(index, rankBookCandidates(book, canonList));
        });
        setCandidatesByBook(nextCandidates);
      }
    } finally {
      setRetryingCanon(false);
    }
  }

  function handleReadwiseConnect() {
    const token = readwiseTokenInput.trim();
    if (!token) {
      setReadwiseError('Paste your Readwise access token first.');
      return;
    }
    setReadwiseError(null);
    setReadwiseNotice(null);
    if (readwiseRememberInTab) {
      saveStoredReadwiseToken(token);
      setReadwiseEphemeralToken('');
    } else {
      // Not remembered: held only in this component's memory for the
      // checks made while the sheet stays open, never in storage.
      setReadwiseEphemeralToken(token);
    }
    setReadwiseTokenInput('');
    setReadwiseConnected(true);
    setReadwiseStoredCursor(getStoredReadwiseCursor());
  }

  function handleReadwiseDisconnect() {
    disconnectReadwiseUiState();
    setReadwiseEphemeralToken('');
    setReadwiseTokenInput('');
    setReadwiseConnected(false);
    setReadwiseStoredCursor(null);
    setPendingReadwise(null);
    setCommittedReadwise(null);
    setReadwiseError(null);
    setReadwiseNotice('Disconnected — the token and refresh cursor were removed.');
  }

  async function handleReadwiseRefresh(full: boolean) {
    if (readwiseRefreshing) return;
    const token = (readwiseEphemeralToken || getStoredReadwiseToken()).trim();
    if (!token) {
      setReadwiseConnected(false);
      setReadwiseError('Connect Readwise with your access token first.');
      return;
    }
    setReadwiseRefreshing(true);
    setReadwiseError(null);
    setReadwiseNotice(null);
    setReadwiseProgress('Fetching books…');
    // Snapshot BEFORE fetching: this is the cursor an Undo rolls back to.
    const previousCursor = getStoredReadwiseCursor();
    try {
      const client = createReadwiseClient({
        token,
        baseUrl: resolveReadwiseBaseUrl(),
      });
      // No commit callback is passed: refresh() only PROPOSES a cursor.
      // It is held in pendingReadwise state and persisted solely after
      // the review commit succeeds in handleCommit.
      const refreshed = await client.refresh({
        cursor: full ? null : previousCursor,
        full,
        onPage: (info) => {
          setReadwiseProgress(
            info.endpoint === 'highlights' ? 'Fetching highlights…' : 'Fetching books…'
          );
        },
      });
      client.disconnect();

      const loaded = await loadExisting();
      setExistingRecords(loaded.records);
      setExistingHighlights(loaded.highlights);

      const summary = summarizeParsedImport(refreshed.parsed);
      if (summary.books === 0 || summary.total === 0) {
        // Nothing to review, so nothing to commit — and per the cursor
        // contract the proposed cursor is NOT persisted here.
        setReadwiseNotice(
          full
            ? 'No highlights found in your Readwise account yet.'
            : 'You are up to date — no new highlights since your last check.'
        );
        setReadwiseStoredCursor(previousCursor);
        return;
      }

      // Re-home Untitled placeholders onto existing records by Readwise
      // book id / ASIN / ISBN before any new record could be created.
      const rehomes = rehomeUntitledReadwisePlaceholders(refreshed.parsed, loaded.records);
      const rehomedByIndex = new Map<number, StoredReadingRecord>();
      const unmatched = new Set<number>();
      rehomes.detailsByIndex.forEach((detail, index) => {
        if (detail.status === 'rehomed' && detail.record) {
          rehomedByIndex.set(index, detail.record);
        } else {
          unmatched.add(index);
        }
      });
      setRehomedPlaceholderByIndex(rehomedByIndex);
      setUnmatchedUntitledIndexes(unmatched);
      setPendingReadwise({
        previousCursor,
        nextCursor: normalizeReadwiseCursor(
          refreshed.proposedNextCursor ?? refreshed.nextCursor
        ),
        full,
      });
      setCommittedReadwise(null);
      setSourceFileName(undefined);
      await enterReview(rehomes.parsed, loaded, { undecidedIndexes: unmatched });
    } catch (err) {
      if (isReadwiseAuthFailure(err)) {
        // A rejected token will not fix itself: forget it (stored and
        // ephemeral) and ask for a fresh one instead of retrying it.
        clearStoredReadwiseToken();
        setReadwiseEphemeralToken('');
        setReadwiseConnected(false);
        setReadwiseError(
          'Readwise rejected that access token, so it was removed from this tab. Paste a fresh token to reconnect.'
        );
      } else {
        setReadwiseError(
          safeReadwiseErrorMessage(err, token) +
            ' Your token is kept — check your connection and try again.'
        );
      }
    } finally {
      setReadwiseRefreshing(false);
      setReadwiseProgress(null);
    }
  }

  async function handleFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0 || parsing) return;
    setParsing(true);
    setParseError(null);
    setCommitError(null);
    try {
      const loaded = await loadExisting();
      setExistingRecords(loaded.records);
      setExistingHighlights(loaded.highlights);

      const imports: ParsedImport[] = [];
      for (const file of list) {
        imports.push(parseReadingImportFile(file.name, await readFileText(file)));
      }
      let mergedParsed: ParsedImport;
      if (imports.length === 1) {
        mergedParsed = imports[0];
      } else {
        mergedParsed = {
          sourceKind: imports.find((i) => i.sourceKind !== 'unknown')?.sourceKind ?? 'unknown',
          exportedAt: imports.find((i) => i.exportedAt)?.exportedAt,
          books: imports.flatMap((i) => i.books),
          capabilities: imports[0].capabilities,
        };
      }
      const summary = summarizeParsedImport(mergedParsed);
      if (summary.books === 0 || summary.total === 0) {
        setParseError(
          'No highlights found in that file. Try a Kindle Notebook HTML export, My Clippings.txt, or a Readwise CSV export.'
        );
        return;
      }

      setSourceFileName(list.map((f) => f.name).join(', '));
      setPendingReadwise(null);
      setRehomedPlaceholderByIndex(new Map());
      setUnmatchedUntitledIndexes(new Set());
      await enterReview(mergedParsed, loaded);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Could not read that file.');
    } finally {
      setParsing(false);
      setLoadingShelf(false);
    }
  }

  function setChoice(index: number, choice: BookChoiceState) {
    setChoices((prev) => {
      const next = new Map(prev);
      next.set(index, choice);
      return next;
    });
  }

  const everyBookDecided =
    parsed !== null &&
    parsed.books.length > 0 &&
    parsed.books.every((_, i) => choices.get(i) != null);
  const anyBookImported =
    parsed !== null && parsed.books.some((_, i) => choices.get(i)?.kind !== 'skip');
  // Any non-skipped book that would commit against a linked document whose
  // canonical read failed is blocked: committing would rewrite existing
  // placed highlights as quote-only and orphan their old annotations.
  const failedCanonicalReadsBlockCommit =
    parsed !== null &&
    parsed.books.some((book, index) => {
      const choice = choices.get(index) ?? null;
      if (!choice || choice.kind === 'skip') return false;
      const chosenDocHash = choice.kind === 'document' ? choice.docHash : null;
      const existing = resolveExistingRecordForBook({
        book,
        existingRecords,
        linkedDocHash: chosenDocHash,
      });
      const linkedHash = chosenDocHash ?? existing?.linked_doc_hash ?? null;
      return Boolean(
        linkedHash && canonFailuresByHash.has(linkedHash) && !canonByHash.has(linkedHash)
      );
    });
  const canCommit =
    everyBookDecided &&
    anyBookImported &&
    !failedCanonicalReadsBlockCommit &&
    !loadingShelf &&
    !committing &&
    !parsing &&
    !retryingCanon;

  async function handleCommit() {
    if (!parsed) return;
    if (failedCanonicalReadsBlockCommit) {
      setCommitError(
        "Couldn't open a linked book's file. Retry loading it before importing so existing highlights stay in place."
      );
      return;
    }
    if (!canCommit) return;
    setCommitting(true);
    setCommitError(null);
    try {
      const prepared = prepareReadingImport({
        parsed,
        choices,
        canonicalDocsByHash: canonByHash,
        existingRecords,
        existingHighlightsByRecordId: existingHighlights,
        authorId: getClientUserId(),
        batchId,
        sourceFileName,
        now: Date.now(),
      });
      const committed = await storageClient.commitReadingImport(prepared.input);
      // Cursor contract: ONLY now, after a durable import commit, may
      // the proposed Readwise cursor be persisted. A failed commit
      // (catch below) or a cancelled review leaves it unchanged, so
      // highlights are never skipped. The handoff lets Undo restore
      // the pre-refresh cursor (see handleUndo).
      if (pendingReadwise) {
        const cursorPersistedDurably = saveStoredReadwiseCursor(pendingReadwise.nextCursor);
        saveStoredReadwiseCursorHandoff({
          batchId: committed.batch_id,
          previousCursor: pendingReadwise.previousCursor,
          nextCursor: pendingReadwise.nextCursor,
        });
        setCommittedReadwise({
          ...pendingReadwise,
          batchId: committed.batch_id,
          cursorPersistedDurably,
        });
        setPendingReadwise(null);
        setReadwiseStoredCursor(getStoredReadwiseCursor());
      }
      setResult(committed);
      setStage('done');
      await onImported?.();
    } catch (err) {
      setCommitError(
        err instanceof Error ? err.message : 'Could not import. Your shelf was not changed.'
      );
    } finally {
      setCommitting(false);
    }
  }

  async function handleUndo() {
    if (!result || undoing) return;
    setUndoing(true);
    setUndoError(null);
    try {
      const undone = await storageClient.undoReadingImport(result.batch_id);
      // Roll the Readwise cursor back to its pre-refresh value so the
      // next incremental check re-offers the undone highlights.
      const cursorRolledBack = restoreReadwiseCursorForBatch(result.batch_id);
      if (cursorRolledBack) {
        setReadwiseStoredCursor(getStoredReadwiseCursor());
        setCommittedReadwise(null);
      }
      setUndoNotice(
        (undone.conflicts.length > 0
          ? "Import undone, but " +
              undone.conflicts.length +
              (undone.conflicts.length === 1 ? ' item had changed since' : ' items had changed since') +
              ' and was left in place.'
          : 'Import undone. Your shelf is back to how it was before.') +
          (cursorRolledBack
            ? ' Your Readwise refresh cursor was rolled back, so the next check will offer those highlights again.'
            : '')
      );
      await onImported?.();
    } catch (err) {
      setUndoError(err instanceof Error ? err.message : 'Could not undo this import.');
    } finally {
      setUndoing(false);
    }
  }

  const totals = parsed ? summarizeParsedImport(parsed) : null;
  const readwiseLastCheckedLabel = readwiseStoredCursor?.updatedAfter
    ? new Date(readwiseStoredCursor.updatedAfter).toLocaleDateString()
    : null;
  const readwiseLastFullLabel =
    readwiseStoredCursor?.lastFullSyncAt !== undefined
      ? new Date(readwiseStoredCursor.lastFullSyncAt).toLocaleDateString()
      : null;
  const skippedBookTitles =
    parsed !== null
      ? parsed.books
          .filter((_, i) => choices.get(i)?.kind === 'skip')
          .map((b) => b.title)
      : [];
  const failedCanonicalDocuments = documents
    .filter((d) => canonFailuresByHash.has(d.cts_hash) && !canonByHash.has(d.cts_hash))
    .map((d) => ({
      hash: d.cts_hash,
      title: d.title || d.cts_hash,
      message: canonFailuresByHash.get(d.cts_hash) ?? '',
    }));
  const canonicalFailureDetails = [...new Set(canonFailuresByHash.values())].filter(Boolean);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Bring your reading"
      subtitle="Kindle & Readwise import · stays on this device"
      maxHeightClass="max-h-[88dvh]"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={selectedOption.accept}
        multiple
        className="hidden"
        aria-label="Choose an export file"
        onChange={(e) => {
          const files = e.target.files;
          if (files && files.length > 0) void handleFiles(files);
          e.target.value = '';
        }}
      />

      {stage === 'source' && (
        <div className="space-y-4 pb-2">
          <p className="text-sm leading-relaxed text-stone-600">
            Already read on Kindle? Bring your highlights and margin notes into Marge. Files are
            parsed on this device — nothing is uploaded, and no account is needed. The Readwise
            account option below is the only one that uses the network, and only with your token.
          </p>

          <fieldset className="space-y-2">
            <legend className="text-xs font-semibold uppercase tracking-wide text-stone-500">
              Choose your export
            </legend>
            {SOURCE_OPTIONS.map((option) => {
              const selected = option.kind === selectedKind;
              return (
                <label
                  key={option.kind}
                  className={
                    "flex min-h-[44px] cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors " +
                    (selected
                      ? 'border-amber-700 bg-amber-50/70'
                      : 'border-stone-200 bg-white hover:border-stone-300')
                  }
                >
                  <input
                    type="radio"
                    name="import-source"
                    value={option.kind}
                    checked={selected}
                    onChange={() => setSelectedKind(option.kind)}
                    className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                  />
                  <span className="min-w-0 space-y-0.5">
                    <span className="block text-sm font-medium text-stone-900">{option.name}</span>
                    <span className="block text-xs leading-relaxed text-stone-600">
                      {option.instructions}
                    </span>
                  </span>
                </label>
              );
            })}
            <label
              className={
                "flex min-h-[44px] cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors " +
                (selectedKind === READWISE_ACCOUNT_SELECTION
                  ? 'border-amber-700 bg-amber-50/70'
                  : 'border-stone-200 bg-white hover:border-stone-300')
              }
            >
              <input
                type="radio"
                name="import-source"
                value={READWISE_ACCOUNT_SELECTION}
                checked={selectedKind === READWISE_ACCOUNT_SELECTION}
                onChange={() => setSelectedKind(READWISE_ACCOUNT_SELECTION)}
                className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
              />
              <span className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium text-stone-900">Readwise account</span>
                <span className="block text-xs leading-relaxed text-stone-600">
                  {readwiseConnected
                    ? 'Connected in this tab — refresh new highlights, reviewed here before import.'
                    : 'Refresh new highlights from your Readwise account with an access token — reviewed here before anything is imported.'}
                </span>
              </span>
            </label>
          </fieldset>

          {parseError && (
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
              {parseError}
            </p>
          )}

          {selectedKind === READWISE_ACCOUNT_SELECTION ? (
            <section
              aria-label="Readwise account"
              className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4"
            >
              <h3 className="marge-serif text-base font-semibold text-stone-900">
                Readwise account
              </h3>
              <p className="text-sm leading-relaxed text-stone-600">
                Refresh fetches your highlights from{' '}
                {getReadwiseRelayBaseUrl() ? 'the configured relay' : 'Readwise'} using your
                personal access token — the only network step in this sheet. File imports above
                stay on this device.
              </p>
              <p className="text-xs leading-relaxed text-stone-500">
                Your token is kept only in this tab (sessionStorage) by default. It is never
                written to backups, exports, logs, or URLs, and closing the tab forgets it.
                Disconnect also removes your refresh cursor.
              </p>

              {readwiseError && (
                <p
                  role="alert"
                  className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800"
                >
                  {readwiseError}
                </p>
              )}
              {readwiseNotice && (
                <p
                  role="status"
                  className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900"
                >
                  {readwiseNotice}
                </p>
              )}
              {readwiseProgress && (
                <p aria-live="polite" className="text-xs text-stone-500">
                  {readwiseProgress}
                </p>
              )}

              {!readwiseConnected ? (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="readwise-token-input"
                      className="block text-xs font-semibold uppercase tracking-wide text-stone-500"
                    >
                      Readwise access token
                    </label>
                    <input
                      id="readwise-token-input"
                      type="password"
                      autoComplete="off"
                      value={readwiseTokenInput}
                      onChange={(e) => setReadwiseTokenInput(e.target.value)}
                      placeholder="Paste your Readwise access token"
                      className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                    />
                  </div>
                  <label className="flex min-h-[44px] cursor-pointer items-center gap-3 text-sm text-stone-700">
                    <input
                      type="checkbox"
                      checked={readwiseRememberInTab}
                      onChange={(e) => setReadwiseRememberInTab(e.target.checked)}
                      className="h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                    />
                    <span>Remember in this tab</span>
                  </label>
                  <p className="text-[11px] leading-relaxed text-stone-500">
                    In Readwise settings, copy your access token and paste it here. Untick to keep
                    it only while this sheet is open.
                  </p>
                  <button
                    type="button"
                    onClick={handleReadwiseConnect}
                    className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] cursor-pointer"
                  >
                    Connect Readwise
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  <p aria-live="polite" className="text-sm font-medium text-stone-900">
                    Connected to Readwise
                    {getReadwiseRelayBaseUrl() ? ' via the configured relay' : ''}
                  </p>
                  <p className="text-xs text-stone-500">
                    {readwiseLastCheckedLabel
                      ? 'Last checked ' + readwiseLastCheckedLabel
                      : 'Not checked yet on this device'}
                    {readwiseLastFullLabel ? ' · Last full resync ' + readwiseLastFullLabel : ''}
                  </p>
                  <button
                    type="button"
                    disabled={readwiseRefreshing}
                    onClick={() => void handleReadwiseRefresh(false)}
                    className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
                  >
                    {readwiseRefreshing ? 'Checking…' : 'Check for new highlights'}
                  </button>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <button
                      type="button"
                      disabled={readwiseRefreshing}
                      onClick={() => void handleReadwiseRefresh(true)}
                      className="min-h-[44px] flex-1 rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
                    >
                      Full resync
                    </button>
                    <button
                      type="button"
                      disabled={readwiseRefreshing}
                      onClick={handleReadwiseDisconnect}
                      className="min-h-[44px] flex-1 rounded-xl border border-transparent bg-white px-4 text-sm font-medium text-stone-600 transition-transform duration-100 ease-out hover:text-stone-900 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
                    >
                      Disconnect
                    </button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-stone-500">
                    “Check for new highlights” only fetches what changed since your last imported
                    check. Nothing is imported until you review it below. Books you skip will not
                    reappear on later checks — use Full resync to see them again.
                  </p>
                </div>
              )}
            </section>
          ) : (
            <>
              <button
                type="button"
                disabled={parsing}
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                {parsing ? 'Reading file…' : 'Choose file…'}
              </button>
              <p className="text-[11px] leading-relaxed text-stone-500">
                For Kindle Notebook HTML you can pick several files at once — one per book. Your
                Kindle/Readwise page position is kept as source data only; Marge never moves your
                reading place from an import.
              </p>
            </>
          )}
        </div>
      )}

      {stage === 'review' && parsed && totals && (
        <div className="space-y-5 pb-2">
          <div className="space-y-1">
            <p className="text-sm font-medium text-stone-900" aria-live="polite">
              Found {totals.books} {totals.books === 1 ? 'book' : 'books'} · {totals.total}{' '}
              {totals.total === 1 ? 'highlight' : 'highlights'}
              {totals.notes > 0 ? " · " + totals.notes + " notes" : ''}
              {totals.bookmarks > 0 ? " · " + totals.bookmarks + " bookmarks" : ''}
            </p>
            <p className="text-xs text-stone-500">
              From {sourceLabelForKind(parsed.sourceKind)}
              {sourceFileName ? " · " + sourceFileName : ''}
              {pendingReadwise
                ? ' · Readwise ' + (pendingReadwise.full ? 'full resync' : 'refresh')
                : ''}
            </p>
            {pendingReadwise && (
              <p className="text-xs text-stone-500">
                Your refresh cursor updates only after this import succeeds — cancelling here
                keeps it unchanged.
              </p>
            )}
            {loadingShelf && (
              <p className="text-xs text-stone-500">Checking your shelf for matches…</p>
            )}
          </div>

          {failedCanonicalDocuments.length > 0 && (
            <div
              role="alert"
              className="space-y-2 rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-800"
            >
              <p className="font-medium">
                Couldn't open{' '}
                {failedCanonicalDocuments.map((d) => '“' + d.title + '”').join(', ')} to check
                quotes and place highlights.
              </p>
              <p className="text-xs leading-relaxed">
                Importing is blocked for any book linked to{' '}
                {failedCanonicalDocuments.length === 1 ? 'this document' : 'these documents'} so
                existing highlights aren't downgraded to quote-only copies. Retry loading to
                continue.
              </p>
              {canonicalFailureDetails.length > 0 && (
                <p className="text-[11px] leading-relaxed text-rose-700">
                  Details: {canonicalFailureDetails.join('; ')}
                </p>
              )}
              <button
                type="button"
                disabled={retryingCanon}
                onClick={() => void retryCanonicalLoads()}
                className="min-h-[44px] rounded-xl border border-rose-300 bg-white px-4 text-sm font-medium text-rose-900 transition-transform duration-100 ease-out hover:bg-rose-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                {retryingCanon ? 'Retrying…' : 'Retry loading'}
              </button>
            </div>
          )}

          {parsed.books.map((book, index) => {
            const counts = summarizeParsedBook(book);
            const candidates = candidatesByBook.get(index) ?? [];
            const choice = choices.get(index) ?? null;
            const documentLoadFailed = (docHash: string) =>
              canonFailuresByHash.has(docHash) && !canonByHash.has(docHash);
            // Preserve and display a chosen document even when the failed
            // canonical read meant it never made it into the ranked
            // candidates list (e.g. an existing linked record on re-import).
            let displayCandidates: BookCandidate[] = candidates;
            if (
              choice?.kind === 'document' &&
              documentLoadFailed(choice.docHash) &&
              !candidates.some((c) => c.docHash === choice.docHash)
            ) {
              const doc = documents.find((d) => d.cts_hash === choice.docHash);
              const linked = existingRecords.find((r) => r.linked_doc_hash === choice.docHash);
              displayCandidates = [
                ...candidates,
                {
                  docHash: choice.docHash,
                  title: doc?.title || linked?.title || choice.docHash,
                  author: (doc?.author ?? linked?.author ?? undefined) || undefined,
                  confidence: 0,
                  tier: 'low',
                  reasons: ['document_load_failed'],
                  scores: { titleScore: 0, authorScore: 0, identifierScore: 0, quoteScore: 0 },
                  quoteHitCount: 0,
                  quoteSampleCount: 0,
                  identifierMatch: false,
                  authorMismatch: false,
                },
              ];
            }
            const progressLabel = formatSourceProgressLabel(
              typeof book.progress === 'number' ? { progress: book.progress } : null
            );
            const linkedRecordFor = (docHash: string) =>
              existingRecords.find((r) => r.linked_doc_hash === docHash);
            const rehomedRecord = rehomedPlaceholderByIndex.get(index) ?? null;
            const isUnmatchedUntitled = unmatchedUntitledIndexes.has(index);
            let preview: string;
            if (choice === null) {
              preview = 'Choose where this book belongs.';
            } else if (choice.kind === 'skip') {
              preview = "This book won't be imported.";
            } else if (choice.kind === 'companion') {
              preview = rehomedRecord
                ? 'Joins your existing book “' +
                  rehomedRecord.title +
                  '” — no duplicate book is created.'
                : 'Companion notebook — quotes and notes stay together on your shelf.';
            } else if (loadingShelf) {
              preview = 'Checking placement…';
            } else {
              const canon = canonByHash.get(choice.docHash);
              if (!canon) {
                preview = documentLoadFailed(choice.docHash)
                  ? "Couldn't open this book's file — retry loading before importing. Nothing will be saved as quote-only."
                  : "Couldn't open that book to check quotes — highlights will be kept as quote-only.";
              } else {
                const alignment = alignBookHighlights(book, canon);
                preview =
                  alignment.placed +
                  ' placed on the page · ' +
                  alignment.needsReview +
                  ' need review · ' +
                  alignment.quoteOnly +
                  ' quote-only';
              }
            }
            return (
              <fieldset
                key={index}
                className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4"
              >
                <legend className="px-1">
                  <span className="marge-serif text-base font-semibold text-stone-900">
                    {book.title}
                  </span>
                  {book.author && (
                    <span className="block text-xs text-stone-600">{book.author}</span>
                  )}
                </legend>
                <p className="text-xs text-stone-500">
                  {counts.highlights} highlights
                  {counts.notes > 0 ? " · " + counts.notes + " notes" : ''}
                  {counts.bookmarks > 0 ? " · " + counts.bookmarks + " bookmarks" : ''}
                  {progressLabel
                    ? " · " + sourceLabelForKind(parsed.sourceKind) + " progress " + progressLabel + " (source only)"
                    : ''}
                </p>

                {rehomedRecord && (
                  <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">
                    Book details weren’t in this refresh — these highlights were matched to your
                    existing book “{rehomedRecord.title}” by its Readwise book ID, so they join
                    that book instead of creating a duplicate.
                  </p>
                )}
                {isUnmatchedUntitled && (
                  <p
                    role="alert"
                    className="rounded-xl bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-800"
                  >
                    Book details unavailable: Readwise sent highlights for a book it didn’t
                    describe in this refresh. Choose a verified shelf book below or skip — Marge
                    will not create a separate “Untitled” book. A Full resync usually fetches
                    the missing book details.
                  </p>
                )}

                <div className="space-y-1.5" role="radiogroup" aria-label={"Where " + book.title + " belongs"}>
                  {!loadingShelf &&
                    displayCandidates.map((candidate) => {
                      const alreadyLinked = linkedRecordFor(candidate.docHash);
                      const candidateLoadFailed = documentLoadFailed(candidate.docHash);
                      const checked = choice?.kind === 'document' && choice.docHash === candidate.docHash;
                      return (
                        <label
                          key={candidate.docHash}
                          className={
                            "flex min-h-[44px] cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors " +
                            (checked
                              ? candidateLoadFailed
                                ? 'border-rose-400 bg-rose-50/70'
                                : 'border-amber-700 bg-amber-50/70'
                              : candidateLoadFailed
                                ? 'border-rose-300'
                                : 'border-stone-200 hover:border-stone-300')
                          }
                        >
                          <input
                            type="radio"
                            name={"book-" + index + "-target"}
                            value={"doc:" + candidate.docHash}
                            checked={checked}
                            onChange={() => setChoice(index, { kind: 'document', docHash: candidate.docHash })}
                            className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                          />
                          <span className="min-w-0 space-y-0.5">
                            <span className="block text-sm font-medium text-stone-900">
                              {candidate.title}
                              {candidate.author ? " · " + candidate.author : ''}
                            </span>
                            {candidateLoadFailed ? (
                              <span className="block text-xs font-medium text-rose-800">
                                Document couldn't be opened — retry loading before importing so
                                existing placements stay on the page.
                              </span>
                            ) : (
                              <span className="block text-xs text-stone-600">
                                {tierLabel(candidate.tier)} · {candidate.quoteHitCount} of{' '}
                                {candidate.quoteSampleCount} quotes verified ·{' '}
                                {Math.round(candidate.confidence * 100)}% match
                              </span>
                            )}
                            {alreadyLinked && (
                              <span className="block text-[11px] font-medium text-amber-900">
                                Already linked in Marge — importing reuses that book.
                              </span>
                            )}
                          </span>
                        </label>
                      );
                    })}

                  <label
                    className={
                      "flex min-h-[44px] items-start gap-3 rounded-xl border p-3 transition-colors " +
                      (isUnmatchedUntitled
                        ? 'cursor-not-allowed border-stone-200 bg-stone-50 opacity-60 '
                        : 'cursor-pointer ') +
                      (choice?.kind === 'companion'
                        ? 'border-amber-700 bg-amber-50/70'
                        : 'border-stone-200 border-dashed hover:border-stone-300')
                    }
                  >
                    <input
                      type="radio"
                      name={"book-" + index + "-target"}
                      value="companion"
                      disabled={isUnmatchedUntitled}
                      checked={choice?.kind === 'companion'}
                      onChange={() => setChoice(index, { kind: 'companion' })}
                      className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                    />
                    <span className="min-w-0 space-y-0.5">
                      <span className="block text-sm font-medium text-stone-900">
                        {isUnmatchedUntitled
                          ? 'New companion unavailable — book details unavailable'
                          : rehomedRecord
                            ? 'Your existing book (' + rehomedRecord.title + ')'
                            : 'New companion book'}
                      </span>
                      <span className="block text-xs text-stone-600">
                        {isUnmatchedUntitled
                          ? 'Without book details Marge will not guess a title or duplicate this book. Pick a verified shelf book or skip, then try Full resync.'
                          : 'Keep the highlights in a notebook on your shelf — no EPUB needed. You can link the EPUB later.'}
                      </span>
                    </span>
                  </label>

                  <label
                    className={
                      "flex min-h-[44px] cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors " +
                      (choice?.kind === 'skip'
                        ? 'border-stone-400 bg-stone-100'
                        : 'border-stone-200 hover:border-stone-300')
                    }
                  >
                    <input
                      type="radio"
                      name={"book-" + index + "-target"}
                      value="skip"
                      checked={choice?.kind === 'skip'}
                      onChange={() => setChoice(index, { kind: 'skip' })}
                      className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                    />
                    <span className="block text-sm font-medium text-stone-800">Skip this book</span>
                  </label>
                </div>

                <p aria-live="polite" className="text-xs text-stone-500">
                  {preview}
                </p>
              </fieldset>
            );
          })}

          {commitError && (
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
              {commitError}
            </p>
          )}

          <div className="flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              disabled={committing}
              onClick={() => {
                // Cancelling review never persists the proposed
                // Readwise cursor — the previous one stays in storage.
                setStage('source');
                setParsed(null);
                setCommitError(null);
                setCanonFailuresByHash(new Map());
                setPendingReadwise(null);
                setRehomedPlaceholderByIndex(new Map());
                setUnmatchedUntitledIndexes(new Set());
                setReadwiseStoredCursor(getStoredReadwiseCursor());
              }}
              className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
            >
              Back
            </button>
            <button
              type="button"
              disabled={!canCommit}
              onClick={() => void handleCommit()}
              className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
            >
              {committing ? 'Importing…' : 'Import reading history'}
            </button>
          </div>
          {!everyBookDecided && (
            <p className="text-[11px] text-stone-500">
              Choose a destination for every book — possibly-matching books are never linked for you.
            </p>
          )}
        </div>
      )}

      {stage === 'done' && result && (
        <div className="space-y-4 pb-2">
          <div className="space-y-1.5">
            <h3 className="marge-serif text-lg font-semibold text-stone-900">Reading history imported</h3>
            <p className="text-sm leading-relaxed text-stone-600" aria-live="polite">
              {result.reading_records_upserted} {result.reading_records_upserted === 1 ? 'book' : 'books'} ·{' '}
              {result.imported_highlights_upserted} highlights kept · {result.highlights_placed} placed
              on the page
              {result.annotations_materialized > 0
                ? " · " + result.annotations_materialized + " now in your notebook"
                : ''}
              .
            </p>
            <p className="text-xs text-stone-500">
              Source progress stayed on the imported records — your Marge reading place was not moved.
            </p>
            {committedReadwise && (
              <p className="text-xs leading-relaxed text-stone-500">
                {committedReadwise.cursorPersistedDurably
                  ? 'Refresh cursor saved — the next check only fetches newer highlights.'
                  : 'Refresh cursor kept for this tab — the next check only fetches newer highlights.'}
              </p>
            )}
            {committedReadwise && skippedBookTitles.length > 0 && (
              <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm leading-relaxed text-amber-900">
                {skippedBookTitles.length}{' '}
                {skippedBookTitles.length === 1 ? 'book was' : 'books were'} skipped (
                {skippedBookTitles.join(', ')}). Skipped books will not reappear in “Check for
                new highlights” refreshes — use Full resync to see them again.
              </p>
            )}
          </div>
          {undoNotice && (
            <p role="status" className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
              {undoNotice}
            </p>
          )}
          {undoError && (
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
              {undoError}
            </p>
          )}
          <div className="flex flex-col gap-2 sm:flex-row">
            {!undoNotice && (
              <button
                type="button"
                disabled={undoing}
                onClick={() => void handleUndo()}
                className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.97] disabled:opacity-50 cursor-pointer"
              >
                {undoing ? 'Undoing…' : 'Undo import'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.97] cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </BottomSheet>
  );
}