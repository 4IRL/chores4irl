import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ChoresView from './ChoresView';
import { clickRowAction } from '../../test/rowActions';
import { createOutbox as createOutboxBase } from '../../outbox/outbox';
import { setCurrentHouseholdId } from '../../utils/api';
import { pendingLinkStore } from '../../links/pendingLink';
import { clearChoresCache } from '../../cache/choresCache';
import { LinkBlockersContext, type LinkBlockers } from '../../links/LinkBlockers';

vi.mock('@utils/deviceTimezone', () => ({
  getDeviceTimezone: vi.fn(() => 'America/New_York'),
}));

// Every chore write is a save block from the request's start until it settles, and reports how it
// ended; an armed Undo or Redo toast holds household switches through the same interface.

const rooms = [
  { id: 1, householdId: 1, name: 'Living Room' },
  { id: 2, householdId: 1, name: 'Kitchen' },
];
const vacuum = {
  id: 1,
  name: 'Vacuum',
  roomId: 1,
  dateLastCompleted: '2026-06-01T00:00:00.000Z',
  duration: 20,
  frequency: 7,
  version: 1,
  urgency: 'high',
};
const dishes = {
  id: 2,
  name: 'Dishes',
  roomId: 2,
  dateLastCompleted: '2026-06-20T00:00:00.000Z',
  duration: 5,
  frequency: 1,
  version: 1,
};
const vacuumDone = { ...vacuum, dateLastCompleted: '2026-07-01T00:00:00.000Z', version: 2 };

type Event = { type: 'hold' | 'release'; id: string; kind?: string; outcome?: string };
let events: Event[];
const blockers: LinkBlockers = {
  setBlocked: (id, block, outcome) => {
    events.push(
      block ? { type: 'hold', id, kind: block.kind } : { type: 'release', id, outcome: outcome ?? 'ok' },
    );
  },
};
const saves = () => events.filter((e) => e.id.startsWith('save:'));

type Held = {
  url: string;
  method: string;
  answer: (status: number, body: unknown) => void;
  fail: () => void;
};
let held: Held[];

function response(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const outboxes: ReturnType<typeof createOutboxBase>[] = [];

beforeEach(() => {
  events = [];
  held = [];
  setCurrentHouseholdId(1);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/chores' && method === 'GET') {
        return Promise.resolve(response(200, { success: true, data: [vacuum, dishes] }));
      }
      return new Promise<Response>((resolve, reject) => {
        held.push({
          url,
          method,
          answer: (status, body) => resolve(response(status, body)),
          fail: () => reject(new TypeError('network unavailable')),
        });
      });
    }),
  );
});

afterEach(async () => {
  outboxes.splice(0).forEach((o) => o.dispose());
  vi.unstubAllGlobals();
  cleanup();
  localStorage.clear();
  pendingLinkStore.reset();
  await clearChoresCache();
});

function renderView() {
  const outbox = createOutboxBase();
  outboxes.push(outbox);
  return render(
    <LinkBlockersContext.Provider value={blockers}>
      <ChoresView
        householdTimezone="UTC"
        rooms={rooms}
        swipeStyle="ios"
        onSwipeStyleChange={vi.fn()}
        outbox={outbox}
      />
    </LinkBlockersContext.Provider>,
  );
}

type User = ReturnType<typeof userEvent.setup>;

function row(name: string) {
  return screen.getByText(name).closest('[data-testid="chore-row"]') as HTMLElement;
}

async function ready() {
  await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
}

async function answerNext(index: number, status: number, body: unknown) {
  await waitFor(() => expect(held.length).toBeGreaterThan(index));
  held[index].answer(status, body);
}

type Case = {
  name: string;
  /** Drives the UI to the write under test, answering any earlier write itself. Returns its index. */
  start: (user: User) => Promise<number>;
  method: string;
  url: string;
  ok: [number, unknown];
  fail: [number, unknown];
};

async function completeAndAnswer(user: User) {
  await ready();
  await user.click(screen.getByText('Vacuum').closest('[data-testid="chore-bar"]') as HTMLElement);
  await answerNext(0, 200, { success: true, data: vacuumDone });
  await screen.findByTestId('feedback-toast-undo');
}

const cases: Case[] = [
  {
    name: 'complete',
    start: async (user) => {
      await ready();
      await user.click(screen.getByText('Vacuum').closest('[data-testid="chore-bar"]') as HTMLElement);
      return 0;
    },
    method: 'PATCH',
    url: '/api/chores/1/complete',
    ok: [200, { success: true, data: vacuumDone }],
    fail: [500, { success: false, error: 'boom' }],
  },
  {
    name: 'delete',
    start: async (user) => {
      await ready();
      await clickRowAction(user, row('Vacuum'), 'Delete chore');
      return 0;
    },
    method: 'DELETE',
    url: '/api/chores/1',
    ok: [200, { success: true, data: null }],
    fail: [500, { success: false, error: 'boom' }],
  },
  {
    name: 'add',
    start: async (user) => {
      await ready();
      await user.click(screen.getByRole('button', { name: '+ Add Chore' }));
      await user.type(screen.getByLabelText('Name'), 'Windows');
      await user.selectOptions(screen.getByLabelText('Room'), '1');
      await user.type(screen.getByLabelText('Duration (minutes)'), '10');
      await user.type(screen.getByLabelText('Frequency (days)'), '7');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      return 0;
    },
    method: 'POST',
    url: '/api/chores',
    ok: [201, { success: true, data: { ...dishes, id: 9, name: 'Windows' } }],
    fail: [500, { success: false, error: 'boom' }],
  },
  {
    name: 'edit',
    start: async (user) => {
      await ready();
      await clickRowAction(user, row('Vacuum'), 'Edit chore');
      await user.clear(screen.getByLabelText('Name'));
      await user.type(screen.getByLabelText('Name'), 'Hoover');
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      return 0;
    },
    method: 'PUT',
    url: '/api/chores/1',
    ok: [200, { success: true, data: { ...vacuum, name: 'Hoover', version: 2 } }],
    fail: [500, { success: false, error: 'boom' }],
  },
  {
    name: 'undo',
    start: async (user) => {
      await completeAndAnswer(user);
      await user.click(screen.getByTestId('feedback-toast-undo'));
      return 1;
    },
    method: 'PUT',
    url: '/api/chores/1',
    ok: [200, { success: true, data: { ...vacuum, version: 3 } }],
    fail: [500, { success: false, error: 'boom' }],
  },
  {
    name: 'redo',
    start: async (user) => {
      await completeAndAnswer(user);
      await user.click(screen.getByTestId('feedback-toast-undo'));
      await answerNext(1, 200, { success: true, data: { ...vacuum, version: 3 } });
      await screen.findByTestId('feedback-toast-redo');
      await user.click(screen.getByTestId('feedback-toast-redo'));
      return 2;
    },
    method: 'PUT',
    url: '/api/chores/1',
    ok: [200, { success: true, data: vacuumDone }],
    fail: [500, { success: false, error: 'boom' }],
  },
];

async function runCase(c: Case, answer: (h: Held) => void) {
  const user = userEvent.setup({ delay: null });
  renderView();
  const index = await c.start(user);
  await waitFor(() => expect(held.length).toBeGreaterThan(index));
  expect(held[index].method).toBe(c.method);
  expect(held[index].url).toBe(c.url);
  // Taken before the request settles: one more hold than releases (earlier writes release a frame
  // after they settle, so wait for those first).
  const holdsMinusReleases = () =>
    saves().filter((e) => e.type === 'hold').length - saves().filter((e) => e.type === 'release').length;
  await waitFor(() => expect(holdsMinusReleases()).toBe(1));
  const before = saves().length;
  answer(held[index]);
  await waitFor(() => expect(saves().length).toBe(before + 1));
  return saves()[before];
}

describe('ChoresView writes hold a waiting link as a save block', () => {
  it.each(cases)('$name: held until the request settles, released ok on success', async (c) => {
    const release = await runCase(c, (h) => h.answer(...c.ok));
    expect(release).toMatchObject({ type: 'release', outcome: 'ok' });
  });

  it.each(cases)('$name: released as failed when the error toast shows', async (c) => {
    const release = await runCase(c, (h) => h.answer(...c.fail));
    expect(release).toMatchObject({ type: 'release', outcome: 'failed' });
  });

  it('a change queued offline releases ok', async () => {
    const release = await runCase(cases[0], (h) => h.fail());
    expect(release).toMatchObject({ type: 'release', outcome: 'ok' });
  });

  it('a 409 on save opens the conflict dialog and releases ok', async () => {
    const release = await runCase(cases[3], (h) =>
      h.answer(409, { success: false, error: 'changed elsewhere' }),
    );
    expect(release).toMatchObject({ type: 'release', outcome: 'ok' });
    expect(await screen.findByText('This chore was changed elsewhere.')).toBeInTheDocument();
  });

  it('keeps the save block after the view unmounts, released only when the request settles', async () => {
    const user = userEvent.setup({ delay: null });
    const { unmount } = renderView();
    await cases[0].start(user);
    await waitFor(() => expect(held).toHaveLength(1));
    unmount();
    expect(saves().map((e) => e.type)).toEqual(['hold']);
    held[0].answer(200, { success: true, data: vacuumDone });
    await waitFor(() => expect(saves().map((e) => e.type)).toEqual(['hold', 'release']));
  });
});

describe('ChoresView Undo hold', () => {
  const undoEvents = () => events.filter((e) => e.kind === 'undo' || e.id === 'undo-toast');

  it('registers the Undo hold while the toast has an action and releases it when the toast ends', async () => {
    const user = userEvent.setup({ delay: null });
    renderView();
    expect(undoEvents()).toEqual([]);
    await completeAndAnswer(user);
    await waitFor(() => expect(undoEvents().map((e) => e.type)).toEqual(['hold']));

    await user.click(screen.getByTestId('feedback-toast-dismiss'));
    await waitFor(() => expect(undoEvents().map((e) => e.type)).toEqual(['hold', 'release']));
  });

  it('releases the Undo hold when an action toast is replaced by a plain one, and on unmount', async () => {
    const user = userEvent.setup({ delay: null });
    const { unmount } = renderView();
    await completeAndAnswer(user);
    await waitFor(() => expect(undoEvents().map((e) => e.type)).toEqual(['hold']));
    // A second complete fails: its plain error toast replaces the Undo toast.
    await user.click(screen.getByText('Dishes').closest('[data-testid="chore-bar"]') as HTMLElement);
    await answerNext(1, 500, { success: false, error: 'boom' });
    await waitFor(() => expect(undoEvents().map((e) => e.type)).toEqual(['hold', 'release']));
    unmount();
    expect(undoEvents().at(-1)).toMatchObject({ type: 'release' });
  });

  it('releases the Undo hold when the view unmounts', async () => {
    const user = userEvent.setup({ delay: null });
    const { unmount } = renderView();
    await completeAndAnswer(user);
    await waitFor(() => expect(undoEvents().map((e) => e.type)).toEqual(['hold']));
    unmount();
    // Released (the view may release more than once: releasing twice is harmless).
    expect(undoEvents()[0]).toMatchObject({ type: 'hold' });
    expect(undoEvents().at(-1)).toMatchObject({ type: 'release' });
  });
});
