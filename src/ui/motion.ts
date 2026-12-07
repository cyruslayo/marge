/** JS-driven motion. CSS animations and transitions are handled in index.css. */
export function prefersReducedMotion(): boolean {
  return Boolean(
    globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  );
}

export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}
