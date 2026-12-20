import { forwardRef } from 'react';

/** A labelled pointer that acts out the demo. Decorative only, so it is hidden from assistive tech. */
export const DemoCursor = forwardRef<HTMLDivElement>(function DemoCursor(_props, ref) {
  return (
    <div ref={ref} aria-hidden="true" className="marge-demo-cursor">
      <svg width="22" height="24" viewBox="0 0 22 24" className="marge-demo-cursor-arrow">
        <path
          d="M2 2 L2 19 L7 14.6 L10.4 22 L13.4 20.7 L10 13.4 L17 13.4 Z"
          fill="#1C1917"
          stroke="#FAF8F5"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <span className="marge-demo-cursor-pill">You</span>
    </div>
  );
});
