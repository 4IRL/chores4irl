import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { pendingLinkStore } from './pendingLink';
import { trackWrite, type LinkBlockers } from './LinkBlockers';
import { dialogLineText } from './appLineText';

const store = pendingLinkStore;

function capture(choreId: number | null = 4) {
  store.capture({ householdId: 9, choreId });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  store.reset();
});

afterEach(() => {
  store.reset();
  document.body.innerHTML = '';
});

describe('waitingFor derivation', () => {
  it('is null with nothing holding the link', () => {
    capture();
    expect(store.get().waitingFor).toBeNull();
  });

  it('is dialog first, then the first admin block, then save', () => {
    capture();
    store.setBlock('s1', { kind: 'save' });
    expect(store.get().waitingFor).toEqual({ kind: 'save' });
    store.setBlock('a1', { kind: 'admin', label: 'add a member' });
    expect(store.get().waitingFor).toEqual({ kind: 'admin', label: 'add a member' });
    store.setDialogHeld(true);
    expect(store.get().waitingFor).toEqual({ kind: 'dialog' });
    store.setDialogHeld(false);
    expect(store.get().waitingFor).toEqual({ kind: 'admin', label: 'add a member' });
    store.setBlock('a1', null);
    store.setBlock('s1', null);
    expect(store.get().waitingFor).toBeNull();
  });

  it('captures a new link already waiting when a dialog is held', () => {
    store.setDialogHeld(true);
    capture();
    expect(store.get().waitingFor).toEqual({ kind: 'dialog' });
  });

  it('captures a new link already waiting when a modal dialog is in the page but unseen', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    capture();
    expect(store.get().waitingFor).toEqual({ kind: 'dialog' });
    expect(store.isDialogHeld()).toBe(true);
  });

  it('holds a save block that was registered before the link arrived', () => {
    store.setBlock('s1', { kind: 'save' });
    capture();
    expect(store.get().waitingFor).toEqual({ kind: 'save' });
  });

  it('keeps the undo block out of waitingFor', () => {
    capture();
    store.setBlock('undo-toast', { kind: 'undo' });
    expect(store.get().waitingFor).toBeNull();
    expect(store.getUndoHeld()).toBe(true);
    store.setBlock('undo-toast', null);
    expect(store.getUndoHeld()).toBe(false);
  });

  it('notifies block subscribers on register and release', () => {
    let calls = 0;
    const off = store.subscribeBlocks(() => (calls += 1));
    store.setBlock('undo-toast', { kind: 'undo' });
    store.setBlock('undo-toast', null);
    off();
    store.setBlock('undo-toast', { kind: 'undo' });
    expect(calls).toBe(2);
  });
});

describe('failed save hold', () => {
  it('holds after a failed release until the next click, released after the click action', () => {
    capture();
    const order: string[] = [];
    store.subscribe(() => order.push(`wait:${store.get().waitingFor?.kind ?? 'none'}`));
    store.setBlock('s1', { kind: 'save' });
    store.setBlock('s1', null, 'failed');
    expect(store.get().waitingFor).toEqual({ kind: 'save' });

    const button = document.createElement('button');
    document.body.appendChild(button);
    button.addEventListener('click', () => order.push('action'));
    // pointerdown alone never releases it
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(store.get().waitingFor).toEqual({ kind: 'save' });
    order.length = 0;
    button.click();
    expect(store.get().waitingFor).toBeNull();
    expect(order.indexOf('action')).toBeLessThan(order.indexOf('wait:none'));
  });

  it('is released by a key release too', () => {
    capture();
    store.setBlock('s1', { kind: 'save' });
    store.setBlock('s1', null, 'failed');
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'a' }));
    expect(store.get().waitingFor).toBeNull();
  });

  it('ignores input that began before the hold, and is released by a later one', () => {
    capture();
    store.setBlock('s1', { kind: 'save' });
    store.setBlock('s1', null, 'failed');
    const early = new KeyboardEvent('keyup', { key: 'Enter' });
    Object.defineProperty(early, 'timeStamp', { value: performance.now() - 1000 });
    document.dispatchEvent(early);
    expect(store.get().waitingFor).toEqual({ kind: 'save' });
    const later = new KeyboardEvent('keyup', { key: 'a' });
    Object.defineProperty(later, 'timeStamp', { value: performance.now() + 1000 });
    document.dispatchEvent(later);
    expect(store.get().waitingFor).toBeNull();
  });

  it('is not started when no link is waiting, and an ok release frees at once', () => {
    store.setBlock('s1', { kind: 'save' });
    store.setBlock('s1', null, 'failed');
    capture();
    expect(store.get().waitingFor).toBeNull();
    store.setBlock('s2', { kind: 'save' });
    store.setBlock('s2', null, 'ok');
    expect(store.get().waitingFor).toBeNull();
  });

  it('is dropped when the link ends', () => {
    capture();
    store.setBlock('s1', { kind: 'save' });
    store.setBlock('s1', null, 'failed');
    store.clear();
    expect(store.get().waitingFor).toBeNull();
    capture();
    expect(store.get().waitingFor).toBeNull();
  });
});

describe('trackWrite', () => {
  function fakeBlockers() {
    const events: string[] = [];
    const blockers: LinkBlockers = {
      setBlocked: (id, block, outcome) =>
        events.push(`${block ? 'hold' : `release:${outcome ?? 'ok'}`}:${id.split(':')[0]}`),
    };
    return { events, blockers };
  }

  it('holds before the write starts and releases ok after it settles', async () => {
    const { events, blockers } = fakeBlockers();
    await trackWrite(blockers, async () => {
      events.push('write');
      return 'ok' as const;
    });
    expect(events).toEqual(['hold:save', 'write', 'release:ok:save']);
  });

  it('reports failed only when the write returned failed', async () => {
    const { events, blockers } = fakeBlockers();
    await trackWrite(blockers, async () => 'failed' as const);
    expect(events[1]).toBe('release:failed:save');
  });

  it('releases ok and rethrows when the write throws', async () => {
    const { events, blockers } = fakeBlockers();
    await expect(
      trackWrite(blockers, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(events[1]).toBe('release:ok:save');
  });

  it('gives each write its own block id', async () => {
    const ids: string[] = [];
    const blockers: LinkBlockers = { setBlocked: (id, block) => block && ids.push(id) };
    await trackWrite(blockers, async () => 'ok' as const);
    await trackWrite(blockers, async () => 'ok' as const);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('dialogLineText', () => {
  function held(choreId: number | null) {
    capture(choreId);
    store.setDialogHeld(true);
    return store.get();
  }

  it('says chore for a chore link and household for a household link', () => {
    expect(dialogLineText(held(4))).toBe('The linked chore opens when you close this.');
    store.reset();
    expect(dialogLineText(held(null))).toBe('The linked household opens when you close this.');
  });

  it('is empty with no link', () => {
    store.setDialogHeld(true);
    expect(dialogLineText(store.get())).toBe('');
  });

  it('is empty when parked, shown or in fallback', () => {
    held(4);
    store.set({ parked: true });
    expect(dialogLineText(store.get())).toBe('');
    store.set({ parked: false, shown: true });
    expect(dialogLineText(store.get())).toBe('');
    store.set({ shown: false, phase: 'fallback' });
    expect(dialogLineText(store.get())).toBe('');
  });

  it('is empty for a save hold', () => {
    capture();
    store.setBlock('s1', { kind: 'save' });
    expect(dialogLineText(store.get())).toBe('');
  });

  it('shows the connection copy when the link needs a connection', () => {
    held(4);
    store.set({ phase: 'needs-connection' });
    expect(dialogLineText(store.get())).toBe(
      "This link needs a connection. It opens when you're back online.",
    );
  });
});
