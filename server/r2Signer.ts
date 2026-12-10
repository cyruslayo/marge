import crypto from 'node:crypto';

/**
 * Input for a single Cloudflare R2 / S3 request signature.
 *
 * This is a deliberately small, dependency-free implementation of AWS
 * Signature Version 4 (`AWS4-HMAC-SHA256`) so the server can talk to R2
 * without pulling in the AWS SDK.
 */
export interface SignR2RequestInput {
  method: string;
  /** Absolute object URL, e.g. https://acct.r2.cloudflarestorage.com/bucket/key */
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** R2 always uses `auto`; S3 uses the bucket region. */
  region?: string;
  body?: Buffer | Uint8Array | string | null;
  contentType?: string | null;
  now?: Date;
}

/** Headers the caller can hand straight to `fetch`. */
export type SignedR2Headers = Record<string, string>;

const ALGORITHM = 'AWS4-HMAC-SHA256';
const SERVICE = 's3';

/** RFC 3986 encoding, as AWS requires (encodeURIComponent leaves some chars). */
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function sha256Hex(data: string | Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

/** `2026-01-02T03:04:05.000Z` -> `20260102T030405Z` */
function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]/g, '').replace(/\.\d{3}/, '');
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

/** Sorted, encoded `key=value&…` query string (empty when there is no query). */
function canonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of searchParams.entries()) {
    pairs.push([uriEncode(key), uriEncode(value)]);
  }
  pairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1
  );
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function payloadHash(body: Buffer | Uint8Array | string | null | undefined): string {
  if (body == null) return sha256Hex(Buffer.alloc(0));
  return sha256Hex(body);
}

/**
 * Signs one R2/S3 request with AWS Signature Version 4.
 *
 * Returns the exact headers the request must carry. `Host` is included in the
 * signature even though HTTP clients set it themselves; callers should not
 * override it.
 */
export function signR2Request(input: SignR2RequestInput): SignedR2Headers {
  const region = input.region ?? 'auto';
  const method = input.method.toUpperCase();
  const url = new URL(input.url);
  const now = input.now ?? new Date();
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const host = url.host;
  const bodyHash = payloadHash(input.body);
  const contentType = input.contentType?.trim() || null;

  const headers: Array<[string, string]> = [
    ['host', host],
    ['x-amz-content-sha256', bodyHash],
    ['x-amz-date', amzDate],
  ];
  if (contentType) headers.push(['content-type', contentType]);
  headers.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalHeaders = headers
    .map(([name, value]) => `${name}:${collapseWhitespace(value)}\n`)
    .join('');
  const signedHeaders = headers.map(([name]) => name).join(';');

  const canonicalRequest = [
    method,
    url.pathname || '/',
    canonicalQueryString(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${SERVICE}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, SERVICE);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const authorization =
    `${ALGORITHM} Credential=${input.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const signedHeadersOut: SignedR2Headers = {
    Host: host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': bodyHash,
    Authorization: authorization,
  };
  if (contentType) signedHeadersOut['Content-Type'] = contentType;
  return signedHeadersOut;
}
