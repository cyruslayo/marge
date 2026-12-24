import { useRef, useState } from 'react';
import { invitePath, readInvite } from '../core/inviteLink';
import { detectStandalone } from './usePwaInstall';

/** On a phone or tablet browser, offers to carry the open invite over to the installed app. */
export function CopyInviteForApp() {
  const [link] = useState(() => {
    if (detectStandalone() || (navigator.maxTouchPoints ?? 0) === 0) return null;
    const invite = readInvite(window.location);
    return invite && window.location.origin + invitePath(invite);
  });
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const fieldRef = useRef<HTMLInputElement | null>(null);

  if (!link) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(link!);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  }

  return (
    <section
      aria-label="Use the Marge app"
      className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/70 px-3.5 py-3 text-xs leading-relaxed text-stone-700"
    >
      <p>
        <strong className="text-stone-900">Have Marge on your home screen?</strong> Join from there,
        so the book and your notes stay together in the app.
      </p>
      <button
        type="button"
        onClick={() => void copy()}
        className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 active:scale-[0.98] cursor-pointer"
      >
        Copy invite for the app
      </button>
      <p role="status" className={status === 'idle' ? 'sr-only' : undefined}>
        {status === 'copied' &&
          'Copied. Open Marge from your home screen, go to your shelf, tap Import, then “Join with an invite link”.'}
        {status === 'failed' && 'Could not copy automatically. Copy the link below instead.'}
      </p>
      {status === 'failed' && (
        <input
          ref={fieldRef}
          readOnly
          aria-label="Invite link"
          value={link}
          onFocus={() => fieldRef.current?.select()}
          className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-base text-stone-900"
        />
      )}
    </section>
  );
}
