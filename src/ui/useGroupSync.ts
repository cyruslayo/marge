import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import type { Annotation, CanonicalDocument } from '../core/types';
import {
  downloadBlob,
  getGroup,
  type GroupMeta,
  GroupSyncSocket,
  type HostFocusPayload,
  listGroupAnnotations,
  pushGroupAnnotation,
  pushProgress,
  type SocketStatus,
  type SyncedAnnotationWire,
  uploadBlob,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID } from './readerHelpers';

interface UseGroupSyncOptions {
  doc: CanonicalDocument | null;
  groupId: string;
  userId: string;
  highWaterBlock: number;
  onAnnotationsUpdated: () => void;
  onHostFocus: (payload: HostFocusPayload) => void;
}

function toWaveformUint8(peaks: number[] | Uint8Array | undefined): Uint8Array | undefined {
  if (!peaks) return undefined;
  if (peaks instanceof Uint8Array) return peaks;
  if (Array.isArray(peaks)) return new Uint8Array(peaks);
  return undefined;
}

function toWireAnnotation(ann: Annotation): SyncedAnnotationWire {
  return {
    ...ann,
    waveform_peaks: ann.waveform_peaks ? Array.from(ann.waveform_peaks) : undefined,
  };
}

export function useGroupSync({
  doc,
  groupId,
  userId,
  highWaterBlock,
  onAnnotationsUpdated,
  onHostFocus,
}: UseGroupSyncOptions) {
  const [groupMeta, setGroupMeta] = useState<GroupMeta | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<SocketStatus>('offline');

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
          const buf = await downloadBlob(item.audio_remote_url);
          const { audio_opfs_path } = await mediaClient.writeAudioBlob(
            item.annotation_id,
            buf
          );
          await storageClient.markAudioCached({
            annotation_id: item.annotation_id,
            audio_opfs_path,
          });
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
      const resolved = resolveEditionAnchor(wire.anchor, currentDoc);
      await storageClient.saveAnnotation({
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
        local_doc_hash: currentDoc.cts_hash,
        local_block_index: resolved.block_index,
        local_start_offset: resolved.start_offset,
        local_end_offset: resolved.end_offset,
        resolution_status: resolved.status,
      });
    },
    [groupId]
  );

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

  useEffect(() => {
    if (!doc || !isSyncedGroup) {
      setGroupMeta(null);
      setConnectionStatus('offline');
      return;
    }

    let cancelled = false;

    void refreshGroupMeta();

    void listGroupAnnotations(groupId)
      .then(async (remoteAnnotations) => {
        if (cancelled) return;
        for (const ann of remoteAnnotations) {
          await commitInboundAnnotation(ann);
        }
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
        }
      },
      setConnectionStatus
    );
    socketRef.current = socket;

    return () => {
      cancelled = true;
      socket.close();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
    };
  }, [doc, groupId, userId, isSyncedGroup, refreshGroupMeta, commitInboundAnnotation, runVoicePrefetch]);

  useEffect(() => {
    if (!doc || !isSyncedGroup) return;
    const timer = window.setTimeout(() => {
      void pushProgress(groupId, userId, highWaterBlock, doc.total_blocks).catch(() => {});
      socketRef.current?.send('PROGRESS_UPDATE', {
        high_water_block: highWaterBlock,
        total_blocks: doc.total_blocks,
      });
      void runVoicePrefetch();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [doc, groupId, userId, highWaterBlock, isSyncedGroup, runVoicePrefetch]);

  const syncOutgoingAnnotation = useCallback(
    async (ann: Annotation) => {
      if (!isSyncedGroup) return;
      try {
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
      } catch {
        // Keep local annotation intact if offline
      }
    },
    [groupId, isSyncedGroup]
  );

  const broadcastHostFocus = useCallback(
    (payload: HostFocusPayload) => {
      if (!isSyncedGroup) return;
      socketRef.current?.send('HOST_FOCUS', payload);
    },
    [isSyncedGroup]
  );

  return {
    groupMeta,
    connectionStatus,
    isSyncedGroup,
    refreshGroupMeta,
    syncOutgoingAnnotation,
    broadcastHostFocus,
  };
}
