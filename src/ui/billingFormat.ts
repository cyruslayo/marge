/** Small shared formatters for the billing surfaces. */

/** 200000 → "₦2,000". Kobo is the smallest NGN unit (100 kobo = ₦1). */
export function formatKobo(kobo: number): string {
  const naira = Math.max(0, Math.round(kobo)) / 100;
  return `₦${naira.toLocaleString('en-NG', {
    maximumFractionDigits: naira % 1 === 0 ? 0 : 2,
  })}`;
}

/** A friendly date for expiry and receipts. Returns an em dash for null. */
export function formatBillingDate(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function formatBillingDateTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const SKU_LABELS: Record<string, string> = {
  book_club_pro_monthly: 'Book Club Pro — 30 days',
  book_club_pro_yearly: 'Book Club Pro — 1 year',
  author_pass: 'Author Beta Pass',
  edition_purchase: 'Commentary track',
};

export function billingSkuLabel(sku: string): string {
  return SKU_LABELS[sku] ?? sku.replace(/_/g, ' ');
}
