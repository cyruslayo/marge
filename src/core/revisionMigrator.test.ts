import { describe, expect, it } from 'vitest';
import { migrateAnnotationsToDraft } from './revisionMigrator';
import { normalizeText } from './textNormalize';
import type { Annotation, CanonicalDocument } from './types';

function makeDoc(ctsHash: string, texts: string[]): CanonicalDocument {
  return {
    cts_hash: ctsHash,
    shingle_signature: [1, 2, 3],
    title: 'Draft Manuscript',
    total_blocks: texts.length,
    blocks: texts.map((text, i) => ({
      block_index: i,
      text,
      normalized_text: normalizeText(text),
      chapter_index: 0,
      kind: 'paragraph',
    })),
  };
}

function makeAnn(id: string, blockIndex: number, exact: string, prefix = '', suffix = ''): Annotation {
  return {
    id,
    doc_hash: 'draft-1',
    group_id: 'beta-1',
    author_id: 'reader-1',
    type: 'comment',
    anchor: {
      source_cts_hash: 'draft-1',
      block_index: blockIndex,
      start_offset: 0,
      end_offset: exact.length,
      relative_progress: blockIndex / 3,
      exact,
      prefix,
      suffix,
    },
    body_text: `Note on ${exact}`,
    created_at: 1000,
  };
}

describe('Draft v1 -> v2 revisionMigrator', () => {
  it('classifies unchanged, edited, and resolved/removed passages across drafts', () => {
    const draft2 = makeDoc('draft-2', [
      'The rain fell steadily across the cobblestone square.',
      'Elena hesitated at the heavy oak door before knocking.',
      'A completely rewritten epilogue with new characters and setting.',
    ]);

    const prior: Annotation[] = [
      makeAnn('a-exact', 0, 'cobblestone square', 'across the ', '.'),
      makeAnn('a-fuzzy', 1, 'Elena hesitated at the oak door', '', ' before'),
      makeAnn('a-orphan', 2, 'The spaceship launched into hyperdrive', '', ''),
    ];

    const summary = migrateAnnotationsToDraft(prior, draft2);
    expect(summary.total).toBe(3);
    expect(summary.unchanged).toBe(1);
    expect(summary.edited).toBe(1);
    expect(summary.resolved_or_removed).toBe(1);

    expect(summary.items.find((i) => i.annotation.id === 'a-exact')?.classification).toBe('unchanged');
    expect(summary.items.find((i) => i.annotation.id === 'a-fuzzy')?.classification).toBe('edited');
    expect(summary.items.find((i) => i.annotation.id === 'a-orphan')?.classification).toBe(
      'resolved_or_removed'
    );
  });
});
