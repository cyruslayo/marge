/** Notes a reader made in a book before its circle, and leaving some of them for their friends. */
import { nextLocalHlcAbove } from '../core/hlc';
import type { SaveAnnotationInput, VisibleAnnotation } from '../workers/rpcTypes';
import { circleAuthorId, getOwnUserIds } from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { isLastWords } from './lastWords';
import { drainCircle } from './noteSync';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import { isOwnAnnotation } from './useAnnotationUndo';
import { signForCircle, toWireAnnotation, withoutPlacing } from './useGroupSync';

export interface EarlierNote {
  note: VisibleAnnotation;
  /** The reader's own replies to it. They go along, so they are shown with it. */
  replies: VisibleAnnotation[];
}

export interface EarlierNotes {
  notes: EarlierNote[];
  /** Voice notes are not offered: a free circle holds only a few, and those are for talking. */
  voiceCount: number;
}

/** The reader's private notes in this book, in reading order. Nothing here has ever been sent. */
export async function findEarlierNotes(ctsHash: string, userId: string): Promise<EarlierNotes> {
  if (typeof storageClient.getBookNotebook !== 'function') return { notes: [], voiceCount: 0 };
  const viewerIds = [...new Set([userId, ...getOwnUserIds()])];
  const rows = await storageClient.getBookNotebook({
    local_doc_hash: ctsHash,
    viewer_ids: viewerIds,
  });
  const own = rows.filter(
    (note) =>
      note.group_id === DEFAULT_GROUP_ID &&
      isOwnAnnotation(note, userId, viewerIds) &&
      !isLastWords(note)
  );
  const written = own.filter((note) => note.type !== 'voice');
  return {
    notes: written
      .filter((note) => !note.parent_id)
      .map((note) => ({ note, replies: written.filter((r) => r.parent_id === note.id) })),
    voiceCount: own.filter((note) => note.type === 'voice' && !note.parent_id).length,
  };
}

/**
 * Moves the chosen notes into the circle. They are moved, not copied, so none shows twice on the
 * reader's own page. Each is queued on this device, so being offline loses nothing.
 */
export async function leaveNotesForFriends(
  chosen: readonly EarlierNote[],
  groupId: string,
  userId: string
): Promise<number> {
  if (groupId === DEFAULT_GROUP_ID) return 0;
  const authorId = circleAuthorId(groupId, userId);
  let moved = 0;
  try {
    for (const { note, replies } of chosen) {
      for (const original of [note, ...replies]) {
        await moveToCircle(original, groupId, authorId);
      }
      moved += 1;
    }
  } finally {
    // Not waited for: what cannot be sent now goes with the circle's next sync.
    if (moved > 0) void drainCircle(groupId).catch(() => {});
  }
  return moved;
}

async function moveToCircle(
  original: VisibleAnnotation,
  groupId: string,
  authorId: string
): Promise<void> {
  const now = Date.now();
  const moved = await signForCircle({
    ...original,
    group_id: groupId,
    // Notes from before signing in carry this device's id, which friends would not recognise.
    author_id: authorId,
    // Any earlier signature named the earlier writer.
    signature: undefined,
    signer_public_jwk: undefined,
    continuation_signature: undefined,
    updated_at: now,
    hlc: nextLocalHlcAbove(original.hlc, now),
  });
  await storageClient.saveAnnotation({ ...moved, sync_status: 'local' } as SaveAnnotationInput);
  try {
    await storageClient.enqueueOutbox({
      id: `upsert:${original.id}`,
      group_id: groupId,
      annotation_id: original.id,
      op_type: 'upsert',
      payload_json: JSON.stringify(toWireAnnotation(withoutPlacing(moved))),
    });
  } catch (error) {
    // It was not sent, so it must not look as if it had been.
    await storageClient.saveAnnotation(original as SaveAnnotationInput).catch(() => {});
    throw error;
  }
}
