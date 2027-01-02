import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { useRef } from 'react';
import { useScrollPaddingForLine } from './useScrollPaddingForLine';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('scroll-padding-top');
});

// jsdom has no layout: the line's height is a variable the tests can change.
let lineHeight = 36;

function Line({ filled }: { filled: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useScrollPaddingForLine(ref, filled);
  function attach(el: HTMLDivElement | null) {
    ref.current = el;
    if (el) Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => lineHeight });
  }
  return <div ref={attach} data-testid="line" style={{ top: '48px' }} />;
}

const padding = () => document.documentElement.style.scrollPaddingTop;

describe('useScrollPaddingForLine', () => {
  it('sets the padding to the line top plus its height while filled and removes it when emptied', () => {
    lineHeight = 36;
    const { rerender } = render(<Line filled />);
    expect(padding()).toBe('84px');

    rerender(<Line filled={false} />);
    expect(padding()).toBe('');
  });

  it('removes the padding on unmount', () => {
    lineHeight = 36;
    const { unmount } = render(<Line filled />);
    expect(padding()).toBe('84px');
    unmount();
    expect(padding()).toBe('');
  });

  it("never writes while empty, so it cannot clear another line's value", () => {
    document.documentElement.style.scrollPaddingTop = '99px';
    const { unmount } = render(<Line filled={false} />);
    expect(padding()).toBe('99px');
    unmount();
    expect(padding()).toBe('99px');
  });

  it('does not remove a value another writer has replaced', () => {
    lineHeight = 36;
    const { unmount } = render(<Line filled />);
    document.documentElement.style.scrollPaddingTop = '10px';
    unmount();
    expect(padding()).toBe('10px');
  });

  it('re-reads the height on a window resize and stops listening after unmount', () => {
    lineHeight = 36;
    const { unmount } = render(<Line filled />);
    lineHeight = 60;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(padding()).toBe('108px');

    unmount();
    lineHeight = 10;
    window.dispatchEvent(new Event('resize'));
    expect(padding()).toBe('');
  });

  it('re-reads the height when the ResizeObserver fires and disconnects on unmount', () => {
    lineHeight = 36;
    const observe = vi.fn();
    const disconnect = vi.fn();
    let fire: () => void = () => {};
    class FakeObserver {
      constructor(callback: () => void) {
        fire = callback;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', FakeObserver);

    const { unmount } = render(<Line filled />);
    expect(observe).toHaveBeenCalledTimes(1);
    lineHeight = 52;
    act(() => fire());
    expect(padding()).toBe('100px');

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
