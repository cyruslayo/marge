import { useState } from 'react';
import { type GroupCheckpoint, respondGroupCheckpoint } from '../workers/syncClient';

interface CheckpointCardProps {
  groupId: string;
  userId: string;
  checkpoint: GroupCheckpoint;
  onResponded?: (choice: string) => void;
}

export function CheckpointCard({
  groupId,
  userId,
  checkpoint,
  onResponded,
}: CheckpointCardProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [savedNote, setSavedNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  async function submit(choice: string, noteOverride?: string) {
    setSelected(choice);
    setSaving(true);
    try {
      const noteText = (noteOverride ?? note).trim();
      await respondGroupCheckpoint(groupId, checkpoint.id, {
        user_id: userId,
        choice,
        note_text: noteText || undefined,
      });
      setSavedNote(noteText);
      setSubmitted(true);
      onResponded?.(choice);
    } finally {
      setSaving(false);
    }
  }

  const noteDirty = submitted && selected != null && note.trim() !== savedNote;

  return (
    <section
      data-interactive="true"
      aria-label="Chapter checkpoint"
      style={{
        backgroundColor: 'var(--reader-surface, #FFFFFF)',
        borderColor: 'var(--reader-border, #E7E5E4)',
        color: 'var(--reader-text, #1C1917)',
      }}
      className="my-6 rounded-2xl border p-4 shadow-xs space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="text-[11px] font-semibold uppercase tracking-wider"
        >
          Chapter Checkpoint
        </span>
        {submitted && (
          <span className="text-[11px] font-medium text-emerald-700">Saved</span>
        )}
      </div>

      <p className="text-sm font-medium leading-snug">{checkpoint.prompt_text}</p>

      <div className="flex flex-wrap gap-2">
        {checkpoint.options.map((opt) => {
          const isChosen = selected === opt;
          return (
            <button
              key={opt}
              type="button"
              disabled={saving}
              onClick={() => void submit(opt)}
              style={
                isChosen
                  ? {
                      backgroundColor: 'var(--reader-accent, #B45309)',
                      borderColor: 'var(--reader-accent, #B45309)',
                      color: '#FFFFFF',
                    }
                  : {
                      borderColor: 'var(--reader-border, #E7E5E4)',
                    }
              }
              className="min-h-[38px] rounded-xl border px-3 text-xs font-medium transition-transform active:scale-95 cursor-pointer"
            >
              {opt}
            </button>
          );
        })}
      </div>

      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Optional short reaction…"
        style={{
          backgroundColor: 'var(--reader-bg, #FAF8F5)',
          borderColor: 'var(--reader-border, #E7E5E4)',
          color: 'var(--reader-text, #1C1917)',
        }}
        className="min-h-[38px] w-full rounded-xl border px-3 text-xs"
      />

      {noteDirty && (
        <button
          type="button"
          disabled={saving}
          onClick={() => void submit(selected, note)}
          className="min-h-[44px] w-full rounded-xl bg-stone-900 px-3 text-xs font-medium text-white active:scale-[0.98] cursor-pointer disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save note'}
        </button>
      )}
    </section>
  );
}
