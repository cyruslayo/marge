import type { ProgressSnapshot } from '../workers/syncClient';
import type { ProgressRow } from './chapterPulse';

const MUTED_STYLE = { color: 'var(--reader-muted)' } as const;

interface CircleProgressListProps {
  rows: ProgressRow[];
  /** The server snapshots behind `rows`, in the same order, for each reader's last active date. */
  snapshots: ProgressSnapshot[];
  error: string | null;
}

/** Each circle member's whole-book progress as a labelled bar. */
export function CircleProgressList({ rows, snapshots, error }: CircleProgressListProps) {
  if (error) return <p className="text-xs text-rose-800">{error}</p>;
  if (rows.length === 0) {
    return <p className="text-xs" style={MUTED_STYLE}>No reader progress yet.</p>;
  }
  return (
    <>
      {rows.map((row, i) => (
        <div key={i} className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium">{row.label}</span>
            <span className="flex items-center gap-2">
              {snapshots[i]?.updated_at ? (
                <span style={MUTED_STYLE}>
                  active {new Date(snapshots[i].updated_at).toLocaleDateString()}
                </span>
              ) : null}
              <span className="font-mono" style={MUTED_STYLE}>{row.percent}%</span>
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={`${row.label}: whole-book progress`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={row.percent}
            className="h-1.5 w-full overflow-hidden rounded-full"
            style={{ backgroundColor: 'var(--reader-border)' }}
          >
            <div style={{ width: `${row.percent}%` }} className="h-full rounded-full bg-amber-700" />
          </div>
        </div>
      ))}
    </>
  );
}
