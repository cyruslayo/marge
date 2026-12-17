/**
 * "Find a Readable Edition" — pure domain layer.
 *
 * Privacy-preserving catalog queries, license gating, deterministic
 * candidate ranking/dedupe, and safe attachment decisions for legally
 * downloadable editions. No I/O, no network, no mutation of inputs:
 * integrators supply catalog results and preview outcomes; this module
 * decides what may be queried, offered, suggested, and attached.
 */
export * from './types';
export * from './identifiers';
export * from './license';
export * from './query';
export * from './ranking';
export * from './dedupe';
export * from './attachment';