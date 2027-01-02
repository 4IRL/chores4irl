import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  LINK_MIRROR_KEY,
  captureLinkFromLocation,
  installLinkListeners,
  linkUrl,
  openChoreLink,
  parseChoreLink,
  pendingLinkStore,
  uninstallLinkListeners,
} from './pendingLink';

function setUrl(path: string) {
  window.history.replaceState(null, '', path);
}

beforeEach(() => {
  setUrl('/');
  pendingLinkStore.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  pendingLinkStore.reset();
  setUrl('/');
});

describe('parseChoreLink', () => {
  it('reads a household and chore pair', () => {
    expect(parseChoreLink('?household=3&chore=12')).toEqual({ householdId: 3, choreId: 12 });
  });

  it('reads a household-only link', () => {
    expect(parseChoreLink('?household=3')).toEqual({ householdId: 3, choreId: null });
  });

  it('rejects a chore without a household', () => {
    expect(parseChoreLink('?chore=12')).toBeNull();
  });

  it.each([
    ['zero household', '?household=0'],
    ['negative household', '?household=-4'],
    ['non-digit household', '?household=abc'],
    ['decimal household', '?household=1.5'],
    ['leading-zero household', '?household=03'],
    ['over-long household', '?household=12345678901234567'],
    ['empty household', '?household='],
    ['zero chore', '?household=3&chore=0'],
    ['negative chore', '?household=3&chore=-1'],
    ['non-digit chore', '?household=3&chore=x'],
    ['leading-zero chore', '?household=3&chore=007'],
    ['over-long chore', '?household=3&chore=12345678901234567'],
  ])('rejects %s', (_name, search) => {
    expect(parseChoreLink(search)).toBeNull();
  });

  it('accepts a 16-digit id that is a safe integer', () => {
    expect(parseChoreLink('?household=1000000000000000')).toEqual({
      householdId: 1000000000000000,
      choreId: null,
    });
  });
});

describe('linkUrl', () => {
  it('builds household-only and household-plus-chore urls', () => {
    expect(linkUrl({ householdId: 3, choreId: null })).toBe('/?household=3');
    expect(linkUrl({ householdId: 3, choreId: 12 })).toBe('/?household=3&chore=12');
  });
});

describe('pendingLinkStore', () => {
  it('sets, clears and notifies subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = pendingLinkStore.subscribe(listener);
    pendingLinkStore.capture({ householdId: 2, choreId: 5 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(pendingLinkStore.get().link).toEqual({ householdId: 2, choreId: 5, switched: false });
    pendingLinkStore.set({ phase: 'open' });
    expect(pendingLinkStore.get().phase).toBe('open');
    pendingLinkStore.clear();
    expect(pendingLinkStore.get().link).toBeNull();
    expect(pendingLinkStore.get().phase).toBe('resolve');
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    pendingLinkStore.capture({ householdId: 2, choreId: null });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('mirrors the link to sessionStorage and removes the mirror on clear', () => {
    pendingLinkStore.capture({ householdId: 2, choreId: 5 });
    expect(JSON.parse(sessionStorage.getItem(LINK_MIRROR_KEY) ?? 'null')).toEqual({
      householdId: 2,
      choreId: 5,
      switched: false,
    });
    const link = pendingLinkStore.get().link!;
    pendingLinkStore.set({ link: { ...link, switched: true } });
    expect(JSON.parse(sessionStorage.getItem(LINK_MIRROR_KEY) ?? 'null').switched).toBe(true);
    pendingLinkStore.clear();
    expect(sessionStorage.getItem(LINK_MIRROR_KEY)).toBeNull();
  });

  it('round-trips through the mirror when the url has no link', () => {
    sessionStorage.setItem(LINK_MIRROR_KEY, JSON.stringify({ householdId: 4, choreId: 9, switched: true }));
    captureLinkFromLocation();
    expect(pendingLinkStore.get().link).toEqual({ householdId: 4, choreId: 9, switched: true });
  });

  it('a capture matching the mirror keeps switched', () => {
    sessionStorage.setItem(LINK_MIRROR_KEY, JSON.stringify({ householdId: 4, choreId: 9, switched: true }));
    setUrl('/?household=4&chore=9');
    captureLinkFromLocation();
    expect(pendingLinkStore.get().link?.switched).toBe(true);
  });

  it('a capture of different ids starts with switched false', () => {
    sessionStorage.setItem(LINK_MIRROR_KEY, JSON.stringify({ householdId: 4, choreId: 9, switched: true }));
    setUrl('/?household=4&chore=10');
    captureLinkFromLocation();
    expect(pendingLinkStore.get().link).toEqual({ householdId: 4, choreId: 10, switched: false });
  });

  it('ignores and removes a malformed mirror', () => {
    sessionStorage.setItem(LINK_MIRROR_KEY, '{not json');
    captureLinkFromLocation();
    expect(pendingLinkStore.get().link).toBeNull();
    expect(sessionStorage.getItem(LINK_MIRROR_KEY)).toBeNull();
  });

  it('ignores and removes a mirror of the wrong shape', () => {
    sessionStorage.setItem(
      LINK_MIRROR_KEY,
      JSON.stringify({ householdId: -1, choreId: null, switched: false }),
    );
    captureLinkFromLocation();
    expect(pendingLinkStore.get().link).toBeNull();
    expect(sessionStorage.getItem(LINK_MIRROR_KEY)).toBeNull();
  });

  it('keeps working in memory when sessionStorage throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(() => pendingLinkStore.capture({ householdId: 2, choreId: null })).not.toThrow();
    expect(pendingLinkStore.get().link?.householdId).toBe(2);
    expect(() => captureLinkFromLocation()).not.toThrow();
    expect(() => pendingLinkStore.clear()).not.toThrow();
    expect(pendingLinkStore.get().link).toBeNull();
  });

  it('a new link replaces the old one with a new linkId', () => {
    pendingLinkStore.capture({ householdId: 2, choreId: 5 });
    const first = pendingLinkStore.get().linkId;
    pendingLinkStore.capture({ householdId: 3, choreId: null });
    expect(pendingLinkStore.get().link).toEqual({ householdId: 3, choreId: null, switched: false });
    expect(pendingLinkStore.get().linkId).toBeGreaterThan(first);
  });

  it('capturing twice (StrictMode) yields one equal link', () => {
    setUrl('/?household=2&chore=5');
    captureLinkFromLocation();
    const first = pendingLinkStore.get().link;
    captureLinkFromLocation();
    expect(pendingLinkStore.get().link).toEqual(first);
    expect(first).toEqual({ householdId: 2, choreId: 5, switched: false });
  });

  it('keeps the notice across clear()', () => {
    pendingLinkStore.set({ notice: 'Home' });
    pendingLinkStore.clear();
    expect(pendingLinkStore.get().notice).toBe('Home');
  });
});

describe('captureLinkFromLocation', () => {
  it('removes both parameters of an invalid link and keeps the others', () => {
    setUrl('/?household=abc&chore=3&keep=1#x');
    captureLinkFromLocation();
    expect(window.location.search).toBe('?keep=1');
    expect(window.location.hash).toBe('#x');
    expect(pendingLinkStore.get().link).toBeNull();
  });

  it('removes a chore-only link', () => {
    setUrl('/?chore=3');
    captureLinkFromLocation();
    expect(window.location.search).toBe('');
    expect(pendingLinkStore.get().link).toBeNull();
  });

  it('leaves the parameters of a valid link in the address', () => {
    setUrl('/?household=2&chore=5');
    captureLinkFromLocation();
    expect(window.location.search).toBe('?household=2&chore=5');
  });
});

describe('openChoreLink', () => {
  it('pushes the url, captures the link and never dispatches popstate', () => {
    const listener = vi.fn();
    const popstate = vi.fn();
    window.addEventListener('popstate', popstate);
    const unsubscribe = pendingLinkStore.subscribe(listener);
    const before = window.history.length;
    openChoreLink('/?household=2&chore=5');
    window.removeEventListener('popstate', popstate);
    unsubscribe();
    expect(pendingLinkStore.get().link).toEqual({ householdId: 2, choreId: 5, switched: false });
    expect(listener).toHaveBeenCalled();
    expect(window.location.search).toBe('?household=2&chore=5');
    expect(window.history.length).toBe(before + 1);
    expect(popstate).not.toHaveBeenCalled();
  });

  it('does nothing for an invalid link', () => {
    const before = window.history.length;
    openChoreLink('/?household=0&chore=5');
    expect(pendingLinkStore.get().link).toBeNull();
    expect(window.location.search).toBe('');
    expect(window.history.length).toBe(before);
  });

  it('does nothing for another origin', () => {
    openChoreLink('https://evil.example/?household=2');
    expect(pendingLinkStore.get().link).toBeNull();
  });
});

describe('service worker message listener', () => {
  let handler: ((event: MessageEvent) => void) | null = null;

  beforeEach(() => {
    handler = null;
    uninstallLinkListeners();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => {
          handler = fn;
        },
        removeEventListener: () => {
          handler = null;
        },
      },
    });
    installLinkListeners();
  });

  afterEach(() => {
    uninstallLinkListeners();
    Reflect.deleteProperty(navigator, 'serviceWorker');
    installLinkListeners();
  });

  function send(data: unknown) {
    handler?.({ data } as MessageEvent);
  }

  it('opens a link from an open-chore-link message', () => {
    send({ type: 'open-chore-link', url: '/?household=2&chore=5' });
    expect(pendingLinkStore.get().link).toEqual({ householdId: 2, choreId: 5, switched: false });
    expect(window.location.search).toBe('?household=2&chore=5');
  });

  it('ignores another message type, a missing url and another origin', () => {
    send({ type: 'other', url: '/?household=2' });
    send({ type: 'open-chore-link' });
    send({ type: 'open-chore-link', url: 'https://evil.example/?household=2' });
    send(null);
    expect(pendingLinkStore.get().link).toBeNull();
  });
});

describe('popstate listener', () => {
  it('captures a history traversal onto a link url', () => {
    setUrl('/?household=6&chore=8');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(pendingLinkStore.get().link).toEqual({ householdId: 6, choreId: 8, switched: false });
  });

  it('does not restore the mirror on a traversal to a url without a link', () => {
    pendingLinkStore.capture({ householdId: 6, choreId: 8 });
    const id = pendingLinkStore.get().linkId;
    setUrl('/');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(pendingLinkStore.get().linkId).toBe(id);
  });
});
