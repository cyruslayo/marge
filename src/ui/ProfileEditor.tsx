import { useState } from 'react';
import {
  defaultProfileColor,
  getProfile,
  PROFILE_COLORS,
  type ReaderProfile,
  setProfile,
} from '../workers/syncClient';

const PROFILE_NAME_MAX = 40;

interface ProfileEditorProps {
  userId: string;
  saveLabel?: string;
  onSaved: (profile: ReaderProfile) => void;
  onCancel?: () => void;
}

/** Name and colour for the reader's identity in circles. Shared with the library info sheet. */
export function ProfileEditor({
  userId,
  saveLabel = 'Save name',
  onSaved,
  onCancel,
}: ProfileEditorProps) {
  const existing = getProfile();
  const [name, setName] = useState(existing?.display_name ?? '');
  const [color, setColor] = useState(existing?.color ?? defaultProfileColor(userId));
  const [nameInvalid, setNameInvalid] = useState(false);

  function save() {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > PROFILE_NAME_MAX) {
      setNameInvalid(true);
      return;
    }
    const profile = { display_name: trimmed, color };
    setProfile(profile);
    onSaved(profile);
  }

  return (
    <div className="space-y-3">
      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-stone-800">Your name in this circle</span>
        <input
          type="text"
          required
          maxLength={PROFILE_NAME_MAX}
          value={name}
          placeholder="e.g. Ada"
          aria-invalid={nameInvalid}
          onChange={(e) => {
            setName(e.target.value);
            setNameInvalid(false);
          }}
          className="min-h-[44px] w-full rounded-xl border border-stone-200 bg-stone-50 px-3 text-sm text-stone-900"
        />
      </label>
      {nameInvalid && (
        <p className="text-[11px] text-rose-700">
          Enter a name between 1 and {PROFILE_NAME_MAX} characters.
        </p>
      )}
      <div role="radiogroup" aria-label="Your colour" className="flex flex-wrap gap-0.5">
        {PROFILE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={c === color}
            aria-label={`Colour ${c}`}
            onClick={() => setColor(c)}
            className="flex h-11 w-11 items-center justify-center rounded-full cursor-pointer"
          >
            <span
              aria-hidden="true"
              style={{ backgroundColor: c }}
              className={`h-8 w-8 rounded-full border-2 ${
                c === color ? 'border-stone-900 ring-2 ring-stone-400 ring-offset-2' : 'border-white'
              }`}
            />
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-xs font-medium text-stone-800 cursor-pointer"
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          onClick={save}
          className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white active:scale-[0.98] cursor-pointer"
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );
}
