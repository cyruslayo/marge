import { describe, expect, it } from 'vitest';
import {
  annotationSigningPayload,
  checkAnnotationSignature,
  continuationSigningPayload,
} from './annotationSignature';
import { decodeLibraryArchive, encodeLibraryArchive, LIBRARY_ARCHIVE_VERSION } from './libraryBackup';
import { exportMargeArchive, importMargeArchive } from './margeArchive';
import {
  buildPassageAnchors,
  MAX_PASSAGE_BLOCKS,
  MAX_PASSAGE_CHARS,
  passageText,
  resolvePassage,
} from './passage';
import { migrateAnnotationsToDraft } from './revisionMigrator';
import { generateSigningKeyPair, signPayload, verifyPayload } from './signing';
import { normalizeText } from './textNormalize';
import type { Annotation, BlockKind, CanonicalDocument } from './types';

function makeDoc(hash: string, texts: Array<string | [string, BlockKind]>): CanonicalDocument {
  return {
    cts_hash: hash,
    title: 'Passage',
    shingle_signature: [],
    total_blocks: texts.length,
    blocks: texts.map((entry, i) => {
      const [text, kind] = typeof entry === 'string' ? [entry, undefined] : entry;
      return {
        block_index: i,
        text,
        normalized_text: normalizeText(text),
        chapter_index: 0,
        ...(kind ? { kind } : {}),
      };
    }),
  };
}

const LINES = ['She asked if he was quite sure.', 'Yes.', 'He left the room without another word.'];
const DOC = makeDoc('source', LINES);

function note(doc = DOC): Annotation {
  const passage = buildPassageAnchors(doc, { blockIndex: 0, offset: 4 }, { blockIndex: 2, offset: 7 })!;
  return {
    id: 'a1',
    doc_hash: doc.cts_hash,
    group_id: 'g',
    author_id: 'u',
    type: 'highlight',
    ...passage,
    created_at: 1,
  };
}

describe('buildPassageAnchors', () => {
  it('takes the first block from the start offset, middle blocks whole and the last to the end offset', () => {
    const passage = note();
    expect(passage.anchor.exact).toBe('asked if he was quite sure.');
    expect(passage.continuation?.map((a) => a.exact)).toEqual(['Yes.', 'He left']);
    expect(passageText(passage)).toBe('asked if he was quite sure.\nYes.\nHe left');
    expect(
      buildPassageAnchors(DOC, { blockIndex: 2, offset: 7 }, { blockIndex: 0, offset: 4 })
    ).toEqual({ anchor: passage.anchor, continuation: passage.continuation });
  });

  it('omits the continuation for one block and skips blocks with nothing to quote', () => {
    const doc = makeDoc('d', [
      'First.',
      '',
      ['A picture', 'image'],
      ['* * *', 'scene_break'],
      'Last.',
    ]);
    const single = buildPassageAnchors(doc, { blockIndex: 0, offset: 0 }, { blockIndex: 0, offset: 6 })!;
    expect(Object.keys(single)).toEqual(['anchor']);
    // Starting at the very end of a block: the next quotable block becomes `anchor`.
    const late = buildPassageAnchors(doc, { blockIndex: 0, offset: 6 }, { blockIndex: 4, offset: 5 })!;
    expect(late.anchor.block_index).toBe(4);
    expect('continuation' in late).toBe(false);
    expect(
      buildPassageAnchors(doc, { blockIndex: 0, offset: 0 }, { blockIndex: 4, offset: 5 })!.continuation
    ).toHaveLength(1);
    expect(buildPassageAnchors(doc, { blockIndex: 1, offset: 0 }, { blockIndex: 3, offset: 5 })).toBeNull();
  });

  it('stops at the character and block limits', () => {
    const long = makeDoc('long', ['x'.repeat(MAX_PASSAGE_CHARS - 1), '😀😀', 'after']);
    const cut = buildPassageAnchors(long, { blockIndex: 0, offset: 0 }, { blockIndex: 2, offset: 5 })!;
    // One character is left, which would split a surrogate pair: nothing more is taken.
    expect(cut.continuation).toBeUndefined();
    expect(passageText(cut, '')).toHaveLength(MAX_PASSAGE_CHARS - 1);

    const lines = makeDoc('lines', Array.from({ length: MAX_PASSAGE_BLOCKS + 5 }, () => 'No.'));
    const capped = buildPassageAnchors(
      lines,
      { blockIndex: 0, offset: 0 },
      { blockIndex: MAX_PASSAGE_BLOCKS + 4, offset: 3 }
    )!;
    expect(1 + capped.continuation!.length).toBe(MAX_PASSAGE_BLOCKS);
  });
});

describe('resolvePassage', () => {
  const filler = Array.from({ length: 12 }, (_, i) => `Unrelated filler paragraph number ${i}.`);

  it('takes stored positions verbatim in the source edition', () => {
    const passage = note();
    expect(resolvePassage(passage.anchor, passage.continuation, DOC)).toMatchObject({
      status: 'exact',
      continuation: [
        { block_index: 1, start_offset: 0, end_offset: 4 },
        { block_index: 2, start_offset: 0, end_offset: 7 },
      ],
    });
    expect(resolvePassage(passage.anchor, undefined, DOC)).not.toHaveProperty('continuation');
  });

  it('finds a repeated short line after the first block, not the look-alikes elsewhere', () => {
    const revised = makeDoc('revised', ['Yes.', ...filler, 'Yes.', ...LINES, 'Yes.', ...filler]);
    const passage = note();
    const first = 1 + filler.length + 1;
    const resolved = resolvePassage(passage.anchor, passage.continuation, revised);
    expect(resolved.block_index).toBe(first);
    expect(resolved.status).toBe('exact');
    expect(resolved.continuation?.map((p) => p.block_index)).toEqual([first + 1, first + 2]);
  });

  it('leaves a lost piece out of the local resolution only', () => {
    const revised = makeDoc('cut', [LINES[0], 'Something else entirely was said here.', LINES[2]]);
    const passage = note();
    const before = structuredClone(passage.continuation);
    const resolved = resolvePassage(passage.anchor, passage.continuation, revised);
    expect(resolved.status).toBe('fuzzy');
    expect(resolved.continuation).toEqual([{ block_index: 2, start_offset: 0, end_offset: 7 }]);
    expect(passage.continuation).toEqual(before);
    expect(migrateAnnotationsToDraft([passage], revised).items[0].classification).toBe('edited');
  });

  it('marks where a lost ending was expected, so the note is not reached too early', () => {
    const revised = makeDoc('cut-end', [LINES[0], 'Yes.', 'Nothing here matches that at all!']);
    const passage = note();
    const resolved = resolvePassage(passage.anchor, passage.continuation, revised);
    expect(resolved.status).toBe('fuzzy');
    expect(resolved.continuation).toEqual([
      { block_index: 1, start_offset: 0, end_offset: 4 },
      { block_index: 2, start_offset: 33, end_offset: 33 },
    ]);
  });

  it('ignores a malformed continuation', () => {
    const passage = note();
    expect(resolvePassage(passage.anchor, [{ block_index: 'x' }], DOC)).not.toHaveProperty('continuation');
  });
});

describe('passage signatures', () => {
  it('keeps `signature` readable by older apps and rejects a tampered or unsigned continuation', async () => {
    const pair = await generateSigningKeyPair();
    const ann = note();
    ann.signature = await signPayload(pair.privateJwk, annotationSigningPayload(ann));
    ann.signer_public_jwk = pair.publicJwk;
    ann.continuation_signature = await signPayload(pair.privateJwk, continuationSigningPayload(ann));

    // Exactly the fields an older build verifies.
    const oldPayload = {
      id: ann.id,
      doc_hash: ann.doc_hash,
      author_id: ann.author_id,
      type: ann.type,
      anchor: ann.anchor,
      body_text: null,
      created_at: ann.created_at,
    };
    expect(await verifyPayload(pair.publicJwk, oldPayload, ann.signature)).toBe(true);
    expect(await checkAnnotationSignature(ann)).toBe('valid');

    const tampered = structuredClone(ann);
    tampered.continuation![0].exact = 'No.';
    expect(await checkAnnotationSignature(tampered)).toBe('invalid');
    expect(await checkAnnotationSignature({ ...ann, continuation_signature: undefined })).toBe('invalid');
  });
});

describe('passage archives', () => {
  it('round-trips a continuation through a .marge archive', () => {
    const ann = { ...note(), continuation_signature: 'sig' };
    const data = importMargeArchive(
      exportMargeArchive({ doc: DOC, annotations: [ann], audioBlobs: {} })
    );
    expect(data.annotations[0].continuation).toEqual(ann.continuation);
    expect(data.annotations[0].continuation_signature).toBe('sig');
  });

  it('round-trips a continuation through a library backup of the same version', () => {
    const ann = note();
    const snapshot = {
      version: LIBRARY_ARCHIVE_VERSION,
      documents: [
        {
          cts_hash: DOC.cts_hash,
          title: DOC.title,
          total_blocks: DOC.total_blocks,
          shingle_signature: [],
          created_at: 1,
        },
      ],
      annotations: [ann, { ...note(), id: 'single', continuation: undefined }],
      bookmarks: [],
      shelves: [],
      bookShelfMap: {},
      passageLinks: [],
      readingTelemetry: [],
      readingDailyLog: [],
      importedHighlights: [],
      importSources: [],
      readingRecords: [],
      audio: {},
      documentBytes: {},
    };
    const decoded = decodeLibraryArchive(encodeLibraryArchive(snapshot as never));
    expect(decoded.ok).toBe(true);
    const annotations = (decoded as unknown as { snapshot: { annotations: Annotation[] } }).snapshot
      .annotations;
    expect(annotations.find((a) => a.id === 'a1')?.continuation).toEqual(ann.continuation);
    expect(annotations.find((a) => a.id === 'single')).not.toHaveProperty('continuation');
  });
});
