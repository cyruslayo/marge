/**
 * What a device and the server say to each other about a synced library.
 * Shared by both, so it must not import anything from the browser or from Node.
 */

/** Every part of a book package has this size, except the last one. */
export const LIBRARY_PART_BYTES = 4 * 1024 * 1024;
export const LIBRARY_MAX_BOOK_BYTES = 200 * 1024 * 1024;
/** One record, as JSON. A cover is the largest: a small image in base64. */
export const LIBRARY_MAX_RECORD_BYTES = 400 * 1024;
export const LIBRARY_PUSH_MAX_BYTES = 1024 * 1024;
export const LIBRARY_PUSH_MAX_RECORDS = 100;

/** Names the library a request is meant for, so a changed account can never receive it. */
export const LIBRARY_HEADER = 'x-marge-library';

/**
 * The reader's places, passed between devices without starting the server
 * (cloudflare/placeRelay.ts). Small enough for a request that outlives the page.
 */
export const LIBRARY_PLACES_PATH = '/api/library/places';
export const LIBRARY_PLACES_MAX = 150;
export const LIBRARY_PLACES_MAX_BYTES = 60_000;

export interface LibraryPlace {
  id: string;
  data: unknown;
}

export interface LibraryPlacesResponse {
  /** Pass this as `since` next time. */
  version: number;
  places: LibraryPlace[];
}

export const LIBRARY_KINDS = ['book', 'place', 'cover'] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

export function isLibraryKind(value: unknown): value is LibraryKind {
  return typeof value === 'string' && (LIBRARY_KINDS as readonly string[]).includes(value);
}

export const BOOK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface LibraryStatusResponse {
  /** The account this browser is signed in to now. */
  user_id: string;
  /** Null when this account has not turned sync on anywhere. */
  library_id: string | null;
}

/** One record as the server holds it. */
export interface LibraryRecordWire {
  kind: LibraryKind;
  /** The book's cts_hash. */
  id: string;
  seq: number;
  data: unknown;
}

/** A book file that is complete on the server. */
export interface LibraryPackageWire {
  id: string;
  package_id: string;
  bytes: number;
  seq: number;
}

export interface LibraryChangesResponse {
  records: LibraryRecordWire[];
  packages: LibraryPackageWire[];
  /** Pass this as `since` next time. */
  cursor: number;
  /** The newest change in the library. Lower than the device's cursor after a server restore. */
  latest_seq: number;
  more: boolean;
}

export interface LibraryPushRecord {
  kind: LibraryKind;
  id: string;
  /** The version this change was made on top of; 0 for a new record. */
  base_seq: number;
  data: unknown;
}

export type LibraryPushResult =
  | { ok: true; kind: LibraryKind; id: string; seq: number }
  /** Another device wrote first. Merge with `current` and push again. */
  | { ok: false; kind: LibraryKind; id: string; current: LibraryRecordWire | null };

export interface LibraryUploadRequest {
  id: string;
  bytes: number;
  /** SHA-256 of every part, in order. */
  parts: string[];
}

export type LibraryUploadResponse =
  | { ready: true; package_id: string }
  | { ready: false; package_id: string; received: number[] };

export interface LibraryManifestResponse {
  package_id: string;
  id: string;
  bytes: number;
  parts: string[];
}

export function partCountFor(bytes: number): number {
  return Math.ceil(bytes / LIBRARY_PART_BYTES);
}

export function partSizeAt(bytes: number, index: number): number {
  return Math.min(LIBRARY_PART_BYTES, bytes - index * LIBRARY_PART_BYTES);
}
