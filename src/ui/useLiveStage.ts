import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import { holdReaderActive } from './readerActivity';
import type { CanonicalDocument, SyncedAnnotationAnchor } from '../core/types';
import {
  DEFAULT_ICE_SERVERS,
  getIceServers,
  type IceServerConfig,
  type LaserHighlightPayload,
  type StageControlPayload,
  type WebRtcSignalPayload,
} from '../workers/syncClient';

export interface ActiveLaser {
  blockIndex: number;
  exact: string;
  authorName?: string;
}

/** A host page jump waiting for this reader's consent. */
export interface PendingSyncPage {
  chapterIndex: number;
  blockIndex: number;
  hostName: string;
}

/** A reader with a raised hand, surfaced as a badge in the commentary bar. */
export interface RaisedHand {
  userId: string;
  userName: string;
}

interface UseLiveStageOptions {
  doc: CanonicalDocument | null;
  userId: string;
  isSyncedGroup: boolean;
  sendWs: (
    type: 'LASER_HIGHLIGHT' | 'WEBRTC_SIGNAL' | 'STAGE_CONTROL',
    payload: unknown
  ) => boolean;
  onPulseBlock: (chapterIndex: number, blockIndex: number) => void;
}

/** How long a transient Live Stage notice stays on screen. */
const NOTICE_MS = 4000;

export function useLiveStage({
  doc,
  userId,
  isSyncedGroup,
  sendWs,
  onPulseBlock,
}: UseLiveStageOptions) {
  const [activeLaser, setActiveLaser] = useState<ActiveLaser | null>(null);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voicePeerCount, setVoicePeerCount] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [handRaised, setHandRaised] = useState(false);
  const [raisedHands, setRaisedHands] = useState<RaisedHand[]>([]);
  const [pendingSync, setPendingSync] = useState<PendingSyncPage | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const laserTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const remoteAudiosRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const streamRef = useRef<MediaStream | null>(null);
  const voiceActiveRef = useRef(false);
  voiceActiveRef.current = voiceActive;
  const mutedRef = useRef(false);
  const handRaisedRef = useRef(false);
  const pendingSyncRef = useRef<PendingSyncPage | null>(null);
  // Google STUN until the server's relay configuration arrives.
  const iceServersRef = useRef<IceServerConfig[]>(DEFAULT_ICE_SERVERS);
  const iceServersLoadedRef = useRef(false);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), NOTICE_MS);
  }, []);

  const cleanupVoice = useCallback(() => {
    for (const pc of peersRef.current.values()) pc.close();
    peersRef.current.clear();
    for (const audio of remoteAudiosRef.current.values()) {
      audio.pause();
      audio.srcObject = null;
    }
    remoteAudiosRef.current.clear();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setVoicePeerCount(0);
    setMuted(false);
    mutedRef.current = false;
    setHandRaised(false);
    handRaisedRef.current = false;
    setRaisedHands([]);
    pendingSyncRef.current = null;
    setPendingSync(null);
  }, []);

  useEffect(() => {
    return () => {
      if (laserTimerRef.current !== null) window.clearTimeout(laserTimerRef.current);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      cleanupVoice();
    };
  }, [cleanupVoice]);

  const inVoice = voiceActive || voicePeerCount > 0;
  useEffect(() => (inVoice ? holdReaderActive() : undefined), [inVoice]);

  const handleLaserInbound = useCallback(
    (payload: LaserHighlightPayload) => {
      if (!doc || !payload?.anchor) return;
      const resolved = resolveEditionAnchor(payload.anchor, doc);
      const target = doc.blocks.find((b) => b.block_index === resolved.block_index);
      if (target) {
        onPulseBlock(target.chapter_index, resolved.block_index);
      }
      setActiveLaser({
        blockIndex: resolved.block_index,
        exact: payload.anchor.exact,
        authorName: payload.authorName,
      });
      if (laserTimerRef.current !== null) window.clearTimeout(laserTimerRef.current);
      laserTimerRef.current = window.setTimeout(() => setActiveLaser(null), 4000);
    },
    [doc, onPulseBlock]
  );

  const sendLaser = useCallback(
    (anchor: SyncedAnnotationAnchor, authorName?: string) => {
      if (!isSyncedGroup) return false;
      return sendWs('LASER_HIGHLIGHT', { anchor, authorName } satisfies LaserHighlightPayload);
    },
    [isSyncedGroup, sendWs]
  );

  const ensurePeer = useCallback(
    (remoteUserId: string): RTCPeerConnection => {
      const existing = peersRef.current.get(remoteUserId);
      if (existing) return existing;
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('WebRTC is unavailable in this browser');
      }
      const pc = new RTCPeerConnection({
        iceServers: iceServersRef.current as RTCIceServer[],
      });
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          pc.addTrack(track, streamRef.current);
        }
      }
      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          sendWs('WEBRTC_SIGNAL', {
            targetUserId: remoteUserId,
            signalType: 'ice',
            data: ev.candidate,
          } satisfies WebRtcSignalPayload);
        }
      };
      pc.ontrack = (ev) => {
        const stream = ev.streams[0];
        if (!stream) return;
        let audio = remoteAudiosRef.current.get(remoteUserId);
        if (!audio) {
          audio = new Audio();
          audio.autoplay = true;
          remoteAudiosRef.current.set(remoteUserId, audio);
        }
        audio.srcObject = stream;
        void audio.play().catch(() => {});
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          peersRef.current.delete(remoteUserId);
          setVoicePeerCount(peersRef.current.size);
        }
      };
      peersRef.current.set(remoteUserId, pc);
      setVoicePeerCount(peersRef.current.size);
      return pc;
    },
    [sendWs]
  );

  const handleWebRtcSignal = useCallback(
    async (fromUserId: string, payload: WebRtcSignalPayload) => {
      if (!isSyncedGroup || fromUserId === userId) return;
      if (payload.targetUserId && payload.targetUserId !== userId) return;
      try {
        if (payload.signalType === 'join') {
          if (!voiceActiveRef.current) return;
          const pc = ensurePeer(fromUserId);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          sendWs('WEBRTC_SIGNAL', {
            targetUserId: fromUserId,
            signalType: 'offer',
            data: offer,
          } satisfies WebRtcSignalPayload);
          return;
        }
        const pc = ensurePeer(fromUserId);
        if (payload.signalType === 'offer') {
          await pc.setRemoteDescription(payload.data as RTCSessionDescriptionInit);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendWs('WEBRTC_SIGNAL', {
            targetUserId: fromUserId,
            signalType: 'answer',
            data: answer,
          } satisfies WebRtcSignalPayload);
        } else if (payload.signalType === 'answer') {
          await pc.setRemoteDescription(payload.data as RTCSessionDescriptionInit);
        } else if (payload.signalType === 'ice' && payload.data) {
          await pc.addIceCandidate(payload.data as RTCIceCandidateInit);
        }
      } catch {
        // Ignore stale WebRTC signal
      }
    },
    [isSyncedGroup, userId, ensurePeer, sendWs]
  );

  /** Any member toggles their hand; the server relays it to the rest of the Circle. */
  const toggleRaiseHand = useCallback(
    (userName: string) => {
      const next = !handRaisedRef.current;
      handRaisedRef.current = next;
      setHandRaised(next);
      const name = userName.trim() || 'You';
      setRaisedHands((hands) => {
        const rest = hands.filter((hand) => hand.userId !== userId);
        return next ? [...rest, { userId, userName: name }] : rest;
      });
      if (isSyncedGroup) {
        sendWs('STAGE_CONTROL', {
          action: 'RAISE_HAND',
          raised: next,
          userName: name,
        } satisfies StageControlPayload);
      }
    },
    [userId, isSyncedGroup, sendWs]
  );

  /** Host-only: pull every reader to the same page. */
  const broadcastSyncPage = useCallback(
    (chapterIndex: number, blockIndex: number, hostName: string) => {
      if (!isSyncedGroup) return false;
      return sendWs('STAGE_CONTROL', {
        action: 'SYNC_PAGE',
        chapterIndex,
        blockIndex,
        hostName: hostName.trim() || 'Host',
      } satisfies StageControlPayload);
    },
    [isSyncedGroup, sendWs]
  );

  /** Host-only: mute every member's microphone. */
  const broadcastMuteAll = useCallback(
    (hostName: string) => {
      if (!isSyncedGroup) return false;
      return sendWs('STAGE_CONTROL', {
        action: 'MUTE_ALL',
        hostName: hostName.trim() || 'Host',
      } satisfies StageControlPayload);
    },
    [isSyncedGroup, sendWs]
  );

  const handleStageControl = useCallback(
    (fromUserId: string, payload: StageControlPayload) => {
      if (!isSyncedGroup || fromUserId === userId || !payload) return;
      if (payload.action === 'RAISE_HAND') {
        const name = payload.userName?.trim() || 'A reader';
        setRaisedHands((hands) => {
          const rest = hands.filter((hand) => hand.userId !== fromUserId);
          return payload.raised ? [...rest, { userId: fromUserId, userName: name }] : rest;
        });
        return;
      }
      if (payload.action === 'MUTE_ALL') {
        mutedRef.current = true;
        setMuted(true);
        if (streamRef.current) {
          for (const track of streamRef.current.getAudioTracks()) track.enabled = false;
        }
        showNotice('Host muted everyone');
        return;
      }
      if (payload.action === 'SYNC_PAGE') {
        const pending: PendingSyncPage = {
          chapterIndex: Number.isFinite(payload.chapterIndex) ? payload.chapterIndex : 0,
          blockIndex: Number.isFinite(payload.blockIndex) ? payload.blockIndex : 0,
          hostName: payload.hostName?.trim() || 'Host',
        };
        pendingSyncRef.current = pending;
        setPendingSync(pending);
      }
    },
    [isSyncedGroup, userId, showNotice]
  );

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (streamRef.current) {
      for (const track of streamRef.current.getAudioTracks()) track.enabled = !next;
    }
  }, []);

  /** Follows the host's page jump. Only an explicit tap clears the pending pill. */
  const acceptSyncPage = useCallback(() => {
    const target = pendingSyncRef.current;
    pendingSyncRef.current = null;
    setPendingSync(null);
    if (target) onPulseBlock(target.chapterIndex, target.blockIndex);
  }, [onPulseBlock]);

  const dismissSyncPage = useCallback(() => {
    pendingSyncRef.current = null;
    setPendingSync(null);
  }, []);

  const toggleLiveVoice = useCallback(async () => {
    if (voiceActive) {
      cleanupVoice();
      setVoiceActive(false);
      setVoiceError(null);
      return;
    }
    setVoiceError(null);
    try {
      if (!navigator?.mediaDevices?.getUserMedia) {
        throw new Error('Microphone unavailable');
      }
      // Resolve the relay list once per session so every peer, including the
      // ones created from an inbound offer, uses the same ICE configuration.
      if (!iceServersLoadedRef.current) {
        iceServersLoadedRef.current = true;
        const servers = await getIceServers();
        if (servers.length > 0) iceServersRef.current = servers;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (mutedRef.current) {
        for (const track of stream.getAudioTracks()) track.enabled = false;
      }
      streamRef.current = stream;
      setVoiceActive(true);
      sendWs('WEBRTC_SIGNAL', {
        signalType: 'join',
        data: null,
      } satisfies WebRtcSignalPayload);
    } catch (err) {
      setVoiceError(err instanceof Error ? err.message : 'Could not start live voice');
      setVoiceActive(false);
    }
  }, [voiceActive, cleanupVoice, sendWs]);

  return {
    activeLaser,
    voiceActive,
    voicePeerCount,
    voiceError,
    muted,
    handRaised,
    raisedHands,
    pendingSync,
    notice,
    sendLaser,
    handleLaserInbound,
    handleWebRtcSignal,
    handleStageControl,
    toggleLiveVoice,
    toggleMute,
    toggleRaiseHand,
    broadcastSyncPage,
    broadcastMuteAll,
    acceptSyncPage,
    dismissSyncPage,
  };
}
