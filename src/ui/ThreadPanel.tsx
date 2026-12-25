/** Pages view without room in the margin: a thread opens as a sheet, so pages never reflow. */
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { BottomSheet } from './BottomSheet';
import { InlineThread } from './InlineThread';

interface ThreadPanelProps {
  annotations: VisibleAnnotation[];
  onClose: () => void;
}

export function ThreadPanel({ annotations, onClose }: ThreadPanelProps) {
  return (
    <BottomSheet
      open={annotations.length > 0}
      onClose={onClose}
      title="Margin thread"
      subtitle={`${annotations.length} ${annotations.length === 1 ? 'note' : 'notes'}`}
      maxHeightClass="max-h-[60dvh]"
    >
      <InlineThread annotations={annotations} onClose={onClose} bare />
    </BottomSheet>
  );
}
