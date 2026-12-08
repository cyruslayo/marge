import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import type { Annotation, CanonicalDocument } from '../core/types';
import {
  fetchGroupMembers,
  getGroup,
  getOwnUserIds,
  getProfile,
  type GroupMeta,
  GroupSyncSocket,
  type HostFocusPayload,
  listGroupAnnotations,
  type PresencePayload,
  pushGroupAnnotation,
  pushProgress,
  putMember,
  rosterFromMembers,
  type Roster,
  setLastViewedNotesAt,
  type SocketStatus,
  type SyncedAnnotationWire,
  uploadBlob,
} from '../workers/syncClient';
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
  /** The reader's current percent, read when progress is sent. */
  progressPctRef?: RefObject<number | null>;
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
  storage: Pick<typeof storageClient, 'saveAnnotation' | 'deleteAnnotation' | 'restoreAnnotation'>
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
    anchor: wire.anchor,
    body_text: wire.body_text,
    audio_remote_url: wire.audio_remote_url,
    waveform_peaks: toWaveformUint8(wire.waveform_peaks),
    created_at: wire.created_at,
    sync_status: 'synced',
    local_doc_hash: doc.cts_hash,
    local_block_index: resolved.block_index,
    local_start_offset: resolved.start_offset,
    local_end_offset: resolved.end_offset,
    resolution_status: resolved.status,
  });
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
  storage: Pick<typeof storageClient, 'saveAnnotation' | 'deleteAnnotation' | 'restoreAnnotation'>,
  isCancelled: () => boolean = () => false
): Promise<number> {
  const remote = await listGroupAnnotations(groupId);
  let applied = 0;
  for (const wire of remote) {
    if (isCancelled()) break;
    await applyInboundAnnotation(wire, doc, groupId, ownIds, storage);
    applied++;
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
  progressPctRef,
}: UseGroupSyncOptions) {
  const [groupMeta, setGroupMeta] = useState<GroupMeta | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<SocketStatus>('offline');
  const [roster, setRoster] = useState<Roster>({});
  const [onlineUserIds, setOnlineUserIds] = useState<string[]>([]);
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
          await cacheVoiceBlob(item.annotation_id, item.audio_remote_url);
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
    async (wire: SyncedAnnotationWire) => {
      const currentDoc = docRef.current;
      if (!currentDoc) return;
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
    } catch {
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

  useEffect(() => {
    if (!doc || !isSyncedGroup) {
      setGroupMeta(null);
      setConnectionStatus('offline');
      return;
    }

    let cancelled = false;

    void refreshGroupMeta();

    void pullGroupAnnotations(
      groupId,
      doc,
      [userId, ...getOwnUserIds()],
      storageClient,
      () => cancelled
    )
      .then(async () => {
        if (cancelled) return;
        onAnnotationsUpdatedRef.current();
        await runVoicePrefetch();
      })
      .catch(() => {
        // Offline / server unavailable; local cache remains active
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
        }
      },
      (status) => {
        setConnectionStatus(status);
        if (status === 'connected') void announceProfile();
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
    commitInboundAnnotation,
    runVoicePrefetch,
  ]);

  useEffect(() => {
    if (!doc || !isSyncedGroup) return;
    const timer = window.setTimeout(() => {
      const profile = getProfile();
      void pushProgress(groupId, userId, highWaterBlock, doc.total_blocks, {
        progress_pct: progressPctRef?.current ?? undefined,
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
        await pushGroupAnnotation(groupId, wire);
        socketRef.current?.send('ANNOTATION_UPSERT', wire);
      });
    },
    [groupId, isSyncedGroup, inOrder]
  );

  const syncOutgoingAnnotation = useCallback(
    (ann: Annotation) => {
      if (!isSyncedGroup) return Promise.resolve();
      return inOrder(ann.id, async () => {
        let remoteUrl = ann.audio_remote_url;
        if (ann.type === 'voice' && ann.audio_opfs_path && !remoteUrl) {
          const { buffer } = await mediaClient.readAudioBlob(ann.audio_opfs_path);
          const blobKey = `voice_${ann.id}.opus`;
          const uploaded = await uploadBlob(blobKey, buffer, 'audio/ogg');
          remoteUrl = uploaded.url;
        }
        const wire = toWireAnnotation({
          ...ann,
          group_id: groupId,
          audio_remote_url: remoteUrl,
        });
        await pushGroupAnnotation(groupId, wire);
        socketRef.current?.send('ANNOTATION_UPSERT', wire);
      });
    },
    [groupId, isSyncedGroup, inOrder]
  );

  const broadcastHostFocus = useCallback(
    (payload: HostFocusPayload) => {
      if (!isSyncedGroup) return;
      socketRef.current?.send('HOST_FOCUS', payload);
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
    refreshGroupMeta,
    syncOutgoingAnnotation,
    syncOutgoingDeletion,
    broadcastHostFocus,
  };
}
