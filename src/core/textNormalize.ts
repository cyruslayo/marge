/**
 * Normalize text for canonical comparison and hashing:
 * NFKC normalization, curly-to-straight quotes, whitespace collapse, trim, and lowercase.
 */
export function normalizeText(str: string): string {
  return str
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Compute lowercase 64-char hex SHA-256 digest using Web Crypto API.
 */
export async function computeSha256(str: string): Promise<string> {
  const bytes = new TextEncoder().encode(str);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const hashArray = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < hashArray.length; i++) {
    hex += hashArray[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function murmurMix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function createSeeds(numHashes: number): { seedsA: Uint32Array; seedsB: Uint32Array } {
  const seedsA = new Uint32Array(numHashes);
  const seedsB = new Uint32Array(numHashes);
  let state = 0x9e3779b9;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  for (let i = 0; i < numHashes; i++) {
    seedsA[i] = next() | 1;
    seedsB[i] = next();
  }
  return { seedsA, seedsB };
}

/**
 * Compute a deterministic MinHash signature over word k-shingles of normalizedText.
 */
export function computeMinHashSignature(
  normalizedText: string,
  numHashes = 128,
  shingleSize = 5
): number[] {
  if (numHashes <= 0) {
    return [];
  }

  const words = normalizedText.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return new Array<number>(numHashes).fill(0);
  }

  const shingleHashes = new Set<number>();
  if (words.length < shingleSize) {
    shingleHashes.add(fnv1a32(words.join(' ')));
  } else {
    for (let i = 0; i <= words.length - shingleSize; i++) {
      const shingle = words.slice(i, i + shingleSize).join(' ');
      shingleHashes.add(fnv1a32(shingle));
    }
  }

  const { seedsA, seedsB } = createSeeds(numHashes);
  const mins = new Uint32Array(numHashes);
  mins.fill(0xffffffff);

  for (const h of shingleHashes) {
    for (let i = 0; i < numHashes; i++) {
      const mixed = murmurMix32((Math.imul(h, seedsA[i]) + seedsB[i]) >>> 0);
      if (mixed < mins[i]) {
        mins[i] = mixed;
      }
    }
  }

  return Array.from(mins);
}

/**
 * Estimate Jaccard similarity between two MinHash signatures of equal length.
 */
export function jaccardSimilarity(sigA: number[], sigB: number[]): number {
  if (sigA.length === 0 || sigA.length !== sigB.length) {
    return 0;
  }
  let matches = 0;
  for (let i = 0; i < sigA.length; i++) {
    if (sigA[i] === sigB[i]) {
      matches++;
    }
  }
  return matches / sigA.length;
}
