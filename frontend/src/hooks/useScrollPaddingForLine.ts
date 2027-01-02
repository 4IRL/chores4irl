import { useEffect, type RefObject } from 'react';

/**
 * Writes `html`'s `scroll-padding-top` as the line's computed `top` plus its height and returns the
 * value written. A `top` that is not a number (`auto`) counts as 0, which is right for `sm:top-0`.
 */
function syncScrollPadding(root: HTMLElement, el: HTMLElement): string {
  const top = parseFloat(getComputedStyle(el).top);
  const value = `${(Number.isFinite(top) ? top : 0) + el.offsetHeight}px`;
  root.style.scrollPaddingTop = value;
  return value;
}

/** Removes the padding only when it is still the value this hook wrote. */
function releaseScrollPadding(root: HTMLElement, written: string): void {
  if (root.style.scrollPaddingTop === written) root.style.removeProperty('scroll-padding-top');
}

/**
 * While `filled`, keeps `html`'s `scroll-padding-top` at the sticky line's computed `top` plus its
 * height, so a focused element is never hidden under it. The value is removed when the line empties
 * or unmounts (which gives `index.css`'s phone rule back); an empty line never writes.
 */
export function useScrollPaddingForLine(ref: RefObject<HTMLElement | null>, filled: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (!filled || !el) return;
    const line: HTMLElement = el;
    const root = document.documentElement;

    let written = syncScrollPadding(root, line);
    function update() {
      written = syncScrollPadding(root, line);
    }
    window.addEventListener('resize', update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(line);
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
      releaseScrollPadding(root, written);
    };
  }, [ref, filled]);
}
