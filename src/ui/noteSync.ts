import type { Annotation } from '../core/types';
import { drainGroupOutbox } from '../workers/outboxDrainer';
import { pushGroupAnnotation, uploadBlob } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import { toDeletionWire, toWireAnnotation } from './useGroupSync';

/** Tell the note's circle a note exists again (after an undo). The personal margin never syncs. */
export function publishNoteToCircle(ann: Annotation): void {
  if (ann.group_id === DEFAULT_GROUP_ID) return;
  const wire = toWireAnnotation(ann);
  if (typeof storageClient.enqueueOutbox === 'function') {
    void storageClient
      .enqueueOutbox({
        id: `upsert:${ann.id}`,
        group_id: ann.group_id,
        annotation_id: ann.id,
        op_type: 'upsert',
        payload_json: JSON.stringify(wire),
      })
      .then(() =>
        drainGroupOutbox({
          groupId: ann.group_id,
          storage: storageClient,
          media: mediaClient,
          pushAnnotation: pushGroupAnnotation,
          uploadBlob,
        })
      )
      .catch(() => {});
    return;
  }
  void pushGroupAnnotation(ann.group_id, wire).catch(() => {});
}

/** Tell the note's circle a note was deleted. */
export function retractNoteFromCircle(ann: Annotation): void {
  if (ann.group_id === DEFAULT_GROUP_ID) return;
  const wire = toDeletionWire(ann);
  if (typeof storageClient.enqueueOutbox === 'function') {
    void storageClient
      .enqueueOutbox({
        id: `del:${ann.id}`,
        group_id: ann.group_id,
        annotation_id: ann.id,
        op_type: 'delete',
        payload_json: JSON.stringify(wire),
      })
      .then(() =>
        drainGroupOutbox({
          groupId: ann.group_id,
          storage: storageClient,
          media: mediaClient,
          pushAnnotation: pushGroupAnnotation,
          uploadBlob,
        })
      )
      .catch(() => {});
    return;
  }
  void pushGroupAnnotation(ann.group_id, wire).catch(() => {});
}
