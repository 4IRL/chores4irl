import type { ApiResponse } from '@customTypes/SharedTypes';
import { getCurrentHouseholdId } from '../utils/api';

const STORAGE_KEY = 'outbox-v1';
const DROPPED_NOTICE_KEY = 'outbox-dropped-notice-v1';
const NOT_A_MEMBER_ERROR = 'Not a member of this household';

/** Where the queue learns the current household (stamping entries queued before households were recorded). */
export type HouseholdSource = { getCurrentHouseholdId: () => number | null };

export type ChorePayload = {
  name: string;
  roomId: number;
  dateLastCompleted: string;
  duration: number;
  frequency: number;
  urgency?: 'low' | 'medium' | 'high';
};

export type OutboxEntry =
  | {
      id: string;
      type: 'create';
      payload: ChorePayload;
      tempId: number;
      createdAt: string;
      householdId?: number;
    }
  | {
      id: string;
      type: 'edit';
      payload: ChorePayload;
      choreId: number;
      baseVersion: number;
      createdAt: string;
      householdId?: number;
    }
  | {
      id: string;
      type: 'complete';
      payload: { dateLastCompleted: string };
      choreId: number;
      createdAt: string;
      householdId?: number;
    }
  | { id: string; type: 'delete'; choreId: number; createdAt: string; householdId?: number };

type NewEntryOf<T extends OutboxEntry['type']> = Omit<
  Extract<OutboxEntry, { type: T }>,
  'id' | 'createdAt' | 'householdId'
> & { householdId: number | null };

export type NewOutboxEntry =
  NewEntryOf<'create'> | NewEntryOf<'edit'> | NewEntryOf<'complete'> | NewEntryOf<'delete'>;

export type FlushOutcome = 'success' | 'conflict' | 'dropped-not-found' | 'dropped-not-member' | 'error';

export type FlushResult = {
  entry: OutboxEntry;
  outcome: FlushOutcome;
  data?: unknown;
  /** HTTP status when the result came from a response; absent when the fetch threw. */
  status?: number;
};

const RETRYABLE_4XX = new Set([401, 403, 408, 429]);

// A 4xx other than the retryable ones is a permanent rejection: drop it so it cannot block the queue.
export function isPermanentRejection(status: number): boolean {
  return status >= 400 && status < 500 && !RETRYABLE_4XX.has(status);
}

export type Outbox = {
  append: (entry: NewOutboxEntry) => OutboxEntry;
  /** Cancel a queued entry. False when the id is unknown or the entry is mid-send. */
  remove: (id: string) => boolean;
  getEntries: () => OutboxEntry[];
  flush: () => Promise<FlushResult[]>;
  subscribe: (listener: () => void) => () => void;
  subscribeResults: (listener: (results: FlushResult[]) => void) => () => void;
  /** True while any flush() pass is running, including its results dispatch. */
  isFlushing: () => boolean;
  /** Called on the false-to-true and true-to-false edges of isFlushing(). */
  subscribeFlushing: (listener: () => void) => () => void;
  /** True while a "couldn't be synced" notice for a lost-membership drop is saved and not yet shown. */
  hasDroppedNotice: () => boolean;
  clearDroppedNotice: () => void;
  dispose: () => void;
};

function toRequest(entry: OutboxEntry): { url: string; init: RequestInit } {
  const jsonHeaders = { 'Content-Type': 'application/json' };
  switch (entry.type) {
    case 'create':
      return {
        url: '/api/chores',
        init: {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ ...entry.payload, clientId: entry.id }),
        },
      };
    case 'edit':
      return {
        url: `/api/chores/${entry.choreId}`,
        init: {
          method: 'PUT',
          headers: jsonHeaders,
          body: JSON.stringify({ ...entry.payload, version: entry.baseVersion }),
        },
      };
    case 'complete':
      return {
        url: `/api/chores/${entry.choreId}/complete`,
        init: { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify(entry.payload) },
      };
    case 'delete':
      return { url: `/api/chores/${entry.choreId}`, init: { method: 'DELETE' } };
  }
}

function loadEntries(): OutboxEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as OutboxEntry[]) : [];
  } catch {
    return [];
  }
}

function saveDroppedNotice() {
  try {
    localStorage.setItem(DROPPED_NOTICE_KEY, '1');
  } catch {
    // Storage unavailable: the notice is then only shown to a listening list.
  }
}

function hasDroppedNotice(): boolean {
  try {
    return localStorage.getItem(DROPPED_NOTICE_KEY) !== null;
  } catch {
    return false;
  }
}

function clearDroppedNotice() {
  try {
    localStorage.removeItem(DROPPED_NOTICE_KEY);
  } catch {
    // Nothing to clear.
  }
}

async function isNotMemberBody(res: Response): Promise<boolean> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return body?.error === NOT_A_MEMBER_ERROR;
  } catch {
    return false;
  }
}

export function createOutbox(
  fetchImpl: typeof fetch = fetch,
  households: HouseholdSource = { getCurrentHouseholdId },
): Outbox {
  // Every stored entry, including ones with no household yet (kept in storage, invisible to callers).
  let stored: OutboxEntry[] = loadEntries();
  const currentHousehold = households.getCurrentHouseholdId();
  if (currentHousehold != null && stored.some((e) => e.householdId == null)) {
    stored = stored.map((e) => (e.householdId == null ? { ...e, householdId: currentHousehold } : e));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch (error) {
      // Stamping is best effort: keep the stamped entries in memory and carry on.
      console.warn('outbox: could not save household stamps', error);
    }
  }
  // The visible queue: entries whose household is known. A new array on every change (store snapshot).
  let entries: OutboxEntry[] = stored.filter((e) => e.householdId != null);
  const listeners = new Set<() => void>();
  const resultListeners = new Set<(results: FlushResult[]) => void>();
  // A depth counter, not a boolean: online events and callers can start overlapping passes.
  let flushDepth = 0;
  const flushingListeners = new Set<() => void>();

  function persist() {
    entries = stored.filter((e) => e.householdId != null);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  }

  function notify() {
    listeners.forEach((listener) => listener());
  }

  function notifyFlushing() {
    flushingListeners.forEach((listener) => listener());
  }

  function removeEntry(id: string) {
    stored = stored.filter((e) => e.id !== id);
    persist();
    notify();
  }

  function append(partial: NewOutboxEntry): OutboxEntry {
    const { householdId, ...rest } = partial;
    const entry = {
      ...rest,
      ...(householdId != null ? { householdId } : {}),
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    } as OutboxEntry;
    stored = [...stored, entry];
    persist();
    notify();
    return entry;
  }

  // Counted so overlapping flushes of the same entry keep it protected until the last finishes.
  const inFlight = new Map<string, number>();

  function remove(id: string): boolean {
    if (inFlight.has(id)) return false;
    if (!entries.some((e) => e.id === id)) return false;
    removeEntry(id);
    return true;
  }

  async function flush(): Promise<FlushResult[]> {
    flushDepth += 1;
    try {
      if (flushDepth === 1) notifyFlushing();
      const results: FlushResult[] = [];
      for (const entry of [...entries]) {
        // Skip entries removed (cancelled) since the snapshot was taken.
        if (!entries.some((e) => e.id === entry.id)) continue;
        inFlight.set(entry.id, (inFlight.get(entry.id) ?? 0) + 1);
        try {
          if (await sendEntry(entry, results)) continue;
          break;
        } finally {
          const count = (inFlight.get(entry.id) ?? 1) - 1;
          if (count <= 0) inFlight.delete(entry.id);
          else inFlight.set(entry.id, count);
        }
      }
      if (results.length > 0) {
        resultListeners.forEach((listener) => listener(results));
      }
      return results;
    } finally {
      flushDepth -= 1;
      if (flushDepth === 0) notifyFlushing();
    }
  }

  // Sends one entry; returns true to continue to the next entry, false to stop the pass.
  async function sendEntry(entry: OutboxEntry, results: FlushResult[]): Promise<boolean> {
    const { url, init: baseInit } = toRequest(entry);
    // Plain fetch, never apiFetch: that overwrites the header with the current household.
    const init: RequestInit = {
      ...baseInit,
      headers: {
        ...(baseInit.headers as Record<string, string> | undefined),
        'X-Household-Id': String(entry.householdId),
      },
    };
    let res: Response;
    try {
      res = await fetchImpl(url, init);
    } catch {
      results.push({ entry, outcome: 'error' });
      return false;
    }

    const status = res.status;
    if (status === 409) {
      results.push({ entry, outcome: 'conflict', status });
      removeEntry(entry.id);
      return true;
    }
    if (status === 404 && entry.type === 'delete') {
      results.push({ entry, outcome: 'dropped-not-found', status });
      removeEntry(entry.id);
      return true;
    }
    if (status === 403 && (await isNotMemberBody(res))) {
      results.push({ entry, outcome: 'dropped-not-member', status });
      saveDroppedNotice();
      removeEntry(entry.id);
      return true;
    }
    if (!res.ok) {
      results.push({ entry, outcome: 'error', status });
      if (isPermanentRejection(status)) {
        removeEntry(entry.id);
        return true;
      }
      return false;
    }

    let body: ApiResponse<unknown>;
    try {
      body = (await res.json()) as ApiResponse<unknown>;
    } catch {
      results.push({ entry, outcome: 'error', status });
      return false;
    }
    results.push({ entry, outcome: 'success', data: body?.data, status });
    removeEntry(entry.id);
    return true;
  }

  function getEntries() {
    return entries;
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function subscribeResults(listener: (results: FlushResult[]) => void) {
    resultListeners.add(listener);
    return () => resultListeners.delete(listener);
  }

  function isFlushing() {
    return flushDepth > 0;
  }

  function subscribeFlushing(listener: () => void) {
    flushingListeners.add(listener);
    return () => flushingListeners.delete(listener);
  }

  const handleOnline = () => {
    void flush();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    if (navigator.onLine && entries.length > 0) {
      void flush();
    }
  }

  function dispose() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
    }
    flushingListeners.clear();
  }

  return {
    append,
    remove,
    getEntries,
    flush,
    subscribe,
    subscribeResults,
    isFlushing,
    subscribeFlushing,
    hasDroppedNotice,
    clearDroppedNotice,
    dispose,
  };
}

export const outbox = createOutbox();
