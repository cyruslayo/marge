/**
 * What an annotation's two signatures cover, and how they are checked.
 */

import { verifyPayload } from './signing';
import type { Annotation } from './types';

/** First block and body. Older apps verify exactly this, so its fields must never change. */
export function annotationSigningPayload(ann: Annotation) {
  return {
    id: ann.id,
    doc_hash: ann.doc_hash,
    author_id: ann.author_id,
    type: ann.type,
    anchor: ann.anchor,
    body_text: ann.body_text ?? null,
    created_at: ann.created_at,
  };
}

/** The rest of a multi-block passage, bound to the note and its first block. */
export function continuationSigningPayload(ann: Annotation) {
  return {
    id: ann.id,
    doc_hash: ann.doc_hash,
    author_id: ann.author_id,
    anchor: ann.anchor,
    continuation: ann.continuation,
    created_at: ann.created_at,
  };
}

export async function checkAnnotationSignature(
  ann: Annotation
): Promise<'none' | 'valid' | 'invalid'> {
  if (!ann.signature || !ann.signer_public_jwk) return 'none';
  const base = await verifyPayload(ann.signer_public_jwk, annotationSigningPayload(ann), ann.signature);
  if (!base) return 'invalid';
  if (!ann.continuation?.length) return 'valid';
  if (!ann.continuation_signature) return 'invalid';
  const rest = await verifyPayload(
    ann.signer_public_jwk,
    continuationSigningPayload(ann),
    ann.continuation_signature
  );
  return rest ? 'valid' : 'invalid';
}
