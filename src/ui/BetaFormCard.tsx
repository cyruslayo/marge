import { useEffect, useState } from 'react';
import { respondBetaForm, type BetaForm } from '../workers/syncClient';

/**
 * Stepped beta feedback form (chapter or final): one question per step,
 * Back/Continue (Skip when optional), autosaved drafts, resumable after
 * dismiss. Scales are 1–5 with anchored ends.
 */
interface BetaFormCardProps {
  groupId: string;
  userId: string;
  form: BetaForm;
  onResponded?: () => void;
  onDismiss?: () => void;
}

const formDraftKey = (formId: string, userId: string) => `marge:beta-form:${formId}:${userId}`;
const formDoneKey = (formId: string, userId: string) => `marge:beta-form-done:${formId}:${userId}`;

/** True when this reader already submitted this form on this device. */
export function isBetaFormDone(formId: string, userId: string): boolean {
  try {
    return window.localStorage.getItem(formDoneKey(formId, userId)) === '1';
  } catch {
    return false;
  }
}

function isAnswered(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== '' &&
    !(Array.isArray(value) && value.length === 0)
  );
}

export function BetaFormCard({ groupId, userId, form, onResponded, onDismiss }: BetaFormCardProps) {
  const questions = form.schema?.questions ?? [];
  const [answers, setAnswers] = useState<Record<string, unknown>>(() => {
    try {
      const raw = window.localStorage.getItem(formDraftKey(form.id, userId));
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  });
  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(
    () => form.responded === true || isBetaFormDone(form.id, userId)
  );
  const [error, setError] = useState<string | null>(null);

  // Autosave drafts locally so dismissing/closing never loses answers.
  useEffect(() => {
    if (saved) return;
    try {
      window.localStorage.setItem(formDraftKey(form.id, userId), JSON.stringify(answers));
    } catch {
      // Best-effort autosave.
    }
  }, [answers, form.id, userId, saved]);

  const q = questions[Math.min(step, Math.max(0, questions.length - 1))];
  const isLast = step >= questions.length - 1;
  const currentAnswered = q ? isAnswered(answers[q.id]) : false;

  async function submit() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await respondBetaForm(groupId, form.id, userId, answers);
      try {
        window.localStorage.setItem(formDoneKey(form.id, userId), '1');
        window.localStorage.removeItem(formDraftKey(form.id, userId));
      } catch {
        // Best-effort done marker.
      }
      setSaved(true);
      onResponded?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your feedback');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      data-interactive="true"
      aria-label={form.title ?? 'Beta feedback'}
      style={{
        backgroundColor: 'var(--reader-surface, #FFFFFF)',
        borderColor: 'var(--reader-border, #E7E5E4)',
        color: 'var(--reader-text, #1C1917)',
      }}
      className="max-h-[62dvh] overflow-y-auto rounded-2xl border p-4 shadow-xs space-y-4"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="text-[11px] font-semibold uppercase tracking-wider"
        >
          Beta feedback{form.kind === 'final' ? ' — final' : ''}
        </span>
        {onDismiss && !saved && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss form for now — answers are saved on this device"
            className="min-h-[44px] min-w-[44px] rounded-xl text-xs opacity-70 cursor-pointer"
          >
            ✕
          </button>
        )}
      </div>

      <p className="text-sm font-medium leading-snug">
        {form.title ?? (form.kind === 'final' ? 'How did the whole book land?' : 'A few questions on this chapter')}
      </p>

      {saved ? (
        <p role="status" className="text-xs font-medium text-emerald-700">
          Thanks — your feedback is saved.
        </p>
      ) : q ? (
        <>
          <div className="space-y-1">
            <p className="text-[11px]" style={{ color: 'var(--reader-muted, #78716C)' }}>
              Question {step + 1} of {questions.length}
            </p>
            <div
              role="progressbar"
              aria-label={`Question ${step + 1} of ${questions.length}`}
              aria-valuemin={0}
              aria-valuemax={questions.length}
              aria-valuenow={step + 1}
              className="h-1.5 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--reader-border)' }}
            >
              <div
                className="h-full rounded-full bg-amber-700"
                style={{ width: `${((step + 1) / questions.length) * 100}%` }}
              />
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium">{q.label}</p>
            {q.type === 'scale' && (
              <>
                <div className="flex gap-1.5" role="radiogroup" aria-label={q.label}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={answers[q.id] === n}
                      aria-label={`${n} of 5`}
                      onClick={() => setAnswers((a) => ({ ...a, [q.id]: n }))}
                      className={`min-h-[44px] flex-1 rounded-xl border text-sm font-semibold cursor-pointer ${
                        answers[q.id] === n
                          ? 'border-amber-700 bg-amber-700 text-white'
                          : 'border-stone-300'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <p className="flex justify-between text-[10px]" style={{ color: 'var(--reader-muted, #78716C)' }}>
                  <span>1 · Strongly disagree</span>
                  <span>5 · Strongly agree</span>
                </p>
              </>
            )}
            {(q.type === 'choice' || q.type === 'multi') &&
              (q.options ?? []).map((opt) => {
                const current = answers[q.id];
                const active =
                  q.type === 'multi'
                    ? Array.isArray(current) && current.includes(opt)
                    : current === opt;
                return (
                  <button
                    key={opt}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      setAnswers((a) => {
                        if (q.type === 'multi') {
                          const arr = Array.isArray(a[q.id]) ? [...(a[q.id] as string[])] : [];
                          return {
                            ...a,
                            [q.id]: arr.includes(opt) ? arr.filter((x) => x !== opt) : [...arr, opt],
                          };
                        }
                        return { ...a, [q.id]: opt };
                      })
                    }
                    className={`min-h-[44px] w-full rounded-xl border px-3 text-left text-xs font-medium cursor-pointer ${
                      active ? 'border-amber-700 bg-amber-50' : 'border-stone-300'
                    }`}
                  >
                    {opt}
                  </button>
                );
              })}
            {q.type === 'text' && (
              <textarea
                value={typeof answers[q.id] === 'string' ? (answers[q.id] as string) : ''}
                onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))}
                aria-label={q.label}
                rows={3}
                style={{ backgroundColor: 'var(--reader-bg, #FAF8F5)' }}
                className="min-h-[44px] w-full rounded-xl border px-3 py-2 text-base"
              />
            )}
          </div>

          {error && (
            <p role="alert" className="text-xs text-rose-700">
              {error}
            </p>
          )}

          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className="min-h-[44px] rounded-xl border px-4 text-xs font-medium cursor-pointer"
              >
                Back
              </button>
            )}
            {!isLast && !q.required && (
              <button
                type="button"
                onClick={() => setStep((s) => s + 1)}
                className="min-h-[44px] rounded-xl border px-4 text-xs font-medium cursor-pointer"
              >
                Skip
              </button>
            )}
            <span className="flex-1" />
            {!isLast ? (
              <button
                type="button"
                disabled={q.required && !currentAnswered}
                onClick={() => setStep((s) => s + 1)}
                className="min-h-[44px] rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer disabled:opacity-50"
              >
                Continue
              </button>
            ) : (
              <button
                type="button"
                disabled={(q.required && !currentAnswered) || saving}
                onClick={() => void submit()}
                className="min-h-[44px] rounded-xl bg-stone-900 px-4 text-sm font-medium text-white active:scale-[0.98] cursor-pointer disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Send feedback'}
              </button>
            )}
          </div>
        </>
      ) : (
        <p className="text-xs" style={{ color: 'var(--reader-muted, #78716C)' }}>
          This form has no questions yet.
        </p>
      )}
    </section>
  );
}
