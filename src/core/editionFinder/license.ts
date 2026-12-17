/**
 * License gate and structural file-metadata checks.
 *
 * `canOfferOneClickDownload` is the single authority for "may the UI offer
 * a one-click download button for this candidate?" It is true ONLY when all
 * of the following hold (see `explainDownloadGate` for the exact rules):
 *
 * 1. the candidate claims `downloadable === true` (strictly);
 * 2. a license object exists with `downloadAllowed === true` (strictly);
 * 3. the license kind (trimmed, lower-cased) is in the documented allowlist
 *    {@link DOWNLOADABLE_LICENSE_KINDS};
 * 4. a provider is identified (`source` or `provider`, non-empty);
 * 5. the candidate has a non-empty `id`;
 * 6. for `author-direct` licenses, a valid https `evidenceUrl` is present;
 * 7. any `providerUrl` / `downloadUrl` / `evidenceUrl` that IS present
 *    passes {@link sanitizeProviderUrl} (https-only). An unsafe URL blocks
 *    the offer; the candidate falls back to external-link/manual handling.
 *
 * Missing or unknown licenses therefore never yield a download offer.
 * Note `coverUrl` is intentionally NOT part of this gate: it is display
 * metadata the UI must sanitize separately before rendering.
 */
import {
  MAX_EDITION_FILE_SIZE_BYTES,
  MAX_PROVIDER_URL_LENGTH,
  isDownloadableLicenseKind,
} from './types';
import type {
  EditionCandidate,
  EditionFileFormat,
} from './types';

/**
 * Validate and normalize a provider/evidence/download URL.
 *
 * Rules (all must hold, otherwise `null` is returned):
 * - input is a non-empty string of at most {@link MAX_PROVIDER_URL_LENGTH}
 *   characters after trimming;
 * - no whitespace, control characters, or backslashes anywhere (checked
 *   BEFORE parsing, because the URL parser silently strips some of them);
 * - scheme is exactly `https:` (http, `javascript:`, `data:`, protocol-
 *   relative and relative references are all rejected);
 * - no embedded credentials (`user:pass@host`);
 * - hostname is a public-looking host containing a dot; `localhost`,
 *   `*.localhost`, and `*.local` are rejected.
 *
 * On success the URL's serialized form is returned with any fragment
 * removed (fragments are client-side state, never part of a download).
 */
export function sanitizeProviderUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > MAX_PROVIDER_URL_LENGTH) return null;
  if (/[\u0000-\u0020\u007f\\]/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes('_')) return null;
  if (host === 'localhost' || host.endsWith('.localhost')) return null;
  if (host.endsWith('.local')) return null;
  if (!host.includes('.')) return null;

  parsed.hash = '';
  return parsed.href;
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export type DownloadGateReason =
  | 'ok'
  | 'missing-candidate'
  | 'not-downloadable'
  | 'missing-license'
  | 'license-download-not-allowed'
  | 'license-kind-not-allowlisted'
  | 'missing-provider'
  | 'author-direct-evidence-required'
  | 'unsafe-url';

export interface DownloadGateExplanation {
  allowed: boolean;
  reason: DownloadGateReason;
}

/**
 * Explain the license gate decision for a candidate. Rules are evaluated in
 * the order documented at the top of this file; the first failing rule is
 * the reported reason. Runtime-defensive: malformed candidates simply fail.
 */
export function explainDownloadGate(
  candidate: EditionCandidate | null | undefined
): DownloadGateExplanation {
  if (!candidate || typeof candidate !== 'object') {
    return { allowed: false, reason: 'missing-candidate' };
  }
  if (!nonEmptyString(candidate.id)) {
    return { allowed: false, reason: 'missing-candidate' };
  }
  if (candidate.downloadable !== true) {
    return { allowed: false, reason: 'not-downloadable' };
  }
  const license = candidate.license;
  if (!license || typeof license !== 'object') {
    return { allowed: false, reason: 'missing-license' };
  }
  if (license.downloadAllowed !== true) {
    return { allowed: false, reason: 'license-download-not-allowed' };
  }
  const kind =
    typeof license.kind === 'string'
      ? license.kind.trim().toLowerCase()
      : '';
  if (!isDownloadableLicenseKind(kind)) {
    return { allowed: false, reason: 'license-kind-not-allowlisted' };
  }
  const provider =
    nonEmptyString(candidate.source) ||
    nonEmptyString(candidate.provider);
  if (!provider) {
    return { allowed: false, reason: 'missing-provider' };
  }

  // Any URL that is present must be safe; author-direct additionally
  // requires evidence to exist at all.
  const evidence = license.evidenceUrl;
  const hasEvidence =
    typeof evidence === 'string' && evidence.trim().length > 0;
  if (kind === 'author-direct' && !hasEvidence) {
    return { allowed: false, reason: 'author-direct-evidence-required' };
  }
  const urlsToCheck: unknown[] = [
    candidate.providerUrl,
    candidate.downloadUrl,
    evidence,
  ];
  for (const u of urlsToCheck) {
    if (u === undefined || u === null) continue;
    if (typeof u === 'string' && u.trim().length === 0) continue;
    if (sanitizeProviderUrl(u) === null) {
      return { allowed: false, reason: 'unsafe-url' };
    }
  }
  return { allowed: true, reason: 'ok' };
}

/** True iff a one-click download may be offered for this candidate. */
export function canOfferOneClickDownload(
  candidate: EditionCandidate | null | undefined
): boolean {
  return explainDownloadGate(candidate).allowed;
}

// ---------------------------------------------------------------------------
// Structural pre-check of an edition file, before any network or ingest.
// ---------------------------------------------------------------------------

export interface EditionFileMetadataInput {
  mimeType?: string;
  contentType?: string;
  fileName?: string;
  filename?: string;
  extension?: string;
  sizeBytes?: number;
  size?: number;
  byteLength?: number;
  url?: string;
}

export type EditionFileRejectReason =
  | 'ok'
  | 'missing-metadata'
  | 'unsafe-url'
  | 'invalid-size'
  | 'size-too-large'
  | 'missing-format'
  | 'unsupported-mime'
  | 'unsupported-extension'
  | 'mime-extension-mismatch';

export interface EditionFileMetadataValidation {
  accepted: boolean;
  reason: EditionFileRejectReason;
  format?: EditionFileFormat;
  mimeType?: string;
  extension?: string;
  sizeBytes?: number;
}

const MIME_TO_FORMAT: Readonly<Record<string, EditionFileFormat>> = {
  'application/epub+zip': 'epub',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
};

const EXTENSION_TO_FORMAT: Readonly<Record<string, EditionFileFormat>> = {
  epub: 'epub',
  pdf: 'pdf',
  txt: 'txt',
  text: 'txt',
  html: 'html',
  htm: 'html',
};

function reject(
  reason: EditionFileRejectReason
): EditionFileMetadataValidation {
  return { accepted: false, reason };
}

/**
 * Structural pre-check for an edition file before any network fetch or
 * ingest. Rules, in evaluation order:
 *
 * 1. input must be an object; a present `url` must pass
 *    {@link sanitizeProviderUrl};
 * 2. size (`sizeBytes`/`size`/`byteLength`) must be a finite integer with
 *    `0 < size <= MAX_EDITION_FILE_SIZE_BYTES` (100 MiB);
 * 3. at least one of mime type or extension must be present, and each
 *    present value must be in the supported map (epub/pdf/txt/html);
 *    mime parameters (`; charset=...`) are ignored;
 * 4. when both are present they must agree on the format.
 *
 * This is a cheap sanity gate only — it proves nothing about file content.
 */
export function validateEditionFileMetadata(
  input: EditionFileMetadataInput | null | undefined
): EditionFileMetadataValidation {
  if (!input || typeof input !== 'object') return reject('missing-metadata');
  const rec = input as Record<string, unknown>;

  const url = rec.url;
  if (url !== undefined && url !== null && url !== '') {
    if (sanitizeProviderUrl(url) === null) return reject('unsafe-url');
  }

  const sizeRaw = rec.sizeBytes ?? rec.size ?? rec.byteLength;
  if (
    typeof sizeRaw !== 'number' ||
    !Number.isFinite(sizeRaw) ||
    !Number.isInteger(sizeRaw) ||
    sizeRaw <= 0
  ) {
    return reject('invalid-size');
  }
  if (sizeRaw > MAX_EDITION_FILE_SIZE_BYTES) {
    return reject('size-too-large');
  }

  const mimeRaw =
    typeof rec.mimeType === 'string'
      ? rec.mimeType
      : typeof rec.contentType === 'string'
        ? rec.contentType
        : '';
  const mimeType = mimeRaw.split(';')[0].trim().toLowerCase();

  let extRaw =
    typeof rec.extension === 'string' ? rec.extension : '';
  if (!extRaw) {
    const fileName =
      (typeof rec.fileName === 'string' && rec.fileName) ||
      (typeof rec.filename === 'string' && rec.filename) ||
      '';
    const dot = fileName.lastIndexOf('.');
    if (dot >= 0 && dot < fileName.length - 1) {
      extRaw = fileName.slice(dot + 1);
    }
  }
  const extension = extRaw.trim().toLowerCase().replace(/^\./, '');

  if (!mimeType && !extension) return reject('missing-format');

  let mimeFormat: EditionFileFormat | undefined;
  if (mimeType) {
    mimeFormat = MIME_TO_FORMAT[mimeType];
    if (!mimeFormat) return reject('unsupported-mime');
  }
  let extFormat: EditionFileFormat | undefined;
  if (extension) {
    extFormat = EXTENSION_TO_FORMAT[extension];
    if (!extFormat) return reject('unsupported-extension');
  }
  if (mimeFormat && extFormat && mimeFormat !== extFormat) {
    return reject('mime-extension-mismatch');
  }

  const format = (mimeFormat ?? extFormat) as EditionFileFormat;
  return {
    accepted: true,
    reason: 'ok',
    format,
    mimeType: mimeType || undefined,
    extension: extension || undefined,
    sizeBytes: sizeRaw,
  };
}