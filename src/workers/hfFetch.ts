/**
 * Fetch used by transformers.js for model downloads.
 *
 * Hugging Face's edge answers a 404 with no CORS headers to any request whose
 * Referer is a `*.workers.dev` host, which the browser reports as a CORS error.
 * Sending model downloads without a referrer avoids that, and the Hub never
 * needed the page address anyway.
 */
export function hfFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, { ...init, referrerPolicy: 'no-referrer' });
}
