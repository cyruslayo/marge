/**
 * Whole-library backup and restore — pure domain layer.
 *
 * Portable unencrypted `.marge-library.zip` export/import of the entire
 * local library (documents, annotations, shelves, reading state,
 * companion-imported highlights/sources, original document bytes and
 * optional voice-audio blobs), with a hard secrets-exclusion allowlist,
 * integrity-verified archives, and additive local-wins merge/restore
 * planning. Encrypted sync is a separate feature.
 *
 * Pure and dependency-light (fflate only): no DOM, no I/O, no storage
 * access — safe in browser workers and Node/Vitest. Mapping between
 * storage tables/OPFS files and {@link LibrarySnapshot} is the caller's
 * job. See `README.md` in this directory for the format specification.
 */

export * from './types';
export * from './hash';
export * from './normalize';
export * from './archive';
export * from './merge';