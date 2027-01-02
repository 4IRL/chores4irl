import { useLayoutEffect, useRef } from 'react';
import { useAfterMount } from '../../hooks/useAfterMount';
import { usePendingLink } from '../../links/pendingLink';
import { dialogLineText } from '../../links/appLineText';

// Space kept above a field focused by Shift+Tab, beyond the line's own height.
const SCROLL_PADDING_GAP_PX = 16;

/**
 * The waiting line inside a dialog: an always-mounted `role="status"` paragraph that mounts empty
 * and is filled in a later commit (text present at insertion is often not announced). Place it as a
 * direct child of the card that scrolls, under the title: while filled it sticks to the card's top
 * and the card's `scroll-padding-top` clears it. Empty it renders no box.
 */
export default function LinkWaitingNotice() {
  const state = usePendingLink();
  const ready = useAfterMount();
  const ref = useRef<HTMLParagraphElement>(null);

  const text = ready ? dialogLineText(state) : '';
  const filled = text !== '';

  // A field focused by Shift+Tab is never hidden under the sticky line.
  useLayoutEffect(() => {
    const card = ref.current?.parentElement;
    if (!filled || !card || !ref.current) return;
    const previous = card.style.scrollPaddingTop;
    const height = Math.ceil(ref.current.getBoundingClientRect().height);
    card.style.scrollPaddingTop = `${height + SCROLL_PADDING_GAP_PX}px`;
    return () => {
      card.style.scrollPaddingTop = previous;
    };
  }, [filled, text]);

  return (
    <p
      ref={ref}
      role="status"
      data-testid="link-dialog-line"
      className={
        filled
          ? 'sticky top-0 z-10 bg-indigo-900 text-sm text-indigo-300 rounded-lg px-3 py-2 mb-4'
          : undefined
      }
    >
      {text}
    </p>
  );
}
