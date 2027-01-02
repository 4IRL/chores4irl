import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAfterMount } from './useAfterMount';

describe('useAfterMount', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is false on the first commit and true after one timer tick', async () => {
    const { result } = renderHook(() => useAfterMount());
    expect(result.current).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(result.current).toBe(true);
  });

  it('clears its pending timer on unmount', () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() => useAfterMount());
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
