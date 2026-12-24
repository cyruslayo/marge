/**
 * What a synced book looks like, and how two devices' versions become one.
 *
 * Each device remembers the last version it shared with the server (the "base"). Comparing both
 * sides with it shows who changed what, so most merges need no clock at all: if only one side
 * changed, that side wins. Clocks only settle a change made on both.
 */

export interface BookRecord {
  title: string;
  author: string | null;
  language: string | null;
  cover_asset_id: string | null;
  total_blocks: number;
  added_at: number;
  /** When the reader last edited title, author or cover. Null when they never did, or before this was recorded. */
  edited_at: number | null;
}

export interface PlaceSpot {
  chapter_index: number;
  block_index: number;
  chapter_ratio: number;
  /** The reader's percent at this spot. */
  pct: number | null;
  /** When the reader was here. */
  at: number;
}

export interface PlaceRecord {
  /** Furthest point read: the spoiler shield depends on it, so it never goes back. */
  far_block: number;
  far_offset: number;
  spot: PlaceSpot | null;
  finished_at: number | null;
  last_opened_at: number | null;
}

export interface CoverRecord {
  asset_id: string;
  mime_type: string;
  /** A small picture for the shelf, in base64. */
  data_b64: string;
}

/** Opening a book can settle a paragraph or two away from the saved spot. That is not reading. */
export const SETTLE_BLOCKS = 2;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/** Null when the value is not a usable record. Unknown fields are ignored. */
export function parseBookRecord(value: unknown): BookRecord | null {
  if (!isObject(value)) return null;
  const title = text(value.title, 2000);
  if (!title) return null;
  return {
    title,
    author: text(value.author, 2000),
    language: text(value.language, 100),
    cover_asset_id: text(value.cover_asset_id, 200),
    total_blocks: count(value.total_blocks) ?? 0,
    added_at: count(value.added_at) ?? 0,
    edited_at: count(value.edited_at),
  };
}

export function parsePlaceRecord(value: unknown): PlaceRecord | null {
  if (!isObject(value)) return null;
  const spot = isObject(value.spot) ? value.spot : null;
  const chapter = count(spot?.chapter_index);
  const block = count(spot?.block_index);
  const ratio = spot?.chapter_ratio;
  const pct = spot?.pct;
  return {
    far_block: count(value.far_block) ?? 0,
    far_offset: count(value.far_offset) ?? 0,
    spot:
      chapter === null || block === null
        ? null
        : {
            chapter_index: chapter,
            block_index: block,
            chapter_ratio:
              typeof ratio === 'number' && Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0,
            pct:
              typeof pct === 'number' && Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : null,
            at: count(spot?.at) ?? 0,
          },
    finished_at: count(value.finished_at),
    last_opened_at: count(value.last_opened_at),
  };
}

export function parseCoverRecord(value: unknown): CoverRecord | null {
  if (!isObject(value)) return null;
  const asset_id = text(value.asset_id, 200);
  const mime_type = text(value.mime_type, 100);
  if (!asset_id || !mime_type || !/^image\/(jpeg|png|webp)$/.test(mime_type)) return null;
  const data = value.data_b64;
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(data)) return null;
  return { asset_id, mime_type, data_b64: data };
}

export function sameBook(a: BookRecord, b: BookRecord): boolean {
  return (
    a.title === b.title &&
    a.author === b.author &&
    a.language === b.language &&
    a.cover_asset_id === b.cover_asset_id &&
    a.total_blocks === b.total_blocks &&
    a.added_at === b.added_at &&
    a.edited_at === b.edited_at
  );
}

function sameSpot(a: PlaceSpot | null, b: PlaceSpot | null): boolean {
  if (!a || !b) return a === b;
  return a.chapter_index === b.chapter_index && a.block_index === b.block_index;
}

/** `at` is left out: saving the same spot again is not a change. */
export function samePlace(a: PlaceRecord, b: PlaceRecord): boolean {
  return (
    a.far_block === b.far_block &&
    a.far_offset === b.far_offset &&
    a.finished_at === b.finished_at &&
    a.last_opened_at === b.last_opened_at &&
    sameSpot(a.spot, b.spot)
  );
}

export interface BookMerge {
  merged: BookRecord;
  /** A version the reader might miss, to keep on this device. */
  displaced: BookRecord | null;
}

function details(record: BookRecord): string {
  return JSON.stringify([record.title, record.author, record.cover_asset_id]);
}

export function mergeBook(
  local: BookRecord,
  remote: BookRecord,
  base: BookRecord | null
): BookMerge {
  const added_at = Math.min(local.added_at || remote.added_at, remote.added_at || local.added_at);
  if (base && sameBook(local, base)) return { merged: { ...remote, added_at }, displaced: null };
  if (base && sameBook(remote, base)) return { merged: { ...local, added_at }, displaced: null };

  // Changed on both, or never compared before. A known edit beats an unknown one, and with
  // nothing to go on the synced version stays.
  const localWins = (local.edited_at ?? -1) > (remote.edited_at ?? -1);
  const winner = localWins ? local : remote;
  const loser = localWins ? remote : local;
  // Without an edit, a missing author or cover is a gap to fill, not a choice to respect.
  const fill = winner.edited_at === null;
  const merged: BookRecord = {
    ...winner,
    added_at,
    language: winner.language || loser.language,
    author: fill ? (winner.author ?? loser.author) : winner.author,
    cover_asset_id: fill ? (winner.cover_asset_id ?? loser.cover_asset_id) : winner.cover_asset_id,
    total_blocks: winner.total_blocks || loser.total_blocks,
  };
  return { merged, displaced: details(merged) === details(local) ? null : local };
}

/** A book that was opened and never read: still at its very start, and never further. */
function untouched(place: PlaceRecord): boolean {
  return (
    place.far_block <= SETTLE_BLOCKS &&
    (place.spot === null || place.spot.block_index <= SETTLE_BLOCKS)
  );
}

function moved(spot: PlaceSpot | null, base: PlaceSpot | null): boolean {
  return spot !== null && !sameSpot(spot, base);
}

function onlySettled(spot: PlaceSpot, base: PlaceSpot | null): boolean {
  return (
    base !== null &&
    spot.chapter_index === base.chapter_index &&
    Math.abs(spot.block_index - base.block_index) <= SETTLE_BLOCKS
  );
}

function mergeSpot(
  local: PlaceSpot | null,
  remote: PlaceSpot | null,
  base: PlaceSpot | null
): PlaceSpot | null {
  if (!local || !remote) return local ?? remote;
  const localMoved = moved(local, base);
  const remoteMoved = moved(remote, base);
  if (!localMoved) return remote;
  if (!remoteMoved) return local;
  // Both moved. A device that was only opened must not pull the reader back to its old page.
  const localSettled = onlySettled(local, base);
  const remoteSettled = onlySettled(remote, base);
  if (localSettled !== remoteSettled) return localSettled ? remote : local;
  return local.at > remote.at ? local : remote;
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return Math.min(a, b);
}

function latest(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return Math.max(a, b);
}

export function mergePlace(
  local: PlaceRecord,
  remote: PlaceRecord,
  base: PlaceRecord | null
): PlaceRecord {
  const localIsFurther =
    local.far_block > remote.far_block ||
    (local.far_block === remote.far_block && local.far_offset >= remote.far_offset);
  const far = localIsFurther ? local : remote;
  // Opening a book on a new device shows its first page. However recent, that is not a place the
  // reader chose over the one they had reached. Going back to re-read is: it leaves `far` behind.
  const spot =
    untouched(local) !== untouched(remote) && local.spot && remote.spot
      ? untouched(local)
        ? remote.spot
        : local.spot
      : mergeSpot(local.spot, remote.spot, base?.spot ?? null);
  return {
    far_block: far.far_block,
    far_offset: far.far_offset,
    spot,
    finished_at: earliest(local.finished_at, remote.finished_at),
    last_opened_at: latest(local.last_opened_at, remote.last_opened_at),
  };
}

/**
 * Where another device left off, when that is somewhere else than this device's own spot.
 * Used to offer the reader the jump while the book is open.
 */
export function spotElsewhere(
  local: PlaceSpot | null,
  remote: PlaceSpot | null,
  base: PlaceSpot | null
): PlaceSpot | null {
  if (!remote || !moved(remote, base)) return null;
  if (local && onlySettled(remote, local)) return null;
  return remote;
}
