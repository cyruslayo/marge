/**
 * Optional response clustering — deterministic extractive grouping with
 * an injected, pure clusterer as the only model seam.
 *
 * Contract (tested by property tests):
 * - Conservation: every input response id appears exactly once across
 *   `clusters[].responseIds` and `unclusteredResponseIds`. Invented ids
 *   from a clusterer are dropped; duplicates collapse to one assignment;
 *   ids a clusterer omits fall into `unclusteredResponseIds`.
 * - Determinism: response ids are sorted inside every bucket, themes are
 *   sorted by (label, id), and the clusterer (when present) is invoked
 *   with responses sorted by (createdAt, id) — so permuting the input
 *   array does not change the output for any deterministic clusterer.
 * - Fallback: with no clusterer, responses group by structured value
 *   (single choice / exact multi-choice set / rating); text and voice
 *   responses have no structured key and land in the single unclustered
 *   bucket. A clusterer that throws, or returns neither a theme array
 *   nor a `{themes}` object, falls back to that same single unclustered
 *   bucket (`source: 'fallback_single_bucket'`).
 *
 * "Model disabled = no clusterer" is therefore the deterministic
 * extractive path. This module never publishes anything:
 * `autoPublished` is the literal `false` on every result.
 */

import type { PromptResponse, PromptResponseValue } from './types';

export interface ClustererTheme {
  /** Optional; generated deterministically when absent. */
  id?: string;
  /** Optional label; falls back to the id. */
  label?: string;
  responseIds: readonly string[];
}

export type ClustererOutput =
  | readonly ClustererTheme[]
  | { themes: readonly ClustererTheme[]; unclusteredResponseIds?: readonly string[] };

/** Injected pure clusterer. Receives responses sorted by (createdAt, id). */
export type ResponseClusterer = (
  responses: readonly PromptResponse[]
) => ClustererOutput;

export interface ResponseCluster {
  id: string;
  label: string;
  responseIds: string[];
}

export type ClusteringSource =
  | 'structured'
  | 'clusterer'
  | 'fallback_single_bucket'
  | 'unclustered'
  | 'empty';

export interface ClusteringResult {
  clusters: ResponseCluster[];
  unclusteredResponseIds: string[];
  /** Total distinct input responses accounted for (equals input count after id dedupe). */
  assignedCount: number;
  source: ClusteringSource;
  /** Clustering is advisory only; nothing is ever auto-published. */
  autoPublished: false;
}

function compareForClusterer(a: PromptResponse, b: PromptResponse): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function sortedUnique(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}

/** Deterministic theme ordering: by label, then id, then joined members. */
function compareThemes(
  a: { id: string; label: string; responseIds: readonly string[] },
  b: { id: string; label: string; responseIds: readonly string[] }
): number {
  if (a.label !== b.label) return a.label < b.label ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  const aj = a.responseIds.join('\u0000');
  const bj = b.responseIds.join('\u0000');
  return aj < bj ? -1 : aj > bj ? 1 : 0;
}

function structuredKey(value: PromptResponseValue | unknown): { id: string; label: string } | null {
  if (!value || typeof value !== 'object') return null;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === 'single_choice') {
    const choice = (value as { choice?: unknown }).choice;
    if (typeof choice === 'string') {
      return { id: `structured:single_choice:${choice}`, label: choice };
    }
    return null;
  }
  if (kind === 'multi_choice') {
    const choices = (value as { choices?: unknown }).choices;
    if (Array.isArray(choices)) {
      const sorted = [...choices.filter((c): c is string => typeof c === 'string')].sort();
      const label = sorted.join(', ');
      return { id: `structured:multi_choice:${sorted.join('+')}`, label };
    }
    return null;
  }
  if (kind === 'rating') {
    const rating = (value as { rating?: unknown }).rating;
    if (typeof rating === 'number' && Number.isFinite(rating)) {
      return { id: `structured:rating:${rating}`, label: `rating ${rating}` };
    }
    return null;
  }
  return null;
}

function structuredClustering(responses: readonly PromptResponse[]): ClusteringResult {
  const byKey = new Map<string, { id: string; label: string; members: string[] }>();
  const unclustered: string[] = [];
  for (const response of responses) {
    const key = structuredKey(response.value);
    if (!key) {
      unclustered.push(response.id);
      continue;
    }
    const bucket = byKey.get(key.id) ?? { ...key, members: [] };
    bucket.members.push(response.id);
    byKey.set(key.id, bucket);
  }
  const clusters: ResponseCluster[] = [...byKey.values()]
    .map((bucket) => ({
      id: bucket.id,
      label: bucket.label,
      responseIds: sortedUnique(bucket.members),
    }))
    .sort(compareThemes);
  return {
    clusters,
    unclusteredResponseIds: sortedUnique(unclustered),
    assignedCount: clusters.reduce((n, c) => n + c.responseIds.length, 0) + new Set(unclustered).size,
    source: clusters.length > 0 ? 'structured' : 'unclustered',
    autoPublished: false,
  };
}

function fallbackResult(uniqueIds: readonly string[]): ClusteringResult {
  return {
    clusters: [],
    unclusteredResponseIds: sortedUnique(uniqueIds),
    assignedCount: new Set(uniqueIds).size,
    source: 'fallback_single_bucket',
    autoPublished: false,
  };
}

function clustererClustering(
  responses: readonly PromptResponse[],
  uniqueIds: readonly string[],
  clusterer: ResponseClusterer
): ClusteringResult {
  const known = new Set(uniqueIds);
  let output: ClustererOutput;
  try {
    output = clusterer([...responses].sort(compareForClusterer));
  } catch {
    return fallbackResult(uniqueIds);
  }
  let rawThemes: readonly ClustererTheme[];
  if (Array.isArray(output)) {
    rawThemes = output as readonly ClustererTheme[];
  } else if (
    output &&
    typeof output === 'object' &&
    Array.isArray((output as { themes?: unknown }).themes)
  ) {
    rawThemes = (output as { themes: readonly ClustererTheme[] }).themes;
  } else {
    return fallbackResult(uniqueIds);
  }

  // Normalize themes: keep only known ids, dedupe globally (first theme in
  // deterministic theme order wins a contested id).
  interface DraftTheme {
    id: string;
    label: string;
    responseIds: string[];
    sortJoined: string;
  }
  const drafts: Omit<DraftTheme, 'sortJoined'>[] = [];
  for (const theme of rawThemes) {
    if (!theme || typeof theme !== 'object' || !Array.isArray(theme.responseIds)) continue;
    const members = theme.responseIds.filter(
      (id): id is string => typeof id === 'string' && known.has(id)
    );
    if (members.length === 0) continue;
    const label =
      typeof theme.label === 'string' && theme.label.trim().length > 0
        ? theme.label
        : typeof theme.id === 'string' && theme.id.trim().length > 0
          ? theme.id
          : '';
    drafts.push({
      id: typeof theme.id === 'string' ? theme.id : '',
      label,
      responseIds: members,
    });
  }
  drafts.sort((a, b) =>
    compareThemes(
      { ...a, responseIds: sortedUnique(a.responseIds) },
      { ...b, responseIds: sortedUnique(b.responseIds) }
    )
  );

  const assigned = new Set<string>();
  const mergedById = new Map<string, { id: string; label: string; members: Set<string> }>();
  drafts.forEach((draft, index) => {
    const id = draft.id.length > 0 ? draft.id : `cluster-${index}`;
    const label = draft.label.length > 0 ? draft.label : id;
    const existing = mergedById.get(id) ?? { id, label, members: new Set<string>() };
    if (existing.label === id && label !== id) existing.label = label;
    mergedById.set(id, existing);
    for (const responseId of draft.responseIds) {
      if (assigned.has(responseId)) continue;
      assigned.add(responseId);
      existing.members.add(responseId);
    }
  });

  const clusters: ResponseCluster[] = [...mergedById.values()]
    .filter((bucket) => bucket.members.size > 0)
    .map((bucket) => ({
      id: bucket.id,
      label: bucket.label,
      responseIds: [...bucket.members].sort(),
    }))
    .sort(compareThemes);

  const unclustered = uniqueIds.filter((id) => !assigned.has(id));
  return {
    clusters,
    unclusteredResponseIds: sortedUnique(unclustered),
    assignedCount: assigned.size + unclustered.length,
    source: 'clusterer',
    autoPublished: false,
  };
}

/**
 * Cluster one prompt's responses. With no clusterer this is the
 * deterministic structured grouping described in the module doc; with a
 * clusterer its output is validated for conservation (every response
 * exactly once, no invented ids) and any failure falls back to the
 * single unclustered bucket. Duplicate input response ids are treated as
 * one response (first occurrence in sorted order wins for grouping).
 */
export function clusterPromptResponses(
  responses: readonly PromptResponse[],
  clusterer?: ResponseClusterer | null
): ClusteringResult {
  const list = (responses ?? []).filter(
    (r) => r && typeof r.id === 'string' && r.id.length > 0
  );
  if (list.length === 0) {
    return {
      clusters: [],
      unclusteredResponseIds: [],
      assignedCount: 0,
      source: 'empty',
      autoPublished: false,
    };
  }
  // Dedupe by id deterministically: sort by (createdAt, id), keep first.
  const deduped: PromptResponse[] = [];
  const seen = new Set<string>();
  for (const response of [...list].sort(compareForClusterer)) {
    if (seen.has(response.id)) continue;
    seen.add(response.id);
    deduped.push(response);
  }
  const uniqueIds = deduped.map((r) => r.id);

  if (!clusterer) return structuredClustering(deduped);
  return clustererClustering(deduped, uniqueIds, clusterer);
}