import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import type { CanonicalDocument, SyncedAnnotationAnchor } from '../core/types';
import type { LaserHighlightPayload, WebRtcSignalPayload } from '../workers/syncClient';

export interface ActiveLaser {
  blockIndex: number;
  exact: string;
  authorName?: string;
}

interface UseLiveStageOptions {
  doc: CanonicalDocument | null;
  userId: string;
  isSyncedGroup: boolean;
  sendWs: (type: 'LASER_HIGHLIGHT' | 'WEBRTC_SIGNAL', payload: unknown) => boolean;
  onPulseBlock: (chapterIndex: number, blockIndex: number) => void;
}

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
  const laserTimerRef = useRef<number | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const remoteAudiosRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const streamRef = useRef<MediaStream | null>(null);
  const voiceActiveRef = useRef(false);
  voiceActiveRef.current = voiceActive;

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
  }, []);

  useEffect(() => {
    return () => {
      if (laserTimerRef.current !== null) window.clearTimeout(laserTimerRef.current);
      cleanupVoice();
    };
  }, [cleanupVoice]);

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
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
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
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
    sendLaser,
    handleLaserInbound,
    handleWebRtcSignal,
    toggleLiveVoice,
  };
}
