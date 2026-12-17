import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, within, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from './App';
import { useMidnightClock } from './hooks/useMidnightClock';
import { IDLE_RESET_MS } from './hooks/useIdleReset';
import { setCurrentHouseholdId } from './utils/api';

vi.mock('./hooks/useMidnightClock', () => ({
  useMidnightClock: vi.fn(() => new Date('2026-07-01T00:00:00.000Z')),
}));

function jsonResponse(body: unknown) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
  );
}

function unauthorizedResponse() {
  return Promise.resolve(
    new Response(JSON.stringify({ success: false, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

function forbiddenResponse() {
  return Promise.resolve(
    new Response(JSON.stringify({ success: false, error: 'Not a member of this household' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

const ME_CACHE_KEY = 'me-cache-v1';
const ROOMS_CACHE_KEY = 'rooms-cache-v1';
const CURRENT_HOUSEHOLD_ID_KEY = 'current-household-id-v1';

const meResponse = {
  id: 1,
  email: 'a@example.com',
  timezone: 'Asia/Tokyo',
  isAdmin: false,
  memberships: [
    {
      householdId: 1,
      householdName: 'Household A',
      householdTimezone: 'America/New_York',
    },
  ],
  currentHouseholdId: 1,
};

const roomsResponse = {
  success: true,
  data: [
    { id: 1, householdId: 1, name: 'Living Room' },
    { id: 2, householdId: 1, name: 'Kitchen' },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  setCurrentHouseholdId(null);
  // Some tests navigate directly via the History API — reset the URL so
  // that state never leaks into the next test.
  window.history.pushState({}, '', '/');
  cleanup();
});

describe('App', () => {
  it("passes the household's timezone — not the viewing user's personal timezone — into useMidnightClock", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(meResponse);
        if (url === '/api/chores') {
          return jsonResponse({ success: true, data: [] });
        }
        if (url === '/api/rooms') {
          return jsonResponse(roomsResponse);
        }
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );

    render(<App />);

    await vi.waitFor(() => expect(vi.mocked(useMidnightClock)).toHaveBeenCalled());
    expect(useMidnightClock).toHaveBeenCalledWith('America/New_York');
    expect(useMidnightClock).not.toHaveBeenCalledWith('Asia/Tokyo');
  });

  it('falls back to the last-cached /api/me response when a later fetch fails (e.g. offline reload)', async () => {
    vi.mocked(useMidnightClock).mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(meResponse);
        if (url === '/api/chores') return jsonResponse({ success: true, data: [] });
        if (url === '/api/rooms') return jsonResponse(roomsResponse);
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );
    const { unmount } = render(<App />);
    await vi.waitFor(() => expect(vi.mocked(useMidnightClock)).toHaveBeenCalledWith('America/New_York'));
    unmount();
    vi.mocked(useMidnightClock).mockClear();

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    );

    render(<App />);

    await vi.waitFor(() => expect(vi.mocked(useMidnightClock)).toHaveBeenCalledWith('America/New_York'));
  });

  it('renders a tab per distinct chore room and filters chores when a tab is selected', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(meResponse);
        if (url === '/api/chores') {
          return jsonResponse({
            success: true,
            data: [
              {
                id: 1,
                name: 'Vacuum',
                roomId: 1,
                dateLastCompleted: '2026-06-01T00:00:00.000Z',
                duration: 20,
                frequency: 7,
                version: 1,
              },
              {
                id: 2,
                name: 'Dishes',
                roomId: 2,
                dateLastCompleted: '2026-06-20T00:00:00.000Z',
                duration: 5,
                frequency: 1,
                version: 1,
              },
            ],
          });
        }
        if (url === '/api/rooms') return jsonResponse(roomsResponse);
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );

    render(<App />);

    await vi.waitFor(() => expect(screen.getByText('Vacuum')).toBeInTheDocument());
    expect(screen.getByText('Dishes')).toBeInTheDocument();

    const kitchenTab = await screen.findByRole('button', { name: 'Kitchen' });
    expect(screen.getByRole('button', { name: 'Living Room' })).toBeInTheDocument();

    await user.click(kitchenTab);

    expect(screen.getByText('Dishes')).toBeInTheDocument();
    expect(screen.queryByText('Vacuum')).not.toBeInTheDocument();
  });

  it('keeps the chore search query across a room-tab switch and an /admin round trip', async () => {
    const user = userEvent.setup();
    const adminMeResponse = { ...meResponse, isAdmin: true };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(adminMeResponse);
        if (url === '/api/chores') {
          return jsonResponse({
            success: true,
            data: [
              {
                id: 1,
                name: 'Vacuum',
                roomId: 1,
                dateLastCompleted: '2026-06-01T00:00:00.000Z',
                duration: 20,
                frequency: 7,
                version: 1,
              },
              {
                id: 2,
                name: 'Dishes',
                roomId: 2,
                dateLastCompleted: '2026-06-20T00:00:00.000Z',
                duration: 5,
                frequency: 1,
                version: 1,
              },
            ],
          });
        }
        if (url === '/api/members') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/users') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
        if (url === '/api/rooms') return jsonResponse(roomsResponse);
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );

    render(<App />);

    await screen.findByText('Vacuum');
    await user.type(screen.getByLabelText('Search chores'), 'vac');
    expect(screen.queryByText('Dishes')).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Living Room' }));
    expect(screen.getByLabelText('Search chores')).toHaveValue('vac');

    await user.click(screen.getByTestId('admin-nav-link'));
    await screen.findByRole('heading', { name: 'Members' });
    // The scroll-to-top button belongs to ChoresView only, never /admin.
    expect(screen.queryByLabelText('Scroll to top')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'All' }));

    expect(await screen.findByLabelText('Search chores')).toHaveValue('vac');
    expect(await screen.findByText('Vacuum')).toBeInTheDocument();
    expect(screen.queryByText('Dishes')).not.toBeInTheDocument();
  });

  it('keeps the status filter across an /admin round trip', async () => {
    const user = userEvent.setup();
    const adminMeResponse = { ...meResponse, isAdmin: true };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(adminMeResponse);
        if (url === '/api/chores') {
          return jsonResponse({
            success: true,
            data: [
              {
                id: 1,
                name: 'Vacuum',
                roomId: 1,
                dateLastCompleted: '2026-06-01T00:00:00.000Z',
                duration: 20,
                frequency: 7,
                version: 1,
              },
              {
                id: 2,
                name: 'Dishes',
                roomId: 2,
                dateLastCompleted: '2026-06-20T00:00:00.000Z',
                duration: 5,
                frequency: 1,
                version: 1,
              },
              // Green but not done today, so it sits in no strip bucket.
              {
                id: 3,
                name: 'Mop',
                roomId: 1,
                dateLastCompleted: '2026-06-25T00:00:00.000Z',
                duration: 15,
                frequency: 30,
                version: 1,
              },
            ],
          });
        }
        if (url === '/api/members') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/users') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
        if (url === '/api/rooms') return jsonResponse(roomsResponse);
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );

    render(<App />);

    await screen.findByText('Mop');
    await user.click(screen.getByRole('button', { name: 'Show 2 overdue chores' }));
    expect(screen.queryByText('Mop')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('admin-nav-link'));
    await screen.findByRole('heading', { name: 'Members' });
    await user.click(screen.getByRole('button', { name: 'All' }));

    const overdueSegment = await screen.findByRole('button', { name: 'Show 2 overdue chores' });
    expect(overdueSegment).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('Vacuum')).toBeInTheDocument();
    expect(screen.getByText('Dishes')).toBeInTheDocument();
    expect(screen.queryByText('Mop')).not.toBeInTheDocument();

    await user.click(overdueSegment);
    expect(await screen.findByText('Mop')).toBeInTheDocument();
  });

  it('navigates back to Home when a room tab is clicked while on the Admin page', async () => {
    const user = userEvent.setup();
    const adminMeResponse = { ...meResponse, isAdmin: true };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(adminMeResponse);
        if (url === '/api/chores') {
          return jsonResponse({
            success: true,
            data: [
              {
                id: 1,
                name: 'Vacuum',
                roomId: 1,
                dateLastCompleted: '2026-06-01T00:00:00.000Z',
                duration: 20,
                frequency: 7,
                version: 1,
              },
            ],
          });
        }
        if (url === '/api/members') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/users') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
        if (url === '/api/rooms') return jsonResponse(roomsResponse);
        throw new Error(`Unhandled fetch: ${url}`);
      }),
    );

    render(<App />);

    await screen.findByText('Vacuum');
    await user.click(screen.getByTestId('admin-nav-link'));
    await screen.findByRole('heading', { name: 'Members' });
    expect(screen.queryByText('Vacuum')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'All' }));

    expect(await screen.findByText('Vacuum')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Members' })).not.toBeInTheDocument();
  });

  describe('admin users directory', () => {
    it('renders the Users directory at the bottom of the Admin page for an admin', async () => {
      const user = userEvent.setup();
      const adminMeResponse = { ...meResponse, isAdmin: true };
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === '/api/me') return jsonResponse(adminMeResponse);
          if (url === '/api/chores') return jsonResponse({ success: true, data: [] });
          if (url === '/api/rooms') return jsonResponse(roomsResponse);
          if (url === '/api/members') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/users') {
            return jsonResponse({
              success: true,
              data: [
                {
                  id: 1,
                  email: 'a@example.com',
                  timezone: 'Asia/Tokyo',
                  isAdmin: true,
                  households: [{ id: 1, name: 'Household A' }],
                },
              ],
            });
          }
          if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);
      await user.click(await screen.findByTestId('admin-nav-link'));

      expect(await screen.findByRole('heading', { name: 'Users' })).toBeInTheDocument();
      expect(await screen.findByText('a@example.com')).toBeInTheDocument();
    });

    it('does not render the Users directory (or fetch it) for a non-admin', async () => {
      const user = userEvent.setup();
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === '/api/me') return jsonResponse(meResponse);
          if (url === '/api/chores') return jsonResponse({ success: true, data: [] });
          if (url === '/api/rooms') return jsonResponse(roomsResponse);
          if (url === '/api/members') return jsonResponse({ success: true, data: [] });
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);
      await user.click(await screen.findByTestId('admin-nav-link'));

      await screen.findByRole('heading', { name: 'Members' });
      expect(screen.queryByRole('heading', { name: 'Users' })).not.toBeInTheDocument();
    });
  });

  describe('multi-household membership', () => {
    const multiHouseholdMeResponse = {
      id: 1,
      email: 'a@example.com',
      timezone: 'UTC',
      // isAdmin is global, not per-household — a single value for the whole
      // fixture, unlike the old per-membership role that could differ.
      isAdmin: true,
      memberships: [
        { householdId: 1, householdName: 'Household A', householdTimezone: 'UTC' },
        { householdId: 2, householdName: 'Household B', householdTimezone: 'UTC' },
      ],
      currentHouseholdId: 1,
    };

    function stubMultiHouseholdFetch() {
      const calls: { url: string; headers: Record<string, string> }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const headers = new Headers(init?.headers);
          const householdId = headers.get('X-Household-Id');
          calls.push({ url, headers: { 'X-Household-Id': householdId ?? '' } });

          if (url === '/api/me') {
            return jsonResponse({
              ...multiHouseholdMeResponse,
              currentHouseholdId: householdId ? Number(householdId) : 1,
            });
          }
          if (url === '/api/chores') {
            const name = householdId === '2' ? 'Household B Chore' : 'Household A Chore';
            return jsonResponse({
              success: true,
              data: [
                {
                  id: 1,
                  name,
                  roomId: 1,
                  dateLastCompleted: '2026-06-01T00:00:00.000Z',
                  duration: 20,
                  frequency: 7,
                  version: 1,
                },
              ],
            });
          }
          if (url === '/api/rooms') return jsonResponse(roomsResponse);
          if (url === '/api/members') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/users') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );
      return calls;
    }

    // The switcher itself (and this coverage of it) lives on the Household
    // admin page now, not the NavBar — see HouseholdSection.test.tsx for the
    // single-membership-hides-it / opens-modal-and-selects unit coverage.
    // This test is the one place that proves the whole wiring end to end:
    // App → AdminRoute → AdminPanel → HouseholdSection → SwitchHouseholdModal
    // → switchHousehold → a real re-fetch with the new X-Household-Id header.
    it('switching households on the Household admin page sends the new X-Household-Id header and swaps the chore list to the other household', async () => {
      const user = userEvent.setup();
      stubMultiHouseholdFetch();

      render(<App />);

      await screen.findByText('Household A Chore');

      await user.click(await screen.findByTestId('admin-nav-link'));
      await user.click(await screen.findByRole('button', { name: 'Switch household' }));
      const modal = screen.getByTestId('switch-household-modal-backdrop');
      await user.click(within(modal).getByRole('button', { name: 'Household B' }));

      await user.click(await screen.findByRole('button', { name: 'All' }));

      expect(await screen.findByText('Household B Chore')).toBeInTheDocument();
      expect(screen.queryByText('Household A Chore')).not.toBeInTheDocument();
    });

    it('clears the chore search query on a household switch', async () => {
      const user = userEvent.setup();
      stubMultiHouseholdFetch();

      render(<App />);

      await screen.findByText('Household A Chore');
      await user.type(screen.getByLabelText('Search chores'), 'Household');

      await user.click(await screen.findByTestId('admin-nav-link'));
      await user.click(await screen.findByRole('button', { name: 'Switch household' }));
      const modal = screen.getByTestId('switch-household-modal-backdrop');
      await user.click(within(modal).getByRole('button', { name: 'Household B' }));
      await user.click(await screen.findByRole('button', { name: 'All' }));

      expect(await screen.findByText('Household B Chore')).toBeInTheDocument();
      expect(screen.getByLabelText('Search chores')).toHaveValue('');
    });

    it('clears the status filter on a household switch', async () => {
      const user = userEvent.setup();
      stubMultiHouseholdFetch();

      render(<App />);

      await screen.findByText('Household A Chore');
      await user.click(screen.getByRole('button', { name: 'Show 1 overdue chore' }));
      expect(screen.getByRole('button', { name: 'Show 1 overdue chore' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      await user.click(await screen.findByTestId('admin-nav-link'));
      await user.click(await screen.findByRole('button', { name: 'Switch household' }));
      const modal = screen.getByTestId('switch-household-modal-backdrop');
      await user.click(within(modal).getByRole('button', { name: 'Household B' }));
      await user.click(await screen.findByRole('button', { name: 'All' }));

      expect(await screen.findByText('Household B Chore')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show 1 overdue chore' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    });

    // FIX 4: a failed switch must surface an explicit error, never silently
    // revert to the old household via the generic /api/me cache fallback.
    it('surfaces an error (no silent revert) when a household switch fails', async () => {
      const user = userEvent.setup();
      const multiHouseholdMeResponse = {
        id: 1,
        email: 'a@example.com',
        timezone: 'UTC',
        isAdmin: true,
        memberships: [
          { householdId: 1, householdName: 'Household A', householdTimezone: 'UTC' },
          { householdId: 2, householdName: 'Household B', householdTimezone: 'UTC' },
        ],
        currentHouseholdId: 1,
      };
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const householdId = new Headers(init?.headers).get('X-Household-Id');
          if (url === '/api/me') {
            // The switch target (household 2) fails — e.g. the session died
            // mid-switch. The initial headerless mount resolves household 1.
            if (householdId === '2') return unauthorizedResponse();
            return jsonResponse({ ...multiHouseholdMeResponse, currentHouseholdId: 1 });
          }
          if (url === '/api/chores') return jsonResponse({ success: true, data: [] });
          if (url === '/api/rooms') return jsonResponse(roomsResponse);
          if (url === '/api/members') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/users') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
          if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);

      await user.click(await screen.findByTestId('admin-nav-link'));
      await user.click(await screen.findByRole('button', { name: 'Switch household' }));
      const modal = screen.getByTestId('switch-household-modal-backdrop');
      await user.click(within(modal).getByRole('button', { name: 'Household B' }));

      // The failure is surfaced explicitly rather than silently reverting.
      expect(await screen.findByText(/Couldn't switch households/)).toBeInTheDocument();
      // And the app stays usable on the still-valid old household (Household A).
      expect(screen.getByTestId('household-name')).toHaveTextContent('Household A');
    });

    // FIX 2 (App layer): a 403 for the scoped household must not surface stale
    // data — it re-resolves /api/me headerless onto a household we're in.
    it('re-resolves onto a valid household when /api/me 403s for the scoped household', async () => {
      // The client is still scoped to household 2 from a prior session but has
      // been removed from it; only household 1 remains. Set it through the api
      // module (not raw localStorage) so apiFetch's in-memory header cache
      // actually reflects it.
      setCurrentHouseholdId(2);
      const householdHeaders: (string | null)[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const householdId = new Headers(init?.headers).get('X-Household-Id');
          if (url === '/api/me') {
            householdHeaders.push(householdId);
            if (householdId === '2') return forbiddenResponse();
            return jsonResponse(meResponse); // headerless re-resolve → household 1
          }
          if (url === '/api/chores') {
            return jsonResponse({
              success: true,
              data: [
                {
                  id: 1,
                  name: 'Vacuum',
                  roomId: 1,
                  dateLastCompleted: '2026-06-01T00:00:00.000Z',
                  duration: 20,
                  frequency: 7,
                  version: 1,
                },
              ],
            });
          }
          if (url === '/api/rooms') return jsonResponse(roomsResponse);
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);

      // We land on the valid household's data, not a blank/stale screen.
      expect(await screen.findByText('Vacuum')).toBeInTheDocument();
      // /api/me was retried headerless after the 403 (re-resolve happened).
      expect(householdHeaders).toEqual(['2', null]);
    });

    // FIX A: when the revoked household was the user's ONLY membership, the
    // headerless re-resolve returns 401 (zero memberships). The client must NOT
    // re-adopt the stale cached identity that still names the revoked household
    // (which would leave it silently stuck AND reload-proof) — it resolves to
    // the no-household state instead.
    it('does not re-persist the revoked household when it was the last one (403 → headerless 401)', async () => {
      // Scoped to household 2, and a stale ME cache still naming household 2 —
      // exactly the identity that must NOT be resurrected.
      setCurrentHouseholdId(2);
      localStorage.setItem(ME_CACHE_KEY, JSON.stringify({ ...meResponse, currentHouseholdId: 2 }));
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const householdId = new Headers(init?.headers).get('X-Household-Id');
          if (url === '/api/me') {
            // Scoped call 403s (removed); headerless re-resolve 401s (the
            // revoked household was the only membership → zero left).
            if (householdId === '2') return forbiddenResponse();
            return unauthorizedResponse();
          }
          if (url === '/api/rooms') return unauthorizedResponse();
          if (url === '/api/chores') return unauthorizedResponse();
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);

      // The user gets an explanation, not a blank screen or the revoked data.
      expect(await screen.findByTestId('no-household')).toBeInTheDocument();
      expect(screen.getByText(/not a member of any household/i)).toBeInTheDocument();
      // The revoked id is neither re-persisted to localStorage nor left behind:
      // a reload must not resurrect it.
      expect(localStorage.getItem(CURRENT_HOUSEHOLD_ID_KEY)).not.toBe('2');
      expect(localStorage.getItem(CURRENT_HOUSEHOLD_ID_KEY)).toBeNull();
      // The stale ME cache naming the revoked household is cleared too.
      expect(localStorage.getItem(ME_CACHE_KEY)).toBeNull();
    });

    // FIX D: a storage throw DURING revocation recovery (Safari private-mode
    // IndexedDB/localStorage can throw) must still resolve to a sane state
    // rather than leaving an unhandled rejection with `me` un-rescoped.
    it('resolves to the no-household state when storage throws mid-revocation recovery', async () => {
      setCurrentHouseholdId(1);
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === '/api/me') return jsonResponse(meResponse);
          if (url === '/api/rooms') return jsonResponse(roomsResponse);
          // A live 403 on chores drives ChoresView → onHouseholdRevoked →
          // handleHouseholdRevoked, whose cache teardown throws (below).
          if (url === '/api/chores') return forbiddenResponse();
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );
      // The first localStorage.removeItem during recovery (in
      // clearHouseholdScopedCaches) throws, simulating an ITP-constrained store.
      const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
        throw new Error('storage unavailable');
      });

      try {
        render(<App />);
        // Recovery still lands on the no-household state instead of hanging or
        // rejecting unhandled.
        expect(await screen.findByTestId('no-household')).toBeInTheDocument();
      } finally {
        removeItemSpy.mockRestore();
      }
    });
  });

  // Live refresh: each applied chores refresh re-pulls /api/rooms through reloadRooms.
  describe('rooms re-pull on refresh', () => {
    const roomChores = [
      {
        id: 1,
        name: 'Vacuum',
        roomId: 1,
        dateLastCompleted: '2026-06-01T00:00:00.000Z',
        duration: 20,
        frequency: 7,
        version: 1,
      },
      {
        id: 2,
        name: 'Dishes',
        roomId: 2,
        dateLastCompleted: '2026-06-20T00:00:00.000Z',
        duration: 5,
        frequency: 1,
        version: 1,
      },
    ];

    // The nth /api/rooms call (1-based) is answered by `rooms`.
    function stubRoomsFetch(rooms: (n: number) => Promise<Response>) {
      let roomCalls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === '/api/me') return jsonResponse(meResponse);
          if (url === '/api/chores') return jsonResponse({ success: true, data: roomChores });
          if (url === '/api/rooms') {
            roomCalls += 1;
            return rooms(roomCalls);
          }
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );
      return { getRoomCalls: () => roomCalls };
    }

    async function focusWindow() {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
    }

    it('shows a room another device added after a focus refresh', async () => {
      stubRoomsFetch((n) =>
        n === 1
          ? jsonResponse(roomsResponse)
          : jsonResponse({
              success: true,
              data: [...roomsResponse.data, { id: 3, householdId: 1, name: 'Bathroom' }],
            }),
      );

      render(<App />);
      await screen.findByRole('button', { name: 'Kitchen' });
      await focusWindow();

      expect(await screen.findByRole('button', { name: 'Bathroom' })).toBeInTheDocument();
    });

    it('keeps the current rooms (no cache fallback) when a rooms reload answers 500', async () => {
      const { getRoomCalls } = stubRoomsFetch((n) =>
        n === 1
          ? jsonResponse(roomsResponse)
          : Promise.resolve(
              new Response(JSON.stringify({ success: false, error: 'boom' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
              }),
            ),
      );

      render(<App />);
      await screen.findByRole('button', { name: 'Kitchen' });
      localStorage.setItem(ROOMS_CACHE_KEY, JSON.stringify([{ id: 9, householdId: 1, name: 'Garage' }]));
      await focusWindow();
      await vi.waitFor(() => expect(getRoomCalls()).toBe(2));
      await act(async () => {});

      expect(screen.getByRole('button', { name: 'Living Room' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Kitchen' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Garage' })).not.toBeInTheDocument();
    });

    it('falls back to All when a rooms reload drops the selected room', async () => {
      const user = userEvent.setup();
      stubRoomsFetch((n) =>
        n === 1
          ? jsonResponse(roomsResponse)
          : jsonResponse({ success: true, data: [roomsResponse.data[0]] }),
      );

      render(<App />);
      await screen.findByText('Vacuum');
      await user.click(await screen.findByRole('button', { name: 'Kitchen' }));
      expect(screen.queryByText('Vacuum')).not.toBeInTheDocument();
      await focusWindow();

      await vi.waitFor(() =>
        expect(screen.getByRole('button', { name: 'All' })).toHaveClass('text-indigo-400'),
      );
      expect(screen.getByText('Vacuum')).toBeInTheDocument();
      expect(screen.getByText('Dishes')).toBeInTheDocument();
    });

    it('falls back to All when a rooms reload returns no rooms', async () => {
      const user = userEvent.setup();
      stubRoomsFetch((n) =>
        n === 1 ? jsonResponse(roomsResponse) : jsonResponse({ success: true, data: [] }),
      );

      render(<App />);
      await screen.findByText('Vacuum');
      await user.click(await screen.findByRole('button', { name: 'Kitchen' }));
      expect(screen.queryByText('Vacuum')).not.toBeInTheDocument();
      await focusWindow();

      await vi.waitFor(() =>
        expect(screen.getByRole('button', { name: 'All' })).toHaveClass('text-indigo-400'),
      );
      expect(screen.getByText('Vacuum')).toBeInTheDocument();
      expect(screen.getByText('Dishes')).toBeInTheDocument();
    });

    it('ignores a rooms reload that answers after a newer one', async () => {
      let resolveStale: (res: Response) => void = () => {};
      const stale = new Promise<Response>((resolve) => {
        resolveStale = resolve;
      });
      const { getRoomCalls } = stubRoomsFetch((n) => {
        if (n === 1) return jsonResponse(roomsResponse);
        if (n === 2) return stale;
        return jsonResponse({
          success: true,
          data: [...roomsResponse.data, { id: 3, householdId: 1, name: 'Bathroom' }],
        });
      });

      render(<App />);
      await screen.findByRole('button', { name: 'Kitchen' });
      await focusWindow();
      await vi.waitFor(() => expect(getRoomCalls()).toBe(2));
      await act(async () => {});
      await focusWindow();
      await vi.waitFor(() => expect(getRoomCalls()).toBe(3));
      expect(await screen.findByRole('button', { name: 'Bathroom' })).toBeInTheDocument();

      const staleBody = await jsonResponse({
        success: true,
        data: [...roomsResponse.data, { id: 4, householdId: 1, name: 'Garage' }],
      });
      await act(async () => {
        resolveStale(staleBody);
        await stale;
      });
      await act(async () => {});

      expect(screen.getByRole('button', { name: 'Bathroom' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Garage' })).not.toBeInTheDocument();
    });
  });

  // FIX 5: the resolved-401 cache fallback in useMe / useRooms.
  describe('resolved-401 cache fallback', () => {
    it('renders the cached household + room tabs when a mount-time /api/me resolves 401', async () => {
      localStorage.setItem(ME_CACHE_KEY, JSON.stringify(meResponse));
      localStorage.setItem(ROOMS_CACHE_KEY, JSON.stringify(roomsResponse.data));
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          // Everything resolves a 401 JSON body (evicted session), not a throw.
          if (url === '/api/me' || url === '/api/rooms' || url === '/api/chores') {
            return unauthorizedResponse();
          }
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);

      // The app renders from cache instead of blanking or losing its tabs.
      expect(await screen.findByRole('button', { name: 'Living Room' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Kitchen' })).toBeInTheDocument();
    });

    it('keeps cached room tabs when /api/rooms alone resolves 401 (me succeeds)', async () => {
      localStorage.setItem(ROOMS_CACHE_KEY, JSON.stringify(roomsResponse.data));
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === '/api/me') return jsonResponse(meResponse);
          if (url === '/api/chores') return jsonResponse({ success: true, data: [] });
          if (url === '/api/rooms') return unauthorizedResponse();
          throw new Error(`Unhandled fetch: ${url}`);
        }),
      );

      render(<App />);

      // useRooms falls back to the cache rather than clobbering the tabs empty.
      expect(await screen.findByRole('button', { name: 'Living Room' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Kitchen' })).toBeInTheDocument();
    });
  });

  describe('idle reset', () => {
    const MINUTE = 60_000;
    let fetchMock: ReturnType<typeof vi.fn>;

    afterEach(() => {
      cleanup();
      vi.useRealTimers();
    });

    async function renderIdleApp() {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const adminMeResponse = { ...meResponse, isAdmin: true };
      fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/me') return jsonResponse(adminMeResponse);
        if (url === '/api/chores') {
          return jsonResponse({
            success: true,
            data: [
              {
                id: 1,
                name: 'Vacuum',
                roomId: 1,
                dateLastCompleted: '2026-06-01T00:00:00.000Z',
                duration: 20,
                frequency: 7,
                version: 1,
              },
              {
                id: 2,
                name: 'Dishes',
                roomId: 2,
                dateLastCompleted: '2026-06-20T00:00:00.000Z',
                duration: 5,
                frequency: 1,
                version: 1,
              },
            ],
          });
        }
        if (url === '/api/members') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/users') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/join-requests') return jsonResponse({ success: true, data: [] });
        if (url === '/api/admin/households') return jsonResponse({ success: true, data: [] });
        if (url === '/api/notifications') {
          return jsonResponse({ success: true, data: { provisioned: false, enabled: false } });
        }
        if (url === '/api/notifications/households') return jsonResponse({ success: true, data: [] });
        if (url === '/api/rooms') return jsonResponse(roomsResponse);
        throw new Error(`Unhandled fetch: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      render(<App />);
      await screen.findByText('Vacuum');
    }

    // fireEvent.click and fireEvent.change dispatch no pointerdown or input event, so setting the
    // filters is not activity and the countdown keeps running from mount.
    async function setFilters() {
      fireEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
      fireEvent.change(screen.getByLabelText('Search chores'), { target: { value: 'dish' } });
      fireEvent.click(await screen.findByRole('button', { name: 'Show 1 overdue chore' }));
      expect(screen.queryByText('Vacuum')).not.toBeInTheDocument();
    }

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    function expectFiltered() {
      expect(screen.getByRole('button', { name: 'Kitchen' })).toHaveClass('border-indigo-500');
      expect(screen.getByLabelText('Search chores')).toHaveValue('dish');
      expect(screen.getByRole('button', { name: 'Show 1 overdue chore' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.queryByText('Vacuum')).not.toBeInTheDocument();
    }

    function expectDefaultView() {
      expect(screen.getByRole('button', { name: 'All' })).toHaveClass('border-indigo-500');
      expect(screen.getByRole('button', { name: 'Kitchen' })).not.toHaveClass('border-indigo-500');
      expect(screen.getByLabelText('Search chores')).toHaveValue('');
      expect(screen.queryByRole('button', { pressed: true })).not.toBeInTheDocument();
      expect(screen.getByText('Vacuum')).toBeInTheDocument();
      expect(screen.getByText('Dishes')).toBeInTheDocument();
    }

    it('returns to All, an empty search and no status filter after the idle timeout', async () => {
      await renderIdleApp();
      await setFilters();

      await advance(IDLE_RESET_MS + 1000);

      expectDefaultView();
    });

    it('clears a status filter set on its own after the idle timeout', async () => {
      await renderIdleApp();
      fireEvent.click(await screen.findByRole('button', { name: /^Show \d+ overdue chores?$/ }));
      expect(screen.getByRole('button', { pressed: true })).toBeInTheDocument();

      await advance(IDLE_RESET_MS + 1000);

      expectDefaultView();
    });

    it('restarts the countdown on user input', async () => {
      await renderIdleApp();
      await setFilters();

      await advance(4 * MINUTE);
      fireEvent.pointerDown(document.body);
      await advance(MINUTE + 1000);
      expectFiltered();

      await advance(4 * MINUTE);
      expectDefaultView();
    });

    it('holds while a dialog is open and waits a full timeout from the held deadline', async () => {
      await renderIdleApp();
      await setFilters();

      fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
      await screen.findByRole('dialog', { name: 'Settings' });

      await advance(IDLE_RESET_MS + 1000);
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument();
      expectFiltered();

      // 9 min 58 s from mount: the retry is due at 10 min.
      await advance(4 * MINUTE + 57_000);
      expectFiltered();

      await advance(3000);
      expectDefaultView();
    });

    it('resets on /admin without navigating or blurring a focused admin input', async () => {
      await renderIdleApp();
      await setFilters();

      fireEvent.click(screen.getByTestId('admin-nav-link'));
      await screen.findByRole('heading', { name: 'Members' });
      const roomNameInput = screen.getByLabelText('New room name');
      roomNameInput.focus();

      await advance(IDLE_RESET_MS + 1000);

      expect(screen.getByRole('heading', { name: 'Members' })).toBeInTheDocument();
      expect(document.activeElement).toBe(roomNameInput);

      await act(async () => {
        window.history.back();
      });
      await screen.findByLabelText('Search chores');
      expect(await screen.findByText('Vacuum')).toBeInTheDocument();
      expectDefaultView();
    });

    it('blurs a focused chore search input when it clears the query', async () => {
      await renderIdleApp();
      const searchInput = screen.getByLabelText('Search chores');
      searchInput.focus();
      fireEvent.change(searchInput, { target: { value: 'vac' } });
      expect(screen.queryByText('Dishes')).not.toBeInTheDocument();

      await advance(IDLE_RESET_MS + 1000);

      expect(searchInput).toHaveValue('');
      expect(document.activeElement).not.toBe(searchInput);
      expectDefaultView();
    });

    it('leaves focus alone when the view is already the default', async () => {
      await renderIdleApp();
      const searchInput = screen.getByLabelText('Search chores');
      searchInput.focus();

      await advance(IDLE_RESET_MS + 1000);

      expect(document.activeElement).toBe(searchInput);
      expectDefaultView();
    });

    it('does not count the live-refresh poll as activity', async () => {
      await renderIdleApp();
      await setFilters();
      const choreFetches = () =>
        fetchMock.mock.calls.filter(([input]) => String(input) === '/api/chores').length;
      const fetchesBefore = choreFetches();

      await advance(IDLE_RESET_MS + 1000);

      expect(choreFetches()).toBeGreaterThan(fetchesBefore);
      expectDefaultView();
    });
  });
});
