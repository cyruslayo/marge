import { useCallback, useEffect, useState } from 'react';
import type { CanonicalDocument } from '../core/types';
import type { HostFocusPayload } from '../workers/syncClient';
import { applyHostFocus, decideFocusJump, resolveFocusTarget } from './readerHelpers';

/** Shares a jump with the circle. Matches `broadcastHostFocus` from useGroupSync. */
export type FocusBroadcast = (payload: {
  chapterIndex: number;
  blockIndex: number;
  exact?: string;
}) => void;

/** A jump waiting for the reader's answer. `go` replaces the default focus when a caller supplies it. */
export interface PendingJump {
  blockIndex: number;
  exact?: string;
  go?: () => void;
}

interface ShieldGuardOptions {
  doc: Pick<CanonicalDocument, 'blocks' | 'cts_hash'> | null;
  /** True while the spoiler shield hides text. It is always on in the reader. */
  shieldOn: boolean;
  highWaterBlock: number;
  /** Turns the shield off and scrolls to and pulses the block. */
  focus: (chapterIndex: number, blockIndex: number) => void;
}

/**
 * Stops a focus jump that would reveal text past the reader's watermark. A local
 * "Zoom for Context" asks first and stays put on refusal. An incoming host focus waits for a
 * toast. Jumps at or behind the watermark, or with the shield already off, happen at once.
 */
export function useShieldGuardedFocus({ doc, shieldOn, highWaterBlock, focus }: ShieldGuardOptions) {
  const [localPrompt, setLocalPrompt] = useState<PendingJump | null>(null);
  const [hostPrompt, setHostPrompt] = useState<PendingJump | null>(null);

  // A pending jump holds a block index from one book, so it must not survive a change of book.
  const docKey = doc?.cts_hash ?? null;
  useEffect(() => {
    setLocalPrompt(null);
    setHostPrompt(null);
  }, [docKey]);

  /** Local Zoom for Context. `broadcast` is used only if the jump actually happens. */
  const requestLocalFocus = useCallback(
    (blockIndex: number, exact: string | undefined, broadcast: FocusBroadcast) => {
      if (!resolveFocusTarget(doc, blockIndex)) return;
      if (decideFocusJump(shieldOn, blockIndex, highWaterBlock) === 'confirm') {
        setLocalPrompt({ blockIndex, exact });
        return;
      }
      applyHostFocus(doc, blockIndex, exact, focus, broadcast);
    },
    [doc, shieldOn, highWaterBlock, focus]
  );

  /**
   * A caller's own navigation (search hit, contents entry, bookmark), guarded the same way.
   * `inCircle` is passed by the caller: the guard only applies to a reader in a circle, and a
   * solo reader's jump always runs at once. The jump runs at once unless the target is ahead
   * of the watermark.
   */
  const requestJump = useCallback(
    (blockIndex: number, inCircle: boolean, jump: () => void) => {
      if (decideFocusJump(inCircle, blockIndex, highWaterBlock) === 'confirm') {
        setLocalPrompt({ blockIndex, go: jump });
        return;
      }
      jump();
    },
    [highWaterBlock]
  );

  /** "Jump" on the local confirmation: the same jump as before, with the broadcast. */
  const confirmLocalJump = useCallback(
    (broadcast: FocusBroadcast) => {
      const pending = localPrompt;
      setLocalPrompt(null);
      if (!pending) return;
      if (pending.go) {
        pending.go();
        return;
      }
      applyHostFocus(doc, pending.blockIndex, pending.exact, focus, broadcast);
    },
    [doc, focus, localPrompt]
  );

  /** "Stay" on the local confirmation, or Escape. Nothing moves and nothing is shared. */
  const stayLocal = useCallback(() => setLocalPrompt(null), []);

  /** An incoming HOST_FOCUS. It is never re-broadcast. */
  const receiveHostFocus = useCallback(
    (payload: HostFocusPayload) => {
      const blockIndex: unknown = payload?.blockIndex;
      const exact: unknown = payload?.exact;
      if (!resolveFocusTarget(doc, blockIndex) || typeof blockIndex !== 'number') return;
      const exactText = typeof exact === 'string' ? exact : undefined;
      if (decideFocusJump(shieldOn, blockIndex, highWaterBlock) === 'confirm') {
        setHostPrompt({ blockIndex, exact: exactText });
        return;
      }
      applyHostFocus(doc, blockIndex, exactText, focus);
    },
    [doc, shieldOn, highWaterBlock, focus]
  );

  /** "Jump" on the host toast. Focus and shield off, with no re-broadcast. */
  const jumpHostAhead = useCallback(() => {
    const pending = hostPrompt;
    setHostPrompt(null);
    if (!pending) return;
    applyHostFocus(doc, pending.blockIndex, pending.exact, focus);
  }, [doc, focus, hostPrompt]);

  const dismissHostPrompt = useCallback(() => setHostPrompt(null), []);

  return {
    localPrompt,
    requestLocalFocus,
    requestJump,
    confirmLocalJump,
    stayLocal,
    hostPrompt,
    receiveHostFocus,
    jumpHostAhead,
    dismissHostPrompt,
  };
}
