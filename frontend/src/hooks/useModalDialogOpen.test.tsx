import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useModalDialogOpen } from './useModalDialogOpen';
import { pendingLinkStore } from '../links/pendingLink';

let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

function runFrames() {
  const pending = [...frames.values()];
  frames.clear();
  pending.forEach((cb) => cb(0));
}

function addDialog(): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  document.body.appendChild(el);
  return el;
}

async function flushObserver() {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  pendingLinkStore.reset();
  frames = new Map();
  nextFrame = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  pendingLinkStore.reset();
});

describe('useModalDialogOpen', () => {
  it('starts false with no dialog and true when one is already open', () => {
    const first = renderHook(() => useModalDialogOpen());
    expect(first.result.current).toBe(false);
    first.unmount();
    addDialog();
    const second = renderHook(() => useModalDialogOpen());
    expect(second.result.current).toBe(true);
    expect(pendingLinkStore.isDialogHeld()).toBe(true);
  });

  it('reports open when a dialog appears and closed one frame after it goes', async () => {
    const { result } = renderHook(() => useModalDialogOpen());
    const dialog = addDialog();
    await flushObserver();
    expect(result.current).toBe(true);
    expect(pendingLinkStore.isDialogHeld()).toBe(true);

    dialog.remove();
    await flushObserver();
    expect(result.current).toBe(true);
    act(() => runFrames());
    expect(result.current).toBe(false);
    expect(pendingLinkStore.isDialogHeld()).toBe(false);
  });

  it('never reports false when dialog B replaces dialog A before the frame', async () => {
    const reports: boolean[] = [];
    const original = pendingLinkStore.setDialogHeld;
    const spy = vi.spyOn(pendingLinkStore, 'setDialogHeld').mockImplementation((held) => {
      reports.push(held);
      original(held);
    });
    const { result } = renderHook(() => useModalDialogOpen());
    const firstDialog = addDialog();
    await flushObserver();
    reports.length = 0;

    firstDialog.remove();
    await flushObserver();
    const secondDialog = addDialog();
    await flushObserver();
    act(() => runFrames());
    expect(reports).not.toContain(false);
    expect(result.current).toBe(true);
    expect(pendingLinkStore.isDialogHeld()).toBe(true);

    secondDialog.remove();
    await flushObserver();
    expect(reports).not.toContain(false);
    act(() => runFrames());
    expect(reports).toContain(false);
    expect(result.current).toBe(false);
    spy.mockRestore();
  });

  it('releases a hold the store took at capture for a dialog the hook never saw', async () => {
    const dialog = addDialog();
    pendingLinkStore.capture({ householdId: 5, choreId: null });
    expect(pendingLinkStore.get().waitingFor).toEqual({ kind: 'dialog' });
    renderHook(() => useModalDialogOpen());
    dialog.remove();
    await flushObserver();
    act(() => runFrames());
    expect(pendingLinkStore.get().waitingFor).toBeNull();
  });

  it('stops observing on unmount', async () => {
    const { unmount } = renderHook(() => useModalDialogOpen());
    unmount();
    addDialog();
    await flushObserver();
    expect(pendingLinkStore.isDialogHeld()).toBe(false);
  });
});
