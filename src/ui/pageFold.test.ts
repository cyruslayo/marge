import { describe, expect, it } from 'vitest';
import { dragProgress, foldPage, type FoldPoint, maxTilt, shouldTurn } from './pageFold';

const W = 390;
const H = 844;

function area(points: FoldPoint[]): number {
  return Math.abs(
    points.reduce((sum, a, i) => {
      const b = points[(i + 1) % points.length];
      return sum + a.x * b.y - b.x * a.y;
    }, 0) / 2
  );
}

describe('page fold', () => {
  it('lies flat at the start and is wholly turned at the end, square in both', () => {
    const tilt = maxTilt(W, H);
    expect(area(foldPage(W, H, 0, tilt).flat)).toBeCloseTo(W * H);
    expect(area(foldPage(W, H, 0, tilt).folded)).toBeCloseTo(0);
    expect(area(foldPage(W, H, 1, tilt).flat)).toBeCloseTo(0);
    expect(area(foldPage(W, H, 1, tilt).folded)).toBeCloseTo(W * H);
  });

  it('never loses paper, and never tears the page off its hinge', () => {
    for (const [w, h] of [[W, H], [1400, 800], [320, 1000]]) {
      for (let p = 0.02; p < 1; p += 0.07) {
        for (const tilt of [-9, -0.1, 0, 0.1, 9]) {
          const fold = foldPage(w, h, p, tilt);
          expect(area(fold.flat) + area(fold.folded)).toBeCloseTo(w * h, 3);
          expect(fold.folded.every((q) => q.x > 0)).toBe(true);
        }
      }
    }
  });

  it('mirrors the folded part onto the page, leaving the fold line where it is', () => {
    const { mirror: [a, b, c, d, e, f], origin, angle } = foldPage(W, H, 0.4, 0.15);
    const map = (q: FoldPoint) => ({ x: a * q.x + c * q.y + e, y: b * q.x + d * q.y + f });
    // A point 100px along the line, found the way CSS rotates the shading strips.
    const onLine = { x: origin.x - 100 * Math.sin(angle), y: origin.y + 100 * Math.cos(angle) };
    expect(map(onLine).x).toBeCloseTo(onLine.x);
    expect(map(onLine).y).toBeCloseTo(onLine.y);
    expect(map({ x: W, y: H / 2 }).x).toBeLessThan(origin.x);
    // The bottom corner leads for a positive tilt.
    expect(map({ x: W, y: H }).x).toBeLessThan(map({ x: W, y: 0 }).x);
  });

  it('follows the finger, forwards and back', () => {
    expect(dragProgress(1, 300, 0, W)).toBe(0);
    expect(dragProgress(1, 300, -150, W)).toBeCloseTo(0.5);
    expect(dragProgress(1, 300, -300, W)).toBe(1);
    expect(dragProgress(1, 300, 80, W)).toBe(0);
    expect(dragProgress(-1, 90, 0, W)).toBe(1);
    expect(dragProgress(-1, 90, 150, W)).toBeCloseTo(0.5);
  });

  it('lets a flick decide, then the distance', () => {
    expect(shouldTurn(1, 0.1, -0.8)).toBe(true);
    expect(shouldTurn(1, 0.9, 0.8)).toBe(false);
    expect(shouldTurn(-1, 0.1, 0.8)).toBe(true);
    expect(shouldTurn(1, 0.2, 0)).toBe(false);
    expect(shouldTurn(1, 0.5, 0)).toBe(true);
  });
});
