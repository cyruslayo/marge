import { normalizeText } from './textNormalize';
import type { CanonicalDocument, ResolvedAnchor, SyncedAnnotationAnchor } from './types';

function bigramDice(a: string, b: string): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length < 2 || b.length < 2) {
    return a === b ? 1 : 0;
  }

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let intersection = 0;
  const totalB = b.length - 1;
  for (let i = 0; i < totalB; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      intersection++;
      bigramsA.set(bg, count - 1);
    }
  }

  const totalA = a.length - 1;
  return (2 * intersection) / (totalA + totalB);
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const m = a.length;
  const n = b.length;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);

  for (let j = 0; j <= n; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

function levenshteinSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

/**
 * Map a [normStart, normEnd) range in normalizeText(rawText) back to raw character
 * offsets [start, end) in rawText.
 */
function mapNormalizedRangeToRaw(
  rawText: string,
  normStart: number,
  normEnd: number
): { start: number; end: number } {
  const rawLen = rawText.length;
  if (rawLen === 0 || normEnd <= normStart) {
    return { start: 0, end: 0 };
  }

  // Build mapping from normalized char index -> [rawStart, rawEnd)
  const normToRawStart: number[] = [];
  const normToRawEnd: number[] = [];
  let inWhitespace = true; // Leading whitespace is trimmed

  for (let i = 0; i < rawLen; i++) {
    const ch = rawText[i];
    if (/\s/.test(ch)) {
      if (!inWhitespace) {
        normToRawStart.push(i);
        normToRawEnd.push(i + 1);
        inWhitespace = true;
      } else if (normToRawEnd.length > 0 && /\s/.test(rawText[normToRawEnd[normToRawEnd.length - 1] - 1])) {
        normToRawEnd[normToRawEnd.length - 1] = i + 1;
      }
      continue;
    }

    inWhitespace = false;
    const normCh = normalizeText(ch);
    for (let k = 0; k < normCh.length; k++) {
      normToRawStart.push(i);
      normToRawEnd.push(i + 1);
    }
  }

  // Remove trailing collapsed whitespace entry if present (matches .trim())
  while (
    normToRawStart.length > 0 &&
    /\s/.test(rawText[normToRawStart[normToRawStart.length - 1]])
  ) {
    normToRawStart.pop();
    normToRawEnd.pop();
  }

  if (normToRawStart.length === 0) {
    return { start: 0, end: 0 };
  }

  const clampedStart = Math.max(0, Math.min(normToRawStart.length - 1, normStart));
  const clampedEndIdx = Math.max(clampedStart, Math.min(normToRawEnd.length - 1, normEnd - 1));

  return {
    start: normToRawStart[clampedStart],
    end: normToRawEnd[clampedEndIdx],
  };
}

function computeContextScore(
  normBlock: string,
  matchStart: number,
  matchEnd: number,
  normPrefix: string,
  normSuffix: string
): number {
  const hasPrefix = normPrefix.length > 0;
  const hasSuffix = normSuffix.length > 0;
  if (!hasPrefix && !hasSuffix) return 1;

  const candPrefix = normBlock.slice(
    Math.max(0, matchStart - normPrefix.length),
    matchStart
  );
  const candSuffix = normBlock.slice(matchEnd, matchEnd + normSuffix.length);

  if (hasPrefix && hasSuffix) {
    return 0.5 * bigramDice(normPrefix, candPrefix) + 0.5 * bigramDice(normSuffix, candSuffix);
  }
  if (hasPrefix) {
    return bigramDice(normPrefix, candPrefix);
  }
  return bigramDice(normSuffix, candSuffix);
}

/**
 * Resolve a synced annotation anchor against a local CanonicalDocument using a 3-tier waterfall:
 * 0. O(1) exact hash match
 * 1. Windowed exact substring match (+/- 40 blocks) disambiguated by prefix/suffix Dice
 * 2. Windowed fuzzy substring match (similarity >= 0.75: 60% exact + 40% context)
 * 3. Graceful orphan fallback
 */
export function resolveEditionAnchor(
  anchor: SyncedAnnotationAnchor,
  localDoc: CanonicalDocument
): ResolvedAnchor {
  if (localDoc.blocks.length === 0 || localDoc.total_blocks === 0) {
    return { block_index: 0, start_offset: 0, end_offset: 0, status: 'orphaned' };
  }

  // Tier 0: O(1) Fast Path
  if (anchor.source_cts_hash === localDoc.cts_hash) {
    return {
      block_index: anchor.block_index,
      start_offset: anchor.start_offset,
      end_offset: anchor.end_offset,
      status: 'exact',
    };
  }

  const center = Math.max(
    0,
    Math.min(
      localDoc.blocks.length - 1,
      Math.floor(anchor.relative_progress * localDoc.total_blocks)
    )
  );
  const windowStart = Math.max(0, center - 40);
  const windowEnd = Math.min(localDoc.blocks.length - 1, center + 40);

  const normExact = normalizeText(anchor.exact);
  const normPrefix = normalizeText(anchor.prefix);
  const normSuffix = normalizeText(anchor.suffix);

  if (normExact.length === 0) {
    return { block_index: center, start_offset: 0, end_offset: 0, status: 'orphaned' };
  }

  // Tier 1: Windowed Exact Match
  let bestExact: {
    blockIndex: number;
    normStart: number;
    normEnd: number;
    contextScore: number;
    dist: number;
  } | null = null;

  for (let bIdx = windowStart; bIdx <= windowEnd; bIdx++) {
    const block = localDoc.blocks[bIdx];
    const haystack = block.normalized_text;
    let searchFrom = 0;

    while (searchFrom <= haystack.length - normExact.length) {
      const foundIdx = haystack.indexOf(normExact, searchFrom);
      if (foundIdx === -1) break;

      const endIdx = foundIdx + normExact.length;
      const contextScore = computeContextScore(
        haystack,
        foundIdx,
        endIdx,
        normPrefix,
        normSuffix
      );
      const dist = Math.abs(bIdx - center);

      if (
        !bestExact ||
        contextScore > bestExact.contextScore ||
        (contextScore === bestExact.contextScore && dist < bestExact.dist)
      ) {
        bestExact = {
          blockIndex: bIdx,
          normStart: foundIdx,
          normEnd: endIdx,
          contextScore,
          dist,
        };
      }

      searchFrom = foundIdx + 1;
    }
  }

  if (bestExact) {
    const rawBlock = localDoc.blocks[bestExact.blockIndex].text;
    const mapped = mapNormalizedRangeToRaw(
      rawBlock,
      bestExact.normStart,
      bestExact.normEnd
    );
    return {
      block_index: bestExact.blockIndex,
      start_offset: mapped.start,
      end_offset: mapped.end,
      status: 'exact',
    };
  }

  // Tier 2: Windowed Fuzzy Fallback
  const targetLen = normExact.length;
  const coarseStep = Math.max(1, Math.floor(targetLen / 6));
  const lengthOffsets = targetLen > 2 ? [-1, 0, 1] : [0, 1];

  let bestFuzzy: {
    blockIndex: number;
    normStart: number;
    normEnd: number;
    score: number;
    dist: number;
  } | null = null;

  for (let bIdx = windowStart; bIdx <= windowEnd; bIdx++) {
    const haystack = localDoc.blocks[bIdx].normalized_text;
    if (haystack.length === 0) continue;

    // Coarse pass: collect top candidate start positions by bigramDice
    const coarseCandidates: Array<{ pos: number; coarseScore: number }> = [];
    const maxStart = Math.max(0, haystack.length - Math.max(1, targetLen - 1));

    for (let pos = 0; pos <= maxStart; pos += coarseStep) {
      const slice = haystack.slice(pos, pos + targetLen);
      const dice = bigramDice(normExact, slice);
      if (dice >= 0.4) {
        coarseCandidates.push({ pos, coarseScore: dice });
      }
    }

    // Also include end-aligned start if haystack >= targetLen
    if (haystack.length >= targetLen) {
      const tailPos = haystack.length - targetLen;
      const dice = bigramDice(normExact, haystack.slice(tailPos, tailPos + targetLen));
      if (dice >= 0.4) {
        coarseCandidates.push({ pos: tailPos, coarseScore: dice });
      }
    }

    if (coarseCandidates.length === 0 && haystack.length < targetLen + 4) {
      coarseCandidates.push({ pos: 0, coarseScore: 0 });
    }

    coarseCandidates.sort((a, b) => b.coarseScore - a.coarseScore);
    const topCandidates = coarseCandidates.slice(0, 6);
    const seenRanges = new Set<number>();

    for (const cand of topCandidates) {
      const fineMin = Math.max(0, cand.pos - coarseStep);
      const fineMax = Math.min(haystack.length - 1, cand.pos + coarseStep);

      for (let start = fineMin; start <= fineMax; start++) {
        for (const deltaLen of lengthOffsets) {
          const winLen = Math.max(1, targetLen + deltaLen);
          const end = Math.min(haystack.length, start + winLen);
          if (end <= start) continue;

          const key = (start << 16) | end;
          if (seenRanges.has(key)) continue;
          seenRanges.add(key);

          const sub = haystack.slice(start, end);
          const exactSim = levenshteinSimilarity(normExact, sub);
          if (exactSim < 0.55) continue;

          const contextSim = computeContextScore(
            haystack,
            start,
            end,
            normPrefix,
            normSuffix
          );
          const combined = 0.6 * exactSim + 0.4 * contextSim;
          const dist = Math.abs(bIdx - center);

          if (
            !bestFuzzy ||
            combined > bestFuzzy.score ||
            (combined === bestFuzzy.score && dist < bestFuzzy.dist)
          ) {
            bestFuzzy = {
              blockIndex: bIdx,
              normStart: start,
              normEnd: end,
              score: combined,
              dist,
            };
          }
        }
      }
    }
  }

  if (bestFuzzy && bestFuzzy.score >= 0.75) {
    const rawBlock = localDoc.blocks[bestFuzzy.blockIndex].text;
    const mapped = mapNormalizedRangeToRaw(
      rawBlock,
      bestFuzzy.normStart,
      bestFuzzy.normEnd
    );
    return {
      block_index: bestFuzzy.blockIndex,
      start_offset: mapped.start,
      end_offset: mapped.end,
      status: 'fuzzy',
    };
  }

  // Tier 3: Graceful Orphan
  return {
    block_index: center,
    start_offset: 0,
    end_offset: 0,
    status: 'orphaned',
  };
}
