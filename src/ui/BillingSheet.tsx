import { useCallback, useEffect, useState } from 'react';
import { FEATURES } from '../config/features';
import {
  getBillingSummary,
  initializePaystack,
  type BillingSku,
  type BillingSummary,
  type MeResponse,
  type PaymentReceipt,
} from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';
import {
  billingSkuLabel,
  formatBillingDate,
  formatBillingDateTime,
  formatKobo,
} from './billingFormat';

interface BillingSheetProps {
  open: boolean;
  onClose: () => void;
  me: MeResponse | null;
  onNeedSignIn?: (reason?: string) => void;
  /** Refresh the app-wide account state after a renewal. */
  onUpgraded?: () => void;
}

function receiptStatus(receipt: PaymentReceipt): string {
  if (receipt.status === 'success') return 'Paid';
  if (receipt.status === 'pending') return 'Pending';
  return receipt.status;
}

/** Plan status, one-tap renewal and receipt history, opened from Settings. */
export function BillingSheet({
  open,
  onClose,
  me,
  onNeedSignIn,
  onUpgraded,
}: BillingSheetProps) {
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busySku, setBusySku] = useState<BillingSku | null>(null);

  const load = useCallback(async () => {
    if (!me?.user) {
      setSummary(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setSummary(await getBillingSummary());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load billing');
    } finally {
      setLoading(false);
    }
  }, [me?.user]);

  useEffect(() => {
    if (!open) {
      setNotice(null);
      setError(null);
      setBusySku(null);
      return;
    }
    void load();
  }, [open, load]);

  async function renew(sku: BillingSku) {
    if (!me?.user) {
      onNeedSignIn?.('Sign in free to renew Book Club Pro.');
      return;
    }
    setBusySku(sku);
    setError(null);
    setNotice(null);
    try {
      const result = await initializePaystack({
        sku,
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
      setNotice('Your renewal is active.');
      await load();
      onUpgraded?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the renewal');
    } finally {
      setBusySku(null);
    }
  }

  const tierLabel =
    summary?.tier === 'book_club_pro'
      ? 'Book Club Pro'
      : summary?.tier === 'guest'
        ? 'Guest'
        : 'Free plan';
  const expiry = summary?.pro_expires_at ?? me?.user?.pro_expires_at ?? null;
  const active = summary?.pro_active ?? (expiry != null && expiry > Date.now());
  const receipts = summary?.receipts ?? [];

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Billing & Receipts"
      subtitle="Your plan, expiry and payment history"
    >
      <div className="space-y-4 pb-2">
        {!me?.user ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
            <p className="text-sm leading-relaxed text-stone-700">
              Sign in to see your plan, expiry date and receipts.{' '}
              {FEATURES.librarySync
                ? 'Your books stay on this device unless you turn on library sync.'
                : 'Your EPUBs stay on this device.'}
            </p>
            <button
              type="button"
              onClick={() => onNeedSignIn?.('Sign in free to view your billing.')}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Sign in free
            </button>
          </div>
        ) : (
          <>
            {error && (
              <p role="alert" className="text-xs font-medium text-rose-700">
                {error}
              </p>
            )}
            {notice && (
              <p className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                {notice}
              </p>
            )}

            <section className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-[11px] font-medium uppercase tracking-wide text-stone-500">
                    Current plan
                  </p>
                  <h3 className="marge-serif text-lg font-semibold text-stone-900">{tierLabel}</h3>
                </div>
                <span
                  className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                    active
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                      : 'border-stone-200 bg-stone-50 text-stone-700'
                  }`}
                >
                  {active ? 'Active' : 'Free'}
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-stone-500">Expires</dt>
                  <dd className="font-medium text-stone-900">
                    {expiry ? formatBillingDate(expiry) : 'No expiry'}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500">Active Circles</dt>
                  <dd className="font-medium text-stone-900">
                    {summary?.hosted_circle_count ?? '—'}
                  </dd>
                </div>
              </dl>
              {loading && <p className="text-xs text-stone-500">Refreshing…</p>}

              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={Boolean(busySku)}
                  onClick={() => void renew('book_club_pro_monthly')}
                  className="min-h-[44px] w-full rounded-xl bg-amber-700 px-4 text-sm font-medium text-white hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
                >
                  {busySku === 'book_club_pro_monthly'
                    ? 'Starting renewal...'
                    : 'Renew 30 days — ₦2,000'}
                </button>
                <button
                  type="button"
                  disabled={Boolean(busySku)}
                  onClick={() => void renew('book_club_pro_yearly')}
                  className="min-h-[44px] w-full rounded-xl border border-amber-300 bg-amber-50 px-4 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50 cursor-pointer"
                >
                  {busySku === 'book_club_pro_yearly'
                    ? 'Starting renewal...'
                    : 'Renew 1 year — ₦20,000 (save ₦4,000)'}
                </button>
              </div>
              <p className="text-[11px] text-stone-500">
                Bank Transfer, OPay, PalmPay, USSD and Cards are accepted.
              </p>
            </section>

            <section className="space-y-2">
              <h3 className="text-sm font-medium text-stone-800">Payment history</h3>
              {receipts.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-stone-200 bg-white/60 px-4 py-5 text-center text-xs text-stone-500">
                  No payments yet.
                </p>
              ) : (
                receipts.map((receipt) => (
                  <div
                    key={receipt.reference}
                    className="rounded-2xl border border-stone-200 bg-white p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-stone-900">
                          {billingSkuLabel(receipt.sku)}
                        </p>
                        <p className="truncate font-mono text-[10px] text-stone-500">
                          {receipt.reference}
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className="text-sm font-semibold text-stone-900">
                          {formatKobo(receipt.amount_kobo)}
                        </p>
                        <p className="text-[10px] text-stone-500">{receiptStatus(receipt)}</p>
                      </div>
                    </div>
                    <p className="mt-1 text-[11px] text-stone-500">
                      {formatBillingDateTime(receipt.paid_at ?? receipt.created_at)}
                    </p>
                  </div>
                ))
              )}
            </section>
          </>
        )}
      </div>
    </BottomSheet>
  );
}
