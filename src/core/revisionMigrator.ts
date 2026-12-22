import { resolvePassage } from './passage';
import type { Annotation, CanonicalDocument, ResolvedAnchor } from './types';

export type MigrationStatus = 'unchanged' | 'edited' | 'resolved_or_removed';

export interface MigratedAnnotationItem {
  annotation: Annotation;
  resolved: ResolvedAnchor;
  classification: MigrationStatus;
}

export interface RevisionMigrationSummary {
  total: number;
  unchanged: number;
  edited: number;
  resolved_or_removed: number;
  items: MigratedAnnotationItem[];
}

export function migrateAnnotationsToDraft(
  priorAnnotations: Annotation[],
  newDoc: CanonicalDocument
): RevisionMigrationSummary {
  let unchanged = 0;
  let edited = 0;
  let resolved_or_removed = 0;

  const items: MigratedAnnotationItem[] = priorAnnotations.map((annotation) => {
    const resolved = resolvePassage(annotation.anchor, annotation.continuation, newDoc);
    let classification: MigrationStatus;
    if (resolved.status === 'exact') {
      classification = 'unchanged';
      unchanged++;
    } else if (resolved.status === 'fuzzy') {
      classification = 'edited';
      edited++;
    } else {
      classification = 'resolved_or_removed';
      resolved_or_removed++;
    }
    return { annotation, resolved, classification };
  });

  return {
    total: priorAnnotations.length,
    unchanged,
    edited,
    resolved_or_removed,
    items,
  };
}
