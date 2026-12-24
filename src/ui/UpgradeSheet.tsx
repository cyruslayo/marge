import { useEffect, useState } from 'react';
import { FEATURES } from '../config/features';
import {
  initializePaystack,
  redeemPromoCode,
  type BillingSku,
  type MeResponse,
  type PlanTier,
} from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';
import { formatBillingDate } from './billingFormat';

type PaidTier = Exclude<PlanTier, 'free'>;

interface UpgradeSheetProps {
  open: boolean;
  onClose: () => void;
  me: MeResponse | null;
  /** The Circle whose host is upgrading. */
  groupId?: string | null;
  /** Set when a member is paying for another Circle's host. */
  sponsorGroupId?: string | null;
  /** Context shown above the plan cards. */
  reason?: string | null;
  tier?: PaidTier;
  /** Called when a guest must sign in before they can pay. */
  onNeedSignIn?: (reason?: string) => void;
  /** Called after a dev-mode upgrade, promo redemption, or successful return. */
  onUpgraded?: () => void;
}

const CHANNELS = 'Bank Transfer · OPay · PalmPay · USSD · Cards';

// Parked features (Simplicity audit 4.x) are only advertised while their flag is on.
const PRO_BENEFITS = [
  'Unlimited Reading Circles',
  'Up to 50 readers in every Circle',
  'Unlimited voice memos',
  ...(FEATURES.liveStage ? ['Live Stage: Laser + Live Voice'] : []),
  'Club Archive publishing',
];

const AUTHOR_BENEFITS = [
  ...(FEATURES.authorBeta ? ['Author-hosted manuscript for up to 50 beta readers'] : []),
  FEATURES.liveStage ? 'Unlimited voice memos and Live Stage' : 'Unlimited voice memos',
  ...(FEATURES.authorBeta
    ? [
        'Editorial Beta Studio: progress, friction analytics & dossier',
        'Structured chapter + final feedback forms',
        'Draft revision migration across editions',
        '90-day beta cohort',
      ]
    : []),
];

const SPONSOR_PERKS = FEATURES.liveStage
  ? 'unlimited voice memos and Live Stage'
  : 'unlimited voice memos';

interface PlanCard {
  sku: Exclude<BillingSku, 'edition_purchase'>;
  name: string;
  price: string;
  cadence: string;
  note?: string;
  badge?: string;
  benefits: string[];
}

const PLANS: PlanCard[] = [
  {
    sku: 'book_club_pro_monthly',
    name: 'Book Club Pro',
    price: '₦2,000',
    cadence: '/ 30 days',
    note: 'Renews as a 30-day pass. Stack another anytime.',
    benefits: PRO_BENEFITS,
  },
  {
    sku: 'book_club_pro_yearly',
    name: 'Book Club Pro',
    price: '₦20,000',
    cadence: '/ year',
    note: '365 days — two months free.',
    badge: 'Save ₦4,000',
    benefits: PRO_BENEFITS,
  },
  {
    sku: 'author_pass',
    name: 'Author Beta Pass',
    price: '₦15,000',
    cadence: '/ manuscript',
    note: '90-day editorial beta cohort for one Circle.',
    benefits: AUTHOR_BENEFITS,
  },
];

function BenefitList({ items }: { items: string[] }) {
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

function sponsorUrlFor(groupId: string): string {
  if (typeof window === 'undefined') return '';
  return `${window.location.origin}${window.location.pathname}?sponsor=${encodeURIComponent(groupId)}`;
}

/** Conversion sheet for Book Club Pro, Author Pass, sponsorship and promo codes. */
export function UpgradeSheet({
  open,
  onClose,
  me,
  groupId,
  sponsorGroupId,
  reason,
  tier = 'book_club_pro',
  onNeedSignIn,
  onUpgraded,
}: UpgradeSheetProps) {
  // Author Beta Pass is parked (Simplicity audit): fall back to Book Club Pro.
  const effectiveTier: PaidTier =
    tier === 'author_pass' && !FEATURES.authorBeta ? 'book_club_pro' : tier;
  const visiblePlans = PLANS.filter((plan) => plan.sku !== 'author_pass' || FEATURES.authorBeta);
  const [busySku, setBusySku] = useState<BillingSku | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [promoCode, setPromoCode] = useState('');
  const [promoBusy, setPromoBusy] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [sponsorCopied, setSponsorCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setBusySku(null);
      setError(null);
      setNotice(null);
      setPromoCode('');
      setPromoBusy(false);
      setPromoError(null);
      setSponsorCopied(false);
    }
  }, [open]);

  const isSponsorMode = Boolean(sponsorGroupId);
  const title = isSponsorMode ? 'Sponsor This Circle' : 'Upgrade Your Reading';
  const subtitle = isSponsorMode ? 'Give the host 30 days of Pro' : 'Bank transfer, OPay, USSD or card';

  async function startCheckout(sku: BillingSku) {
    if (!me?.user) {
      onNeedSignIn?.(
        isSponsorMode
          ? 'Sign in free to sponsor this Circle.'
          : 'Sign in free to upgrade your Circle.'
      );
      return;
    }
    if (sku === 'author_pass' && !groupId) {
      setError('Choose a Circle before buying an Author Pass.');
      return;
    }
    setBusySku(sku);
    setError(null);
    setNotice(null);
    try {
      const result = await initializePaystack({
        sku,
        groupId: groupId ?? undefined,
        sponsorGroupId: isSponsorMode ? sponsorGroupId ?? undefined : undefined,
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
      const label =
        sku === 'author_pass'
          ? 'Author Pass'
          : sku === 'book_club_pro_yearly'
            ? 'Book Club Pro (1 year)'
            : 'Book Club Pro (30 days)';
      setNotice(`${label} is now active in development mode.`);
      onUpgraded?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start checkout');
    } finally {
      setBusySku(null);
    }
  }

  async function handleSponsorShare() {
    if (!groupId) return;
    const url = sponsorUrlFor(groupId);
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setSponsorCopied(true);
      window.setTimeout(() => setSponsorCopied(false), 2200);
      setNotice('Sponsor link copied — anyone can pay ₦2,000 to extend this Circle by 30 days.');
    } catch {
      setError(`Copy this sponsor link: ${url}`);
    }
  }

  async function handlePromo() {
    const code = promoCode.trim();
    if (!code) {
      setPromoError('Enter a promo code.');
      return;
    }
    if (!me?.user) {
      onNeedSignIn?.('Sign in free to redeem a promo code.');
      return;
    }
    setPromoBusy(true);
    setPromoError(null);
    setNotice(null);
    try {
      const result = await redeemPromoCode(code, groupId ?? undefined);
      setNotice(
        `Promo applied — Book Club Pro is active until ${formatBillingDate(result.pro_expires_at)}.`
      );
      setPromoCode('');
      onUpgraded?.();
    } catch (err) {
      setPromoError(err instanceof Error ? err.message : 'Could not redeem that code');
    } finally {
      setPromoBusy(false);
    }
  }

  return (
    <BottomSheet open={open} onClose={onClose} title={title} subtitle={subtitle}>
      <div className="space-y-4 pb-2">
        {reason && (
          <div
            role="status"
            className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-900"
          >
            {reason}
          </div>
        )}

        {isSponsorMode && (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm leading-relaxed text-emerald-950">
            <p className="marge-serif text-base font-semibold">Sponsor this Circle</p>
            <p className="mt-1 text-xs">
              Pay ₦2,000 and the host gets 30 more days of Book Club Pro — up to 50 seats,
              {SPONSOR_PERKS}. The host keeps their own plan; you get the receipt.
            </p>
          </div>
        )}

        {!me?.user ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
            <p className="text-sm leading-relaxed text-stone-700">
              Sign in free first. Your plan and Circles stay with your email, and your{' '}
              {FEATURES.librarySync
                ? 'books stay on this device unless you turn on library sync.'
                : 'EPUB files never leave this device.'}
            </p>
            <button
              type="button"
              onClick={() =>
                onNeedSignIn?.(
                  isSponsorMode
                    ? 'Sign in free to sponsor this Circle.'
                    : 'Sign in free to upgrade your Circle.'
                )
              }
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Sign in free
            </button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 rounded-xl bg-stone-100 px-3 py-2 text-[11px] font-medium text-stone-700">
              <span aria-hidden="true">💳</span>
              <span>{CHANNELS}</span>
            </div>

            {visiblePlans.map((plan) => {
              const highlighted =
                (effectiveTier === 'author_pass' && plan.sku === 'author_pass') ||
                (effectiveTier === 'book_club_pro' && plan.sku === 'book_club_pro_monthly');
              const disabled =
                Boolean(busySku) || (plan.sku === 'author_pass' && !groupId);
              return (
                <div
                  key={plan.sku}
                  className={`space-y-3 rounded-2xl border bg-white p-4 ${
                    highlighted ? 'border-amber-400 ring-1 ring-amber-200' : 'border-stone-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="marge-serif text-lg font-semibold text-stone-900">
                        {plan.name}
                      </h3>
                      <p className="text-xs text-stone-600">
                        <span className="text-base font-semibold text-stone-900">{plan.price}</span>{' '}
                        {plan.cadence}
                      </p>
                    </div>
                    {plan.badge && (
                      <span className="shrink-0 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
                        {plan.badge}
                      </span>
                    )}
                  </div>
                  <BenefitList items={plan.benefits} />
                  {plan.note && <p className="text-[11px] text-stone-500">{plan.note}</p>}
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void startCheckout(plan.sku)}
                    className={`min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-white transition-transform duration-100 ease-out active:scale-[0.98] disabled:opacity-50 cursor-pointer ${
                      plan.sku === 'author_pass'
                        ? 'bg-stone-900 hover:bg-stone-800'
                        : 'bg-amber-700 hover:bg-amber-800'
                    }`}
                  >
                    {busySku === plan.sku
                      ? 'Starting checkout...'
                      : `${isSponsorMode && plan.sku === 'book_club_pro_monthly' ? 'Sponsor — ' : ''}Pay ${plan.price}`}
                  </button>
                </div>
              );
            })}

            {groupId && !isSponsorMode && (
              <div className="space-y-2 rounded-2xl border border-stone-200 bg-white p-4">
                <p className="text-sm font-medium text-stone-800">
                  Share Sponsor Link with Your Club
                </p>
                <p className="text-xs leading-relaxed text-stone-600">
                  Let any member pay ₦2,000 to extend this Circle&apos;s Pro by 30 days.
                </p>
                <button
                  type="button"
                  onClick={() => void handleSponsorShare()}
                  className="min-h-[44px] w-full rounded-xl border border-amber-300 bg-amber-50 px-4 text-sm font-medium text-amber-900 hover:bg-amber-100 cursor-pointer"
                >
                  {sponsorCopied ? 'Sponsor link copied' : 'Share Sponsor Link with Your Club'}
                </button>
              </div>
            )}

            <div className="space-y-2 rounded-2xl border border-stone-200 bg-white p-4">
              <label htmlFor="promo-code" className="text-sm font-medium text-stone-800">
                Have a promo code?
              </label>
              <div className="flex gap-2">
                <input
                  id="promo-code"
                  type="text"
                  value={promoCode}
                  onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                  placeholder="LAUNCH2026"
                  autoComplete="off"
                  className="min-h-[44px] flex-1 rounded-xl border border-stone-300 bg-stone-50 px-3 font-mono text-sm uppercase tracking-wide text-stone-900 outline-none focus:border-amber-500"
                />
                <button
                  type="button"
                  disabled={promoBusy || !promoCode.trim()}
                  onClick={() => void handlePromo()}
                  className="min-h-[44px] shrink-0 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white disabled:opacity-50 cursor-pointer"
                >
                  {promoBusy ? 'Checking...' : 'Apply'}
                </button>
              </div>
              {promoError && (
                <p role="alert" className="text-xs font-medium text-rose-700">
                  {promoError}
                </p>
              )}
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
