import { useState } from 'react';
import { type InviteLink, parseInviteLink } from '../core/inviteLink';
import { BottomSheet } from './BottomSheet';

interface InviteLinkSheetProps {
  onClose: () => void;
  onInvite: (invite: InviteLink) => void;
}

/** Brings an invite into the installed app, where a tapped link may open the browser instead. */
export function InviteLinkSheet({ onClose, onInvite }: InviteLinkSheetProps) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const canPaste =
    typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';

  function submit(value: string) {
    const result = parseInviteLink(value, window.location.origin);
    if (result.ok) {
      onInvite(result.invite);
      return;
    }
    setError(
      result.reason === 'other_site'
        ? `That invite is for a different site. This app opens invites from ${window.location.host}.`
        : 'That does not look like a circle invite. Copy the whole link from the message and try again.'
    );
  }

  async function paste() {
    setError(null);
    let value = '';
    try {
      value = await navigator.clipboard.readText();
    } catch {
      setError('Marge could not read the clipboard. Press and hold in the box, then choose Paste.');
      return;
    }
    setText(value);
    submit(value);
  }

  return (
    <BottomSheet
      open
      onClose={onClose}
      title="Join with an invite link"
      subtitle="Copy the link a friend sent you, then paste it here"
    >
      <form
        className="space-y-3 pb-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit(text);
        }}
      >
        {canPaste && (
          <button
            type="button"
            onClick={() => void paste()}
            className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white hover:bg-stone-800 active:scale-[0.98] cursor-pointer"
          >
            Paste invite link
          </button>
        )}
        <label className="block text-xs font-medium text-stone-700">
          Invite link
          <input
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'invite-link-error' : undefined}
            className="mt-1 min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-base text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
          />
        </label>
        {error && (
          <p
            id="invite-link-error"
            role="alert"
            className="rounded-xl bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-800"
          >
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={!text.trim()}
          className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
        >
          Open invite
        </button>
      </form>
    </BottomSheet>
  );
}
