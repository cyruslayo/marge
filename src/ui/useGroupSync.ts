import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  importGroupKey,
  isEncryptedEnvelope,
} from '../core/e2ee';
import {
  annotationSigningPayload,
  checkAnnotationSignature,
  continuationSigningPayload,
} from '../core/annotationSignature';
import {
  isSameAnchorPosition,
  localPassageFields,
  passageFields,
  isCompleteAnchor,
  resolvePassage,
} from '../core/passage';
import { hlcStrictlyAfter, nextLocalHlcAbove, observeLocalHlc } from '../core/hlc';
import { generateSigningKeyPair, signPayload } from '../core/signing';
import type { Annotation, CanonicalDocument } from '../core/types';
import type { SaveAnnotationInput, VisibleAnnotation } from '../workers/rpcTypes';
import {
  circleAuthorId,
  clearSavedGroupForDoc,
  fetchGroupMembers,
  getGroup,
  getOwnUserIds,
  getProfile,
  isAuthRequiredError,
  type GroupMessage,
  type GroupMeta,
  ApiError,
  fetchCircleNews,
  GroupSyncSocket,
  type HostFocusPayload,
  type LaserHighlightPayload,
  listGroupAnnotations,
  listGroupAnnotationsDelta,
  SYNC_CURSORS_RESET,
  type PresencePayload,
  pushGroupAnnotation,
  pushProgress,
  putMember,
  rosterFromMembers,
  type Roster,
  setLastViewedNotesAt,
  type SocketStatus,
  type SyncedAnnotationWire,
  type StageControlPayload,
  uploadBlob,
  type WebRtcSignalPayload,
} from '../workers/syncClient';
import { type DrainOutboxOptions, drainGroupOutbox } from '../workers/outboxDrainer';
import { mediaClient, storageClient } from '../workers/workerClient';
import { noteReaderActivity, onReaderActive } from './readerActivity';
import { FULL_VISIT_MS, isRecent, keepArchivedMargin, readVisit, rememberVisit } from './circleMemory';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import { cacheVoiceBlob } from './voiceCache';

interface UseGroupSyncOptions {
  doc: CanonicalDocument | null;
  groupId: string;
  userId: string;
  highWaterBlock: number;
  /** Where the page is now. Unlike `highWaterBlock` it also changes when reading back. */
  currentBlock?: number;
  onAnnotationsUpdated: () => void;
  onHostFocus: (payload: HostFocusPayload) => void;
  onLaserHighlight?: (payload: LaserHighlightPayload) => void;
  onWebRtcSignal?: (fromUserId: string, payload: WebRtcSignalPayload) => void;
  /** A host control or hand raise relayed by another reader. */
  onStageControl?: (fromUserId: string, payload: StageControlPayload) => void;
  /** Server refused a live-stage frame because this Circle's host is on the Free plan. */
  onUpgradeRequired?: (code: string) => void;
  /** Another reader was turned away because the Circle is full. */
  onJoinBlocked?: (payload: {
    displayName: string;
    memberCount: number;
    maxMembers: number;
  }) => void;
  /** This reader was turned away because the Circle is full. */
  onCircleFull?: (payload: {
    memberCount?: number;
    maxMembers?: number;
    hostName?: string;
  }) => void;
  /** The reader's current percent, read when progress is sent. */
  progressPctRef?: RefObject<number | null>;
  /**
   * Keeps a connection open, which keeps the server awake. Only for features that are truly live,
   * such as voice. Everything else works from this device and syncs in short bursts.
   */
  live?: boolean;
  /** This reader was removed from the Circle (kicked or banned) or it was archived. */
  onMemberRemoved?: (groupId: string) => void;
  /** Server requires sign-in (401) to sync this Circle; prompt to sign in. */
  onRequireAuth?: (reason?: string) => void;
}

/** Shown when annotation sync is refused for lack of a session/capability. */
export const AUTH_REQUIRED_REASON =
  'Sign in to sync this Circle. Notes stay on this device until you sign in or rejoin.';

export interface AuthRequiredThrottle {
  /**
   * Call `onRequireAuth` (once per group until reset) when `error` is a 401
   * sign-in refusal. Returns true when the prompt was shown. 403/404 and
   * other errors never prompt.
   */
  notifyIfAuthRequired: (
    error: unknown,
    groupId: string,
    onRequireAuth?: (reason?: string) => void,
    reason?: string
  ) => boolean;
  /** Clear the throttle for one group (after a successful pull), or all groups. */
  reset: (groupId?: string) => void;
  hasNotified: (groupId: string) => boolean;
}

/**
 * Once-per-group auth-prompt throttle: pull/drain retries must not spam the
 * sign-in sheet, so a group prompts at most once until a pull succeeds.
 */
export function createAuthRequiredThrottle(): AuthRequiredThrottle {
  const notifiedGroups = new Set<string>();
  return {
    notifyIfAuthRequired(error, groupId, onRequireAuth, reason = AUTH_REQUIRED_REASON) {
      if (!isAuthRequiredError(error) || notifiedGroups.has(groupId)) return false;
      // Mark before calling back so a re-entrant sync attempt cannot re-prompt.
      notifiedGroups.add(groupId);
      onRequireAuth?.(reason);
      return true;
    },
    reset(groupId) {
      if (groupId === undefined) notifiedGroups.clear();
      else notifiedGroups.delete(groupId);
    },
    hasNotified(groupId) {
      return notifiedGroups.has(groupId);
    },
  };
}

/** A reader who comes back after this long gets a full sync. */
export const CIRCLE_STALE_MS = 15 * 60_000;
/** While pages turn, "anything new?" is asked this often. Only a yes wakes the server. */
export const NEWS_CHECK_MS = 2 * 60_000;
/** Notes written close together go out together. Leaving sends them at once. */
export const SEND_DELAY_MS = 30_000;
/** Late enough to take the reader's place along. */
const OPEN_DELAY_MS = 500;
/** A reader's place on its own may wake the server this often. */
export const PLACE_ALONE_MS = 12 * 3_600_000;
const RETRY_DELAYS_MS = [2, 5, 15, 30].map((minutes) => minutes * 60_000);
/** Fetched with each sync, so voice notes ahead are ready without waking the server. */
const VOICE_LOOKAHEAD_BLOCKS = 200;

/** What a circle is told about this reader; empty until they have a name. */
function whoAmI(groupId: string, userId: string): string {
  const profile = getProfile();
  return profile ? `${groupId}|${userId}|${profile.display_name}|${profile.color}` : '';
}

async function syncCursor(groupId: string): Promise<number> {
  if (typeof storageClient.getSyncCursor !== 'function') return 0;
  return (await storageClient.getSyncCursor({ group_id: groupId })) ?? 0;
}

async function hasOutgoing(groupId: string): Promise<boolean> {
  if (typeof storageClient.listDueOutbox !== 'function') return false;
  return ((await storageClient.listDueOutbox({ group_id: groupId })) ?? []).length > 0;
}

/** What the sync loop of an open Circle book offers the rest of the hook. */
interface CircleExchange {
  now: () => Promise<void>;
  /** Something is waiting to go out. */
  soon: () => void;
  /** Someone is reading, so a friend's new note should be here before they reach it. */
  pageTurned: () => void;
}

/** At most one unknown-reader roster refetch per group in this window; a trailing call catches up. */
const ROSTER_REFETCH_MS = 10_000;

function toWaveformUint8(peaks: number[] | Uint8Array | undefined): Uint8Array | undefined {
  if (!peaks) return undefined;
  if (peaks instanceof Uint8Array) return peaks;
  if (Array.isArray(peaks)) return new Uint8Array(peaks);
  return undefined;
}

/** A private note, or one from another circle. Sending it here would share it with the wrong people. */
function isElsewhere(ann: Annotation, groupId: string): boolean {
  return Boolean(ann.group_id) && ann.group_id !== groupId;
}

/** The reader's own note under the id its circle knows them by. A friend's note is left as it is. */
export function asCircleAuthor<T extends Annotation>(ann: T, groupId: string): T {
  const own = getOwnUserIds();
  const authorId = own.includes(ann.author_id)
    ? circleAuthorId(groupId, ann.author_id)
    : ann.author_id;
  if (authorId === ann.author_id) return ann;
  return {
    ...ann,
    author_id: authorId,
    signature: undefined,
    signer_public_jwk: undefined,
    continuation_signature: undefined,
  };
}

const RESIGNED_KEY = 'marge:notes-resigned:';

/**
 * Notes sent while signed in used to be signed for this device's id and filed under the account,
 * so friends saw a warning on them. Signs those again, once for each circle on this device.
 * Returns how many were queued. A note that no id of this reader's vouches for is left alone.
 */
export async function repairSignatures(
  groupId: string,
  localDocHash: string,
  userId: string
): Promise<number> {
  const ownIds = [...new Set([userId, ...getOwnUserIds()])];
  const authorId = circleAuthorId(groupId, userId);
  const flag = `${RESIGNED_KEY}${groupId}`;
  try {
    if (window.localStorage.getItem(flag) === authorId) return 0;
  } catch {
    return 0;
  }
  const rows = await storageClient.getBookNotebook({
    local_doc_hash: localDocHash,
    viewer_ids: ownIds,
  });
  let queued = 0;
  for (const note of rows) {
    if (note.group_id !== groupId || !note.signature || !ownIds.includes(note.author_id)) continue;
    if ((await checkAnnotationSignature({ ...note, author_id: authorId })) === 'valid') continue;
    let vouched = false;
    for (const id of ownIds) {
      vouched ||= (await checkAnnotationSignature({ ...note, author_id: id })) === 'valid';
    }
    if (!vouched) continue;
    const signed = await signForCircle({
      ...note,
      author_id: authorId,
      signature: undefined,
      signer_public_jwk: undefined,
      continuation_signature: undefined,
      hlc: nextLocalHlcAbove(note.hlc, Date.now()),
    });
    if (!signed.signature) return queued;
    await storageClient.saveAnnotation({ ...signed, sync_status: 'local' } as SaveAnnotationInput);
    await storageClient.enqueueOutbox({
      id: `upsert:${note.id}`,
      group_id: groupId,
      annotation_id: note.id,
      op_type: 'upsert',
      payload_json: JSON.stringify(toWireAnnotation(withoutPlacing(signed))),
    });
    queued += 1;
  }
  try {
    window.localStorage.setItem(flag, authorId);
  } catch {
    // Looked at again next time; notes already repaired are left alone.
  }
  return queued;
}

/** Where a note sits in this reader's own copy. A friend's copy may differ, so it is never sent. */
export function withoutPlacing(note: VisibleAnnotation): Annotation {
  const {
    sync_status: _status,
    local_doc_hash: _doc,
    local_block_index: _block,
    local_start_offset: _start,
    local_end_offset: _end,
    local_continuation: _rest,
    resolution_status: _resolution,
    ...sent
  } = note;
  return sent;
}

/** Signs a note with this device's key, making one if needed. Unsigned when that is not possible. */
export async function signForCircle<T extends Annotation>(ann: T): Promise<T> {
  if (ann.signature || typeof storageClient.getDeviceIdentity !== 'function') return ann;
  try {
    let identity = await storageClient.getDeviceIdentity();
    if (!identity) {
      const pair = await generateSigningKeyPair();
      identity = {
        id: 'primary',
        public_jwk: pair.publicJwk,
        private_jwk: pair.privateJwk,
        fingerprint: pair.fingerprint,
        created_at: Date.now(),
      };
      await storageClient.saveDeviceIdentity(identity);
    }
    return {
      ...ann,
      signature: await signPayload(identity.private_jwk, annotationSigningPayload(ann)),
      signer_public_jwk: identity.public_jwk,
      // Only ever made alongside `signature`, so one key vouches for both.
      continuation_signature: ann.continuation?.length
        ? await signPayload(identity.private_jwk, continuationSigningPayload(ann))
        : undefined,
    };
  } catch {
    // Proceed unsigned if WebCrypto unavailable
    return ann;
  }
}

export function toWireAnnotation(ann: Annotation): SyncedAnnotationWire {
  const { continuation, continuation_signature, local_continuation, ...rest } =
    ann as Annotation & { local_continuation?: unknown };
  return {
    ...rest,
    waveform_peaks: ann.waveform_peaks ? Array.from(ann.waveform_peaks) : undefined,
    ...passageFields({ continuation, continuation_signature }),
  };
}

/**
 * What the server sees of an annotation in an encrypted circle. An explicit field list: quoted
 * text exists only inside the envelopes. The continuation gets one of its own, tied to its note,
 * so that an older app re-encrypting the note cannot lose it.
 */
export async function encryptAnnotationWire(
  key: CryptoKey,
  wire: SyncedAnnotationWire
): Promise<SyncedAnnotationWire> {
  const { continuation, continuation_signature, ...note } = wire;
  const rest = passageFields({ continuation, continuation_signature });
  const envelope = await encryptJson(key, note);
  return {
    id: wire.id,
    doc_hash: wire.doc_hash,
    group_id: wire.group_id,
    author_id: wire.author_id,
    type: wire.type,
    anchor: {
      ...wire.anchor,
      exact: '',
      prefix: '',
      suffix: '',
    },
    created_at: wire.created_at,
    // The server guards LWW on the outer HLC; it cannot read the envelope.
    ...(wire.hlc ? { hlc: wire.hlc } : {}),
    ...(wire.deleted_at ? { deleted_at: wire.deleted_at } : {}),
    e2ee: envelope,
    ...(rest.continuation && !wire.deleted_at
      ? {
          e2ee_continuation: await encryptJson(key, { id: wire.id, anchor: wire.anchor, ...rest }),
        }
      : {}),
  };
}

/**
 * Open an annotation from an encrypted circle; a plain one is returned as it came. Throws when
 * the note itself cannot be opened. A continuation that cannot be opened, or that belongs to
 * another note, is left out so that the note still arrives.
 */
export async function decryptAnnotationWire(
  key: CryptoKey,
  raw: SyncedAnnotationWire
): Promise<SyncedAnnotationWire> {
  if (!isEncryptedEnvelope(raw.e2ee)) return raw;
  const opened = await decryptJson<SyncedAnnotationWire>(key, raw.e2ee);
  // Older notes name the writer's device inside; the circle knows them by the id outside. The
  // signature still tells if that was changed on the way.
  const wire = { ...opened, author_id: raw.author_id ?? opened.author_id };
  if (wire.deleted_at || !isEncryptedEnvelope(raw.e2ee_continuation)) return wire;
  try {
    const rest = await decryptJson<Partial<SyncedAnnotationWire>>(key, raw.e2ee_continuation);
    if (rest.id !== wire.id || !isSameAnchorPosition(rest.anchor, wire.anchor)) return wire;
    return { ...wire, ...passageFields(rest) };
  } catch {
    return wire;
  }
}

/** How to open a circle's notes; undefined when this device has no key for it. */
export async function circleOpening(
  groupId: string
): Promise<((raw: SyncedAnnotationWire) => Promise<SyncedAnnotationWire>) | undefined> {
  if (typeof storageClient.getGroupKey !== 'function') return undefined;
  const keyB64 = await storageClient.getGroupKey({ group_id: groupId });
  if (!keyB64) return undefined;
  const key = await importGroupKey(keyB64);
  return (raw) => decryptAnnotationWire(key, raw);
}

/**
 * How to seal what leaves this device for a circle; empty when the circle is not encrypted.
 * Rejects when the key cannot be read, so that a caller keeps the note queued rather than
 * sending it in the clear.
 */
export async function circleSealing(
  groupId: string
): Promise<Pick<DrainOutboxOptions, 'encryptWire' | 'encryptBlob'>> {
  if (typeof storageClient.getGroupKey !== 'function') return {};
  const keyB64 = await storageClient.getGroupKey({ group_id: groupId });
  if (!keyB64) return {};
  const key = await importGroupKey(keyB64);
  return {
    encryptWire: (wire) => encryptAnnotationWire(key, wire),
    encryptBlob: (data) => encryptBytes(key, data),
  };
}

export interface DeletionWireOptions {
  /** Wall-clock time stamped on the tombstone as `deleted_at`. */
  now?: number;
  /**
   * Explicit HLC generator for the deletion (e.g. the shared per-device source the
   * caller already uses for annotation writes). Called with `now`.
   */
  nextHlc?: (nowMs: number) => string;
  /** An explicit deletion HLC, when the caller already minted one. */
  hlc?: string;
}

/**
 * What other readers are told about a deletion: that it happened, not what it said.
 *
 * The tombstone carries a fresh HLC — never the annotation's original HLC and never
 * one derived from `created_at` — from the one canonical local source, observed
 * past the annotation's own HLC. The result is therefore strictly greater
 * than the annotation's existing HLC, which is what makes the delete win LWW on the
 * server and makes a stale retried upsert lose to the tombstone. An explicit
 * `nextHlc`/`hlc` is honoured but still bumped past `ann.hlc` when it would not win.
 */
export function toDeletionWire(
  ann: Annotation,
  nowOrOptions: number | DeletionWireOptions = Date.now()
): SyncedAnnotationWire {
  const options: DeletionWireOptions =
    typeof nowOrOptions === 'number' ? { now: nowOrOptions } : nowOrOptions;
  const now = options.now ?? Date.now();
  let hlc: string;
  if (typeof options.nextHlc === 'function') {
    hlc = options.nextHlc(now);
  } else if (options.hlc) {
    hlc = options.hlc;
  } else {
    hlc = nextLocalHlcAbove(ann.hlc, now);
  }
  if (ann.hlc && hlc <= ann.hlc) {
    hlc = hlcStrictlyAfter(hlc, ann.hlc, now);
  }
  return {
    id: ann.id,
    doc_hash: ann.doc_hash,
    group_id: ann.group_id,
    author_id: ann.author_id,
    type: ann.type,
    anchor: ann.anchor,
    created_at: ann.created_at,
    deleted_at: now,
    hlc,
  };
}

const NOTE_TYPES = ['highlight', 'comment', 'voice', 'scribble'];

/** The note itself is broken, so no later attempt could store it. */
export class UnusableNoteError extends Error {}

/** The note may well be fine, but this device cannot read it for now. */
export class UnreadableNoteError extends Error {}

/** Throws unless the device can store the note. Storage would refuse it with less to say. */
function assertUsable(wire: SyncedAnnotationWire): void {
  // Storing a sealed note as it is would leave it blank for good.
  if (isEncryptedEnvelope(wire.e2ee)) throw new UnreadableNoteError('The note is still sealed');
  const complete =
    typeof wire.id === 'string' &&
    typeof wire.doc_hash === 'string' &&
    typeof wire.author_id === 'string' &&
    typeof wire.type === 'string' &&
    Number.isFinite(wire.created_at) &&
    (wire.body_text == null || typeof wire.body_text === 'string') &&
    isCompleteAnchor(wire.anchor);
  if (!complete) throw new UnusableNoteError(`Note ${String(wire.id)} is not complete`);
  if (!NOTE_TYPES.includes(wire.type)) {
    throw new UnreadableNoteError(`Notes of type ${wire.type} need a newer version of Marge`);
  }
}

/** Store one annotation received from the group, honouring deletions on either side. */
export async function applyInboundAnnotation(
  wire: SyncedAnnotationWire,
  doc: CanonicalDocument,
  groupId: string,
  ownIds: string[],
  storage: Pick<typeof storageClient, 'saveAnnotation' | 'deleteAnnotation' | 'restoreAnnotation'> &
    Partial<Pick<typeof storageClient, 'mergeReactionOps'>> &
    Partial<Pick<typeof storageClient, 'hasPendingDelete'>>
): Promise<void> {
  // Advance this device's canonical clock past anything inbound, so a later
  // local write (edit, delete, undo-restore) ticks strictly after what we saw.
  if (wire.hlc) {
    observeLocalHlc(wire.hlc);
  }
  if (wire.deleted_at) {
    await storage.deleteAnnotation(wire.id);
    return;
  }
  assertUsable(wire);
  const resolved = resolvePassage(wire.anchor, wire.continuation, doc);
  await storage.saveAnnotation({
    id: wire.id,
    doc_hash: wire.doc_hash,
    group_id: groupId,
    author_id: wire.author_id,
    type: wire.type,
    highlight_color: wire.highlight_color,
    anchor: wire.anchor,
    ...passageFields(wire),
    body_text: wire.body_text,
    audio_remote_url: wire.audio_remote_url,
    waveform_peaks: toWaveformUint8(wire.waveform_peaks),
    created_at: wire.created_at,
    parent_id: wire.parent_id,
    updated_at: wire.updated_at,
    hlc: wire.hlc,
    reactions: wire.reactions,
    transcript_text: wire.transcript_text,
    unlock_at_block: wire.unlock_at_block,
    unlock_chapter_title: wire.unlock_chapter_title,
    signature: wire.signature,
    signer_public_jwk: wire.signer_public_jwk,
    sync_status: 'synced',
    local_doc_hash: doc.cts_hash,
    ...localPassageFields(resolved),
  });
  if (Array.isArray(wire.reaction_ops) && wire.reaction_ops.length > 0 && storage.mergeReactionOps) {
    await storage.mergeReactionOps({ ops: wire.reaction_ops });
  }
  // Another reader may have undone a deletion. A deletion made here stands even if
  // the server never heard of it — including a delete still sitting in this
  // device's outbox, which a cursor-reset replay (pull from zero) would
  // otherwise resurrect until the delete drains. When hasPendingDelete is
  // unavailable, preserve the previous behaviour and restore.
  if (!ownIds.includes(wire.author_id)) {
    const pending = storage.hasPendingDelete
      ? await storage.hasPendingDelete({ annotation_id: wire.id }).catch(() => ({ pending: false }))
      : undefined;
    if (!pending?.pending) await storage.restoreAnnotation(wire.id);
  }
}

/**
 * Fetch the circle's annotations for one book and store each one locally.
 * Stops early when `isCancelled` says the caller has moved on. Throws when offline.
 *
 * No note holds up the ones after it. A broken one is passed over for good. One that cannot be
 * read or stored for now is fetched again next time: the cursor stays in front of it. Going over
 * the later notes again is harmless, since a save never takes away what is newer here.
 */
export async function pullGroupAnnotations(
  groupId: string,
  doc: CanonicalDocument,
  ownIds: string[],
  storage: Pick<typeof storageClient, 'saveAnnotation' | 'deleteAnnotation' | 'restoreAnnotation'> &
    Partial<Pick<typeof storageClient, 'getSyncCursor' | 'setSyncCursor'>> &
    Partial<Pick<typeof storageClient, 'hasPendingDelete'>>,
  isCancelled: () => boolean = () => false,
  decryptWire?: (wire: SyncedAnnotationWire) => Promise<SyncedAnnotationWire>
): Promise<number> {
  let remote: SyncedAnnotationWire[];
  let nextSeq: number | null = null;
  if (typeof storage.getSyncCursor === 'function') {
    const sinceSeq = await storage.getSyncCursor({ group_id: groupId }).catch(() => 0);
    const delta = await listGroupAnnotationsDelta(groupId, sinceSeq);
    remote = delta.annotations;
    nextSeq = delta.latest_seq;
  } else {
    remote = await listGroupAnnotations(groupId);
  }

  let applied = 0;
  let unsealed = 0;
  const notOpened: SyncedAnnotationWire[] = [];
  const again: SyncedAnnotationWire[] = [];
  const failures: unknown[] = [];
  for (const rawWire of remote) {
    if (isCancelled()) return applied;
    let wire = rawWire;
    if (isEncryptedEnvelope(rawWire.e2ee)) {
      try {
        if (!decryptWire) throw new UnreadableNoteError('This device does not have the key');
        wire = await decryptWire(rawWire);
        unsealed++;
      } catch {
        // That a note was deleted is not sealed.
        if (!rawWire.deleted_at) {
          notOpened.push(rawWire);
          continue;
        }
      }
    }
    try {
      await applyInboundAnnotation(wire, doc, groupId, ownIds, storage);
      applied++;
    } catch (error) {
      if (error instanceof UnusableNoteError) {
        console.warn('Passed over a circle note:', error.message);
        continue;
      }
      again.push(rawWire);
      if (!(error instanceof UnreadableNoteError)) failures.push(error);
    }
  }
  // A key that opens other notes is the right one, so what it cannot open is damaged.
  if (unsealed === 0) again.push(...notOpened);
  if (nextSeq !== null && again.length > 0) {
    // Without a sequence number the place is unknown, and the cursor stays where it was.
    nextSeq = Math.min(nextSeq, ...again.map((wire) => (wire.seq ?? 0) - 1));
  }
  if (!isCancelled() && nextSeq !== null && nextSeq > 0 && typeof storage.setSyncCursor === 'function') {
    await storage.setSyncCursor({ group_id: groupId, last_seq: nextSeq }).catch(() => {});
  }
  if (failures.length > 0) throw failures[0];
  return applied;
}

export interface GroupSyncPullSequencerDeps {
  /** One real delta pull (`pullGroupAnnotations` in the app). */
  pullOnce: () => Promise<void>;
  /**
   * Zero the durable sync cursors (`storageClient.resetSyncCursors` in the
   * app). Awaited at the loop boundary and guarded by the sequencer, so a
   * rejection (worker unavailable) never blocks the pull that follows.
   */
  resetCursors: () => Promise<void>;
  /** Runs before each pull (await the group key in the app). */
  beforePull?: () => Promise<void> | void;
  /** Runs after each successful pull (annotations-updated + voice prefetch in the app). */
  afterPull?: () => Promise<void> | void;
  isCancelled?: () => boolean;
}

export interface GroupSyncPullSequencer {
  /** Run a pull now, or queue one trailing pull if a pull is already active. */
  runPull: () => Promise<void>;
  /**
   * A cursors-reset arrived (an unblock zeroed the cursors and announced
   * it): guarantee a reset is applied at the next loop boundary, after any
   * in-flight pull's cursor write, and that a pull then starts from zero.
   */
  requestResetPull: () => Promise<void>;
}

/**
 * Pull/reset sequencing for `useGroupSync`, extracted so the race below is
 * unit-testable without mounting the React effect.
 *
 * The race: `removeBlockedUser` zeroes the durable cursors and dispatches
 * `SYNC_CURSORS_RESET`. If a pull is already in flight, that pull had
 * already read the old cursor (and fetched its filtered delta), so when it
 * finishes it calls `setSyncCursor(oldLatest)` — landing *after* the
 * reset and re-advancing the cursor past the filtered rows. A trailing
 * pull queued by the event would then start from the advanced cursor and
 * the blocked-author notes would still be lost. Preventing concurrent
 * pulls alone does not fix this; the reset itself must be re-applied.
 *
 * So resets are generation-stamped: every `requestResetPull` increments
 * the generation. The loop applies any unapplied generation by awaiting
 * `resetCursors()` immediately before a pull — after the previous pull
 * has fully settled, cursor write included. A reset arriving while idle
 * therefore resets before the pull it triggers; a reset arriving mid-pull
 * resets at the boundary and the trailing pull starts from zero. The
 * `finally` re-check covers a reset requested in the window as the loop
 * ends: it schedules another run instead of being lost. (The reset in
 * `SafetyActions` remains the durable one for when no reader is open;
 * this re-application only orders the in-reader replay.)
 */
export function createGroupSyncPullSequencer(
  deps: GroupSyncPullSequencerDeps
): GroupSyncPullSequencer {
  let activePull: Promise<void> | null = null;
  let pullQueued = false;
  let resetGeneration = 0;
  let appliedResetGeneration = 0;

  const hasPendingReset = () => resetGeneration > appliedResetGeneration;
  const isCancelled = () => deps.isCancelled?.() ?? false;

  async function pullLoop(): Promise<void> {
    try {
      do {
        pullQueued = false;
        try {
          if (deps.beforePull) await deps.beforePull();
          if (isCancelled()) break;
          if (hasPendingReset()) {
            // Claim this generation before awaiting: a reset arriving
            // during the await increments the generation again and is
            // applied at the next boundary, after this pull's write.
            appliedResetGeneration = resetGeneration;
            try {
              await deps.resetCursors();
            } catch {
              // Guarded: proceed to the pull from whatever cursor stands.
            }
            if (isCancelled()) break;
          }
          await deps.pullOnce();
          if (isCancelled()) break;
          if (deps.afterPull) await deps.afterPull();
        } catch {
          // Offline / server unavailable; local cache remains active
        }
      } while ((pullQueued || hasPendingReset()) && !isCancelled());
    } finally {
      activePull = null;
      // A request that landed in the finally window (after the loop-exit
      // check above) must schedule another run rather than be lost.
      if ((pullQueued || hasPendingReset()) && !isCancelled()) {
        void ensureStarted();
      }
    }
  }

  function ensureStarted(): Promise<void> {
    if (activePull) return activePull;
    activePull = pullLoop();
    return activePull;
  }

  return {
    runPull: () => {
      if (activePull) {
        pullQueued = true;
        return activePull;
      }
      return ensureStarted();
    },
    requestResetPull: () => {
      resetGeneration += 1;
      if (activePull) {
        pullQueued = true;
        return activePull;
      }
      return ensureStarted();
    },
  };
}

export function useGroupSync({
  doc,
  groupId,
  userId,
  highWaterBlock,
  currentBlock,
  onAnnotationsUpdated,
  onHostFocus,
  onLaserHighlight,
  onWebRtcSignal,
  onStageControl,
  onUpgradeRequired,
  onJoinBlocked,
  onCircleFull,
  progressPctRef,
  onMemberRemoved,
  onRequireAuth,
  live = false,
}: UseGroupSyncOptions) {
  const [groupMeta, setGroupMeta] = useState<GroupMeta | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<SocketStatus>('offline');
  const [roster, setRoster] = useState<Roster>({});
  const [onlineUserIds, setOnlineUserIds] = useState<string[]>([]);
  const [hasE2eeKey, setHasE2eeKey] = useState(false);
  /** The last Lounge message seen over the socket, for the always-open Chapter Lounge. */
  const [lastLoungeMessage, setLastLoungeMessage] = useState<GroupMessage | null>(null);
  const cryptoKeyRef = useRef<CryptoKey | null>(null);
  // Every user id in the circle's member list, named or not, so an unnamed member is not "unknown".
  const membersSeenRef = useRef<Set<string>>(new Set());
  const rosterThrottleRef = useRef<{ at: number; timer: number | null }>({ at: 0, timer: null });
  // The group the latest roster request was made for; stale answers are dropped.
  const rosterGroupRef = useRef(groupId);
  rosterGroupRef.current = groupId;
  // Last profile announced to the circle, so it is sent once per change rather than per connect.
  const announcedProfileRef = useRef<string | null>(null);

  const socketRef = useRef<GroupSyncSocket | null>(null);
  const docRef = useRef<CanonicalDocument | null>(doc);
  docRef.current = doc;
  const onAnnotationsUpdatedRef = useRef(onAnnotationsUpdated);
  onAnnotationsUpdatedRef.current = onAnnotationsUpdated;
  const onHostFocusRef = useRef(onHostFocus);
  onHostFocusRef.current = onHostFocus;
  const onLaserRef = useRef(onLaserHighlight);
  onLaserRef.current = onLaserHighlight;
  const onWebRtcRef = useRef(onWebRtcSignal);
  onWebRtcRef.current = onWebRtcSignal;
  const onStageControlRef = useRef(onStageControl);
  onStageControlRef.current = onStageControl;
  const onUpgradeRequiredRef = useRef(onUpgradeRequired);
  onUpgradeRequiredRef.current = onUpgradeRequired;
  const onJoinBlockedRef = useRef(onJoinBlocked);
  onJoinBlockedRef.current = onJoinBlocked;
  const onCircleFullRef = useRef(onCircleFull);
  onCircleFullRef.current = onCircleFull;
  const onMemberRemovedRef = useRef(onMemberRemoved);
  onMemberRemovedRef.current = onMemberRemoved;
  const onRequireAuthRef = useRef(onRequireAuth);
  onRequireAuthRef.current = onRequireAuth;
  // Once per group until a pull succeeds, shared by the pull and drain paths
  // so their retries cannot spam the sign-in sheet.
  const authThrottleRef = useRef<AuthRequiredThrottle | null>(null);
  if (!authThrottleRef.current) authThrottleRef.current = createAuthRequiredThrottle();
  const notifyAuthRequired = useCallback((error: unknown, forGroupId: string) => {
    authThrottleRef.current?.notifyIfAuthRequired(error, forGroupId, onRequireAuthRef.current);
  }, []);

  const isSyncedGroup = Boolean(groupId && groupId !== DEFAULT_GROUP_ID);

  const runVoicePrefetch = useCallback(async () => {
    const currentDoc = docRef.current;
    if (!currentDoc || !isSyncedGroup) return;
    try {
      const items = await storageClient.getUpcomingVoicePrefetch({
        local_doc_hash: currentDoc.cts_hash,
        group_id: groupId,
        lookahead_blocks: live ? 15 : VOICE_LOOKAHEAD_BLOCKS,
      });
      let cachedAny = false;
      for (const item of items) {
        try {
          const key = cryptoKeyRef.current;
          await cacheVoiceBlob(
            item.annotation_id,
            item.audio_remote_url,
            key ? (buf) => decryptBytes(key, buf) : undefined
          );
          cachedAny = true;
        } catch {
          // Skip unavailable audio blob
        }
      }
      if (cachedAny) {
        onAnnotationsUpdatedRef.current();
      }
    } catch {
      // Ignore prefetch errors
    }
  }, [groupId, isSyncedGroup, live]);

  const commitInboundAnnotation = useCallback(
    async (rawWire: SyncedAnnotationWire) => {
      const currentDoc = docRef.current;
      if (!currentDoc) return;
      let wire = rawWire;
      if (cryptoKeyRef.current) {
        try {
          wire = await decryptAnnotationWire(cryptoKeyRef.current, rawWire);
        } catch {
          return;
        }
      }
      await applyInboundAnnotation(
        wire,
        currentDoc,
        groupId,
        [userId, ...getOwnUserIds()],
        storageClient
      ).catch(() => {
        // The next pull fetches it again if it can be stored at all.
      });
    },
    [groupId, userId]
  );

  const refreshRoster = useCallback(async () => {
    if (!isSyncedGroup) return;
    const requestedGroup = groupId;
    try {
      const members = await fetchGroupMembers(requestedGroup);
      if (rosterGroupRef.current !== requestedGroup) return;
      membersSeenRef.current = new Set(members.map((member) => member.user_id));
      const next = rosterFromMembers(members);
      setRoster(next);
      rememberVisit(requestedGroup, { roster: next });
    } catch {
      // Keep the last known roster when offline
    }
  }, [groupId, isSyncedGroup]);

  const announceProfile = useCallback(async () => {
    const profile = getProfile();
    if (!profile || !isSyncedGroup) return;
    const key = whoAmI(groupId, userId);
    if (announcedProfileRef.current === key) return;
    try {
      await putMember(groupId, userId, profile);
      announcedProfileRef.current = key;
      void refreshRoster();
    } catch (err) {
      if (
        err instanceof Error &&
        'code' in err &&
        (err as { code?: string }).code === 'CIRCLE_FULL'
      ) {
        const body = (err as { body?: Record<string, unknown> }).body;
        onCircleFullRef.current?.({
          memberCount:
            typeof body?.member_count === 'number' ? body.member_count : undefined,
          maxMembers:
            typeof body?.max_members === 'number' ? body.max_members : undefined,
          hostName: typeof body?.host_name === 'string' ? body.host_name : undefined,
        });
      }
      // Retried on the next connect
    }
  }, [groupId, userId, isSyncedGroup, refreshRoster]);

  const refreshGroupMeta = useCallback(async () => {
    if (!isSyncedGroup) {
      setGroupMeta(null);
      return null;
    }
    try {
      const meta = await getGroup(groupId);
      setGroupMeta(meta);
      // The invite and the manuscript key are never needed from here.
      rememberVisit(groupId, { meta: { ...meta, invite_token: null, author_epub_key: null } });
      return meta;
    } catch {
      return null;
    }
  }, [groupId, isSyncedGroup]);

  // Asks for a roster refetch at most once per window; the last request in a burst is kept.
  const requestRosterRefresh = useCallback(() => {
    const throttle = rosterThrottleRef.current;
    if (throttle.timer !== null) return;
    const run = () => {
      throttle.timer = null;
      throttle.at = Date.now();
      void refreshRoster();
    };
    const wait = throttle.at + ROSTER_REFETCH_MS - Date.now();
    if (wait <= 0) run();
    else throttle.timer = window.setTimeout(run, wait);
  }, [refreshRoster]);

  // A circle's roster and presence belong to that circle only.
  useEffect(() => {
    setRoster(live || !isSyncedGroup ? {} : readVisit(groupId).roster);
    setOnlineUserIds([]);
    membersSeenRef.current = new Set();
    rosterThrottleRef.current = { at: 0, timer: null };
    // Otherwise it comes with the first sync, if one is needed at all.
    if (live) void refreshRoster();
    return () => {
      const timer = rosterThrottleRef.current.timer;
      if (timer !== null) window.clearTimeout(timer);
      rosterThrottleRef.current = { at: 0, timer: null };
    };
  }, [refreshRoster, live, groupId, isSyncedGroup]);

  // Opening a circle's book counts as having seen its notes.
  useEffect(() => {
    if (!isSyncedGroup) return;
    return () => setLastViewedNotesAt(groupId, Date.now());
  }, [groupId, isSyncedGroup]);

  const drainOutbox = useCallback(async (): Promise<{ sent: number; failed: number }> => {
    if (!isSyncedGroup) return { sent: 0, failed: 0 };
    // Asked for on every drain: the key ref is empty until it has loaded.
    const sealing = await circleSealing(groupId).catch(() => null);
    if (!sealing) return { sent: 0, failed: 1 };
    return drainGroupOutbox({
      groupId,
      storage: storageClient,
      media: mediaClient,
      pushAnnotation: async (pushGroupId, wire) => {
        try {
          return await pushGroupAnnotation(pushGroupId, wire);
        } catch (error) {
          // 401 only (403/404 are not sign-in-fixable); rethrow so the
          // outbox backs off and retries as usual.
          notifyAuthRequired(error, groupId);
          throw error;
        }
      },
      uploadBlob,
      broadcast: (wire) => socketRef.current?.send('ANNOTATION_UPSERT', wire),
      ...sealing,
    }).catch(() => ({ sent: 0, failed: 1 }));
  }, [groupId, isSyncedGroup, notifyAuthRequired]);

  useEffect(() => {
    if (!live || !isSyncedGroup || typeof window === 'undefined') return;
    const handleOnline = () => {
      void drainOutbox();
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [live, isSyncedGroup, drainOutbox]);

  /** The reader's place, kept until it has been sent. */
  const unsentProgressRef = useRef<{ block: number; send: () => Promise<void> } | null>(null);
  const sendProgress = useCallback(async (alone = false) => {
    const unsent = unsentProgressRef.current;
    if (!unsent) return;
    unsentProgressRef.current = null;
    try {
      await unsent.send();
      // Going along with a sync that is under way costs nothing, so it does not count.
      const aloneAt = alone ? Date.now() : (readVisit(groupId).place?.aloneAt ?? 0);
      rememberVisit(groupId, { place: { block: unsent.block, aloneAt } });
    } catch {
      unsentProgressRef.current ??= unsent;
    }
  }, [groupId]);
  const exchangeRef = useRef<CircleExchange | null>(null);

  useEffect(() => {
    if (!doc || !isSyncedGroup) {
      setGroupMeta(null);
      setConnectionStatus('offline');
      setLastLoungeMessage(null);
      return;
    }

    let cancelled = false;

    const loadKey =
      typeof storageClient.getGroupKey === 'function'
        ? storageClient
            .getGroupKey({ group_id: groupId })
            .then(async (b64) => {
              if (cancelled) return;
              if (b64) {
                cryptoKeyRef.current = await importGroupKey(b64);
                setHasE2eeKey(true);
              } else {
                cryptoKeyRef.current = null;
                setHasE2eeKey(false);
              }
            })
            .catch(() => {
              cryptoKeyRef.current = null;
              setHasE2eeKey(false);
            })
        : Promise.resolve();

    if (live) void refreshGroupMeta();
    else setGroupMeta(readVisit(groupId).meta);

    let pulledBefore = false;
    let pulled = false;
    const leaveCircle = (archived: boolean) => {
      if (docRef.current) {
        if (archived) keepArchivedMargin(docRef.current.cts_hash, groupId);
        else clearSavedGroupForDoc(docRef.current.cts_hash);
      }
      onMemberRemovedRef.current?.(groupId);
    };

    // One pull at a time, shared by the initial pull and the cursors-reset
    // rerun below. The sequencer also re-applies a reset at the loop
    // boundary: a reset arriving mid-pull is zeroed again after that
    // pull's setSyncCursor lands, so the trailing pull starts from zero
    // instead of from the cursor the in-flight pull just re-advanced.
    const pullSequencer = createGroupSyncPullSequencer({
      beforePull: async () => {
        await loadKey;
        if (cancelled || !live) return;
        void drainOutbox();
      },
      resetCursors: async () => {
        if (typeof storageClient.resetSyncCursors === 'function') {
          await storageClient.resetSyncCursors();
        }
      },
      pullOnce: async () => {
        try {
          await pullGroupAnnotations(
            groupId,
            doc,
            [userId, ...getOwnUserIds()],
            storageClient,
            () => cancelled,
            cryptoKeyRef.current
              ? async (rawWire) =>
                  cryptoKeyRef.current
                    ? await decryptAnnotationWire(cryptoKeyRef.current, rawWire)
                    : rawWire
              : undefined
          );
          pulled = true;
          pulledBefore = true;
        } catch (error) {
          const code = error instanceof ApiError ? error.code : undefined;
          // Before the first pull it can also mean that joining is still under way.
          const removed = code === 'NOT_A_MEMBER' && pulledBefore;
          const archived = code === 'CIRCLE_ARCHIVED';
          if (!live && !cancelled && (archived || removed)) leaveCircle(archived);
          // 401 only; rethrow so the pull sequencer keeps swallowing
          // offline/server failures exactly as before.
          notifyAuthRequired(error, groupId);
          // The notes that did arrive are shown all the same.
          onAnnotationsUpdatedRef.current();
          throw error;
        }
      },
      afterPull: async () => {
        // A pull just succeeded: a later 401 may prompt again.
        authThrottleRef.current?.reset(groupId);
        onAnnotationsUpdatedRef.current();
        const repaired = await repairSignatures(groupId, doc.cts_hash, userId).catch(() => 0);
        if (repaired > 0 && !cancelled) {
          onAnnotationsUpdatedRef.current();
          void drainOutbox();
        }
        await runVoicePrefetch();
      },
      isCancelled: () => cancelled,
    });

    // An unblock resets the durable cursors to zero (see SafetyActions);
    // rerun the delta pull from there for this doc/group — same ownIds,
    // storage and decrypt path as the initial pull — without touching
    // the socket. The sequencer re-applies the reset at the boundary if
    // a pull is in flight (its cursor write would otherwise undo the
    // zeroing); offline failures are swallowed by the sequencer.
    const onSyncCursorsReset = () => {
      void pullSequencer.requestResetPull();
    };
    window.addEventListener(SYNC_CURSORS_RESET, onSyncCursorsReset);

    if (!live) {
      let syncedAt = 0;
      let triedAt = 0;
      let failures = 0;
      /** The Circle's marker as of the last sync; null when it could not be read. */
      let seenNews: string | null = null;
      let newsAskedAt = 0;
      let newsTimer: number | null = null;
      const readNews = () => {
        newsAskedAt = Date.now();
        return fetchCircleNews(groupId).catch(() => null);
      };
      let running: Promise<void> | null = null;
      let metaAsked = false;
      let timer: number | null = null;
      const isStale = () => failures > 0 || Date.now() - syncedAt >= CIRCLE_STALE_MS;

      const after = (ms: number) => {
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = null;
          // A sync that is already under way may have missed what this one was for.
          if (running) after(ms);
          else if (document.visibilityState !== 'hidden') void exchange();
        }, ms);
      };
      /** One visit to the server: everything waiting goes out, everything new comes in. */
      const exchange = (): Promise<void> => {
        if (running) return running;
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        running = (async () => {
          setConnectionStatus('connecting');
          pulled = false;
          triedAt = Date.now();
          await loadKey;
          await announceProfile();
          if (!metaAsked) {
            metaAsked = true;
            void refreshGroupMeta();
          }
          // Read before the notes are fetched, so one saved in between still counts as new.
          let news = await readNews();
          const [{ sent, failed: unsent }] = await Promise.all([
            drainOutbox(),
            sendProgress(),
            pullSequencer.runPull(),
          ]);
          if (sent > 0 && pulled && !cancelled) {
            // This device's own notes moved the marker. Catching up now, while the server is
            // awake, keeps them from waking it again as if they were news.
            pulled = false;
            news = await readNews();
            await pullSequencer.runPull();
          }
          if (cancelled) return;
          if (pulled) seenNews = news;
          void refreshRoster();
          if (pulled) syncedAt = Date.now();
          setConnectionStatus(pulled ? 'connected' : 'offline');
          if (pulled && unsent === 0) {
            failures = 0;
            if (news !== null) {
              rememberVisit(groupId, {
                at: Date.now(),
                marker: news,
                cursor: await syncCursor(groupId),
                who: announcedProfileRef.current ?? '',
              });
            }
          } else if (navigator.onLine !== false && failures < RETRY_DELAYS_MS.length) {
            after(RETRY_DELAYS_MS[failures++]);
          } else {
            failures += 1;
          }
        })().finally(() => {
          running = null;
        });
        return running;
      };
      /** True when Cloudflare says nothing has changed since the last full sync, and nothing waits here. */
      const isQuiet = async (): Promise<boolean> => {
        const last = readVisit(groupId);
        if (failures > 0 || last.marker === null || !isRecent(last.at, FULL_VISIT_MS)) return false;
        if (last.who !== whoAmI(groupId, userId)) return false;
        const [cursor, waiting] = await Promise.all([syncCursor(groupId), hasOutgoing(groupId)]);
        if (waiting || cursor !== last.cursor) return false;
        const news = await readNews();
        if (news !== last.marker) return false;
        seenNews = news;
        return true;
      };
      let checking = false;
      /** Opening and coming back: the server is woken only if there is something to bring or fetch. */
      const catchUp = async () => {
        if (running || checking) return;
        checking = true;
        const quiet = await isQuiet().catch(() => false);
        checking = false;
        if (cancelled || running) return;
        if (!quiet) {
          void exchange();
          return;
        }
        syncedAt = Date.now();
        setConnectionStatus('connected');
      };
      const ifStale = () => {
        if (isStale()) void catchUp();
      };
      const checkNews = async () => {
        newsTimer = null;
        // A sync that is under way or due soon brings the news along.
        if (running || timer !== null || document.visibilityState === 'hidden') return;
        // The server is having trouble: the retries above decide when to ask again.
        if (failures > 0 && Date.now() - triedAt < CIRCLE_STALE_MS) return;
        const news = await readNews();
        if (cancelled) return;
        if (news === null ? isStale() : news !== seenNews) void exchange();
      };
      /** Asks now, or once two minutes have passed. Without page turns nothing is asked. */
      const pageTurned = () => {
        if (syncedAt === 0 || newsTimer !== null) return;
        const wait = Math.max(0, newsAskedAt + NEWS_CHECK_MS - Date.now());
        newsTimer = window.setTimeout(() => void checkNews(), wait);
      };
      const send = () => {
        const { place } = readVisit(groupId);
        const unsent = unsentProgressRef.current;
        // A new place alone wakes the server at most twice a day. Otherwise it goes with the notes.
        if (
          unsent &&
          unsent.block !== place?.block &&
          !isRecent(place?.aloneAt ?? 0, PLACE_ALONE_MS)
        ) {
          void sendProgress(true);
        }
        void drainOutbox().then(({ sent, failed }) => {
          if (sent > 0) void sendProgress();
          // Tried again as soon as the reader is back.
          if (failed > 0) failures = Math.max(failures, 1);
        });
      };
      const onVisibility = () => {
        if (document.visibilityState !== 'hidden') {
          ifStale();
          pageTurned();
          return;
        }
        // The device may not wake this page again, so nothing waits for its timer.
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        send();
      };

      exchangeRef.current = {
        now: exchange,
        soon: () => {
          // The first sync is about to take it along.
          if (syncedAt > 0 || timer === null) after(SEND_DELAY_MS);
        },
        pageTurned,
      };
      timer = window.setTimeout(() => {
        timer = null;
        if (document.visibilityState !== 'hidden') void catchUp();
      }, OPEN_DELAY_MS);
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('online', ifStale);
      return () => {
        cancelled = true;
        exchangeRef.current = null;
        if (timer !== null) window.clearTimeout(timer);
        if (newsTimer !== null) window.clearTimeout(newsTimer);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('online', ifStale);
        window.removeEventListener(SYNC_CURSORS_RESET, onSyncCursorsReset);
        send();
      };
    }

    void pullSequencer.runPull();

    let connectedBefore = false;
    const socket = new GroupSyncSocket(
      groupId,
      userId,
      (msg) => {
        if (msg.type === 'ANNOTATION_UPSERT') {
          const payload = msg.payload as SyncedAnnotationWire;
          if (!payload?.id) return;
          void commitInboundAnnotation(payload).then(() => {
            onAnnotationsUpdatedRef.current();
            if (payload.type === 'voice') {
              void runVoicePrefetch();
            }
          });
        } else if (msg.type === 'HOST_FOCUS') {
          const focus = msg.payload as HostFocusPayload;
          // Someone following their host may not touch the screen for a long time.
          noteReaderActivity();
          if (focus && typeof focus.chapterIndex === 'number') {
            onHostFocusRef.current(focus);
          }
        } else if (msg.type === 'PRESENCE') {
          const presence = msg.payload as PresencePayload | undefined;
          setOnlineUserIds(Array.isArray(presence?.online) ? presence.online : []);
          void refreshRoster();
        } else if (msg.type === 'PROGRESS_UPDATE') {
          if (msg.userId !== userId && !membersSeenRef.current.has(msg.userId)) {
            requestRosterRefresh();
          }
        } else if (msg.type === 'LASER_HIGHLIGHT') {
          noteReaderActivity();
          onLaserRef.current?.(msg.payload as LaserHighlightPayload);
        } else if (msg.type === 'WEBRTC_SIGNAL') {
          onWebRtcRef.current?.(msg.userId, msg.payload as WebRtcSignalPayload);
        } else if (msg.type === 'STAGE_CONTROL') {
          const control = msg.payload as StageControlPayload | undefined;
          if (control && typeof control.action === 'string') {
            onStageControlRef.current?.(msg.userId, control);
          }
        } else if (msg.type === 'ERROR') {
          if (msg.code === 'AUTH_REQUIRED' || msg.code === 'NOT_A_MEMBER') {
            // The socket backs off on its own; the HTTP pull's 401 drives the sign-in prompt.
            return;
          }
          if (msg.code === 'CIRCLE_ARCHIVED' || msg.code === 'BANNED_FROM_CIRCLE') {
            leaveCircle(msg.code === 'CIRCLE_ARCHIVED');
            socketRef.current?.close();
          } else if (msg.code) {
            onUpgradeRequiredRef.current?.(msg.code);
          }
        } else if (msg.type === 'MEMBER_REMOVED') {
          const removedId = (msg.payload as { userId?: unknown } | undefined)?.userId;
          if (
            typeof removedId === 'string' &&
            (removedId === userId || getOwnUserIds().includes(removedId))
          ) {
            if (docRef.current) clearSavedGroupForDoc(docRef.current.cts_hash);
            onMemberRemovedRef.current?.(groupId);
            socketRef.current?.close();
          }
          void refreshRoster();
        } else if (msg.type === 'JOIN_BLOCKED') {
          onJoinBlockedRef.current?.(
            msg.payload as {
              displayName: string;
              memberCount: number;
              maxMembers: number;
            }
          );
        } else if (msg.type === 'LOUNGE_MESSAGE') {
          const message = msg.payload as GroupMessage | undefined;
          if (message?.id) setLastLoungeMessage(message);
        }
      },
      (status) => {
        setConnectionStatus(status);
        if (status === 'connected') {
          void announceProfile();
          void drainOutbox();
          // The server does not replay what was sent while this device was away.
          if (connectedBefore) void pullSequencer.runPull();
          connectedBefore = true;
        }
      }
    );
    socketRef.current = socket;
    const stopWatching = onReaderActive((active) => (active ? socket.resume() : socket.pause()));

    return () => {
      cancelled = true;
      window.removeEventListener(SYNC_CURSORS_RESET, onSyncCursorsReset);
      stopWatching();
      socket.close();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
    };
  }, [
    doc,
    groupId,
    userId,
    isSyncedGroup,
    refreshGroupMeta,
    refreshRoster,
    requestRosterRefresh,
    announceProfile,
    drainOutbox,
    commitInboundAnnotation,
    runVoicePrefetch,
    sendProgress,
    live,
  ]);

  useEffect(() => {
    if (!doc || !isSyncedGroup) return;
    const chapterOf = (blockIndex: number) =>
      doc.blocks.find((block) => block.block_index === blockIndex)?.chapter_index;
    if (!live) {
      const profile = getProfile();
      const chapter_index = chapterOf(highWaterBlock);
      unsentProgressRef.current = {
        block: highWaterBlock,
        send: () =>
          pushProgress(groupId, userId, highWaterBlock, doc.total_blocks, {
            progress_pct: progressPctRef?.current ?? undefined,
            chapter_index,
            cts_hash: doc.cts_hash,
            display_name: profile?.display_name,
            color: profile?.color,
          }),
      };
      return;
    }
    const timer = window.setTimeout(() => {
      const profile = getProfile();
      const chapterIndex = chapterOf(highWaterBlock);
      void pushProgress(groupId, userId, highWaterBlock, doc.total_blocks, {
        progress_pct: progressPctRef?.current ?? undefined,
        chapter_index: chapterIndex,
        cts_hash: doc.cts_hash,
        display_name: profile?.display_name,
        color: profile?.color,
      }).catch(() => {});
      socketRef.current?.send('PROGRESS_UPDATE', {
        high_water_block: highWaterBlock,
        total_blocks: doc.total_blocks,
      });
      void runVoicePrefetch();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [doc, groupId, userId, highWaterBlock, isSyncedGroup, runVoicePrefetch, progressPctRef, live]);

  const pageBlock = currentBlock ?? highWaterBlock;
  useEffect(() => {
    exchangeRef.current?.pageTurned();
  }, [pageBlock]);

  /** Notes are already safe on this device; without a live feature they go out in a batch. */
  const sendNotes = useCallback(async () => {
    if (live) await drainOutbox();
    else if (exchangeRef.current) exchangeRef.current.soon();
    else await drainOutbox();
  }, [live, drainOutbox]);

  const syncNow = useCallback(() => exchangeRef.current?.now() ?? Promise.resolve(), []);

  // One send at a time per annotation, so an undo cannot overtake a slow audio upload.
  const sendQueueRef = useRef(new Map<string, Promise<void>>());
  const inOrder = useCallback((id: string, send: () => Promise<void>) => {
    const next = (sendQueueRef.current.get(id) ?? Promise.resolve()).then(send).catch(() => {
      // Keep local state intact if offline
    });
    sendQueueRef.current.set(id, next);
    return next;
  }, []);

  const syncOutgoingDeletion = useCallback(
    (ann: Annotation) => {
      if (!isSyncedGroup || isElsewhere(ann, groupId)) return Promise.resolve();
      return inOrder(ann.id, async () => {
        // The canonical local source (same counter creation/replies/reactions
        // tick), advanced past the annotation's HLC so the tombstone wins LWW.
        const wire = toDeletionWire(
          { ...ann, group_id: groupId },
          { nextHlc: (nowMs) => nextLocalHlcAbove(ann.hlc, nowMs) }
        );
        if (typeof storageClient.enqueueOutbox === 'function') {
          await storageClient.enqueueOutbox({
            id: `del:${ann.id}`,
            group_id: groupId,
            annotation_id: ann.id,
            op_type: 'delete',
            payload_json: JSON.stringify(wire),
          });
          await sendNotes();
        } else {
          await pushGroupAnnotation(groupId, wire);
          socketRef.current?.send('ANNOTATION_UPSERT', wire);
        }
      });
    },
    [groupId, isSyncedGroup, inOrder, sendNotes]
  );

  const syncOutgoingAnnotation = useCallback(
    (ann: Annotation) => {
      if (!isSyncedGroup || isElsewhere(ann, groupId)) return Promise.resolve();
      return inOrder(ann.id, async () => {
        const signedAnn = await signForCircle(asCircleAuthor(ann, groupId));
        const wire = toWireAnnotation({
          ...signedAnn,
          group_id: groupId,
        });
        if (typeof storageClient.enqueueOutbox === 'function') {
          await storageClient.enqueueOutbox({
            id: `upsert:${ann.id}`,
            group_id: groupId,
            annotation_id: ann.id,
            op_type: 'upsert',
            payload_json: JSON.stringify(wire),
          });
          await sendNotes();
        } else {
          let remoteUrl = ann.audio_remote_url;
          if (ann.type === 'voice' && ann.audio_opfs_path && !remoteUrl) {
            const { buffer } = await mediaClient.readAudioBlob(ann.audio_opfs_path);
            const blobKey = `voice_${ann.id}.opus`;
            const uploaded = await uploadBlob(blobKey, buffer, 'audio/ogg', groupId);
            remoteUrl = uploaded.url;
          }
          const directWire = toWireAnnotation({
            ...ann,
            group_id: groupId,
            audio_remote_url: remoteUrl,
          });
          await pushGroupAnnotation(groupId, directWire);
          socketRef.current?.send('ANNOTATION_UPSERT', directWire);
        }
      });
    },
    [groupId, isSyncedGroup, inOrder, sendNotes]
  );

  const broadcastHostFocus = useCallback(
    (payload: HostFocusPayload) => {
      if (!isSyncedGroup) return;
      socketRef.current?.send('HOST_FOCUS', payload);
    },
    [isSyncedGroup]
  );

  const sendWs = useCallback(
    (
      type: 'LASER_HIGHLIGHT' | 'WEBRTC_SIGNAL' | 'STAGE_CONTROL',
      payload: unknown
    ) => {
      if (!isSyncedGroup) return false;
      return socketRef.current?.send(type, payload) ?? false;
    },
    [isSyncedGroup]
  );

  // Presence without this device's own ids: the list the reader shows as "others reading".
  const ownReaderIds = new Set([userId, ...getOwnUserIds()]);
  const othersOnlineUserIds = onlineUserIds.filter((id) => !ownReaderIds.has(id));

  return {
    groupMeta,
    connectionStatus,
    roster,
    onlineUserIds,
    othersOnlineUserIds,
    isSyncedGroup,
    hasE2eeKey,
    lastLoungeMessage,
    refreshGroupMeta,
    syncNow,
    syncOutgoingAnnotation,
    syncOutgoingDeletion,
    broadcastHostFocus,
    sendWs,
  };
}
