import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  importGroupKey,
  isEncryptedEnvelope,
} from '../core/e2ee';
import { resolveEditionAnchor } from '../core/editionMatcher';
import { generateSigningKeyPair, signPayload } from '../core/signing';
import type { Annotation, CanonicalDocument } from '../core/types';
import {
  clearSavedGroupForDoc,
  fetchGroupMembers,
  getGroup,
  getOwnUserIds,
  getProfile,
  type GroupMessage,
  type GroupMeta,
  GroupSyncSocket,
  type HostFocusPayload,
  type LaserHighlightPayload,
  listGroupAnnotations,
  listGroupAnnotationsDelta,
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
import { drainGroupOutbox } from '../workers/outboxDrainer';
import { mediaClient, storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID } from './readerHelpers';
import { cacheVoiceBlob } from './voiceCache';

interface UseGroupSyncOptions {
  doc: CanonicalDocument | null;
  groupId: string;
  userId: string;
  highWaterBlock: number;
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
  /** This reader was removed from the Circle (kicked or banned) or it was archived. */
  onMemberRemoved?: (groupId: string) => void;
}

/** At most one unknown-reader roster refetch per group in this window; a trailing call catches up. */
const ROSTER_REFETCH_MS = 10_000;

function toWaveformUint8(peaks: number[] | Uint8Array | undefined): Uint8Array | undefined {
  if (!peaks) return undefined;
  if (peaks instanceof Uint8Array) return peaks;
  if (Array.isArray(peaks)) return new Uint8Array(peaks);
  return undefined;
}

export function toWireAnnotation(ann: Annotation): SyncedAnnotationWire {
  return {
    ...ann,
    waveform_peaks: ann.waveform_peaks ? Array.from(ann.waveform_peaks) : undefined,
  };
}

/** What other readers are told about a deletion: that it happened, not what it said. */
export function toDeletionWire(ann: Annotation, now = Date.now()): SyncedAnnotationWire {
  return {
    id: ann.id,
    doc_hash: ann.doc_hash,
    group_id: ann.group_id,
    author_id: ann.author_id,
    type: ann.type,
    anchor: ann.anchor,
    created_at: ann.created_at,
    deleted_at: now,
  };
}

/** Store one annotation received from the group, honouring deletions on either side. */
export async function applyInboundAnnotation(
  wire: SyncedAnnotationWire,
  doc: CanonicalDocument,
  groupId: string,
  ownIds: string[],
  storage: Pick<typeof storageClient, 'saveAnnotation' | 'deleteAnnotation' | 'restoreAnnotation'> &
    Partial<Pick<typeof storageClient, 'mergeReactionOps'>>
): Promise<void> {
  if (wire.deleted_at) {
    await storage.deleteAnnotation(wire.id);
    return;
  }
  const resolved = resolveEditionAnchor(wire.anchor, doc);
  await storage.saveAnnotation({
    id: wire.id,
    doc_hash: wire.doc_hash,
    group_id: groupId,
    author_id: wire.author_id,
    type: wire.type,
    highlight_color: wire.highlight_color,
    anchor: wire.anchor,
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
    local_block_index: resolved.block_index,
    local_start_offset: resolved.start_offset,
    local_end_offset: resolved.end_offset,
    resolution_status: resolved.status,
  });
  if (Array.isArray(wire.reaction_ops) && wire.reaction_ops.length > 0 && storage.mergeReactionOps) {
    await storage.mergeReactionOps({ ops: wire.reaction_ops });
  }
  // Another reader may have undone a deletion. A deletion made here stands even if
  // the server never heard of it.
  if (!ownIds.includes(wire.author_id)) await storage.restoreAnnotation(wire.id);
}

/**
 * Fetch the circle's annotations for one book and store each one locally.
 * Stops early when `isCancelled` says the caller has moved on. Throws when offline.
 */
export async function pullGroupAnnotations(
  groupId: string,
  doc: CanonicalDocument,
  ownIds: string[],
  storage: Pick<typeof storageClient, 'saveAnnotation' | 'deleteAnnotation' | 'restoreAnnotation'> &
    Partial<Pick<typeof storageClient, 'getSyncCursor' | 'setSyncCursor'>>,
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
  for (const rawWire of remote) {
    if (isCancelled()) break;
    const wire = decryptWire ? await decryptWire(rawWire) : rawWire;
    await applyInboundAnnotation(wire, doc, groupId, ownIds, storage);
    applied++;
  }
  if (!isCancelled() && nextSeq !== null && typeof storage.setSyncCursor === 'function') {
    await storage.setSyncCursor({ group_id: groupId, last_seq: nextSeq }).catch(() => {});
  }
  return applied;
}

export function useGroupSync({
  doc,
  groupId,
  userId,
  highWaterBlock,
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

  const isSyncedGroup = Boolean(groupId && groupId !== DEFAULT_GROUP_ID);

  const runVoicePrefetch = useCallback(async () => {
    const currentDoc = docRef.current;
    if (!currentDoc || !isSyncedGroup) return;
    try {
      const items = await storageClient.getUpcomingVoicePrefetch({
        local_doc_hash: currentDoc.cts_hash,
        group_id: groupId,
        lookahead_blocks: 15,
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
  }, [groupId, isSyncedGroup]);

  const commitInboundAnnotation = useCallback(
    async (rawWire: SyncedAnnotationWire) => {
      const currentDoc = docRef.current;
      if (!currentDoc) return;
      let wire = rawWire;
      if (wire.e2ee && isEncryptedEnvelope(wire.e2ee) && cryptoKeyRef.current) {
        try {
          wire = await decryptJson<SyncedAnnotationWire>(cryptoKeyRef.current, wire.e2ee);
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
      );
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
      setRoster(rosterFromMembers(members));
    } catch {
      // Keep the last known roster when offline
    }
  }, [groupId, isSyncedGroup]);

  const announceProfile = useCallback(async () => {
    const profile = getProfile();
    if (!profile || !isSyncedGroup) return;
    const key = `${groupId}|${userId}|${profile.display_name}|${profile.color}`;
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
    setRoster({});
    setOnlineUserIds([]);
    membersSeenRef.current = new Set();
    rosterThrottleRef.current = { at: 0, timer: null };
    void refreshRoster();
    return () => {
      const timer = rosterThrottleRef.current.timer;
      if (timer !== null) window.clearTimeout(timer);
      rosterThrottleRef.current = { at: 0, timer: null };
    };
  }, [refreshRoster]);

  // Opening a circle's book counts as having seen its notes.
  useEffect(() => {
    if (!isSyncedGroup) return;
    return () => setLastViewedNotesAt(groupId, Date.now());
  }, [groupId, isSyncedGroup]);

  const drainOutbox = useCallback(async () => {
    if (!isSyncedGroup) return;
    const key = cryptoKeyRef.current;
    await drainGroupOutbox({
      groupId,
      storage: storageClient,
      media: mediaClient,
      pushAnnotation: pushGroupAnnotation,
      uploadBlob,
      broadcast: (wire) => socketRef.current?.send('ANNOTATION_UPSERT', wire),
      encryptWire: key
        ? async (wire) => {
            const envelope = await encryptJson(key, wire);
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
              ...(wire.deleted_at ? { deleted_at: wire.deleted_at } : {}),
              e2ee: envelope,
            };
          }
        : undefined,
      encryptBlob: key ? (buf) => encryptBytes(key, buf) : undefined,
    }).catch(() => {});
  }, [groupId, isSyncedGroup]);

  useEffect(() => {
    if (!isSyncedGroup || typeof window === 'undefined') return;
    const handleOnline = () => {
      void drainOutbox();
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [isSyncedGroup, drainOutbox]);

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

    void refreshGroupMeta();
    void loadKey.then(() => {
      if (cancelled) return;
      void drainOutbox();
      void pullGroupAnnotations(
        groupId,
        doc,
        [userId, ...getOwnUserIds()],
        storageClient,
        () => cancelled,
        cryptoKeyRef.current
          ? async (rawWire) =>
              rawWire.e2ee && isEncryptedEnvelope(rawWire.e2ee) && cryptoKeyRef.current
                ? await decryptJson<SyncedAnnotationWire>(cryptoKeyRef.current, rawWire.e2ee)
                : rawWire
          : undefined
      )
        .then(async () => {
          if (cancelled) return;
          onAnnotationsUpdatedRef.current();
          await runVoicePrefetch();
        })
        .catch(() => {
          // Offline / server unavailable; local cache remains active
        });
    });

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
          onLaserRef.current?.(msg.payload as LaserHighlightPayload);
        } else if (msg.type === 'WEBRTC_SIGNAL') {
          onWebRtcRef.current?.(msg.userId, msg.payload as WebRtcSignalPayload);
        } else if (msg.type === 'STAGE_CONTROL') {
          const control = msg.payload as StageControlPayload | undefined;
          if (control && typeof control.action === 'string') {
            onStageControlRef.current?.(msg.userId, control);
          }
        } else if (msg.type === 'ERROR') {
          if (msg.code === 'CIRCLE_ARCHIVED' || msg.code === 'BANNED_FROM_CIRCLE') {
            if (docRef.current) clearSavedGroupForDoc(docRef.current.cts_hash);
            onMemberRemovedRef.current?.(groupId);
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
        }
      }
    );
    socketRef.current = socket;

    return () => {
      cancelled = true;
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
  ]);

  useEffect(() => {
    if (!doc || !isSyncedGroup) return;
    const timer = window.setTimeout(() => {
      const profile = getProfile();
      const chapterIndex = doc.blocks.find(
        (block) => block.block_index === highWaterBlock
      )?.chapter_index;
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
  }, [doc, groupId, userId, highWaterBlock, isSyncedGroup, runVoicePrefetch, progressPctRef]);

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
      if (!isSyncedGroup) return Promise.resolve();
      return inOrder(ann.id, async () => {
        const wire = toDeletionWire({ ...ann, group_id: groupId });
        if (typeof storageClient.enqueueOutbox === 'function') {
          await storageClient.enqueueOutbox({
            id: `del:${ann.id}`,
            group_id: groupId,
            annotation_id: ann.id,
            op_type: 'delete',
            payload_json: JSON.stringify(wire),
          });
          await drainOutbox();
        } else {
          await pushGroupAnnotation(groupId, wire);
          socketRef.current?.send('ANNOTATION_UPSERT', wire);
        }
      });
    },
    [groupId, isSyncedGroup, inOrder, drainOutbox]
  );

  const syncOutgoingAnnotation = useCallback(
    (ann: Annotation) => {
      if (!isSyncedGroup) return Promise.resolve();
      return inOrder(ann.id, async () => {
        let signedAnn = ann;
        if (!signedAnn.signature && typeof storageClient.getDeviceIdentity === 'function') {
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
            const sig = await signPayload(identity.private_jwk, {
              id: ann.id,
              doc_hash: ann.doc_hash,
              author_id: ann.author_id,
              type: ann.type,
              anchor: ann.anchor,
              body_text: ann.body_text ?? null,
              created_at: ann.created_at,
            });
            signedAnn = {
              ...ann,
              signature: sig,
              signer_public_jwk: identity.public_jwk,
            };
          } catch {
            // Proceed unsigned if WebCrypto unavailable
          }
        }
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
          await drainOutbox();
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
    [groupId, isSyncedGroup, inOrder, drainOutbox]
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
    syncOutgoingAnnotation,
    syncOutgoingDeletion,
    broadcastHostFocus,
    sendWs,
  };
}
