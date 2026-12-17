/**
 * Author Feedback Loop — pure domain layer.
 *
 * Anchored author prompts across revisions (`prompts.ts`), an
 * authorization/visibility policy (`policy.ts`), deterministically
 * grounded revision digests with reader-feedback transitions
 * (`digest.ts`), and optional response clustering behind an injected
 * pure clusterer (`clustering.ts`). Shared types live in `types.ts`.
 *
 * No platform APIs, no clock/network/model access: server and UI call
 * these functions with data they resolved themselves (membership,
 * archived state, reader progress, timestamps) and enforce the results.
 */
export * from './types';
export * from './prompts';
export * from './policy';
export * from './digest';
export * from './clustering';