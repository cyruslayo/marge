import { describe, expect, it } from 'vitest';
import { exportMargeArchive, importMargeArchive } from './margeArchive';
import type { Annotation } from './types';

describe('.marge portable archive', () => {
  it('round-trips manifest, annotations, waveform peaks, and opus audio blobs', () => {
    const annotations: Annotation[] = [
      {
        id: 'ann-1',
        doc_hash: 'hash-123',
        group_id: 'club-1',
        author_id: 'ada',
        type: 'comment',
        anchor: {
          source_cts_hash: 'hash-123',
          block_index: 4,
          start_offset: 0,
          end_offset: 12,
          relative_progress: 0.25,
          exact: 'Call me Ishmael',
          prefix: '',
          suffix: '.',
        },
        body_text: 'Great opening',
        created_at: 1700000000000,
        reactions: { '👍': ['ada', 'sam'] },
      },
      {
        id: 'ann-voice-1',
        doc_hash: 'hash-123',
        group_id: 'club-1',
        author_id: 'sam',
        type: 'voice',
        anchor: {
          source_cts_hash: 'hash-123',
          block_index: 5,
          start_offset: 0,
          end_offset: 5,
          relative_progress: 0.3,
          exact: 'Some years',
          prefix: '',
          suffix: '',
        },
        waveform_peaks: new Uint8Array([10, 80, 120, 40]),
        transcript_text: 'Voice reflection here',
        created_at: 1700000005000,
      },
    ];

    const audioBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);
    const zipBytes = exportMargeArchive({
      doc: {
        cts_hash: 'hash-123',
        title: 'Moby Dick',
        author: 'Herman Melville',
        shingle_signature: [11, 22, 33, 44],
      },
      annotations,
      audioBlobs: { 'ann-voice-1': audioBytes },
      exportedAt: 1700000100000,
    });

    const imported = importMargeArchive(zipBytes);
    expect(imported.manifest).toMatchObject({
      version: 1,
      cts_hash: 'hash-123',
      title: 'Moby Dick',
      author: 'Herman Melville',
      shingle_signature: [11, 22, 33, 44],
      annotation_count: 2,
    });
    expect(imported.annotations).toHaveLength(2);
    expect(imported.annotations[0].reactions).toEqual({ '👍': ['ada', 'sam'] });
    expect(imported.annotations[1].transcript_text).toBe('Voice reflection here');
    expect(imported.annotations[1].waveform_peaks).toEqual([10, 80, 120, 40]);
    expect(Array.from(imported.audioBlobs['ann-voice-1'])).toEqual(Array.from(audioBytes));
  });

  it('rejects archives missing manifest.json', () => {
    expect(() => importMargeArchive(new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toThrow(
      /manifest\.json/
    );
  });

  it('preserves Living Edition metadata in manifest.json', () => {
    const zipBytes = exportMargeArchive({
      doc: { cts_hash: 'h1', title: 'The Odyssey', shingle_signature: [1, 2] },
      annotations: [],
      audioBlobs: {},
      editionMeta: {
        creator_name: 'Prof. Lin',
        edition_title: 'Homeric Commentary',
        track_kind: 'commentary',
        signature: 'sig123',
      },
    });
    const imported = importMargeArchive(zipBytes);
    expect(imported.manifest.edition_meta).toMatchObject({
      creator_name: 'Prof. Lin',
      edition_title: 'Homeric Commentary',
      track_kind: 'commentary',
      signature: 'sig123',
    });
  });
});
