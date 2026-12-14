import { useCallback, useEffect, useRef, useState } from 'react';
import { nextLocalHlcAbove } from '../core/hlc';
import type { Annotation } from '../core/types';
import { mediaClient, storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID } from './readerHelpers';

/** Whether this device wrote the annotation, and so may remove it. */
export function isOwnAnnotation(
  annotation: Annotation,
  userId: string,
  ownIds: string[]
): boolean {
  const author = annotation.author_id;
  if (author === userId || ownIds.includes(author)) return true;
  // Nothing syncs into the personal margin, so any reader id there is this device's,
  // including ids from before they were remembered.
  return annotation.group_id === DEFAULT_GROUP_ID && author.startsWith('reader-');
}

const CREATED: Record<Annotation['type'], string> = {
  highlight: 'Highlighted',
  comment: 'Note added',
  voice: 'Voice memo saved',
  scribble: 'Scribble saved',
};

const DELETED: Record<Annotation['type'], string> = {
  highlight: 'Highlight removed',
  comment: 'Note deleted',
  voice: 'Voice memo deleted',
  scribble: 'Scribble deleted',
};

export interface ToastState {
  key: number;
  message: string;
  canUndo: boolean;
}

interface PendingAction {
  undo: () => Promise<void>;
  /** Runs once the chance to undo has passed. */
  finalize: () => Promise<void>;
}

/** Erase a deleted annotation's content and audio. */
async function purge(annotations: Annotation[]): Promise<void> {
  for (const ann of annotations) {
    await storageClient.purgeAnnotation(ann.id);
    if (ann.audio_opfs_path) {
      // A file already gone is not a problem.
      await mediaClient.deleteAudioBlob(ann.audio_opfs_path).catch(() => {});
    }
  }
}

interface UseAnnotationUndoOptions {
  onChanged: () => void;
  /** Tell the group an annotation exists. */
  publish: (annotation: Annotation) => void;
  /** Tell the group it was deleted. */
  retract: (annotation: Annotation) => void;
}

/** One reversible action at a time: a newer one makes the previous one final. */
export function useAnnotationUndo(options: UseAnnotationUndoOptions) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const pendingRef = useRef<PendingAction | null>(null);
  const keyRef = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const settle = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    void pending?.finalize().catch(() => {});
  }, []);

  useEffect(() => settle, [settle]);

  const show = useCallback((message: string, canUndo: boolean) => {
    setToast({ key: ++keyRef.current, message, canUndo });
  }, []);

  const offer = useCallback(
    (message: string, action: PendingAction) => {
      settle();
      pendingRef.current = action;
      show(message, true);
    },
    [settle, show]
  );

  /** A new annotation was saved; undoing removes it for good. */
  const created = useCallback(
    (ann: Annotation) => {
      optionsRef.current.onChanged();
      optionsRef.current.publish(ann);
      offer(CREATED[ann.type], {
        undo: async () => {
          await storageClient.deleteAnnotation(ann.id);
          optionsRef.current.retract(ann);
          await purge([ann]);
        },
        finalize: async () => {},
      });
    },
    [offer]
  );

  const remove = useCallback(
    async (annotations: Annotation[]) => {
      if (annotations.length === 0) return;
      try {
        for (const ann of annotations) await storageClient.deleteAnnotation(ann.id);
      } catch {
        settle();
        show('Could not delete', false);
        return;
      }
      optionsRef.current.onChanged();
      annotations.forEach(optionsRef.current.retract);
      offer(DELETED[annotations[0].type], {
        undo: async () => {
          for (const ann of annotations) {
            await storageClient.restoreAnnotation(ann.id);
            // Restoring is a new write, not a replay of the original: it carries a
            // fresh HLC from the canonical local source (past the annotation's,
            // and past the tombstone minted this session) or the server's LWW
            // guard would treat it as stale against the deletion and drop the
            // restore. Persist it locally first so local state matches the wire
            // across a reload or a second tab.
            const restored = {
              ...ann,
              hlc: nextLocalHlcAbove(ann.hlc),
              sync_status: 'local' as const,
            };
            await storageClient.saveAnnotation(restored);
            optionsRef.current.publish(restored);
          }
        },
        finalize: () => purge(annotations),
      });
    },
    [offer, settle, show]
  );

  const undo = useCallback(async () => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    setToast(null);
    if (!pending) return;
    try {
      await pending.undo();
    } catch {
      show('Could not undo', false);
    }
    optionsRef.current.onChanged();
  }, [show]);

  const dismiss = useCallback(() => {
    settle();
    setToast(null);
  }, [settle]);

  return { toast, created, remove, undo, dismiss };
}
