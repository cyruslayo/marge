import { useCallback, useEffect, useRef, useState } from 'react';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { clearSavedGroupForDoc } from '../workers/syncClient';
import {
  broadcastBookDeleted,
  mediaClient,
  storageClient,
} from '../workers/workerClient';
import { forgetKeptCircles } from './circleMemory';
import type { ToastState } from './useAnnotationUndo';

/**
 * Books removed in this page load whose Undo window may still be open. The boot sweep skips
 * them, so it cannot purge a book the user may yet bring back.
 */
const inFlight = new Set<string>();

/**
 * Erases a removed book for good: rows first, then files, then the circle it belonged to.
 * Returns false when there was nothing to finish (it was restored or re-imported meanwhile).
 */
export async function finalizeBookDeletion(ctsHash: string): Promise<boolean> {
  const purged = await storageClient.purgeDocument(ctsHash);
  // A re-import rewrote these files under the same hash, so they are not ours to delete.
  if (!purged.purged) return false;

  try {
    // The rows are gone already, so a file that fails here stays as an orphan. It takes
    // disk space but nothing reads it, and no record is left to retry from.
    const { failed } = await mediaClient.deleteDocumentFiles({
      cts_hash: ctsHash,
      opfs_cts_path: purged.opfs_cts_path,
      audio_paths: purged.audio_paths,
    });
    if (failed.length > 0) console.warn('Could not remove files of a deleted book:', failed);
  } catch (err) {
    console.warn('Could not remove files of a deleted book:', err);
  }

  clearSavedGroupForDoc(ctsHash);
  forgetKeptCircles(ctsHash);
  return true;
}

/**
 * Finishes removals whose Undo window was cut short by the page closing. Each one is
 * tombstoned, so it stays hidden until this runs. Returns the hashes it erased.
 */
export async function finishPendingBookDeletions(): Promise<string[]> {
  const finished: string[] = [];
  for (const ctsHash of await storageClient.listDeletedDocuments()) {
    if (inFlight.has(ctsHash)) continue;
    try {
      if (await finalizeBookDeletion(ctsHash)) finished.push(ctsHash);
    } catch (err) {
      console.warn('Could not finish removing a book:', err);
    }
  }
  return finished;
}

let sweepStarted = false;

/** Runs the boot sweep once per page load, when the library is readable and saved. */
export function useFinishPendingBookDeletions(enabled: boolean, refresh: () => unknown): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!enabled || sweepStarted) return;
    sweepStarted = true;
    finishPendingBookDeletions()
      .then((finished) => {
        if (finished.length > 0) return refreshRef.current();
      })
      .catch((err) => console.warn('Removing deleted books stopped:', err));
  }, [enabled]);
}

interface PendingRemoval {
  hashes: string[];
}

function removalMessage(docs: StoredDocumentWithProgress[], synced: boolean): string {
  const where = synced ? ' from this device' : '';
  if (docs.length === 1) return `Removed “${docs[0].title}”${where}`;
  return `Removed ${docs.length} books${where}`;
}

interface UseBookDeleteOptions {
  /** Reloads the shelf. Awaited, so the hidden books are unhidden only once it has run. */
  onChanged: () => unknown;
  /** The account keeps a copy, so removing a book here does not remove it everywhere. */
  synced?: boolean;
}

/** One removal can be undone at a time. A newer one, or the toast timing out, makes it final. */
export function useBookDelete({ onChanged, synced = false }: UseBookDeleteOptions) {
  const [pendingHidden, setPendingHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [toast, setToast] = useState<ToastState | null>(null);
  const pendingRef = useRef<PendingRemoval | null>(null);
  const keyRef = useRef(0);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const reload = useCallback(async () => {
    try {
      await onChangedRef.current();
    } catch (err) {
      console.warn('Could not reload the shelf:', err);
    }
  }, []);

  const unhide = useCallback((hashes: string[]) => {
    setPendingHidden((prev) => {
      const next = new Set(prev);
      for (const hash of hashes) next.delete(hash);
      return next;
    });
  }, []);

  const show = useCallback((message: string, canUndo: boolean) => {
    setToast({ key: ++keyRef.current, message, canUndo });
  }, []);

  /** Makes the pending removal final. Fire and forget: the UI does not wait for the files. */
  const settle = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return;
    void (async () => {
      try {
        for (const ctsHash of pending.hashes) {
          try {
            await finalizeBookDeletion(ctsHash);
          } catch (err) {
            console.warn('Could not finish removing a book:', err);
          } finally {
            inFlight.delete(ctsHash);
          }
        }
        await reload();
      } finally {
        unhide(pending.hashes);
      }
    })();
  }, [reload, unhide]);

  // Leaving the shelf (for a book, say) makes the removal final.
  useEffect(() => settle, [settle]);

  // A page that is being unloaded cannot finish the purge and the file removal. It keeps its
  // tombstones instead, and the next load's sweep completes them. A page restored from the
  // back-forward cache keeps its toast and its timer, so nothing changes there.
  useEffect(() => {
    const handlePageHide = (event: Event) => {
      if ((event as PageTransitionEvent).persisted) return;
      const pending = pendingRef.current;
      pendingRef.current = null;
      for (const hash of pending?.hashes ?? []) inFlight.delete(hash);
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, []);

  const removeBooks = useCallback(
    async (docs: StoredDocumentWithProgress[]) => {
      if (docs.length === 0) return;
      // A newer removal makes the previous one final, before this one starts.
      settle();
      const hashes = docs.map((d) => d.cts_hash);
      const written: string[] = [];
      try {
        for (const ctsHash of hashes) {
          await storageClient.deleteDocument(ctsHash);
          written.push(ctsHash);
        }
      } catch {
        // Undo the tombstones already written, or they would stay hidden until the next load.
        for (const ctsHash of written) {
          await storageClient.restoreDocument(ctsHash).catch(() => {});
        }
        show('Could not remove', false);
        return;
      }

      for (const ctsHash of hashes) {
        inFlight.add(ctsHash);
        broadcastBookDeleted(ctsHash);
      }
      pendingRef.current = { hashes };
      setPendingHidden((prev) => new Set([...prev, ...hashes]));
      show(removalMessage(docs, synced), true);
      await reload();
    },
    [reload, settle, show, synced]
  );

  const undo = useCallback(async () => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    setToast(null);
    if (!pending) return;
    try {
      for (const ctsHash of pending.hashes) await storageClient.restoreDocument(ctsHash);
    } catch (err) {
      console.warn('Could not undo a book removal:', err);
      show('Could not undo', false);
      return;
    } finally {
      for (const ctsHash of pending.hashes) inFlight.delete(ctsHash);
    }
    await reload();
    unhide(pending.hashes);
  }, [reload, show, unhide]);

  const dismiss = useCallback(() => {
    settle();
    setToast(null);
  }, [settle]);

  return { removeBooks, pendingHidden, toast, undo, dismiss };
}
