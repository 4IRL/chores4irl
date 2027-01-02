import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { clickRowAction } from '../../test/rowActions';
import ChoresView from './ChoresView';
import { createOutbox as createOutboxBase, type Outbox } from '../../outbox/outbox';
import { clearChoresCache } from '../../cache/choresCache';
import { setCurrentHouseholdId } from '../../utils/api';

vi.mock('@utils/deviceTimezone', () => ({
  getDeviceTimezone: vi.fn(() => 'UTC'),
}));

const rooms = [{ id: 1, householdId: 1, name: 'Living Room' }];
const vacuum = {
  id: 1,
  name: 'Vacuum',
  roomId: 1,
  dateLastCompleted: '2026-06-01T00:00:00.000Z',
  duration: 20,
  frequency: 7,
  version: 1,
};
const payload = {
  name: 'Windows',
  roomId: 1,
  dateLastCompleted: '2026-07-01T00:00:00.000Z',
  duration: 10,
  frequency: 7,
};

const DROPPED = "Some offline changes couldn't be synced.";

function json(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  );
}

function notMember() {
  return json({ success: false, error: 'Not a member of this household' }, 403);
}

function stubList(status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      if (String(input) !== '/api/chores') throw new Error(`Unhandled fetch: ${String(input)}`);
      return status === 200 ? json({ success: true, data: [vacuum] }) : notMember();
    }),
  );
}

const created: Outbox[] = [];
function createOutbox(fetchImpl: typeof fetch): Outbox {
  const instance = createOutboxBase(fetchImpl);
  created.push(instance);
  return instance;
}

function seed(entries: unknown[]) {
  localStorage.setItem('outbox-v1', JSON.stringify(entries));
}

function deleteEntry(id: string, choreId: number, householdId = 1) {
  return { id, type: 'delete', choreId, householdId, createdAt: '2026-07-01T00:00:00.000Z' };
}

function view(outbox: Outbox, extra: Partial<Parameters<typeof ChoresView>[0]> = {}) {
  return (
    <ChoresView
      householdTimezone="UTC"
      rooms={rooms}
      swipeStyle="ios"
      onSwipeStyleChange={vi.fn()}
      outbox={outbox}
      {...extra}
    />
  );
}

// Outboxes are built offline (no flush at construction); the list is shown online.
function show(outbox: Outbox, extra: Partial<Parameters<typeof ChoresView>[0]> = {}) {
  vi.stubGlobal('navigator', { ...navigator, onLine: true });
  return render(view(outbox, extra));
}

beforeEach(() => {
  localStorage.clear();
  setCurrentHouseholdId(1);
  vi.stubGlobal('navigator', { ...navigator, onLine: false });
});

afterEach(async () => {
  created.splice(0).forEach((o) => o.dispose());
  vi.unstubAllGlobals();
  cleanup();
  localStorage.clear();
  await clearChoresCache();
});

describe('pending creates per household', () => {
  it('lists a queued create only in its own household', async () => {
    seed([{ id: 'c1', type: 'create', tempId: -5, payload, householdId: 1, createdAt: 'x' }]);
    stubList();
    const outbox = createOutbox(vi.fn(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch);

    setCurrentHouseholdId(2);
    const { unmount } = show(outbox);
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    expect(screen.queryByText('Windows')).not.toBeInTheDocument();
    unmount();

    setCurrentHouseholdId(1);
    show(outbox);
    await waitFor(() => expect(screen.getByText('Windows')).toBeInTheDocument());
  });
});

describe('saved drop notice', () => {
  it('shows the message on mount for a flush that ended before the list existed, once', async () => {
    seed([deleteEntry('d1', 1)]);
    stubList();
    const outbox = createOutbox(vi.fn(() => notMember()) as unknown as typeof fetch);
    await act(() => outbox.flush());
    expect(outbox.hasDroppedNotice()).toBe(true);

    const reloaded = createOutbox(vi.fn() as unknown as typeof fetch);
    const { unmount } = show(reloaded);
    expect(await screen.findByText(DROPPED)).toBeInTheDocument();
    await waitFor(() => expect(reloaded.hasDroppedNotice()).toBe(false));
    unmount();

    show(reloaded);
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    expect(screen.queryByText(DROPPED)).not.toBeInTheDocument();
  });

  it('shows a lone membership drop on a mounted list', async () => {
    seed([deleteEntry('d1', 1)]);
    stubList();
    const outbox = createOutbox(vi.fn(() => notMember()) as unknown as typeof fetch);
    show(outbox);
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());

    await act(() => outbox.flush());

    expect(await screen.findByTestId('feedback-toast')).toHaveTextContent("couldn't be synced");
    expect(screen.queryByText('Offline changes synced')).not.toBeInTheDocument();
  });

  it('says it was dropped, not "synced", for a pass mixing a drop with a success', async () => {
    seed([deleteEntry('d1', 1), deleteEntry('d2', 2)]);
    stubList();
    const outbox = createOutbox(
      vi.fn((url: string) =>
        url === '/api/chores/1' ? notMember() : json({ success: true, data: null }),
      ) as unknown as typeof fetch,
    );
    show(outbox);
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());

    await act(() => outbox.flush());

    expect(await screen.findByTestId('feedback-toast')).toHaveTextContent("couldn't be synced");
    expect(screen.queryByText('Offline changes synced')).not.toBeInTheDocument();
  });

  it('keeps the notice when the refetch gets 403 and shows it on the remounted list', async () => {
    seed([deleteEntry('d1', 1)]);
    let lists = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        lists += 1;
        return lists === 1 ? json({ success: true, data: [vacuum] }) : notMember();
      }),
    );
    const outbox = createOutbox(vi.fn(() => notMember()) as unknown as typeof fetch);
    // The household is revoked by the refetch that follows the drop: the screen remounts (here, unmounts).
    const handle: { unmount: () => void } = { unmount: () => {} };
    const first = show(outbox, { onHouseholdRevoked: () => handle.unmount() });
    handle.unmount = first.unmount;
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());

    await act(() => outbox.flush());
    await waitFor(() => expect(lists).toBe(2));
    expect(screen.queryByText(DROPPED)).not.toBeInTheDocument();
    expect(outbox.hasDroppedNotice()).toBe(true);

    stubList();
    show(createOutbox(vi.fn() as unknown as typeof fetch));
    expect(await screen.findByText(DROPPED)).toBeInTheDocument();
  });
});

describe('queued under the household the request started in', () => {
  it.each(['complete', 'create', 'edit', 'delete'] as const)(
    'queues a %s that fails after the current household changed under the old household',
    async (type) => {
      const user = userEvent.setup();
      // The write's request fails only after a switch to household 2 has happened.
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === '/api/chores' && (init?.method ?? 'GET') === 'GET') {
            return json({ success: true, data: [vacuum] });
          }
          setCurrentHouseholdId(2);
          return Promise.reject(new Error('network unavailable'));
        }),
      );
      const outbox = createOutbox(vi.fn() as unknown as typeof fetch);
      show(outbox);
      await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
      const row = () => screen.getByText('Vacuum').closest('[data-testid="chore-row"]') as HTMLElement;

      if (type === 'complete') {
        await user.click(within(row()).getByTestId('chore-bar'));
      } else if (type === 'delete') {
        await clickRowAction(user, row(), 'Delete chore');
      } else if (type === 'edit') {
        await clickRowAction(user, row(), 'Edit chore');
        await user.click(screen.getByRole('button', { name: 'Save Changes' }));
      } else {
        await user.click(screen.getByRole('button', { name: '+ Add Chore' }));
        await user.type(screen.getByLabelText('Name'), 'Windows');
        await user.selectOptions(screen.getByLabelText('Room'), '1');
        await user.type(screen.getByLabelText('Duration (minutes)'), '10');
        await user.type(screen.getByLabelText('Frequency (days)'), '7');
        await user.click(screen.getByRole('button', { name: 'Save' }));
      }

      await screen.findByTestId('feedback-toast');
      const stored = JSON.parse(localStorage.getItem('outbox-v1') ?? '[]');
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ type, householdId: 1 });
    },
  );
});
