import type { Annotation } from '../core/types';
import { drainGroupOutbox } from '../workers/outboxDrainer';
import { pushGroupAnnotation, uploadBlob } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import {
  asCircleAuthor,
  circleSealing,
  signForCircle,
  toDeletionWire,
  toWireAnnotation,
} from './useGroupSync';

/** Send what is queued for a circle, sealed if the circle is. Rejects, sending nothing, if unsure. */
export async function drainCircle(groupId: string): Promise<void> {
  const sealing = await circleSealing(groupId);
  await drainGroupOutbox({
    groupId,
    storage: storageClient,
    media: mediaClient,
    pushAnnotation: pushGroupAnnotation,
    uploadBlob,
    ...sealing,
  });
}

/** Tell the note's circle a note exists again (after an undo). The personal margin never syncs. */
export function publishNoteToCircle(ann: Annotation): void {
  if (ann.group_id === DEFAULT_GROUP_ID) return;
  if (typeof storageClient.enqueueOutbox === 'function') {
    void signForCircle(asCircleAuthor(ann, ann.group_id))
      .then((signed) =>
        storageClient.enqueueOutbox({
          id: `upsert:${ann.id}`,
          group_id: ann.group_id,
          annotation_id: ann.id,
          op_type: 'upsert',
          payload_json: JSON.stringify(toWireAnnotation(signed)),
        })
      )
      .then(() => drainCircle(ann.group_id))
      .catch(() => {});
    return;
  }
  void pushGroupAnnotation(ann.group_id, toWireAnnotation(ann)).catch(() => {});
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
      .then(() => drainCircle(ann.group_id))
      .catch(() => {});
    return;
  }
  void pushGroupAnnotation(ann.group_id, wire).catch(() => {});
}
