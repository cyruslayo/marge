import type { Annotation } from '../core/types';
import { pushGroupAnnotation } from '../workers/syncClient';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import { toDeletionWire, toWireAnnotation } from './useGroupSync';

/** Tell the note's circle a note exists again (after an undo). The personal margin never syncs. */
export function publishNoteToCircle(ann: Annotation): void {
  if (ann.group_id === DEFAULT_GROUP_ID) return;
  void pushGroupAnnotation(ann.group_id, toWireAnnotation(ann)).catch(() => {
    // Offline: the reader's next sync carries the change.
  });
}

/** Tell the note's circle a note was deleted. */
export function retractNoteFromCircle(ann: Annotation): void {
  if (ann.group_id === DEFAULT_GROUP_ID) return;
  void pushGroupAnnotation(ann.group_id, toDeletionWire(ann)).catch(() => {
    // Offline: the deletion is not sent until the next time the note is changed.
  });
}
