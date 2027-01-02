import { useRef } from 'react';
import { useAfterMount } from '../../hooks/useAfterMount';
import { usePendingLink } from '../../links/pendingLink';
import { appLineText } from '../../links/appLineText';
import { useSwitchHold } from '../../links/SwitchHoldContext';
import { useScrollPaddingForLine } from '../../hooks/useScrollPaddingForLine';

type LinkAppLineProps = {
  /** True when the status count strip is shown above the line (below 640px it is sticky, 48px tall). */
  belowStrip?: boolean;
};

/**
 * Always-mounted `role="status"` line for a pending link. It mounts empty and is filled in a later
 * commit so the text is announced. Empty it renders no visible box.
 */
export default function LinkAppLine({ belowStrip = false }: LinkAppLineProps) {
  const state = usePendingLink();
  const switchHold = useSwitchHold();
  // Filled one tick after mount, so the empty live region is in the page before its text arrives.
  const ready = useAfterMount();
  const ref = useRef<HTMLDivElement>(null);

  const text = ready ? appLineText(state, switchHold) : '';
  const filled = text !== '';
  useScrollPaddingForLine(ref, filled);

  const offset = belowStrip ? 'top-12 sm:top-0' : 'top-0';
  return (
    <div
      ref={ref}
      role="status"
      data-testid="link-app-line"
      className={
        filled
          ? `bg-gray-800 border-b border-gray-700 text-sm text-center py-2 px-4 sticky z-[25] ${offset}`
          : undefined
      }
    >
      {text}
    </div>
  );
}
