/**
 * Synchronous SHA-256 (hex) over bytes or UTF-8 text.
 *
 * Archive verification must be synchronous and identical in browser
 * workers and Node/Vitest, so this is a small self-contained
 * implementation rather than WebCrypto. The round constants are derived
 * from the fractional parts of cube roots of the first 64 primes (and
 * the initial state from square roots of the first 8 primes), exactly as
 * in FIPS 180-4; the test suite pins known-answer vectors, which would
 * catch any wrong constant.
 */

const textEncoder = new TextEncoder();

function firstPrimes(count: number): number[] {
  const primes: number[] = [];
  let candidate = 2;
  while (primes.length < count) {
    let prime = true;
    for (const p of primes) {
      if (p * p > candidate) break;
      if (candidate % p === 0) {
        prime = false;
        break;
      }
    }
    if (prime) primes.push(candidate);
    candidate += candidate === 2 ? 1 : 2;
  }
  return primes;
}

const PRIMES = firstPrimes(64);

function fractionWord(value: number): number {
  return Math.floor((value - Math.floor(value)) * 4294967296) | 0;
}

const INITIAL_STATE = PRIMES.slice(0, 8).map((p) => fractionWord(Math.sqrt(p)));
const ROUND_CONSTANTS = PRIMES.map((p) => fractionWord(Math.cbrt(p)));

function rightRotate(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** SHA-256 of `input` as lowercase hex. Strings are UTF-8 encoded. */
export function sha256Hex(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  const bitLength = bytes.byteLength * 8;
  const paddedLength = Math.ceil((bytes.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  // 64-bit big-endian bit length (inputs here are far below 2^53 bits).
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 4294967296), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const state = [...INITIAL_STATE];
  const w = new Array<number>(64).fill(0);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getInt32(offset + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 =
        rightRotate(w[t - 15], 7) ^ rightRotate(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 =
        rightRotate(w[t - 2], 17) ^ rightRotate(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = state as [
      number, number, number, number, number, number, number, number,
    ];
    for (let t = 0; t < 64; t++) {
      const sum1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choose + ROUND_CONSTANTS[t] + w[t]) | 0;
      const sum0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    state[0] = (state[0] + a) | 0;
    state[1] = (state[1] + b) | 0;
    state[2] = (state[2] + c) | 0;
    state[3] = (state[3] + d) | 0;
    state[4] = (state[4] + e) | 0;
    state[5] = (state[5] + f) | 0;
    state[6] = (state[6] + g) | 0;
    state[7] = (state[7] + h) | 0;
  }

  return state
    .map((word) => (word >>> 0).toString(16).padStart(8, '0'))
    .join('');
}