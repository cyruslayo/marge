/**
 * Inspects and sanitizes synthesized Kokoro PCM samples in place.
 *
 * Kokoro-82M on WebGPU can occasionally emit `NaN`, silent zeros, or extreme
 * out-of-range spikes (> 10) from FP16 overflow or `ConvTranspose` driver bugs
 * without throwing an error. Checking the waveform lets the worker retry on
 * WASM `q8` before sending silent or corrupted audio to Web Audio.
 */

export interface PcmQualityReport {
  valid: boolean;
  peak: number;
  nonFiniteCount: number;
}

const MIN_AUDIBLE_PEAK = 1e-4;
const MAX_PLAUSIBLE_PEAK = 10;

export function inspectAndSanitizePcm(pcm: Float32Array): PcmQualityReport {
  let nonFiniteCount = 0;
  let peak = 0;

  for (let i = 0; i < pcm.length; i += 1) {
    const sample = pcm[i];
    if (!Number.isFinite(sample)) {
      nonFiniteCount += 1;
      pcm[i] = 0;
      continue;
    }
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    if (sample > 1) pcm[i] = 1;
    else if (sample < -1) pcm[i] = -1;
  }

  const valid =
    pcm.length > 0 &&
    nonFiniteCount === 0 &&
    peak > MIN_AUDIBLE_PEAK &&
    peak <= MAX_PLAUSIBLE_PEAK;

  return { valid, peak, nonFiniteCount };
}
