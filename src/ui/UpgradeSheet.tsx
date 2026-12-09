import { useEffect, useState, type ReactElement } from 'react';
import { initializePaystack, type MeResponse, type PlanTier } from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';

type PaidTier = Exclude<PlanTier, 'free'>;

interface UpgradeSheetProps {
  open: boolean;
  onClose: () => void;
  me: MeResponse | null;
  /** The Circle whose host is upgrading. */
  groupId?: string | null;
  /** Context shown above the plan cards. */
  reason?: string | null;
  tier?: PaidTier;
  /** Called when a guest must sign in before they can pay. */
  onNeedSignIn?: (reason?: string) => void;
  /** Called after a dev-mode upgrade or a successful Paystack redirect return. */
  onUpgraded?: () => void;
}

const PRO_BENEFITS = [
  'Unlimited Reading Circles',
  'Up to 50 readers in every Circle',
  'Unlimited voice memos',
  'Live Stage: Laser + Live Voice',
  'Club Archive publishing',
];

const AUTHOR_BENEFITS = [
  'Author-hosted EPUB for up to 50 beta readers',
  'Unlimited voice memos and Live Stage',
  'Editorial Beta Studio',
  'Author Commentary publishing',
  '90-day beta cohort',
];

function benefitList(items: string[]): ReactElement {
  return (
    <ul className="space-y-1.5">
      {items.map((item) => (
        <li key={item} className="flex items-start gap-2 text-xs leading-relaxed text-stone-700">
          <span aria-hidden="true" className="mt-0.5 text-emerald-700">
            ✓
          </span>
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

/** Conversion sheet for Book Club Pro and the Author Beta Pass. */
export function UpgradeSheet({
  open,
  onClose,
  me,
  groupId,
  reason,
  tier = 'book_club_pro',
  onNeedSignIn,
  onUpgraded,
}: UpgradeSheetProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setBusy(false);
      setError(null);
      setNotice(null);
    }
  }, [open]);

  const isAuthor = tier === 'author_pass';
  const price = isAuthor ? '₦15,000 one-off' : '₦2,000/mo';
  const title = isAuthor ? 'Unlock Author Pass' : 'Upgrade to Book Club Pro';
  const benefits = isAuthor ? AUTHOR_BENEFITS : PRO_BENEFITS;

  async function handleUpgrade() {
    if (!me?.user) {
      onNeedSignIn?.(reason ?? 'Sign in free to upgrade your Circle.');
      return;
    }
    if (!groupId) {
      setError('Choose a Circle to upgrade first.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await initializePaystack({
        tier,
        groupId,
        email: me.user.email,
        callbackUrl:
          typeof window !== 'undefined'
            ? `${window.location.origin}${window.location.pathname}`
            : undefined,
      });
      if (result.authorization_url) {
        window.location.assign(result.authorization_url);
        return;
      }
      setNotice(
        `${isAuthor ? 'Author Pass' : 'Book Club Pro'} is now active in development mode.`
      );
      onUpgraded?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the upgrade');
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet open={open} onClose={onClose} title={title} subtitle={price}>
      <div className="space-y-4 pb-2">
        {reason && (
          <div
            role="status"
            className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-900"
          >
            {reason}
          </div>
        )}

        {!me?.user ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
            <p className="text-sm leading-relaxed text-stone-700">
              Sign in free first. Your plan and Circles stay with your email, and your EPUB files
              never leave this device.
            </p>
            <button
              type="button"
              onClick={() => onNeedSignIn?.(reason ?? 'Sign in free to upgrade your Circle.')}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Sign in free
            </button>
          </div>
        ) : (
          <>
            <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="marge-serif text-lg font-semibold text-stone-900">
                  {isAuthor ? 'Author Beta Pass' : 'Book Club Pro'}
                </h3>
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900">
                  {price}
                </span>
              </div>
              {benefitList(benefits)}
            </div>

            {notice && (
              <p className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                {notice}
              </p>
            )}
            {error && (
              <p role="alert" className="text-xs font-medium text-rose-700">
                {error}
              </p>
            )}

            <button
              type="button"
              disabled={busy || !groupId || Boolean(notice)}
              onClick={() => void handleUpgrade()}
              className="min-h-[44px] w-full rounded-xl bg-amber-700 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-amber-800 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
            >
              {busy
                ? 'Starting checkout...'
                : notice
                  ? 'Upgrade active'
                  : `Upgrade — ${price}`}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-stone-600 hover:bg-stone-100 cursor-pointer"
            >
              Not now
            </button>
          </>
        )}
      </div>
    </BottomSheet>
  );
}
