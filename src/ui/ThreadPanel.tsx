/** Paginated-mode margin thread: shown outside the column track so pages never reflow. */
import { useEffect, useLayoutEffect, useState } from 'react';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { BottomSheet } from './BottomSheet';
import { InlineThread } from './InlineThread';

const MIN_VIEWPORT_PX = 1280;
const PANEL_WIDTH_PX = 288; // w-72
const PANEL_INSET_PX = 16; // right-4
const PANEL_CLEARANCE_PX = 24;

/**
 * Whether the docked panel clears the reading column. The column is sized in ch, so a
 * wide window alone says nothing once the reader raises the font size.
 */
export function useSidePanelFits(column: HTMLElement | null): boolean {
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    if (!column) {
      setFits(false);
      return;
    }
    const measure = () => {
      const width = document.documentElement.clientWidth || window.innerWidth;
      const gutter = width - column.getBoundingClientRect().right;
      setFits(
        window.innerWidth >= MIN_VIEWPORT_PX &&
          gutter >= PANEL_WIDTH_PX + PANEL_INSET_PX + PANEL_CLEARANCE_PX
      );
    };
    measure();
    // A centred column at its maximum width can move without changing size.
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(column);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [column]);
  return fits;
}

interface ThreadPanelProps {
  annotations: VisibleAnnotation[];
  sidePanel: boolean;
  onClose: () => void;
}

export function ThreadPanel({ annotations, sidePanel, onClose }: ThreadPanelProps) {
  const open = annotations.length > 0;

  useEffect(() => {
    if (!open || !sidePanel) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, sidePanel, onClose]);

  if (!sidePanel) {
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        title="Margin thread"
        subtitle={`${annotations.length} ${annotations.length === 1 ? 'note' : 'notes'}`}
        maxHeightClass="max-h-[60dvh]"
      >
        <InlineThread annotations={annotations} onClose={onClose} bare />
      </BottomSheet>
    );
  }

  if (!open) return null;
  return (
    <div className="fixed top-16 right-4 z-40 max-h-[calc(100dvh-8rem)] w-72 overflow-y-auto">
      <InlineThread annotations={annotations} onClose={onClose} />
    </div>
  );
}
