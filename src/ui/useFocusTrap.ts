/** Modal focus handling: move focus in, keep Tab inside, give focus back on close. */
import { type RefObject, useEffect } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Where Tab or Shift+Tab should wrap to, or null to let the browser move normally. */
export function trapTarget(
  container: Element,
  active: Element | null,
  backwards: boolean
): HTMLElement | null {
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (items.length === 0) return container as HTMLElement;
  const first = items[0];
  const last = items[items.length - 1];
  if (!active || !container.contains(active) || active === container) {
    return backwards ? last : first;
  }
  if (backwards && active === first) return last;
  if (!backwards && active === last) return first;
  return null;
}

export function useFocusTrap(active: boolean, containerRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const container = containerRef.current;
    if (!active || !container) return;
    const previous = document.activeElement;
    container.focus({ preventScroll: true });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const target = trapTarget(container, document.activeElement, e.shiftKey);
      if (!target) return;
      e.preventDefault();
      target.focus();
    };
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [active, containerRef]);
}
