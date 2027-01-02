import type { ComponentProps } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ChoresView from './ChoresView';
import { clearChoresCache } from '../../cache/choresCache';

vi.mock('@utils/deviceTimezone', () => ({
  getDeviceTimezone: vi.fn(() => 'UTC'),
}));

const mockRooms = [
  { id: 1, householdId: 1, name: 'Living Room' },
  { id: 2, householdId: 1, name: 'Kitchen' },
];

type WireRow = {
  id: number;
  name: string;
  roomId: number;
  dateLastCompleted: string;
  duration: number;
  frequency: number;
  version: number;
};

// At 2026-07-01T12:00Z: Laundry done today, Mop due soon, Vacuum and Dishes overdue, Plants uncounted green.
const FIXTURE: WireRow[] = [
  {
    id: 1,
    name: 'Laundry',
    roomId: 1,
    dateLastCompleted: '2026-07-01T00:00:00.000Z',
    duration: 10,
    frequency: 7,
    version: 1,
  },
  {
    id: 2,
    name: 'Mop',
    roomId: 1,
    dateLastCompleted: '2026-06-29T00:00:00.000Z',
    duration: 10,
    frequency: 2,
    version: 1,
  },
  {
    id: 3,
    name: 'Vacuum',
    roomId: 1,
    dateLastCompleted: '2026-06-01T00:00:00.000Z',
    duration: 10,
    frequency: 7,
    version: 1,
  },
  {
    id: 4,
    name: 'Dishes',
    roomId: 2,
    dateLastCompleted: '2026-06-01T00:00:00.000Z',
    duration: 10,
    frequency: 7,
    version: 1,
  },
  {
    id: 5,
    name: 'Plants',
    roomId: 2,
    dateLastCompleted: '2026-06-30T00:00:00.000Z',
    duration: 10,
    frequency: 30,
    version: 1,
  },
];

const ALL_NAMES = FIXTURE.map((row) => row.name);

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  );
}

function okRow(data: object) {
  return jsonResponse({ success: true, data });
}

// `list` is what GET /api/chores serves; a test reassigns it before a re-pull.
let list: WireRow[] = FIXTURE;

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/chores' && method === 'GET') return jsonResponse({ success: true, data: list });
      if (url === '/api/chores' && method === 'POST') {
        return okRow({
          id: 99,
          name: 'Windows',
          roomId: 1,
          dateLastCompleted: '2026-07-01T00:00:00.000Z',
          duration: 10,
          frequency: 7,
          version: 1,
        });
      }
      const complete = url.match(/^\/api\/chores\/(\d+)\/complete$/);
      if (complete && method === 'PATCH') {
        const row = FIXTURE.find((chore) => chore.id === Number(complete[1])) as WireRow;
        return okRow({ ...row, dateLastCompleted: '2026-07-01T00:00:00.000Z', version: row.version + 1 });
      }
      const put = url.match(/^\/api\/chores\/(\d+)$/);
      if (put && method === 'PUT') {
        const row = FIXTURE.find((chore) => chore.id === Number(put[1])) as WireRow;
        return okRow({ ...row, version: row.version + 2 });
      }
      throw new Error(`Unhandled fetch: ${method} ${url}`);
    }),
  );
}

function renderView(props: Partial<ComponentProps<typeof ChoresView>> = {}) {
  return render(
    <ChoresView
      householdTimezone="UTC"
      rooms={mockRooms}
      swipeStyle="ios"
      onSwipeStyleChange={vi.fn()}
      refreshIntervalMs={0}
      {...props}
    />,
  );
}

function setupClock(iso = '2026-07-01T12:00:00.000Z') {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date(iso));
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

async function loaded() {
  await waitFor(() => expect(screen.getByText('Laundry')).toBeInTheDocument());
}

function strip() {
  return screen.getByTestId('status-count-strip');
}

function groupLabel() {
  return within(strip()).getByRole('group').getAttribute('aria-label');
}

function segment(name: string) {
  return within(strip()).getByRole('button', { name });
}

function pressedSegments() {
  return within(strip())
    .queryAllByRole('button')
    .filter((button) => button.getAttribute('aria-pressed') === 'true');
}

function shownNames() {
  return screen
    .queryAllByTestId('chore-bar')
    .map((bar) => ALL_NAMES.concat('Windows', 'Dusting').find((name) => bar.textContent?.includes(name)));
}

function barFor(name: string) {
  return screen.getByText(name).closest('[data-testid="chore-bar"]') as HTMLElement;
}

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  list = FIXTURE;
  await clearChoresCache();
});

describe('ChoresView status filter', () => {
  it('filters to the tapped bucket and restores every row in the same order when tapped again', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    const full = shownNames();
    expect(full).toHaveLength(5);

    await user.click(segment('Show 2 overdue chores'));
    expect(shownNames()).toEqual(full.filter((name) => name === 'Vacuum' || name === 'Dishes'));
    expect(segment('Show 2 overdue chores')).toHaveAttribute('aria-pressed', 'true');

    await user.click(segment('Show 2 overdue chores'));
    expect(shownNames()).toEqual(full);
    expect(pressedSegments()).toHaveLength(0);
  });

  it('switches the filter when a second segment is tapped (single-select)', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();

    await user.click(segment('Show 2 overdue chores'));
    await user.click(segment('Show 1 chore done today'));
    expect(shownNames()).toEqual(['Laundry']);
    expect(pressedSegments()).toEqual([segment('Show 1 chore done today')]);
    expect(segment('Show 2 overdue chores')).toHaveAttribute('aria-pressed', 'false');
  });

  it('ANDs the status filter with the room and the search', async () => {
    // A second overdue chore in room 1 that the search, not the room or the status, removes.
    list = [
      ...FIXTURE,
      {
        id: 6,
        name: 'Dusting',
        roomId: 1,
        dateLastCompleted: '2026-06-01T00:00:00.000Z',
        duration: 10,
        frequency: 7,
        version: 1,
      },
    ];
    const user = setupClock();
    stubFetch();
    renderView({ selectedRoom: '1' });
    await loaded();

    await user.click(segment('Show 2 overdue chores'));
    expect([...shownNames()].sort()).toEqual(['Dusting', 'Vacuum']);
    await user.type(screen.getByLabelText('Search chores'), 'vac');
    expect(shownNames()).toEqual(['Vacuum']);
    // Dishes is removed by the room, Dusting by the search.
    expect(screen.queryByText('Dishes')).not.toBeInTheDocument();
    expect(screen.queryByText('Dusting')).not.toBeInTheDocument();
  });

  it('leaves the strip counts unchanged when a status filter is on', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    const before = groupLabel();
    expect(before).toBe('1 done today · 1 due soon · 2 overdue');

    await user.click(segment('Show 2 overdue chores'));
    expect(groupLabel()).toBe(before);
  });

  it('never shows an uncounted green chore under a filter, and shows it with none', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    expect(screen.getByText('Plants')).toBeInTheDocument();

    for (const name of ['Show 1 chore done today', 'Show 1 chore due soon', 'Show 2 overdue chores']) {
      await user.click(segment(name));
      expect(screen.queryByText('Plants')).not.toBeInTheDocument();
    }
    await user.click(segment('Show 2 overdue chores'));
    expect(screen.getByText('Plants')).toBeInTheDocument();
  });

  it('drops a completed row at once under its filter, and Undo puts it back', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    await user.click(segment('Show 2 overdue chores'));

    await user.click(barFor('Vacuum'));
    await waitFor(() => expect(screen.queryByText('Vacuum')).not.toBeInTheDocument());
    expect(shownNames()).toEqual(['Dishes']);

    await user.click(await screen.findByTestId('feedback-toast-undo'));
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    expect(segment('Show 2 overdue chores')).toHaveAttribute('aria-pressed', 'true');
  });

  it('drops a row that a live refresh moved out of the filtered bucket and keeps the filter', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    await user.click(segment('Show 2 overdue chores'));
    const before = shownNames();

    list = FIXTURE.map((row) =>
      row.id === 3
        ? { ...row, dateLastCompleted: '2026-07-01T00:00:00.000Z', version: row.version + 1 }
        : row,
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(screen.queryByText('Vacuum')).not.toBeInTheDocument());
    expect(shownNames()).toEqual(before.filter((name) => name !== 'Vacuum'));
    expect(segment('Show 1 overdue chore')).toHaveAttribute('aria-pressed', 'true');
  });

  it('drops a due-soon row at household midnight and keeps the emptied segment pressed', async () => {
    const user = setupClock('2026-07-01T23:59:30.000Z');
    stubFetch();
    renderView();
    await loaded();
    await user.click(segment('Show 1 chore due soon'));
    expect(shownNames()).toEqual(['Mop']);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    await waitFor(() => expect(screen.queryByText('Mop')).not.toBeInTheDocument());
    expect(screen.getByTestId('chores-no-match')).toBeInTheDocument();
    expect(segment('Show 0 chores due soon')).toHaveAttribute('aria-pressed', 'true');
  });

  describe('empty state', () => {
    it('names the active filter', async () => {
      const user = setupClock();
      stubFetch();
      renderView();
      await loaded();
      await user.click(segment('Show 1 chore due soon'));
      await user.click(barFor('Mop'));

      await waitFor(() =>
        expect(screen.getByTestId('chores-no-match')).toHaveTextContent('No chores due soon.'),
      );
      expect(segment('Show 0 chores due soon')).toHaveAttribute('aria-pressed', 'true');
    });

    it('names the active filter and the room', async () => {
      const user = setupClock();
      stubFetch();
      renderView({ selectedRoom: '1' });
      await loaded();
      await user.click(segment('Show 1 chore due soon'));
      await user.click(barFor('Mop'));

      await waitFor(() =>
        expect(screen.getByTestId('chores-no-match')).toHaveTextContent('No chores due soon in this room.'),
      );
    });

    it('names the active filter and the query', async () => {
      const user = setupClock();
      stubFetch();
      renderView();
      await loaded();
      await user.click(segment('Show 1 chore due soon'));
      await user.type(screen.getByLabelText('Search chores'), 'x');

      expect(screen.getByTestId('chores-no-match')).toHaveTextContent('No chores due soon match “x”.');
      expect(segment('Show 0 chores due soon')).toHaveAttribute('aria-pressed', 'true');
    });
  });

  describe('Show all chores', () => {
    it('clears the query and the filter, keeps the room and focuses the search input', async () => {
      const user = setupClock();
      stubFetch();
      renderView({ selectedRoom: '1' });
      await loaded();
      await user.click(segment('Show 1 chore due soon'));
      await user.type(screen.getByLabelText('Search chores'), 'x');

      await user.click(screen.getByRole('button', { name: 'Show all chores' }));
      expect(screen.getByLabelText('Search chores')).toHaveValue('');
      expect(pressedSegments()).toHaveLength(0);
      expect([...shownNames()].sort()).toEqual(['Laundry', 'Mop', 'Vacuum']);
      expect(screen.getByLabelText('Search chores')).toHaveFocus();
    });

    it('focuses the focus target when there was no query', async () => {
      const user = setupClock();
      stubFetch();
      renderView();
      await loaded();
      await user.click(segment('Show 1 chore due soon'));
      await user.click(barFor('Mop'));
      await screen.findByTestId('chores-no-match');

      await user.click(screen.getByRole('button', { name: 'Show all chores' }));
      expect(pressedSegments()).toHaveLength(0);
      expect(shownNames()).toHaveLength(5);
      expect(screen.getByTestId('focus-target')).toHaveFocus();
    });
  });

  it('clears the filter and focuses the focus target when the active zero-count segment is tapped', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    await user.click(segment('Show 1 chore due soon'));
    await user.click(barFor('Mop'));
    await screen.findByTestId('chores-no-match');

    await user.click(segment('Show 0 chores due soon'));
    expect(pressedSegments()).toHaveLength(0);
    expect(shownNames()).toHaveLength(5);
    expect(screen.getByTestId('focus-target')).toHaveFocus();
  });

  describe('announcer', () => {
    it('reads the filtered count over the room count with the bucket name', async () => {
      const user = setupClock();
      stubFetch();
      renderView();
      await loaded();
      expect(screen.getByTestId('search-announcer')).toHaveTextContent('');

      await user.click(segment('Show 2 overdue chores'));
      expect(screen.getByTestId('search-announcer')).toHaveTextContent('2 of 5 chores · overdue');
    });

    it('reads the empty message when nothing matches', async () => {
      const user = setupClock();
      stubFetch();
      renderView();
      await loaded();
      await user.click(segment('Show 1 chore due soon'));
      await user.type(screen.getByLabelText('Search chores'), 'x');

      expect(screen.getByTestId('search-announcer')).toHaveTextContent('No chores due soon match “x”.');
    });
  });

  it('clears the status filter when a chore is added and shows the new row', async () => {
    const user = setupClock();
    stubFetch();
    renderView();
    await loaded();
    await user.click(segment('Show 2 overdue chores'));

    await user.click(screen.getByRole('button', { name: '+ Add Chore' }));
    await user.type(screen.getByLabelText('Name'), 'Windows');
    await user.selectOptions(screen.getByLabelText('Room'), '1');
    await user.type(screen.getByLabelText('Duration (minutes)'), '10');
    await user.type(screen.getByLabelText('Frequency (days)'), '7');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Windows')).toBeInTheDocument();
    expect(pressedSegments()).toHaveLength(0);
    expect(screen.getByText('Laundry')).toBeInTheDocument();
  });

  it('uses the lifted filter and reports taps instead of keeping local state', async () => {
    const user = setupClock();
    stubFetch();
    const onStatusFilterChange = vi.fn();
    const view = renderView({ statusFilter: 'overdue', onStatusFilterChange });
    await waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    expect([...shownNames()].sort()).toEqual(['Dishes', 'Vacuum']);

    await user.click(segment('Show 2 overdue chores'));
    expect(onStatusFilterChange).toHaveBeenLastCalledWith(null);
    expect([...shownNames()].sort()).toEqual(['Dishes', 'Vacuum']);
    expect(segment('Show 2 overdue chores')).toHaveAttribute('aria-pressed', 'true');

    view.rerender(
      <ChoresView
        householdTimezone="UTC"
        rooms={mockRooms}
        swipeStyle="ios"
        onSwipeStyleChange={vi.fn()}
        refreshIntervalMs={0}
        statusFilter={null}
        onStatusFilterChange={onStatusFilterChange}
      />,
    );
    expect(shownNames()).toHaveLength(5);
    expect(pressedSegments()).toHaveLength(0);

    await user.click(segment('Show 1 chore done today'));
    expect(onStatusFilterChange).toHaveBeenLastCalledWith('done');
    expect(shownNames()).toHaveLength(5);
  });
});
