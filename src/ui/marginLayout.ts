/** Where notes rest in the margin: each level with its line, moved only to clear the others. */

export interface MarginItem {
  /** Where the note would start if it had the margin to itself. */
  wanted: number;
  height: number;
}

export interface MarginPlacement {
  tops: number[];
  /** Every note is inside the page. */
  fits: boolean;
  /** The furthest any note sits from its line. */
  drift: number;
}

/**
 * Items must be in reading order. `open` is the note being read: it keeps its line and the
 * others move out of its way.
 */
export function placeNotes(
  items: MarginItem[],
  { top, bottom, gap, open = -1 }: { top: number; bottom: number; gap: number; open?: number }
): MarginPlacement {
  const tops = items.map((item) => Math.max(top, item.wanted));
  if (open >= 0) {
    // Its line, or as near as leaves room for the notes above it.
    const above = items.slice(0, open).reduce((sum, item) => sum + item.height + gap, top);
    tops[open] = Math.max(above, Math.min(tops[open], bottom - items[open].height));
    for (let i = open - 1; i >= 0; i -= 1) {
      tops[i] = Math.min(tops[i], tops[i + 1] - gap - items[i].height);
    }
  }
  for (let i = 1; i < items.length; i += 1) {
    if (i !== open) tops[i] = Math.max(tops[i], tops[i - 1] + items[i - 1].height + gap);
  }
  let limit = bottom;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    tops[i] = Math.min(tops[i], limit - items[i].height);
    limit = tops[i] - gap;
  }
  return {
    tops,
    fits: items.length === 0 || tops[0] >= top,
    drift: items.reduce((max, item, i) => Math.max(max, Math.abs(tops[i] - item.wanted)), 0),
  };
}

/** Space from the edge of the text to a note, and from a note to the edge of the window. */
export const MARGIN_GAP_PX = 28;
const MARGIN_EDGE_PX = 24;
const MIN_NOTE_PX = 220;
const MAX_NOTE_PX = 300;

/** How wide notes can be beside the text, or 0 when they would not fit. */
export function marginNoteWidth(gutter: number): number {
  const room = Math.floor(gutter - MARGIN_GAP_PX - MARGIN_EDGE_PX);
  return room < MIN_NOTE_PX ? 0 : Math.min(MAX_NOTE_PX, room);
}
