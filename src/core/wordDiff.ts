import type { RevisionMigrationSummary } from './revisionMigrator';

export interface WordDiffToken {
  kind: 'equal' | 'insert' | 'delete';
  text: string;
}

/**
 * Pure LCS word-level diff for Author Beta 3.0 revision comparison.
 */
export function diffWords(oldText: string, newText: string): WordDiffToken[] {
  const a = oldText.trim().split(/\s+/).filter(Boolean);
  const b = newText.trim().split(/\s+/).filter(Boolean);
  const m = a.length;
  const n = b.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const raw: WordDiffToken[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ kind: 'equal', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ kind: 'delete', text: a[i] });
      i++;
    } else {
      raw.push({ kind: 'insert', text: b[j] });
      j++;
    }
  }
  while (i < m) raw.push({ kind: 'delete', text: a[i++] });
  while (j < n) raw.push({ kind: 'insert', text: b[j++] });

  const merged: WordDiffToken[] = [];
  for (const tok of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === tok.kind) {
      prev.text = `${prev.text} ${tok.text}`;
    } else {
      merged.push({ ...tok });
    }
  }
  return merged;
}

export function computeBetaImpact(summary: RevisionMigrationSummary): {
  revisedCount: number;
  byAuthor: Array<{ author_id: string; count: number }>;
} {
  const counts = new Map<string, number>();
  let revisedCount = 0;
  for (const item of summary.items) {
    if (item.classification === 'edited' || item.classification === 'resolved_or_removed') {
      revisedCount++;
      counts.set(item.annotation.author_id, (counts.get(item.annotation.author_id) ?? 0) + 1);
    }
  }
  const byAuthor = Array.from(counts.entries())
    .map(([author_id, count]) => ({ author_id, count }))
    .sort((a, b) => b.count - a.count);
  return { revisedCount, byAuthor };
}
