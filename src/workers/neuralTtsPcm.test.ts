import { describe, expect, it } from 'vitest';
import { inspectAndSanitizePcm } from './neuralTtsPcm';

describe('inspectAndSanitizePcm', () => {
  it('accepts valid finite speech-like PCM and preserves amplitudes in range', () => {
    const pcm = new Float32Array([0, 0.25, -0.5, 0.8, -0.1]);
    const expected = Array.from(pcm);
    const report = inspectAndSanitizePcm(pcm);
    expect(report.valid).toBe(true);
    expect(report.nonFiniteCount).toBe(0);
    expect(report.peak).toBeCloseTo(0.8, 5);
    expect(Array.from(pcm)).toEqual(expected);
  });

  it('rejects all-NaN buffers and zeroes them out', () => {
    const pcm = new Float32Array([NaN, NaN, Infinity, -Infinity]);
    const report = inspectAndSanitizePcm(pcm);
    expect(report).toEqual({ valid: false, peak: 0, nonFiniteCount: 4 });
    expect(Array.from(pcm)).toEqual([0, 0, 0, 0]);
  });

  it('rejects silent all-zero or empty buffers', () => {
    expect(inspectAndSanitizePcm(new Float32Array([0, 0, 0]))).toEqual({
      valid: false,
      peak: 0,
      nonFiniteCount: 0,
    });
    expect(inspectAndSanitizePcm(new Float32Array(0))).toEqual({
      valid: false,
      peak: 0,
      nonFiniteCount: 0,
    });
  });

  it('rejects blown-out WebGPU garbage peaks and clamps samples to [-1, 1]', () => {
    const pcm = new Float32Array([0.1, 350000, -42]);
    const report = inspectAndSanitizePcm(pcm);
    expect(report).toEqual({ valid: false, peak: 350000, nonFiniteCount: 0 });
    expect(Array.from(pcm)).toEqual([0.10000000149011612, 1, -1]);
  });

  it('allows mild overshoots and clamps them cleanly to [-1, 1]', () => {
    const pcm = new Float32Array([-1.08, 0.4, 1.08]);
    const report = inspectAndSanitizePcm(pcm);
    expect(report.valid).toBe(true);
    expect(report.peak).toBeCloseTo(1.08, 5);
    expect(report.nonFiniteCount).toBe(0);
    expect(Array.from(pcm)).toEqual([-1, 0.4000000059604645, 1]);
  });
});
