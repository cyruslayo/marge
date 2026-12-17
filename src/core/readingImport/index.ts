/**
 * Bring Your Reading — companion import domain layer.
 *
 * Parses Kindle Notebook HTML, Kindle My Clippings.txt, and Readwise CSV
 * exports into a canonical ParsedImport; aligns imported quotes against
 * a local CanonicalDocument with a conservative global search; ranks
 * local documents as candidates for an imported book; and merges
 * imported highlights into locally-owned records under idempotent,
 * order-independent, override-preserving rules.
 *
 * Pure and dependency-light: no DOM, no I/O. Runs in browser workers
 * and Node/Vitest. See each submodule's doc comment for format
 * assumptions and placement/merge policy.
 */

export * from './types';
export * from './normalize';
export * from './parsers';
export * from './merge';
export * from './align';
export * from './candidates';