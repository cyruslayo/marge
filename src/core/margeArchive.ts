import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Annotation, CanonicalDocument } from './types';

export const MARGE_ARCHIVE_VERSION = 1;

export interface EditionTrackMeta {
  creator_name: string;
  edition_title: string;
  description?: string;
  track_kind: 'commentary' | 'study_guide' | 'club_archive';
  signature?: string;
  public_jwk?: JsonWebKey;
}

export interface MargeArchiveManifest {
  version: number;
  exported_at: number;
  cts_hash: string;
  title: string;
  author?: string;
  shingle_signature: number[];
  annotation_count: number;
  edition_meta?: EditionTrackMeta;
}

export interface MargeArchiveData {
  manifest: MargeArchiveManifest;
  annotations: Array<Omit<Annotation, 'waveform_peaks'> & { waveform_peaks?: number[] }>;
  audioBlobs: Record<string, Uint8Array>;
}

export function exportMargeArchive(params: {
  doc: Pick<CanonicalDocument, 'cts_hash' | 'title' | 'author' | 'shingle_signature'>;
  annotations: Annotation[];
  audioBlobs: Record<string, Uint8Array>;
  exportedAt?: number;
  editionMeta?: EditionTrackMeta;
}): Uint8Array {
  const { doc, annotations, audioBlobs, exportedAt = Date.now(), editionMeta } = params;
  const manifest: MargeArchiveManifest = {
    version: MARGE_ARCHIVE_VERSION,
    exported_at: exportedAt,
    cts_hash: doc.cts_hash,
    title: doc.title,
    ...(doc.author ? { author: doc.author } : {}),
    shingle_signature: doc.shingle_signature,
    annotation_count: annotations.length,
    ...(editionMeta ? { edition_meta: editionMeta } : {}),
  };

  const serializedAnnotations = annotations.map((ann) => ({
    ...ann,
    waveform_peaks: ann.waveform_peaks ? Array.from(ann.waveform_peaks) : undefined,
  }));

  const entries: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
    'annotations.json': strToU8(JSON.stringify(serializedAnnotations, null, 2)),
  };

  for (const [id, bytes] of Object.entries(audioBlobs)) {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    entries[`audio/${safeId}.opus`] = bytes;
  }

  return zipSync(entries, { level: 6 });
}

export function importMargeArchive(zipBytes: Uint8Array): MargeArchiveData {
  const files = unzipSync(zipBytes);
  const manifestBytes = files['manifest.json'];
  const annotationsBytes = files['annotations.json'];
  if (!manifestBytes || !annotationsBytes) {
    throw new Error('Invalid .marge archive: missing manifest.json or annotations.json');
  }

  const manifest = JSON.parse(strFromU8(manifestBytes)) as Partial<MargeArchiveManifest>;
  if (
    typeof manifest.cts_hash !== 'string' ||
    typeof manifest.title !== 'string' ||
    !Array.isArray(manifest.shingle_signature)
  ) {
    throw new Error('Invalid .marge archive: malformed manifest');
  }

  const parsedAnns = JSON.parse(strFromU8(annotationsBytes)) as unknown;
  if (!Array.isArray(parsedAnns)) {
    throw new Error('Invalid .marge archive: annotations.json must be an array');
  }

  const audioBlobs: Record<string, Uint8Array> = {};
  for (const [pathKey, bytes] of Object.entries(files)) {
    if (pathKey.startsWith('audio/') && pathKey.endsWith('.opus')) {
      const id = pathKey.slice('audio/'.length, -'.opus'.length);
      if (id) audioBlobs[id] = bytes;
    }
  }

  return {
    manifest: {
      version: Number(manifest.version ?? MARGE_ARCHIVE_VERSION),
      exported_at: Number(manifest.exported_at ?? Date.now()),
      cts_hash: manifest.cts_hash,
      title: manifest.title,
      ...(typeof manifest.author === 'string' ? { author: manifest.author } : {}),
      shingle_signature: manifest.shingle_signature.map(Number),
      annotation_count: parsedAnns.length,
      ...(manifest.edition_meta ? { edition_meta: manifest.edition_meta } : {}),
    },
    annotations: parsedAnns as MargeArchiveData['annotations'],
    audioBlobs,
  };
}
