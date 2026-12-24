/**
 * Geometry of a page being folded over. The page is a W x H sheet hinged on its left edge.
 * `progress` runs from 0 (lying flat) to 1 (turned right over the hinge), and the fold is a
 * straight line that sweeps from the right edge to the left one. `tilt` leans that line so a
 * corner lifts first: positive for the bottom corner, negative for the top.
 */
export interface FoldPoint {
  x: number;
  y: number;
}

export interface PageFold {
  /** A point on the fold line, at mid-height. */
  origin: FoldPoint;
  /** CSS rotation, in radians, that lays an upright strip along the fold line. */
  angle: number;
  /** The part of the page still lying flat. */
  flat: FoldPoint[];
  /** The part folded over, in the page's own coordinates (before it is mirrored). */
  folded: FoldPoint[];
  /** CSS matrix() values mirroring the page across the fold line. */
  mirror: [number, number, number, number, number, number];
}

export const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

/** The furthest the fold may lean without crossing the hinge, which would tear the page out. */
export function maxTilt(width: number, height: number): number {
  return height > 0 ? Math.min(0.3, (0.9 * width) / (2 * height)) : 0;
}

/** Keep the part of a polygon where `side` is not negative. */
function clipPolygon(points: FoldPoint[], side: (p: FoldPoint) => number): FoldPoint[] {
  const out: FoldPoint[] = [];
  points.forEach((a, i) => {
    const b = points[(i + 1) % points.length];
    const da = side(a);
    const db = side(b);
    if (da >= 0) out.push(a);
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
      const t = da / (da - db);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  });
  return out;
}

export function foldPage(width: number, height: number, progress: number, tilt: number): PageFold {
  const p = clamp(progress, 0, 1);
  const limit = maxTilt(width, height);
  // The lean grows from nothing and settles back to nothing, so the page lands square.
  const slope = -clamp(tilt, -limit, limit) * 4 * p * (1 - p);
  const origin = { x: width * (1 - p), y: height / 2 };
  const pastFold = (q: FoldPoint) => q.x - (origin.x + slope * (q.y - origin.y));

  const page = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];

  const length = Math.hypot(slope, 1);
  const dx = slope / length;
  const dy = 1 / length;
  const a = 2 * dx * dx - 1;
  const b = 2 * dx * dy;
  const d = 2 * dy * dy - 1;
  return {
    origin,
    angle: -Math.atan(slope),
    flat: clipPolygon(page, (q) => -pastFold(q)),
    folded: clipPolygon(page, pastFold),
    mirror: [a, b, b, d, origin.x - a * origin.x - b * origin.y, origin.y - b * origin.x - d * origin.y],
  };
}

export function polygonCss(points: FoldPoint[]): string {
  if (points.length < 3) return 'polygon(0 0, 0 0, 0 0)';
  return `polygon(${points.map((q) => `${q.x.toFixed(2)}px ${q.y.toFixed(2)}px`).join(', ')})`;
}

/**
 * How far the page has turned for a finger that started at `startX` and has moved `dx`.
 * The fold always reaches the hinge (or the outer edge) before the finger runs out of screen.
 */
export function dragProgress(delta: -1 | 1, startX: number, dx: number, width: number): number {
  if (width <= 0) return delta === 1 ? 0 : 1;
  const room = Math.max(width * 0.45, delta === 1 ? startX : width - startX);
  const travelled = clamp((delta === 1 ? -dx : dx) / room, 0, 1);
  return delta === 1 ? travelled : 1 - travelled;
}

const FLICK_PX_PER_MS = 0.3;

/** On release: a flick decides by its direction, a slow drag by how far the page has come. */
export function shouldTurn(delta: -1 | 1, travelled: number, velocityX: number): boolean {
  const along = -delta * velocityX;
  if (along > FLICK_PX_PER_MS) return true;
  if (along < -FLICK_PX_PER_MS) return false;
  return travelled > 0.33;
}
