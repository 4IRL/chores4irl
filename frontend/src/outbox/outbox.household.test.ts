import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createOutbox as createOutboxReal, type ChorePayload, type Outbox } from './outbox';

const payload: ChorePayload = {
  name: 'Vacuum',
  roomId: 1,
  dateLastCompleted: '2026-06-01T00:00:00.000Z',
  duration: 20,
  frequency: 7,
};

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status }));
}

function notMember() {
  return jsonResponse({ success: false, error: 'Not a member of this household' }, 403);
}

let current: number | null = 1;
let live: Outbox[] = [];
function createOutbox(fetchImpl: typeof fetch): Outbox {
  const instance = createOutboxReal(fetchImpl, { getCurrentHouseholdId: () => current });
  live.push(instance);
  return instance;
}

function headerOf(call: unknown[]): string | undefined {
  return ((call[1] as RequestInit).headers as Record<string, string>)['X-Household-Id'];
}

beforeEach(() => {
  localStorage.clear();
  current = 1;
  live = [];
  vi.stubGlobal('navigator', { ...navigator, onLine: false });
});

afterEach(() => {
  live.forEach((o) => o.dispose());
  vi.unstubAllGlobals();
});

describe('household on queued entries', () => {
  it.each([
    ['create', { type: 'create', tempId: -1, payload }],
    ['edit', { type: 'edit', choreId: 1, baseVersion: 1, payload }],
    ['complete', { type: 'complete', choreId: 1, payload: { dateLastCompleted: payload.dateLastCompleted } }],
    ['delete', { type: 'delete', choreId: 1 }],
  ] as const)(
    'sends a %s queued in household 1 to household 1 while household 2 is current',
    async (_n, e) => {
      const fetchImpl = vi.fn(() => jsonResponse({ success: true, data: null }));
      const outbox = createOutbox(fetchImpl as unknown as typeof fetch);
      outbox.append({ ...e, householdId: 1 });
      current = 2;

      await outbox.flush();

      expect(headerOf(fetchImpl.mock.calls[0])).toBe('1');
    },
  );

  it('sends each entry of a mixed queue to its own household', async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ success: true, data: null }));
    const outbox = createOutbox(fetchImpl as unknown as typeof fetch);
    outbox.append({ type: 'delete', choreId: 1, householdId: 1 });
    outbox.append({ type: 'delete', choreId: 2, householdId: 2 });

    await outbox.flush();

    expect(fetchImpl.mock.calls.map(headerOf)).toEqual(['1', '2']);
  });

  it('stamps a legacy entry from the stored household before the first request, and persists it', async () => {
    localStorage.setItem(
      'outbox-v1',
      JSON.stringify([{ id: 'a', type: 'delete', choreId: 1, createdAt: '2026-06-01T00:00:00.000Z' }]),
    );
    current = 3;
    const fetchImpl = vi.fn(() => jsonResponse({ success: true, data: null }));
    const outbox = createOutbox(fetchImpl as unknown as typeof fetch);
    expect(JSON.parse(localStorage.getItem('outbox-v1') ?? '[]')[0].householdId).toBe(3);
    current = 4;

    const second = createOutbox(fetchImpl as unknown as typeof fetch);
    await second.flush();

    expect(outbox.getEntries()[0].householdId).toBe(3);
    expect(headerOf(fetchImpl.mock.calls[0])).toBe('3');
  });

  it('never sends or lists an entry whose household is unknown, keeps it in storage, and a later load stamps it', async () => {
    current = null;
    const fetchImpl = vi.fn(() => jsonResponse({ success: true, data: null }));
    const first = createOutbox(fetchImpl as unknown as typeof fetch);
    first.append({ type: 'delete', choreId: 1, householdId: null });
    first.append({ type: 'delete', choreId: 2, householdId: 5 });

    expect(first.getEntries().map((e) => (e.type === 'delete' ? e.choreId : null))).toEqual([2]);
    const unstamped = first.getEntries().length;
    await first.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(unstamped).toBe(1);
    expect(JSON.parse(localStorage.getItem('outbox-v1') ?? '[]')).toHaveLength(1);
    expect(first.remove('unknown')).toBe(false);

    current = 7;
    const next = createOutbox(fetchImpl as unknown as typeof fetch);
    expect(next.getEntries()).toHaveLength(1);
    expect(next.getEntries()[0].householdId).toBe(7);
  });
});

describe('membership 403', () => {
  it('drops only that entry, continues, saves a notice and reports dropped-not-member', async () => {
    const fetchImpl = vi.fn((url: string) =>
      url === '/api/chores/1' ? notMember() : jsonResponse({ success: true, data: null }),
    );
    const outbox = createOutbox(fetchImpl as unknown as typeof fetch);
    outbox.append({ type: 'delete', choreId: 1, householdId: 1 });
    outbox.append({ type: 'delete', choreId: 2, householdId: 1 });

    const results = await outbox.flush();

    expect(results.map((r) => r.outcome)).toEqual(['dropped-not-member', 'success']);
    expect(outbox.getEntries()).toHaveLength(0);
    expect(outbox.hasDroppedNotice()).toBe(true);
    outbox.clearDroppedNotice();
    expect(outbox.hasDroppedNotice()).toBe(false);
  });

  it('keeps an entry on any other 403 and stops the pass', async () => {
    const fetchImpl = vi.fn(() => jsonResponse({ success: false, error: 'Forbidden' }, 403));
    const outbox = createOutbox(fetchImpl as unknown as typeof fetch);
    outbox.append({ type: 'delete', choreId: 1, householdId: 1 });

    const results = await outbox.flush();

    expect(results[0]).toMatchObject({ outcome: 'error', status: 403 });
    expect(outbox.getEntries()).toHaveLength(1);
    expect(outbox.hasDroppedNotice()).toBe(false);
  });
});
