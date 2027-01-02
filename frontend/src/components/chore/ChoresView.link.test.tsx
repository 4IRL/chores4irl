import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ChoresView from './ChoresView';
import { setCurrentHouseholdId } from '../../utils/api';
import { pendingLinkStore } from '../../links/pendingLink';
import { CONNECTION_COPY } from '../../links/appLineText';
import { createOutbox, type Outbox } from '../../outbox/outbox';
import { writeChoresCache, readChoresCache, clearChoresCache } from '../../cache/choresCache';

const NOT_FOUND = 'That chore no longer exists.';

const choreWire = (id: number, name: string) => ({
  id,
  name,
  roomId: 1,
  dateLastCompleted: '2026-06-01T00:00:00.000Z',
  duration: 20,
  frequency: 7,
  version: 1,
});

const vacuum = choreWire(1, 'Vacuum');
const dishes = choreWire(2, 'Dishes');
const mopping = choreWire(3, 'Mopping');

const rooms = [{ id: 1, householdId: 1, name: 'Living Room' }];

function jsonResponse(body: unknown) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
  );
}

function stubFetch(lists: unknown[][]) {
  let call = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    if (url === '/api/chores' && method === 'GET') {
      const data = lists[Math.min(call, lists.length - 1)];
      call += 1;
      return jsonResponse({ success: true, data });
    }
    throw new Error(`Unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function getCalls(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls.filter(([url]) => String(url) === '/api/chores').length;
}

// A link Layout has already finished with: open, its filters cleared, nothing holding it.
function openLink(choreId: number, switched = false) {
  pendingLinkStore.capture({ householdId: 1, choreId });
  const { linkId } = pendingLinkStore.get();
  pendingLinkStore.set({
    link: { householdId: 1, choreId, switched },
    phase: 'open',
    layoutDone: linkId,
  });
}

function renderView(onLinkFinished = vi.fn(), outbox?: Outbox) {
  render(
    <ChoresView
      householdTimezone="UTC"
      outbox={outbox}
      rooms={rooms}
      swipeStyle="ios"
      onSwipeStyleChange={vi.fn()}
      refreshIntervalMs={0}
      onLinkFinished={onLinkFinished}
    />,
  );
  return onLinkFinished;
}

function rowOf(choreId: number): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-chore-id="${choreId}"]`);
  if (!el) throw new Error(`no row for chore ${choreId}`);
  return el;
}

const RING = 'outline-indigo-400';

let scrollIntoView: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setCurrentHouseholdId(1);
  scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof Element.prototype.scrollIntoView;
});

const outboxes: Outbox[] = [];

// Lets the app line's one-tick delayed fill happen, so an empty line means "nothing to say".
async function settleLine() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

afterEach(async () => {
  outboxes.splice(0).forEach((o) => o.dispose());
  vi.unstubAllGlobals();
  cleanup();
  localStorage.clear();
  pendingLinkStore.reset();
  await clearChoresCache();
});

describe('ChoresView chore link', () => {
  it('rings, scrolls to, focuses and names the linked chore, then finishes the link', async () => {
    stubFetch([[vacuum, dishes]]);
    openLink(2);
    const onFinished = renderView();

    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    const row = rowOf(2);
    expect(row.className).toContain(RING);
    expect(row).toHaveAttribute('role', 'group');
    expect(row.getAttribute('aria-label')).toMatch(/^Dishes, overdue, last done \d+ days ago$/);
    expect(document.activeElement?.getAttribute('data-chore-id')).toBe('2');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    expect(rowOf(1)).not.toHaveAttribute('tabindex');
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(pendingLinkStore.get().link).toBeNull();
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
  });

  it('scrolls without animation under reduced motion', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    stubFetch([[vacuum, dishes]]);
    openLink(2);
    renderView();

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' }));
  });

  it('removes only the ring on the first key or tap and keeps the focus target until focus leaves', async () => {
    stubFetch([[vacuum, dishes]]);
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2).className).toContain(RING));

    fireEvent.keyDown(document.body, { key: 'a' });
    await waitFor(() => expect(rowOf(2).className).not.toContain('outline-offset-[3px]'));
    expect(rowOf(2)).toHaveAttribute('tabindex', '-1');
    expect(rowOf(2)).toHaveAttribute('role', 'group');
    expect(rowOf(2).className).toContain('focus-visible:outline-indigo-400');
    expect(document.activeElement?.getAttribute('data-chore-id')).toBe('2');

    // Focus leaves the row: the focus target goes too.
    act(() => rowOf(1).querySelector<HTMLElement>('button')?.focus());
    await waitFor(() => expect(rowOf(2)).not.toHaveAttribute('tabindex'));
    expect(rowOf(2)).not.toHaveAttribute('role');
  });

  it('removes the ring on a pointer press as well', async () => {
    stubFetch([[vacuum, dishes]]);
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2).className).toContain(RING));

    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(rowOf(2).className).not.toContain('outline-offset-[3px]'));
    expect(rowOf(2)).toHaveAttribute('tabindex', '-1');
  });

  it('does nothing on Enter or Space on the focused row', async () => {
    const fetchMock = stubFetch([[vacuum, dishes]]);
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));

    fireEvent.keyDown(rowOf(2), { key: 'Enter' });
    fireEvent.keyDown(rowOf(2), { key: ' ' });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('a new link clears the earlier ring and focus target', async () => {
    stubFetch([[vacuum, dishes]]);
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));

    act(() => pendingLinkStore.capture({ householdId: 1, choreId: 1 }));
    await waitFor(() => expect(rowOf(2)).not.toHaveAttribute('tabindex'));
    expect(rowOf(2).className).not.toContain(RING);
  });

  it('a miss on an already loaded list asks again and rings a chore created since', async () => {
    const fetchMock = stubFetch([
      [vacuum, dishes],
      [vacuum, dishes, mopping],
    ]);
    renderView();
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());
    expect(getCalls(fetchMock)).toBe(1);

    act(() => openLink(3));
    await waitFor(() => expect(rowOf(3)).toHaveAttribute('tabindex', '-1'));
    expect(getCalls(fetchMock)).toBe(2);
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
    expect(rowOf(3).className).toContain(RING);
  });

  it('says the chore is gone, once, when a load started after the link lacks it', async () => {
    stubFetch([[vacuum, dishes]]);
    const onFinished = renderView();
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());

    act(() => openLink(99));
    await waitFor(() => expect(screen.getByText(NOT_FOUND)).toBeInTheDocument());
    expect(screen.getAllByText(NOT_FOUND)).toHaveLength(1);
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(pendingLinkStore.get().link).toBeNull();
    expect(document.querySelector('[tabindex="-1"][data-chore-id]')).toBeNull();
  });

  it('never judges a load that started before the link arrived', async () => {
    let releaseFirst: (value: Response) => void = () => {};
    let call = 0;
    const fetchMock = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return jsonResponse({ success: true, data: [vacuum, dishes, mopping] });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderView();
    act(() => openLink(3));

    // The first (older) answer lacks the chore; it must not produce the message.
    await act(async () => {
      releaseFirst(
        new Response(JSON.stringify({ success: true, data: [vacuum, dishes] }), {
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    await waitFor(() => expect(rowOf(3)).toHaveAttribute('tabindex', '-1'));
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
    expect(call).toBe(2);
  });

  it('rings a chore from the cache offline, stays pending, then a fresh list finishes it without refocusing', async () => {
    await writeChoresCache([vacuum, dishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({ success: true, data: [vacuum, dishes] })),
    );
    openLink(2);
    const onFinished = renderView();

    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    expect(pendingLinkStore.get().link).not.toBeNull();
    expect(pendingLinkStore.get().shown).toBe(true);
    expect(pendingLinkStore.get().listNeedsConnection).toBe(false);
    expect(onFinished).not.toHaveBeenCalled();
    const scrolls = scrollIntoView.mock.calls.length;

    act(() => rowOf(1).querySelector<HTMLElement>('button')?.focus());
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    // Not focused or scrolled again.
    expect(document.activeElement?.getAttribute('data-chore-id')).not.toBe('2');
    expect(scrollIntoView.mock.calls.length).toBe(scrolls);
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
  });

  it('a chore ringed from the cache and then found gone is reported and focus goes to the sentinel', async () => {
    await writeChoresCache([vacuum, dishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({ success: true, data: [vacuum] })),
    );
    openLink(2);
    renderView();
    await waitFor(() => expect(document.activeElement?.getAttribute('data-chore-id')).toBe('2'));

    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(screen.getByText(NOT_FOUND)).toBeInTheDocument());
    expect(document.activeElement?.getAttribute('data-testid')).toBe('focus-target');
    expect(pendingLinkStore.get().link).toBeNull();
  });

  it('a cached miss offline shows the connection need, then a fresh list rings the chore', async () => {
    await writeChoresCache([vacuum]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({ success: true, data: [vacuum, dishes] })),
    );
    openLink(2);
    renderView();

    await waitFor(() => expect(pendingLinkStore.get().listNeedsConnection).toBe(true));
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
    expect(document.querySelector('[data-chore-id="2"]')).toBeNull();

    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    expect(pendingLinkStore.get().listNeedsConnection).toBe(false);
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
  });

  it('after a household switch a cache-only list never counts', async () => {
    await writeChoresCache([vacuum, dishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({ success: true, data: [vacuum, dishes] })),
    );
    openLink(2, true);
    renderView();

    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());
    await waitFor(() => expect(pendingLinkStore.get().listNeedsConnection).toBe(true));
    expect(rowOf(2)).not.toHaveAttribute('tabindex');
    expect(pendingLinkStore.get().shown).toBe(false);
  });

  it('a cached miss shows the cached rows, asks for a fresh list and rings the chore with no message', async () => {
    await writeChoresCache([vacuum]);
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        call += 1;
        if (call === 1) return Promise.reject(new Error('network down'));
        return jsonResponse({ success: true, data: [vacuum, dishes] });
      }),
    );
    openLink(2);
    renderView();

    await waitFor(() => expect(rowOf(1)).toBeInTheDocument());
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
  });

  it('after a household switch a cache-only list waits for a fresh list, then rings the chore', async () => {
    await writeChoresCache([vacuum, dishes]);
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        call += 1;
        if (call === 1) return Promise.reject(new Error('network down'));
        return jsonResponse({ success: true, data: [vacuum, dishes] });
      }),
    );
    openLink(2, true);
    renderView();

    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    expect(call).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
  });

  it('never matches a chore that has only a temporary id', async () => {
    const temp = { ...choreWire(-5, 'Unsaved') };
    await writeChoresCache([vacuum, temp]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal('fetch', vi.fn());
    openLink(5);
    renderView();

    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    await waitFor(() => expect(pendingLinkStore.get().listNeedsConnection).toBe(true));
    expect(pendingLinkStore.get().shown).toBe(false);
  });

  it('a remount after a cached ring does not ring or focus again', async () => {
    await writeChoresCache([vacuum, dishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal('fetch', vi.fn());
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    const scrolls = scrollIntoView.mock.calls.length;

    cleanup();
    renderView();
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());
    expect(rowOf(2)).not.toHaveAttribute('tabindex');
    expect(rowOf(2).className).not.toContain(RING);
    expect(scrollIntoView.mock.calls.length).toBe(scrolls);
    expect(pendingLinkStore.get().shown).toBe(true);
  });

  it('deleting the ringed chore on this device finishes the link and says nothing', async () => {
    await writeChoresCache([vacuum, dishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    );
    openLink(2);
    const onFinished = renderView();
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));

    const row = rowOf(2);
    fireEvent.click(row.querySelector<HTMLElement>('[aria-label="Chore actions"]') as HTMLElement);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete chore' }));
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
    expect(pendingLinkStore.get().link).toBeNull();
  });

  it('after a failed, rolled-back delete a link to that chore missing from the list says it is gone', async () => {
    let lists = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        if (url === '/api/chores' && method === 'GET') {
          lists += 1;
          return jsonResponse({ success: true, data: lists === 1 ? [vacuum, dishes] : [vacuum] });
        }
        if (url === '/api/chores/2' && method === 'DELETE') {
          return Promise.resolve(
            new Response(JSON.stringify({ success: false, error: 'boom' }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        throw new Error(`Unhandled fetch: ${method} ${url}`);
      }),
    );
    // Its own empty outbox: the shared singleton may hold an entry from an earlier test, which gates refresh.
    const emptyOutbox = createOutbox(vi.fn() as unknown as typeof fetch);
    outboxes.push(emptyOutbox);
    const onFinished = renderView(vi.fn(), emptyOutbox);
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());

    fireEvent.click(rowOf(2).querySelector<HTMLElement>('[aria-label="Chore actions"]') as HTMLElement);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete chore' }));
    // The failed delete rolls back: the row returns.
    await waitFor(() =>
      expect(screen.getByText("Couldn't delete the chore. Please try again.")).toBeInTheDocument(),
    );
    expect(screen.getByText('Dishes')).toBeInTheDocument();

    // A fresh list (another device deleted it) drops the row; then a link to it arrives.
    await settleLine();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(lists).toBe(2));
    await waitFor(() => expect(screen.queryByText('Dishes')).not.toBeInTheDocument());
    act(() => openLink(2));
    await waitFor(() => expect(screen.getByText(NOT_FOUND)).toBeInTheDocument());
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('a new link closes an open row actions menu', async () => {
    stubFetch([[vacuum, dishes]]);
    renderView();
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());
    const trigger = rowOf(1).querySelector<HTMLElement>('[aria-label="Chore actions"]') as HTMLElement;
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    act(() => pendingLinkStore.capture({ householdId: 1, choreId: 2 }));
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
  });

  it('does not act while the link is held', async () => {
    const fetchMock = stubFetch([[vacuum, dishes]]);
    openLink(2);
    pendingLinkStore.set({ waitingFor: { kind: 'dialog' } });
    renderView();
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());
    expect(rowOf(2)).not.toHaveAttribute('tabindex');
    expect(getCalls(fetchMock)).toBe(1);

    act(() => pendingLinkStore.set({ waitingFor: null }));
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
  });
});

const lineText = () => screen.getByTestId('link-app-line').textContent;

describe('ChoresView chore link: keyboard, line and toast', () => {
  it("Tab from the focused row reaches the row's own controls after the ring is gone", async () => {
    const user = userEvent.setup();
    stubFetch([[vacuum, dishes]]);
    openLink(2);
    renderView();
    await waitFor(() => expect(document.activeElement?.getAttribute('data-chore-id')).toBe('2'));

    await user.tab();

    expect(rowOf(2).className).not.toContain('outline-offset-[3px]');
    expect(document.activeElement?.getAttribute('data-chore-id')).not.toBe('2');
    expect(rowOf(2).contains(document.activeElement)).toBe(true);
    // Focus is still inside the row, so the focus target stays.
    expect(rowOf(2)).toHaveAttribute('tabindex', '-1');
  });

  it('shows no connection line for an offline cache hit, and the line for an offline cache miss', async () => {
    await writeChoresCache([vacuum, dishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    );
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    await settleLine();
    expect(lineText()).toBe('');

    cleanup();
    pendingLinkStore.reset();
    openLink(3);
    renderView();
    await waitFor(() => expect(pendingLinkStore.get().listNeedsConnection).toBe(true));
    await settleLine();
    expect(lineText()).toBe(CONNECTION_COPY);
  });

  it('a standing Undo toast holds the missing message until it ends', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/chores' && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse({ success: true, data: [vacuum, dishes] });
        }
        if (url === '/api/chores/1/complete') {
          return jsonResponse({
            success: true,
            data: { ...vacuum, dateLastCompleted: new Date().toISOString(), version: 2 },
          });
        }
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );
    const onFinished = renderView();
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    await user.click(screen.getByText('Vacuum').closest('[data-testid="chore-bar"]') as HTMLElement);
    await screen.findByTestId('feedback-toast-undo');

    act(() => openLink(99));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
    expect(onFinished).not.toHaveBeenCalled();
    expect(screen.getByTestId('feedback-toast-undo')).toBeInTheDocument();

    await user.click(screen.getByTestId('feedback-toast-dismiss'));
    await waitFor(() => expect(screen.getByText(NOT_FOUND)).toBeInTheDocument());
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('a household note and the missing message from one link end with the missing message', async () => {
    stubFetch([[vacuum, dishes]]);
    const onFinished = renderView();
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());

    act(() => {
      openLink(99);
      pendingLinkStore.set({ notice: 'Household A' });
    });

    await waitFor(() => expect(screen.getByText(NOT_FOUND)).toBeInTheDocument());
    expect(screen.queryByText('Now showing Household A.')).not.toBeInTheDocument();
    expect(pendingLinkStore.get().notice).toBeNull();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });
});

describe('ChoresView chore link: re-sort', () => {
  const order = () =>
    Array.from(document.querySelectorAll('[data-chore-id]')).map((el) => el.getAttribute('data-chore-id'));

  // The cached list and the fresh one order the same two chores differently.
  const cachedVacuum = choreWire(1, 'Vacuum'); // overdue since 2026-06-01
  const cachedDishes = { ...choreWire(2, 'Dishes'), dateLastCompleted: '2026-06-20T00:00:00.000Z' };
  const freshDishes = {
    ...choreWire(2, 'Dishes'),
    dateLastCompleted: '2026-05-01T00:00:00.000Z',
    version: 2,
  };

  async function setup() {
    await writeChoresCache([cachedVacuum, cachedDishes]);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => jsonResponse({ success: true, data: [cachedVacuum, freshDishes] })),
    );
    openLink(2);
    renderView();
    await waitFor(() => expect(rowOf(2)).toHaveAttribute('tabindex', '-1'));
    const before = order();
    return before;
  }

  it('scrolls once more when the fresh list moves the ringed row', async () => {
    const before = await setup();
    const scrolls = scrollIntoView.mock.calls.length;

    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(order()).not.toEqual(before));

    await waitFor(() => expect(scrollIntoView.mock.calls.length).toBe(scrolls + 1));
  });

  it('does not scroll again after the ring is gone', async () => {
    const before = await setup();
    const scrolls = scrollIntoView.mock.calls.length;
    fireEvent.keyDown(document.body, { key: 'a' });
    await waitFor(() => expect(rowOf(2).className).not.toContain('outline-offset-[3px]'));

    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(order()).not.toEqual(before));
    await act(async () => {});
    expect(scrollIntoView.mock.calls.length).toBe(scrolls);
  });
});

describe('ChoresView chore link: queued offline changes', () => {
  const queuedCreate = {
    householdId: 1,
    type: 'create' as const,
    tempId: -123,
    payload: {
      name: 'Mop Floors',
      roomId: 1,
      dateLastCompleted: '2026-06-15T00:00:00.000Z',
      duration: 15,
      frequency: 3,
    },
  };

  // An outbox whose entry the server keeps answering 500, so it stays queued.
  function keptOutbox(): Outbox {
    const created = createOutbox(
      vi.fn(() => Promise.resolve(new Response('boom', { status: 500 }))) as unknown as typeof fetch,
    );
    outboxes.push(created);
    created.append(queuedCreate);
    return created;
  }

  it('a miss sends a GET, leaves the list and the cache as shown and still says the chore is gone', async () => {
    const fetchMock = stubFetch([[vacuum, dishes]]);
    renderView(vi.fn(), keptOutbox());
    await waitFor(() => expect(screen.getByText('Mop Floors')).toBeInTheDocument());
    await waitFor(() => expect(getCalls(fetchMock)).toBe(1));
    const cacheBefore = JSON.stringify(await readChoresCache());
    const shownBefore = Array.from(document.querySelectorAll('[data-chore-id]')).map((el) =>
      el.getAttribute('data-chore-id'),
    );

    act(() => openLink(99));

    await waitFor(() => expect(screen.getByText(NOT_FOUND)).toBeInTheDocument());
    expect(getCalls(fetchMock)).toBe(2);
    expect(
      Array.from(document.querySelectorAll('[data-chore-id]')).map((el) => el.getAttribute('data-chore-id')),
    ).toEqual(shownBefore);
    expect(screen.getByText('Mop Floors')).toBeInTheDocument();
    expect(JSON.stringify(await readChoresCache())).toBe(cacheBefore);
  });

  it('a chore present only in the probe is ringed once the queue has drained', async () => {
    let serverDown = true;
    const entryFetch = vi.fn(() =>
      serverDown
        ? Promise.resolve(new Response('boom', { status: 500 }))
        : jsonResponse({ success: true, data: { ...choreWire(7, 'Mop Floors'), roomId: 1 } }),
    );
    const queue = createOutbox(entryFetch as unknown as typeof fetch);
    outboxes.push(queue);
    queue.append(queuedCreate);
    const fetchMock = stubFetch([
      [vacuum, dishes],
      [vacuum, dishes, mopping],
      [vacuum, dishes, mopping],
    ]);
    renderView(vi.fn(), queue);
    await waitFor(() => expect(screen.getByText('Dishes')).toBeInTheDocument());
    await waitFor(() => expect(queue.getEntries()).toHaveLength(1));

    act(() => openLink(3));
    // The probe found chore 3, but the queue is not empty: it is not on screen and not ringed.
    await waitFor(() => expect(getCalls(fetchMock)).toBeGreaterThanOrEqual(2));
    await act(async () => {});
    expect(document.querySelector('[data-chore-id="3"]')).toBeNull();
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();

    serverDown = false;
    await act(async () => {
      await queue.flush();
    });
    await waitFor(() => expect(rowOf(3)).toHaveAttribute('tabindex', '-1'));
    expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
  });
});
