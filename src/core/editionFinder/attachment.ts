/**
 * Attachment decision: when may a downloaded candidate document be attached
 * to the user's reading record?
 *
 * Nothing attaches silently. `decideAttachment` is a pure decision function
 * — it mutates nothing — and `attach` is returned only when ALL of these
 * hold: the candidate passes the license gate, a preview of the downloaded
 * document matched the user's quotes well enough (see
 * {@link summarizePreviewMatch}), the document hash from that preview is
 * present, there is no conflicting existing link, and the user explicitly
 * confirmed.
 *
 * Precedence (first matching rule wins), so outcomes are predictable:
 * 1. `already-linked` — an existing link hash equals the preview hash.
 * 2. `reject`/`link-conflict` — an existing link hash differs from the
 *    preview hash (attaching would silently replace a link).
 * 3. `reject`/`unsafe-provider-url` — a present provider/download/evidence
 *    URL fails the https-only sanitizer.
 * 4. `reject`/`license-not-allowed` or `candidate-not-downloadable` — the
 *    license gate fails (see `license.ts`).
 * 5. `preview-needed` — no preview was supplied, or it carries no document
 *    hash (`preview-required` / `preview-incomplete`).
 * 6. `reject`/`invalid-preview` — preview counts are malformed.
 * 7. `reject`/`preview-mismatch` — the preview did not match well enough.
 * 8. `confirm-required` — everything is valid but the user has not
 *    confirmed; nothing attaches without explicit confirmation.
 * 9. `attach`/`ready`.
 */
import { explainDownloadGate, sanitizeProviderUrl } from './license';
import { isDownloadableLicenseKind } from './types';
import { PREVIEW_MATCH_THRESHOLD } from './types';
import type { EditionCandidate } from './types';

export interface PreviewMatch {
  quoteHits: number;
  totalQuotes: number;
  documentHash?: string | null;
}

export type PreviewMatchStatus =
  | 'invalid'
  | 'no-quotes'
  | 'no-hits'
  | 'weak'
  | 'matching'
  | 'strong';

export interface PreviewMatchSummary {
  status: PreviewMatchStatus;
  quoteHits: number;
  totalQuotes: number;
  hitRate: number;
  /** True iff this preview is good enough to support attachment. */
  usable: boolean;
  threshold: number;
}

/**
 * Summarize a preview match. `usable` requires at least one quote, at
 * least one hit, and a hit rate >= {@link PREVIEW_MATCH_THRESHOLD} (0.5).
 * A document with no quotes can never be verified this way (`no-quotes`,
 * not usable). Malformed counts yield `invalid` (not usable).
 */
export function summarizePreviewMatch(
  preview: PreviewMatch | null | undefined
): PreviewMatchSummary {
  const rawHits =
    preview && typeof preview.quoteHits === 'number' && Number.isFinite(preview.quoteHits)
      ? preview.quoteHits
      : 0;
  const rawTotal =
    preview &&
    typeof preview.totalQuotes === 'number' &&
    Number.isFinite(preview.totalQuotes)
      ? preview.totalQuotes
      : 0;

  const valid =
    preview !== null &&
    preview !== undefined &&
    typeof preview === 'object' &&
    Number.isInteger(rawHits) &&
    Number.isInteger(rawTotal) &&
    rawHits >= 0 &&
    rawTotal >= 0 &&
    rawHits <= rawTotal &&
    // Non-finite/non-number inputs were coerced to 0 above; make sure the
    // originals really were finite numbers.
    typeof preview.quoteHits === 'number' &&
    Number.isFinite(preview.quoteHits) &&
    typeof preview.totalQuotes === 'number' &&
    Number.isFinite(preview.totalQuotes);

  if (!valid) {
    return {
      status: 'invalid',
      quoteHits: rawHits,
      totalQuotes: rawTotal,
      hitRate: 0,
      usable: false,
      threshold: PREVIEW_MATCH_THRESHOLD,
    };
  }

  const hitRate =
    rawTotal > 0 ? Math.round((rawHits / rawTotal) * 1e6) / 1e6 : 0;
  let status: PreviewMatchStatus;
  if (rawTotal === 0) status = 'no-quotes';
  else if (rawHits === 0) status = 'no-hits';
  else if (hitRate < PREVIEW_MATCH_THRESHOLD) status = 'weak';
  else if (hitRate >= 0.8) status = 'strong';
  else status = 'matching';

  return {
    status,
    quoteHits: rawHits,
    totalQuotes: rawTotal,
    hitRate,
    usable: status === 'matching' || status === 'strong',
    threshold: PREVIEW_MATCH_THRESHOLD,
  };
}

function normalizeHash(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toLowerCase();
  return cleaned.length > 0 ? cleaned : undefined;
}

export type AttachmentAction =
  | 'attach'
  | 'preview-needed'
  | 'confirm-required'
  | 'already-linked'
  | 'reject';

export type AttachmentDecisionReason =
  | 'ready'
  | 'preview-required'
  | 'preview-incomplete'
  | 'user-confirmation-required'
  | 'already-linked'
  | 'link-conflict'
  | 'unsafe-provider-url'
  | 'license-not-allowed'
  | 'candidate-not-downloadable'
  | 'invalid-preview'
  | 'preview-mismatch';

export interface AttachmentDecisionInput {
  candidate: EditionCandidate;
  previewMatch?: PreviewMatch | null;
  userConfirmed: boolean;
  existingLinkedDocHash?: string | null;
}

export interface AttachmentDecision {
  action: AttachmentAction;
  reason: AttachmentDecisionReason;
  candidateId: string;
  documentHash?: string;
  preview?: PreviewMatchSummary;
}

/** Decide whether a candidate document may be attached. Never mutates. */
export function decideAttachment(
  input: AttachmentDecisionInput
): AttachmentDecision {
  const candidate = input?.candidate as EditionCandidate | null | undefined;
  const candidateId =
    candidate && typeof candidate.id === 'string' ? candidate.id : '';
  const previewMatch = input?.previewMatch ?? null;
  const preview = previewMatch ? summarizePreviewMatch(previewMatch) : undefined;
  const existingHash = normalizeHash(input?.existingLinkedDocHash);
  const previewHash = normalizeHash(previewMatch?.documentHash);

  const base: Pick<AttachmentDecision, 'candidateId' | 'preview'> = {
    candidateId,
    ...(preview ? { preview } : {}),
  };

  // 1-2. Existing-link checks.
  if (existingHash && previewHash) {
    if (existingHash === previewHash) {
      return {
        ...base,
        action: 'already-linked',
        reason: 'already-linked',
        documentHash: previewHash,
      };
    }
    return { ...base, action: 'reject', reason: 'link-conflict', documentHash: previewHash };
  }

  // 3. Unsafe URLs present on an otherwise-present candidate.
  const license =
    candidate && typeof candidate.license === 'object' && candidate.license !== null
      ? candidate.license
      : null;
  const urlsToCheck: unknown[] = [
    candidate?.providerUrl,
    candidate?.downloadUrl,
    license?.evidenceUrl,
  ];
  for (const u of urlsToCheck) {
    if (u === undefined || u === null) continue;
    if (typeof u === 'string' && u.trim().length === 0) continue;
    if (sanitizeProviderUrl(u) === null) {
      return { ...base, action: 'reject', reason: 'unsafe-provider-url' };
    }
  }

  // 4. License gate.
  const gate = explainDownloadGate(candidate ?? null);
  if (!gate.allowed) {
    const licenseKind =
      license && typeof license.kind === 'string'
        ? license.kind.trim().toLowerCase()
        : '';
    const licenseReason =
      !license ||
      license.downloadAllowed !== true ||
      !isDownloadableLicenseKind(licenseKind) ||
      (licenseKind === 'author-direct' &&
        sanitizeProviderUrl(license.evidenceUrl) === null);
    return {
      ...base,
      action: 'reject',
      reason: licenseReason
        ? 'license-not-allowed'
        : 'candidate-not-downloadable',
    };
  }

  // 5. Preview presence/completeness.
  if (!previewMatch) {
    return { ...base, action: 'preview-needed', reason: 'preview-required' };
  }
  if (!previewHash) {
    return { ...base, action: 'preview-needed', reason: 'preview-incomplete' };
  }

  // 6-7. Preview validity and match quality.
  if (!preview || preview.status === 'invalid') {
    return {
      ...base,
      action: 'reject',
      reason: 'invalid-preview',
      documentHash: previewHash,
    };
  }
  if (!preview.usable) {
    return {
      ...base,
      action: 'reject',
      reason: 'preview-mismatch',
      documentHash: previewHash,
    };
  }

  // 8. Explicit confirmation is mandatory.
  if (input?.userConfirmed !== true) {
    return {
      ...base,
      action: 'confirm-required',
      reason: 'user-confirmation-required',
      documentHash: previewHash,
    };
  }

  return {
    ...base,
    action: 'attach',
    reason: 'ready',
    documentHash: previewHash,
  };
}