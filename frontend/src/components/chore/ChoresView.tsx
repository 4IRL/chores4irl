import { useCallback, useEffect, useRef, useState } from 'react';
import { Settings } from 'lucide-react';
import type { Chore, Room, SwipeStyle } from '@customTypes/SharedTypes';
import { useMidnightClock } from '../../hooks/useMidnightClock';
import { useRoomFilter } from '../../hooks/useRoomFilter';
import { useChoreSearch } from '../../hooks/useChoreSearch';
import { useStatusFilter } from '../../hooks/useStatusFilter';
import { useIsTouchDevice } from '../../hooks/useIsTouchDevice';
import { useScrollPastThreshold } from '../../hooks/useScrollPastThreshold';
import { LIVE_REFRESH_INTERVAL_MS, useChoreRefresh, type RefreshResult } from '../../hooks/useChoreRefresh';
import ChoreSearchInput from './ChoreSearchInput';
import ScrollToTopButton from './ScrollToTopButton';
import StatusCountStrip from '../nav/StatusCountStrip';
import { applyOrder, snapshotOrder } from '@utils/choreOrder';
import { choreStatusCounts, type StatusBucket } from '@utils/choreStatusCounts';
import ChoreList from './ChoreList';
import ChoreFormModal from '../form/ChoreFormModal';
import ConfirmDialog from '../common/ConfirmDialog';
import SettingsModal from '../settings/SettingsModal';
import StatusBanner from '../common/StatusBanner';
import Toast, { type ToastAction, type ToastState } from '../common/Toast';
import { useOutbox } from '../../outbox/useOutbox';
import { linkUrl, pendingLinkStore, stripLinkParams, usePendingLink } from '../../links/pendingLink';
import LinkAppLine from '../common/LinkAppLine';
import { trackWrite, useLinkBlockers } from '../../links/LinkBlockers';
import {
  isPermanentRejection,
  outbox as defaultOutbox,
  type ChorePayload,
  type FlushResult,
  type Outbox,
  type OutboxEntry,
} from '../../outbox/outbox';
import { readChoresCache, writeChoresCache, clearChoresCache } from '../../cache/choresCache';
import { apiFetch, getCurrentHouseholdId } from '../../utils/api';
import { getDeviceTimezone } from '@utils/deviceTimezone';
import { isModalDialogOpen } from '@utils/openDialog';
import { prefersReducedMotion } from '@utils/prefersReducedMotion';
import { cityLabel, utcOffsetLabel } from '@utils/timezones';

type ChoreWire = Omit<Chore, 'dateLastCompleted'> & { dateLastCompleted: string; version: number };
type ChoreWithVersion = Chore & { version: number };

type ApiResponse<T> = { success: boolean; data?: T; error?: string };

function wireToChore(wire: ChoreWire): ChoreWithVersion {
  return { ...wire, dateLastCompleted: new Date(wire.dateLastCompleted) };
}

type ChoresViewProps = {
  householdTimezone: string;
  outbox?: Outbox;
  selectedRoom?: string;
  rooms: Room[];
  swipeStyle: SwipeStyle;
  onSwipeStyleChange: (swipeStyle: SwipeStyle) => void;
  // Called when a household-scoped request comes back 403 (the viewer was
  // removed from the currently-active household). Lets App re-resolve /api/me
  // and re-scope to a household the user is actually in, rather than this view
  // continuing to render the revoked household's private data.
  onHouseholdRevoked?: () => void;
  // Lifted into App's Layout so the query survives /admin navigation.
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  // Lifted into App's Layout so the idle reset can clear it. Undefined = not lifted; null = no filter.
  statusFilter?: StatusBucket | null;
  onStatusFilterChange?: (status: StatusBucket | null) => void;
  // Live refresh poll period; 0 disables the poll (tests only). Focus and visibility still trigger.
  refreshIntervalMs?: number;
  // Called once per applied live refresh, so rooms another device added reach the tabs and form.
  onRefreshRooms?: () => void;
  // Called when a chore link finishes, to drop its address parameters through the router.
  onLinkFinished?: () => void;
};

// The row a chore link points at. `key` is the link id that rang it.
type LinkRow = { id: number; ring: boolean; key: number };

// What a `load()` ended with. 'deferred': a refresh result was dropped because a hold was taken
// meanwhile; 'superseded': a newer connectivity event won.
type LoadOutcome = 'fresh' | 'stale' | 'unauthorized' | 'revoked' | 'deferred' | 'superseded';

// Status filter copy: the empty-state noun and the announcer suffix.
const STATUS_NOUN: Record<StatusBucket, string> = {
  done: 'chores done today',
  dueSoon: 'chores due soon',
  overdue: 'overdue chores',
};
const STATUS_SHORT: Record<StatusBucket, string> = {
  done: 'done today',
  dueSoon: 'due soon',
  overdue: 'overdue',
};

function toChorePayload(input: Omit<Chore, 'id'>): ChorePayload {
  return { ...input, dateLastCompleted: input.dateLastCompleted.toISOString() };
}

function pendingCreateToChore(entry: Extract<OutboxEntry, { type: 'create' }>): ChoreWithVersion {
  return {
    ...entry.payload,
    id: entry.tempId,
    dateLastCompleted: new Date(entry.payload.dateLastCompleted),
    version: 0,
  };
}

function mergePendingCreates(
  chores: ChoreWithVersion[],
  entries: OutboxEntry[],
  householdId: number | null,
): ChoreWithVersion[] {
  const existingIds = new Set(chores.map((c) => c.id));
  const pending = entries
    .filter((e) => e.type === 'create' && e.householdId === householdId && !existingIds.has(e.tempId))
    .map((e) => pendingCreateToChore(e as Extract<OutboxEntry, { type: 'create' }>));
  return pending.length > 0 ? [...chores, ...pending] : chores;
}

// True when focus currently sits on the stale banner container or its Retry
// button — the two elements that get removed on a tone/action change or a
// successful reconnect, so focus must be handed off before they go away.
function isBannerFocused(): boolean {
  const testid = (document.activeElement as HTMLElement | null)?.getAttribute('data-testid');
  return testid === 'status-banner' || testid === 'status-banner-action';
}

type ToastTone = ToastState['tone'];

const UNDO_BLOCK_ID = 'undo-toast';
const NOT_FOUND_MESSAGE = 'That chore no longer exists.';
const UNDONE_MESSAGE = 'Undone';
const UNDO_CONFLICT_MESSAGE = "Can't undo — someone changed it";
const RESTORE_NOT_FOUND_MESSAGE = "Couldn't restore — that chore no longer exists";
const UNDO_FAILED_MESSAGE = "Couldn't undo. Please try again.";
const REDONE_MESSAGE = 'Redone';
const REDO_CONFLICT_MESSAGE = "Can't redo — someone changed it";
const REDO_FAILED_MESSAGE = "Couldn't redo. Please try again.";
const UNDO_STILL_SYNCING_MESSAGE = "Can't undo yet — still syncing";
const OFFLINE_MESSAGE = "Saved offline — will sync when you're back online";
const FLUSH_SUCCESS_MESSAGE = 'Offline changes synced';
const FLUSH_DROPPED_REFRESHED_MESSAGE = "Some offline changes couldn't be synced. The list was refreshed.";
const FLUSH_DROPPED_MESSAGE = "Some offline changes couldn't be synced.";
const FLUSH_MIXED_REFRESHED_MESSAGE =
  "Some offline changes couldn't be synced and the list was refreshed. Others haven't synced yet and will retry.";
const FLUSH_MIXED_MESSAGE =
  "Some offline changes couldn't be synced. Others haven't synced yet and will retry.";
const FLUSH_KEPT_MESSAGE =
  "Some offline changes haven't synced yet. They'll sync next time you're online or reopen the app.";

// A flush result is a failure when it is a conflict, or an error that carries an HTTP status
// (a status-less error is a network throw and is silent). "Dropped" means the outbox removed it.
function isDroppedFailure(result: FlushResult): boolean {
  if (result.outcome === 'conflict' || result.outcome === 'dropped-not-member') return true;
  return result.outcome === 'error' && result.status !== undefined && isPermanentRejection(result.status);
}

const DROPPED_MESSAGES = new Set([
  FLUSH_DROPPED_REFRESHED_MESSAGE,
  FLUSH_DROPPED_MESSAGE,
  FLUSH_MIXED_REFRESHED_MESSAGE,
  FLUSH_MIXED_MESSAGE,
]);

function isKeptFailure(result: FlushResult): boolean {
  return result.outcome === 'error' && result.status !== undefined && !isPermanentRejection(result.status);
}

type UndoKind = 'complete' | 'edit' | 'delete';

// The single remembered action. A ref (like toastRef) so async callbacks never read a stale closure.
type UndoRecord = {
  kind: UndoKind;
  choreId: number;
  beforePayload: ChorePayload;
  afterPayload: ChorePayload;
  // Version for the next versioned PUT; null for delete and for a cancelled offline entry.
  currentVersion: number | null;
  outboxEntryId: string | null;
  // True only after an offline-queued entry was cancelled by Undo (Redo then re-runs the original action).
  cancelled: boolean;
  phase: 'undo' | 'redo';
  toastId: number;
  inFlight: boolean;
};

// Only the editable fields: toChorePayload spreads its input, so a full row would leak id/version.
function toEditablePayload(c: Omit<Chore, 'id'>): ChorePayload {
  return toChorePayload({
    name: c.name,
    roomId: c.roomId,
    dateLastCompleted: c.dateLastCompleted,
    duration: c.duration,
    frequency: c.frequency,
    urgency: c.urgency,
  });
}

function rowFromPayload(row: ChoreWithVersion, p: ChorePayload): ChoreWithVersion {
  return {
    ...row,
    name: p.name,
    roomId: p.roomId,
    dateLastCompleted: new Date(p.dateLastCompleted),
    duration: p.duration,
    frequency: p.frequency,
    urgency: p.urgency,
  };
}

// Row to re-insert for Undo of a delete. `version` is the pre-delete version (valid for an offline
// cancel, where the server never saw the delete); an online restore response replaces it.
function deletedRow(id: number, p: ChorePayload, version: number): ChoreWithVersion {
  return rowFromPayload({ id, version } as ChoreWithVersion, p);
}

type MutateOptions<T> = {
  optimisticApply: () => void;
  request: () => Promise<Response>;
  onSuccess: (data: T) => void;
  onRollback: () => void;
  onConflict?: () => void;
  onNetworkFailure?: () => void;
  // Only passed for a real (server) id: a 404 means the chore is already gone.
  onNotFound?: () => void;
  notFoundAsSuccess?: boolean;
  successMessage: string;
  errorMessage: string;
  successTone?: ToastTone;
  successAction?: ToastState['action'];
  // Called only when the success toast was actually shown (a standing error toast can suppress it).
  onToastShown?: () => void;
  notFoundMessage?: string;
  // Evaluated at response time before every toast; false skips that toast (data callbacks still run).
  isToastAllowed?: () => boolean;
};

// `failed`: the write ended with an error toast on screen (a link waiting on it is held until the
// next tap or key). A conflict (the conflict dialog), a queued offline change and a success are `ok`.
type MutationOutcome = 'ok' | 'failed';

async function runMutation<T>(
  showToast: (tone: ToastTone, message: string, action?: ToastState['action']) => boolean,
  {
    optimisticApply,
    request,
    onSuccess,
    onRollback,
    onConflict,
    onNetworkFailure,
    onNotFound,
    notFoundAsSuccess,
    successMessage,
    errorMessage,
    successTone,
    successAction,
    onToastShown,
    notFoundMessage,
    isToastAllowed,
  }: MutateOptions<T>,
): Promise<MutationOutcome> {
  const toastAllowed = () => isToastAllowed?.() ?? true;
  optimisticApply();
  let res: Response;
  try {
    res = await request();
  } catch {
    onNetworkFailure?.();
    return 'ok';
  }
  // With no conflict handler a 409 is an ordinary failure: fall through to rollback + error toast.
  if (res.status === 409 && onConflict) {
    onConflict();
    return 'ok';
  }
  if (res.status === 404 && notFoundAsSuccess) {
    onSuccess(null as T);
    if (toastAllowed()) showToast(successTone ?? 'success', successMessage);
    return 'ok';
  }
  if (res.status === 404 && onNotFound) {
    onNotFound();
    if (!toastAllowed()) return 'ok';
    showToast('error', notFoundMessage ?? NOT_FOUND_MESSAGE);
    return 'failed';
  }
  let body: ApiResponse<T> | null;
  try {
    body = (await res.json()) as ApiResponse<T>;
  } catch {
    body = null;
  }
  if (res.ok && body?.success && body.data !== undefined) {
    onSuccess(body.data);
    if (toastAllowed() && showToast(successTone ?? 'success', successMessage, successAction)) {
      onToastShown?.();
    }
    return 'ok';
  }
  onRollback();
  if (!toastAllowed()) return 'ok';
  showToast('error', errorMessage);
  return 'failed';
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

export default function ChoresView({
  householdTimezone,
  outbox: outboxProp,
  selectedRoom = 'all',
  rooms,
  swipeStyle,
  onSwipeStyleChange,
  onHouseholdRevoked,
  searchQuery,
  onSearchQueryChange,
  statusFilter,
  onStatusFilterChange,
  refreshIntervalMs = LIVE_REFRESH_INTERVAL_MS,
  onRefreshRooms,
  onLinkFinished,
}: ChoresViewProps) {
  const today = useMidnightClock(householdTimezone);
  // Chore due dates/ordering run entirely on the household's clock (not the
  // viewer's device), so a member whose device disagrees with it should know
  // why a chore might look due/overdue at a time that doesn't match their
  // own local clock.
  const deviceTimezone = getDeviceTimezone();
  const timezoneMismatch = deviceTimezone !== householdTimezone;
  const [chores, setChores] = useState<ChoreWithVersion[]>([]);
  // False until a list has been applied (and again after a 403 clear): the count strip stays
  // hidden so it never shows a false "0" while loading.
  const [hasLoaded, setHasLoaded] = useState(false);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [conflictChoreId, setConflictChoreId] = useState<number | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const modalOpen = isAddOpen || editingId != null || isSettingsOpen || conflictChoreId != null;
  const toastIdRef = useRef(0);
  // Mirrors the current toast synchronously: showToast runs from async
  // callbacks that close over stale renders, so precedence reads this ref.
  const toastRef = useRef<ToastState | null>(null);
  // The single remembered undoable action (see ARCHITECTURE.md). Invalidation rules live in clearUndo callers.
  const undoRef = useRef<UndoRecord | null>(null);
  // Mirrors undoRef.current?.inFlight (a ref change alone does not re-render) so the toast can hold.
  const [undoInFlight, setUndoInFlight] = useState(false);
  // Assigned after every render so the toast button never calls a closure captured at arming time.
  const undoStepRef = useRef<(step: 'undo' | 'redo') => void>(() => {});
  // Pre-delete version per deleted chore id, so an offline-cancelled delete re-inserts a usable version.
  const deletedVersionsRef = useRef(new Map<number, number>());
  const versionBeforeDelete = (id: number) => deletedVersionsRef.current.get(id) ?? 0;
  useEffect(() => {
    undoStepRef.current = applyUndoStep;
  });
  // Keyboard shortcut for the toast's Undo/Redo. Reads refs/latest flags at event time so the listener is
  // registered once; the same applyUndoStep path (single-flight) as the button runs.
  const modalOpenRef = useRef(modalOpen);
  useEffect(() => {
    modalOpenRef.current = modalOpen;
  });
  // The refresh callback is built once in the mount effect, so it reads the latest prop from here.
  const onRefreshRoomsRef = useRef(onRefreshRooms);
  useEffect(() => {
    onRefreshRoomsRef.current = onRefreshRooms;
  });
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (typeof event.key !== 'string') return; // autofill / IME-synthesized events can lack a key
      if (event.repeat || event.isComposing) return;
      if (event.altKey) return;
      if (event.ctrlKey === event.metaKey) return; // exactly one of Ctrl / Cmd
      const key = event.key.toLowerCase();
      let step: 'undo' | 'redo' | null = null;
      if (key === 'z') step = event.shiftKey ? 'redo' : 'undo';
      else if (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) step = 'redo';
      if (step === null) return;
      const record = undoRef.current;
      if (!record || record.phase !== step || record.inFlight) return;
      if (modalOpenRef.current) return;
      if (isModalDialogOpen()) return;
      const target = event.target;
      if (target instanceof Element) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.closest('[contenteditable]:not([contenteditable="false"])')
        )
          return;
      }
      event.preventDefault();
      undoStepRef.current(step);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
  const undoAction: ToastAction = {
    label: 'Undo',
    testId: 'feedback-toast-undo',
    onClick: () => undoStepRef.current('undo'),
  };
  const redoAction: ToastAction = {
    label: 'Redo',
    testId: 'feedback-toast-redo',
    onClick: () => undoStepRef.current('redo'),
  };

  function handleFlushResults(results: FlushResult[]) {
    // A flush that removed the armed queued entry (success, conflict, dropped, permanent error) ends Undo
    // now, before any toast, so the action disappears even when the toast that follows is async.
    const armedId = undoRef.current?.outboxEntryId;
    if (
      armedId &&
      results.some((r) => r.entry.id === armedId) &&
      !activeOutbox.getEntries().some((e) => e.id === armedId)
    ) {
      clearUndo();
    }

    for (const result of results) {
      if (result.outcome !== 'success' || result.data === undefined) continue;
      const data = result.data as ChoreWire;
      const { entry } = result;
      if (entry.type === 'create') {
        setChores((prev) => prev.map((c) => (c.id === entry.tempId ? wireToChore(data) : c)));
      } else if (entry.type === 'edit' || entry.type === 'complete') {
        setChores((prev) => prev.map((c) => (c.id === entry.choreId ? wireToChore(data) : c)));
      }
    }

    const dropped = results.some(isDroppedFailure);
    const kept = results.some(isKeptFailure);
    if (dropped) {
      // One refetch per pass, however many entries were dropped. A mixed pass gets one combined toast.
      void refetchChores().then((refreshed) => {
        if (kept) {
          showToast('error', refreshed ? FLUSH_MIXED_REFRESHED_MESSAGE : FLUSH_MIXED_MESSAGE);
        } else {
          showToast('error', refreshed ? FLUSH_DROPPED_REFRESHED_MESSAGE : FLUSH_DROPPED_MESSAGE);
        }
      });
    } else if (kept) {
      showToast('error', FLUSH_KEPT_MESSAGE);
    } else if (results.some((r) => r.outcome === 'success')) {
      showToast('success', FLUSH_SUCCESS_MESSAGE);
    }
  }

  const { append } = useOutbox(outboxProp, handleFlushResults);
  const activeOutbox = outboxProp ?? defaultOutbox;

  // A saved lost-membership notice (the flush ran with no list listening): shown once on mount, or
  // when an Undo/Redo toast ends. It is cleared only after a "couldn't be synced" toast has rendered.
  const pendingDropNoticeRef = useRef(false);
  const linkState = usePendingLink();
  const linkNotice = linkState.notice;
  const linkBlockers = useLinkBlockers();
  // While the toast has an Undo or Redo action a household switch by link waits (the hold is the
  // switch-only one App passes to the resolver); the registration ends with the action or the view.
  const undoArmed = toast?.action !== undefined;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Whatever the toast state, a view that goes away never leaves its undo block behind.
  useEffect(() => () => linkBlockers.setBlocked(UNDO_BLOCK_ID, null), [linkBlockers]);
  // `showToast` registers it as the toast is shown; this only ends it.
  useEffect(() => {
    if (!undoArmed) return;
    return () => linkBlockers.setBlocked(UNDO_BLOCK_ID, null);
  }, [undoArmed, linkBlockers]);
  // A link still resolving (its household switch is about to remount this view) goes first: the
  // saved drop message is shown after the household note, not before it is lost to the remount.
  // It stays imminent through the open phase until the Layout consumer has run (which sets the note).
  const linkImminent =
    linkState.link !== null &&
    !linkState.parked &&
    (linkState.phase === 'resolve' ||
      (linkState.phase === 'open' && linkState.layoutDone !== linkState.linkId));
  // Id of the toast showing the household note, so the drop message waits until it has ended.
  const noticeToastIdRef = useRef(0);
  useEffect(() => {
    if (activeOutbox.hasDroppedNotice()) pendingDropNoticeRef.current = true;
    // Mount-only on purpose: later drops arrive through the results subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (toast && DROPPED_MESSAGES.has(toast.message)) {
      pendingDropNoticeRef.current = false;
      activeOutbox.clearDroppedNotice();
      return;
    }
    // The household note goes first: the drop message waits while it is pending or on screen.
    const noteUp = toast !== null && toast.id === noticeToastIdRef.current;
    if (pendingDropNoticeRef.current && !toast?.action && linkNotice === null && !noteUp && !linkImminent) {
      pendingDropNoticeRef.current = false;
      showToast('error', FLUSH_DROPPED_MESSAGE);
    }
    // showToast and activeOutbox are recreated every render; the toast and the link are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast, linkNotice, linkImminent]);

  // The link's "Now showing <household>." note: shown after mount (so it is announced), once no
  // Undo or Redo toast is armed, and over a standing error toast.
  useEffect(() => {
    if (linkNotice === null || toast?.action) return;
    if (showToast('neutral', `Now showing ${linkNotice}.`, undefined, true)) {
      noticeToastIdRef.current = toastIdRef.current;
      pendingLinkStore.set({ notice: null });
    }
    // showToast is recreated every render; the note and the toast are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkNotice, toast]);

  const [isStale, setIsStale] = useState(false);
  // Chore-link bookkeeping. Every list request takes a number from `loadCounterRef` when it starts;
  // `lastFresh` is the newest fresh answer (chore ids) with the number of the request that made it,
  // so a link judges only an answer from a request that started after the link could act.
  const loadCounterRef = useRef(0);
  const [lastFresh, setLastFresh] = useState<{ counter: number; ids: Set<number> } | null>(null);
  const [linkRow, setLinkRow] = useState<LinkRow | null>(null);
  // A new link clears the earlier row's ring and focus target (render-time adjustment).
  if (linkRow !== null && linkRow.key !== linkState.linkId) setLinkRow(null);
  // Keeps the newest answer: a request that finishes out of order never replaces a later one.
  function recordFresh(counter: number, list: { id: number }[]) {
    setLastFresh((prev) =>
      prev && prev.counter > counter ? prev : { counter, ids: new Set(list.map((c) => c.id)) },
    );
  }
  const linkDrainRef = useRef<number | null>(null);
  const linkArmRef = useRef<{ linkId: number; counter: number } | null>(null);
  const linkRequestedRef = useRef<number | null>(null);
  const linkFocusedRef = useRef(false);
  const linkScrolledRef = useRef<{ key: number; index: number } | null>(null);
  // Chores deleted on this device, so a ringed chore the person deleted finishes its link silently.
  const locallyDeletedRef = useRef(new Set<number>());

  // Stable order: the list is sorted once into `orderSnapshot` and only re-sorted on first load,
  // a stale-to-fresh load (snapshot taken from the cache), midnight / timezone change (via `key`),
  // or the first list after a 403 clear. Derived during render so the first paint is ordered.
  const [orderSnapshot, setOrderSnapshot] = useState<{
    key: string;
    ids: number[];
    stale: boolean;
  } | null>(null);
  const [prevIsStale, setPrevIsStale] = useState(false);
  const snapshotKey = `${today.getTime()}|${householdTimezone}`;
  const staleToFresh = prevIsStale && !isStale && orderSnapshot?.stale === true;
  if (prevIsStale !== isStale) setPrevIsStale(isStale);
  if (orderSnapshot === null || orderSnapshot.key !== snapshotKey || staleToFresh) {
    // Temp-id (pending create) chores have negative ids and are never snapshotted.
    const realChores = chores.filter((c) => c.id > 0);
    if (realChores.length > 0) {
      setOrderSnapshot({
        key: snapshotKey,
        ids: snapshotOrder(realChores, today, householdTimezone),
        stale: isStale,
      });
    }
  }
  // Seeded from navigator.onLine at init so an offline page load renders the
  // offline banner (Retry hidden) at mount, not only after a transition event.
  const [online, setOnline] = useState(() => navigator.onLine);
  // Stable focus anchor that survives the banner's removal on reconnect.
  const addChoreRef = useRef<HTMLButtonElement>(null);
  const focusTargetRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const isTouch = useIsTouchDevice();
  const pastThreshold = useScrollPastThreshold(80);
  // Falls back to local state when App does not lift the query (e.g. tests).
  const [localQuery, setLocalQuery] = useState('');
  const query = searchQuery ?? localQuery;
  const setQuery = onSearchQueryChange ?? setLocalQuery;
  const [localStatus, setLocalStatus] = useState<StatusBucket | null>(null);
  const status = statusFilter !== undefined ? statusFilter : localStatus;
  const setStatus = onStatusFilterChange ?? setLocalStatus;
  // ChoresView's own root — focus hand-off must target THIS view's StatusBanner,
  // not a global `[data-testid="status-banner"]` that could match the App-level
  // switch-error banner when both are mounted at once.
  const rootRef = useRef<HTMLDivElement>(null);
  // Bumped on every online/offline event. A `load()` captures the generation
  // in flight and refuses to apply its (now stale) result if a newer
  // connectivity event has since fired — otherwise a connectivity flap could
  // let an in-flight online fetch win and leave the banner/online state
  // contradicting the most-recent real connectivity signal.
  const connectivityGenRef = useRef(0);
  // Live refresh: paused by a refresh 401 until the next fresh load; latched off by a 403.
  const refreshPausedRef = useRef(false);
  const revokedRef = useRef(false);
  // Assigned inside the mount effect (it needs `load`); the hook always calls the latest one.
  const refreshRef = useRef<(ctx: { isUnchanged: () => boolean; link: boolean }) => Promise<RefreshResult>>(
    async () => 'done',
  );
  const { acquireHold, releaseHold, requestLink } = useChoreRefresh({
    refresh: (ctx) => refreshRef.current(ctx),
    intervalMs: refreshIntervalMs,
    outbox: activeOutbox,
  });
  // An open form, settings or conflict dialog holds live refresh (U18; it also keeps baseVersion still).
  useEffect(() => {
    if (!modalOpen) return;
    acquireHold();
    return releaseHold;
  }, [modalOpen, acquireHold, releaseHold]);
  const handleRowDialogOpenChange = useCallback(
    (open: boolean) => (open ? acquireHold() : releaseHold()),
    [acquireHold, releaseHold],
  );

  function releaseToastFocus() {
    const testid = (document.activeElement as HTMLElement | null)?.getAttribute('data-testid');
    if (
      testid === 'feedback-toast-dismiss' ||
      testid === 'feedback-toast-undo' ||
      testid === 'feedback-toast-redo'
    ) {
      addChoreRef.current?.focus();
    }
  }

  // Drops the undo record and strips the action from the standing toast (same id; Toast restarts its
  // timer at the plain 4/6 s duration). Safe to call with nothing armed.
  function clearUndo() {
    setUndoInFlight(false);
    const standing = toastRef.current;
    if (undoRef.current === null && !standing?.action) return;
    releaseToastFocus();
    undoRef.current = null;
    if (standing?.action) {
      const stripped: ToastState = {
        id: standing.id,
        tone: standing.tone,
        message: standing.message,
      };
      toastRef.current = stripped;
      setToast(stripped);
    }
  }

  // Clears the record only if it is still the one that was current when `toastId` was captured.
  function clearUndoIfCurrent(toastId: number | undefined) {
    if (toastId !== undefined && undoRef.current?.toastId === toastId) clearUndo();
  }

  // Returns true when the toast was shown, false when a standing error toast suppressed it.
  // `overError` lets a neutral toast replace a standing error toast (only the link's household note does).
  function showToast(tone: ToastTone, message: string, action?: ToastAction, overError = false): boolean {
    const current = toastRef.current;
    if (tone === 'neutral' && current?.tone === 'error' && !overError) return false;
    clearUndo();
    releaseToastFocus();
    toastIdRef.current += 1;
    const next: ToastState = { id: toastIdRef.current, tone, message, ...(action && { action }) };
    toastRef.current = next;
    setToast(next);
    // Registered now, not when the toast renders: the write's save block ends right after this call,
    // and a household link must not slip through the gap before the effect above runs.
    // Never after unmount: no effect would be left to end it.
    if (action && mountedRef.current) linkBlockers.setBlocked(UNDO_BLOCK_ID, { kind: 'undo' });
    else if (!action) linkBlockers.setBlocked(UNDO_BLOCK_ID, null);
    return true;
  }

  // Every write holds live refresh from its optimistic apply until the request settles, so a list
  // landing in between never replaces the optimistic or confirmed row.
  // It is also a save block for a waiting link, held until the request settles (even if this view
  // unmounts meanwhile), so a household switch never lands under an unsettled write.
  function mutate<T>(options: MutateOptions<T>) {
    acquireHold();
    return trackWrite(linkBlockers, () => runMutation(showToast, options)).finally(releaseHold);
  }

  function dismissToast() {
    clearUndo();
    releaseToastFocus();
    toastRef.current = null;
    setToast(null);
  }

  function removeChoreLocal(id: number) {
    setChores((prev) => prev.filter((c) => c.id !== id));
    setEditingId((cur) => (cur === id ? null : cur));
    setConflictChoreId((cur) => (cur === id ? null : cur));
  }

  // Merges still-queued creates using the outbox's live entries, read at call time: the hook's
  // `entries` is stale inside the flush listener, the online handler and the mount-only effect.
  // `forToastId` is the undo record the caller saw when it started; the record is cleared only if it is
  // still that one, so a record armed after the fetch began survives. No id never clears.
  function applyMergedList(list: ChoreWithVersion[], forToastId?: number) {
    clearUndoIfCurrent(forToastId);
    const merged = mergePendingCreates(list, activeOutbox.getEntries(), getCurrentHouseholdId());
    setChores(merged);
    setHasLoaded(true);
    return merged;
  }

  async function renderFromCache(isCurrent: () => boolean = () => true, forToastId?: number) {
    const cached = await readChoresCache<ChoreWire[]>();
    if (!isCurrent()) return;
    applyMergedList((cached ?? []).map(wireToChore), forToastId);
    setIsStale(true);
  }

  // Re-fetches the list without touching the cache or isStale. Resolves true when a fresh network
  // list was applied, false on a cache fallback or the 403 revocation path.
  async function refetchChores(forToastId: number | undefined = undoRef.current?.toastId): Promise<boolean> {
    try {
      const res = await apiFetch('/api/chores');
      if (res.status === 403) {
        // Removed from the active household: same handling as load().
        revokedRef.current = true;
        await clearChoresCache();
        clearUndoIfCurrent(forToastId);
        setChores([]);
        setHasLoaded(false);
        setOrderSnapshot(null);
        setIsStale(false);
        onHouseholdRevoked?.();
        return false;
      }
      if (!res.ok) {
        await renderFromCache(undefined, forToastId);
        return false;
      }
      const body = (await res.json()) as ApiResponse<ChoreWire[]>;
      const merged = applyMergedList((body.data ?? []).map(wireToChore), forToastId);
      const present = new Set(merged.map((c) => c.id));
      setEditingId((cur) => (cur != null && !present.has(cur) ? null : cur));
      setConflictChoreId((cur) => (cur != null && !present.has(cur) ? null : cur));
      return true;
    } catch {
      await renderFromCache(undefined, forToastId);
      return false;
    }
  }

  useEffect(() => {
    // Loads the list and returns a LoadOutcome. Two modes:
    // - 'connectivity' (mount, `online`): a failure falls back to the IndexedDB copy under the
    //   stale banner, and a fresh list may clear the Undo record armed when the load started.
    // - 'refresh' (live refresh): a failure keeps what is on screen and only raises the banner (U7),
    //   it passes no undo id so a refresh never clears a live Undo, and a success is applied only
    //   if `isUnchanged()` still holds (no hold was taken since the trigger; else 'deferred').
    // `onBeforeFresh` runs immediately before the fresh state (and the isStale=false that unmounts
    // the banner) is applied, giving the caller a chance to hand focus off first.
    // A connectivity load holds live refresh while it runs: both share a generation, so without the
    // hold a refresh started meanwhile could land first and be overwritten (or the other way round).
    async function load(gen: number, opts: Parameters<typeof loadList>[1] = {}): Promise<LoadOutcome> {
      if (opts.mode === 'refresh') return loadList(gen, opts);
      acquireHold();
      try {
        return await loadList(gen, opts);
      } finally {
        releaseHold();
      }
    }

    async function loadList(
      gen: number,
      opts: {
        onBeforeFresh?: () => void;
        mode?: 'connectivity' | 'refresh';
        isUnchanged?: () => boolean;
      } = {},
    ): Promise<LoadOutcome> {
      const refresh = opts.mode === 'refresh';
      // A refresh also stops counting as current once any 403 (here or in refetchChores) revoked
      // the household, so it never re-applies or re-caches the revoked household's list.
      const isCurrent = () => connectivityGenRef.current === gen && !(refresh && revokedRef.current);
      loadCounterRef.current += 1;
      const loadNo = loadCounterRef.current;
      // The undo record this load started under: only that record may be cleared by its result.
      // A refresh passes none, so it never clears a live Undo (invariant 4).
      const startToastId = refresh ? undefined : undoRef.current?.toastId;
      if (!navigator.onLine) {
        if (!refresh) await renderFromCache(isCurrent, startToastId);
        return 'stale';
      }
      try {
        const res = await apiFetch('/api/chores');
        if (res.status === 403) {
          // 403 (not 401): the session is valid but the viewer was removed from
          // the currently-scoped household. Do NOT fall back to this
          // household's cached private data — drop it and hand off to App to
          // re-resolve /api/me and re-scope us to a household we're actually in.
          // Gate the whole side-effecting block behind isCurrent() (like every
          // sibling branch): a superseded in-flight 403 must not wipe cache a
          // newer successful fetch just wrote, nor fire a spurious revocation
          // cascade over an authoritative newer result.
          if (!isCurrent()) return 'superseded';
          revokedRef.current = true;
          await clearChoresCache();
          // The rows are gone, so a refresh drops any Undo too (it has no start id to match).
          if (refresh) clearUndo();
          else clearUndoIfCurrent(startToastId);
          setChores([]);
          setHasLoaded(false);
          setOrderSnapshot(null);
          setIsStale(false);
          onHouseholdRevoked?.();
          return 'revoked';
        }
        if (!res.ok) {
          if (refresh) {
            // U7: keep what is on screen and raise the banner. Only a current 401 pauses refresh.
            if (isCurrent()) setIsStale(true);
            return res.status === 401 && isCurrent() ? 'unauthorized' : 'stale';
          }
          // A resolved non-ok (e.g. an evicted Access cookie → 401) must be
          // treated exactly like a thrown/offline error: fall back to cache and
          // flag stale, rather than parsing an error body into an empty list.
          await renderFromCache(isCurrent, startToastId);
          return 'stale';
        }
        const body = (await res.json()) as ApiResponse<ChoreWire[]>;
        const data = body.data ?? [];
        if (!isCurrent()) return 'superseded';
        // Epoch check: a hold taken since the trigger (a form, dialog or write) drops this result;
        // the hook re-pulls once the last hold releases.
        if (refresh && !(opts.isUnchanged?.() ?? true)) return 'deferred';
        opts.onBeforeFresh?.();
        const merged = applyMergedList(data.map(wireToChore), startToastId);
        setIsStale(false);
        recordFresh(loadNo, data);
        // A form or conflict dialog must never outlive its chore (and leak the modal hold).
        const present = new Set(merged.map((c) => c.id));
        setEditingId((cur) => (cur != null && !present.has(cur) ? null : cur));
        setConflictChoreId((cur) => (cur != null && !present.has(cur) ? null : cur));
        if (refresh) {
          // A failed cache write must not turn an applied list into a failure (DD-23).
          await writeChoresCache(data).catch(() => {});
        } else {
          await writeChoresCache(data);
        }
        refreshPausedRef.current = false;
        return 'fresh';
      } catch {
        if (refresh) {
          if (isCurrent()) setIsStale(true);
          return 'stale';
        }
        await renderFromCache(isCurrent, startToastId);
        return 'stale';
      }
    }

    // A chore link's load while offline changes are queued: the answer only finds or judges the
    // linked chore. It neither replaces the list on screen nor touches the cache (so queued changes
    // do not visibly revert); a chore present only here is ringed once the queue has drained.
    async function probeForLink(gen: number) {
      loadCounterRef.current += 1;
      const loadNo = loadCounterRef.current;
      try {
        const res = await apiFetch('/api/chores');
        if (!res.ok) return;
        const body = (await res.json()) as ApiResponse<ChoreWire[]>;
        if (connectivityGenRef.current !== gen || revokedRef.current) return;
        recordFresh(loadNo, body.data ?? []);
      } catch {
        // A failed probe keeps the link waiting; the next fresh load settles it.
      }
    }

    // Live refresh re-pull. It never bumps the generation, so a newer online/offline event still
    // wins (invariant 6). Same banner focus hand-off as a reconnect.
    refreshRef.current = async ({ isUnchanged, link }) => {
      if (refreshPausedRef.current || revokedRef.current) return 'done';
      if (link && activeOutbox.getEntries().length > 0) {
        await probeForLink(connectivityGenRef.current);
        return 'done';
      }
      const outcome = await load(connectivityGenRef.current, {
        mode: 'refresh',
        isUnchanged,
        onBeforeFresh: () => {
          if (isBannerFocused()) addChoreRef.current?.focus();
        },
      });
      if (outcome === 'unauthorized') refreshPausedRef.current = true;
      // Each applied refresh also re-pulls rooms, so the same gates (pause, latch, hold) apply.
      // Rooms are not held for an open form: it keeps its own roomId and the backend rejects a
      // room that is gone, so a rooms change under the form is harmless.
      if (outcome === 'fresh') onRefreshRoomsRef.current?.();
      return outcome === 'deferred' ? 'deferred' : 'done';
    };

    // Single consolidated `online` handler (DD13): re-fetch FIRST, so a
    // successful reconnect never flashes the amber banner on its way to
    // unmounting. If focus is parked on the banner/Retry when the whole banner
    // is about to unmount, move it to the always-mounted "+ Add Chore" button
    // before the banner goes away. Then mark online whatever the outcome (if no
    // newer connectivity event superseded this handler), so a later refresh
    // failure shows the amber Retry banner, not the offline one.
    async function handleOnline() {
      connectivityGenRef.current += 1;
      // A pending link may ask for a fresh list again once back online.
      linkRequestedRef.current = null;
      const gen = connectivityGenRef.current;
      await load(gen, {
        onBeforeFresh: () => {
          if (isBannerFocused()) addChoreRef.current?.focus();
        },
      });
      if (connectivityGenRef.current === gen) setOnline(true);
    }

    function handleOffline() {
      connectivityGenRef.current += 1;
      // Retry is about to be dropped but the (now gray) banner stays mounted —
      // if focus was on Retry, park it on the banner container instead of body.
      if (isBannerFocused()) {
        rootRef.current?.querySelector<HTMLElement>('[data-testid="status-banner"]')?.focus();
      }
      setOnline(false);
    }

    load(connectivityGenRef.current);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
    // Mount-only on purpose: pending creates are merged from the outbox's live entries at call
    // time (applyMergedList), so nothing here needs to re-run on an outbox change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Arms the record for the toast that was just shown (call only after showToast returned true).
  function armUndo(
    fields: Pick<
      UndoRecord,
      'kind' | 'choreId' | 'beforePayload' | 'afterPayload' | 'currentVersion' | 'outboxEntryId'
    >,
  ) {
    undoRef.current = {
      ...fields,
      cancelled: false,
      phase: 'undo',
      toastId: toastIdRef.current,
      inFlight: false,
    };
  }

  // Undo and Redo share this path. Single-flight and identity-guarded: a completion whose record
  // was cleared or replaced meanwhile applies data effects only and shows no toast.
  function applyUndoStep(step: 'undo' | 'redo') {
    const record = undoRef.current;
    if (!record || record.phase !== step || record.inFlight) return;
    const isUndo = step === 'undo';
    const id = record.choreId;
    // The payload this step writes: Undo restores the pre-action state, Redo re-applies the post-action one.
    const target = isUndo ? record.beforePayload : record.afterPayload;
    const before = record.beforePayload;
    const toastId = record.toastId;
    const doneMessage = isUndo ? UNDONE_MESSAGE : REDONE_MESSAGE;
    const conflictMessage = isUndo ? UNDO_CONFLICT_MESSAGE : REDO_CONFLICT_MESSAGE;
    const failedMessage = isUndo ? UNDO_FAILED_MESSAGE : REDO_FAILED_MESSAGE;
    const nextAction = isUndo ? redoAction : undoAction;

    if (!isUndo && record.cancelled) {
      // The original action never reached the server (cancelled while queued): re-run it through the
      // normal handler, which clears this record synchronously (single-flight) and arms a fresh one.
      const after = record.afterPayload;
      if (record.kind === 'complete') handleComplete(id, new Date(after.dateLastCompleted));
      else if (record.kind === 'delete') handleDelete(id);
      else applyEdit(id, { ...after, dateLastCompleted: new Date(after.dateLastCompleted) });
      return;
    }

    if (isUndo && record.outboxEntryId !== null) {
      // Still queued offline: cancel the entry instead of sending anything.
      if (!activeOutbox.remove(record.outboxEntryId)) {
        showToast('error', UNDO_STILL_SYNCING_MESSAGE);
        return;
      }
      if (record.kind === 'delete') {
        // Re-insert the removed row locally (its id is still in the order snapshot).
        setChores((prev) =>
          prev.some((c) => c.id === id) ? prev : [...prev, deletedRow(id, before, versionBeforeDelete(id))],
        );
      } else {
        setChores((prev) => prev.map((c) => (c.id === id ? rowFromPayload(c, before) : c)));
      }
      if (showToast('neutral', UNDONE_MESSAGE, redoAction)) {
        undoRef.current = {
          ...record,
          phase: 'redo',
          currentVersion: null,
          outboxEntryId: null,
          cancelled: true,
          inFlight: false,
          toastId: toastIdRef.current,
        };
      } else {
        clearUndo();
      }
      return;
    }

    if (record.kind === 'delete') {
      if (isUndo) undoDelete(record);
      else redoDelete(record);
      return;
    }
    if (record.currentVersion === null) return;
    const version = record.currentVersion;
    const { isCurrent, markShown, settle } = beginUndoStep(record);
    const previousRow = chores.find((c) => c.id === id);
    let newVersion: number | null = null;

    const staleRefetch = () => void refetchChores(toastId);

    settle(
      mutate<ChoreWire>({
        optimisticApply: () =>
          setChores((prev) => prev.map((c) => (c.id === id ? rowFromPayload(c, target) : c))),
        request: () =>
          apiFetch(`/api/chores/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...target, version }),
          }),
        onSuccess: (data) => {
          newVersion = data.version;
          setChores((prev) => prev.map((c) => (c.id === id ? wireToChore(data) : c)));
        },
        onToastShown: () => {
          markShown();
          if (newVersion === null) return;
          undoRef.current = {
            ...record,
            phase: isUndo ? 'redo' : 'undo',
            currentVersion: newVersion,
            cancelled: false,
            inFlight: false,
            toastId: toastIdRef.current,
          };
        },
        onRollback: () => {
          if (!isCurrent()) {
            staleRefetch();
            return;
          }
          if (previousRow) setChores((prev) => prev.map((c) => (c.id === id ? previousRow : c)));
        },
        onNotFound: () => removeChoreLocal(id),
        onConflict: () => {
          if (isCurrent()) showToast('error', conflictMessage);
          staleRefetch();
        },
        onNetworkFailure: () => {
          if (!isCurrent()) {
            staleRefetch();
            return;
          }
          if (previousRow) setChores((prev) => prev.map((c) => (c.id === id ? previousRow : c)));
          showToast('error', failedMessage);
        },
        isToastAllowed: isCurrent,
        successTone: 'neutral',
        successMessage: doneMessage,
        successAction: nextAction,
        notFoundMessage: NOT_FOUND_MESSAGE,
        errorMessage: failedMessage,
      }),
    );
  }

  // Marks the record in flight (single-flight) and returns the identity guard plus the shared completion
  // plumbing: markShown from onToastShown, settle on the mutate promise (a success whose toast was
  // suppressed must not leave the record behind).
  function beginUndoStep(record: UndoRecord) {
    const toastId = record.toastId;
    undoRef.current = { ...record, inFlight: true };
    setUndoInFlight(true);
    let shown = false;
    return {
      isCurrent: () => undoRef.current?.toastId === toastId,
      markShown: () => {
        shown = true;
      },
      settle: (done: Promise<unknown>) =>
        void done.then(() => {
          if (!shown) clearUndoIfCurrent(toastId);
        }),
    };
  }

  // Online Undo of a delete: restore the soft-deleted chore (same id), then swap the placeholder row.
  function undoDelete(record: UndoRecord) {
    const id = record.choreId;
    const { isCurrent, markShown, settle } = beginUndoStep(record);
    const dropOptimisticRow = () => setChores((prev) => prev.filter((c) => c.id !== id));

    settle(
      mutate<ChoreWire>({
        optimisticApply: () =>
          setChores((prev) =>
            prev.some((c) => c.id === id)
              ? prev
              : [...prev, deletedRow(id, record.beforePayload, versionBeforeDelete(id))],
          ),
        request: () => apiFetch(`/api/chores/${id}/restore`, { method: 'PATCH' }),
        onSuccess: (data) => {
          const server = wireToChore(data);
          // A stale completion (the user acted again meanwhile) may only replace a row that is still there.
          setChores((prev) =>
            prev.some((c) => c.id === id)
              ? prev.map((c) => (c.id === id ? server : c))
              : isCurrent()
                ? [...prev, server]
                : prev,
          );
        },
        onToastShown: () => {
          markShown();
          // Redo of a delete is a version-less DELETE, so no version is stored.
          undoRef.current = {
            ...record,
            phase: 'redo',
            currentVersion: null,
            cancelled: false,
            inFlight: false,
            toastId: toastIdRef.current,
          };
        },
        onRollback: dropOptimisticRow,
        onNotFound: () => removeChoreLocal(id),
        onNetworkFailure: () => {
          dropOptimisticRow();
          if (isCurrent()) showToast('error', UNDO_FAILED_MESSAGE);
        },
        isToastAllowed: isCurrent,
        successTone: 'neutral',
        successMessage: UNDONE_MESSAGE,
        successAction: redoAction,
        notFoundMessage: RESTORE_NOT_FOUND_MESSAGE,
        errorMessage: UNDO_FAILED_MESSAGE,
      }),
    );
  }

  // Online Redo of a delete: DELETE again (version-less). A 404 means it is already gone: success, no Undo.
  function redoDelete(record: UndoRecord) {
    const id = record.choreId;
    const toastId = record.toastId;
    const { isCurrent, markShown, settle } = beginUndoStep(record);
    const previousRow = chores.find((c) => c.id === id);

    settle(
      mutate<null>({
        optimisticApply: () => setChores((prev) => prev.filter((c) => c.id !== id)),
        request: () => apiFetch(`/api/chores/${id}`, { method: 'DELETE' }),
        onSuccess: () => {},
        onToastShown: () => {
          markShown();
          undoRef.current = {
            ...record,
            phase: 'undo',
            currentVersion: null,
            cancelled: false,
            inFlight: false,
            toastId: toastIdRef.current,
          };
        },
        // A stale failure (the user acted again meanwhile) must not resurrect an old row: refetch instead.
        onRollback: () => {
          if (!isCurrent()) {
            void refetchChores(toastId);
            return;
          }
          if (previousRow)
            setChores((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, previousRow]));
        },
        onNetworkFailure: () => {
          if (!isCurrent()) {
            void refetchChores(toastId);
            return;
          }
          if (previousRow)
            setChores((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, previousRow]));
          showToast('error', REDO_FAILED_MESSAGE);
        },
        notFoundAsSuccess: true,
        isToastAllowed: isCurrent,
        successTone: 'neutral',
        successMessage: REDONE_MESSAGE,
        successAction: undoAction,
        errorMessage: REDO_FAILED_MESSAGE,
      }),
    );
  }

  function handleComplete(id: number, date: Date) {
    // Read in the turn the request starts: a later switch must not change which household a queued change joins.
    const householdId = getCurrentHouseholdId();
    const payload = { dateLastCompleted: date.toISOString() };
    const originalRow = chores.find((c) => c.id === id);
    const original = originalRow?.dateLastCompleted;
    // Never offer Undo for an unsaved (temp-id) chore.
    const beforePayload = originalRow && id > 0 ? toEditablePayload(originalRow) : null;
    let serverRow: ChoreWithVersion | null = null;
    clearUndo();
    mutate<ChoreWire>({
      optimisticApply: () =>
        setChores((prev) => prev.map((c) => (c.id === id ? { ...c, dateLastCompleted: date } : c))),
      request: () =>
        apiFetch(`/api/chores/${id}/complete`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      onSuccess: (data) => {
        serverRow = wireToChore(data);
        setChores((prev) => prev.map((c) => (c.id === id ? wireToChore(data) : c)));
      },
      // Redo re-applies what the server stored: /complete is forward-only and may keep a later date.
      successAction: beforePayload ? undoAction : undefined,
      onToastShown: () => {
        if (!beforePayload || !serverRow) return;
        armUndo({
          kind: 'complete',
          choreId: id,
          beforePayload,
          afterPayload: toEditablePayload(serverRow),
          currentVersion: serverRow.version,
          outboxEntryId: null,
        });
      },
      onRollback: () => {
        if (original === undefined) return;
        setChores((prev) =>
          prev.map((c) =>
            c.id === id && sameValue(c.dateLastCompleted, date) ? { ...c, dateLastCompleted: original } : c,
          ),
        );
      },
      onNotFound: id > 0 ? () => removeChoreLocal(id) : undefined,
      onNetworkFailure: () => {
        const entry = append({ type: 'complete', choreId: id, payload, householdId });
        const shown = showToast('neutral', OFFLINE_MESSAGE, beforePayload ? undoAction : undefined);
        if (shown && beforePayload && originalRow) {
          armUndo({
            kind: 'complete',
            choreId: id,
            beforePayload,
            afterPayload: toEditablePayload({ ...originalRow, dateLastCompleted: date }),
            currentVersion: null,
            outboxEntryId: entry.id,
          });
        }
      },
      successMessage: 'Chore completed',
      errorMessage: "Couldn't mark the chore complete. Please try again.",
    });
  }

  function handleDelete(id: number) {
    locallyDeletedRef.current.add(id);
    const householdId = getCurrentHouseholdId();
    const removed = chores.find((c) => c.id === id);
    // Never offer Undo for an unsaved (temp-id) chore.
    const beforePayload = removed && id > 0 ? toEditablePayload(removed) : null;
    if (removed && beforePayload) deletedVersionsRef.current.set(id, removed.version);
    clearUndo();
    mutate<null>({
      optimisticApply: () => setChores((prev) => prev.filter((c) => c.id !== id)),
      request: () => apiFetch(`/api/chores/${id}`, { method: 'DELETE' }),
      onSuccess: () => {},
      successAction: beforePayload ? undoAction : undefined,
      onToastShown: () => {
        if (!beforePayload) return;
        armUndo({
          kind: 'delete',
          choreId: id,
          beforePayload,
          afterPayload: beforePayload,
          currentVersion: null,
          outboxEntryId: null,
        });
      },
      onRollback: () => {
        locallyDeletedRef.current.delete(id);
        if (!removed) return;
        setChores((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, removed]));
      },
      notFoundAsSuccess: id > 0,
      onNetworkFailure: () => {
        const entry = append({ type: 'delete', choreId: id, householdId });
        const shown = showToast('neutral', OFFLINE_MESSAGE, beforePayload ? undoAction : undefined);
        if (shown && beforePayload) {
          armUndo({
            kind: 'delete',
            choreId: id,
            beforePayload,
            afterPayload: beforePayload,
            currentVersion: null,
            outboxEntryId: entry.id,
          });
        }
      },
      successMessage: 'Chore deleted',
      errorMessage: "Couldn't delete the chore. Please try again.",
    });
  }

  function handleAddSubmit(input: Omit<Chore, 'id'>) {
    const householdId = getCurrentHouseholdId();
    const tempId = -Date.now();
    const payload = toChorePayload(input);
    clearUndo();
    setIsAddOpen(false);
    setQuery('');
    setStatus(null);
    mutate<ChoreWire>({
      optimisticApply: () => setChores((prev) => [...prev, { ...input, id: tempId, version: 0 }]),
      request: () =>
        apiFetch('/api/chores', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      onSuccess: (data) =>
        setChores((prev) => {
          const server = wireToChore(data);
          if (prev.some((c) => c.id === tempId)) return prev.map((c) => (c.id === tempId ? server : c));
          if (prev.some((c) => c.id === server.id)) return prev;
          return [...prev, server];
        }),
      onRollback: () => removeChoreLocal(tempId),
      onNetworkFailure: () => {
        append({ type: 'create', tempId, payload, householdId });
        showToast('neutral', OFFLINE_MESSAGE);
      },
      successMessage: 'Chore added',
      errorMessage: "Couldn't add the chore. Please try again.",
    });
  }

  function handleEditSubmit(input: Omit<Chore, 'id'>) {
    const id = editingId;
    if (id == null) return;
    applyEdit(id, input);
  }

  // The edit itself, independent of the modal: also used by Redo after an offline cancel (no editingId).
  function applyEdit(id: number, input: Omit<Chore, 'id'>) {
    const householdId = getCurrentHouseholdId();
    clearUndo();
    const existing = chores.find((c) => c.id === id);
    const beforePayload = existing && id > 0 ? toEditablePayload(existing) : null;
    let newVersion: number | null = null;
    const baseVersion = existing?.version ?? 1;
    const payload = toChorePayload(input);
    // Fields this edit actually changes, with their pre-edit values.
    const changed: [keyof typeof input, unknown][] = [];
    if (existing) {
      for (const key of Object.keys(input) as (keyof typeof input)[]) {
        const before = existing[key];
        const after = input[key];
        if (!sameValue(before, after)) changed.push([key, before]);
      }
    }
    setEditingId(null);
    mutate<ChoreWire>({
      optimisticApply: () => setChores((prev) => prev.map((c) => (c.id === id ? { ...c, ...input } : c))),
      request: () =>
        apiFetch(`/api/chores/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, version: baseVersion }),
        }),
      onSuccess: (data) => {
        newVersion = data.version;
        setChores((prev) => prev.map((c) => (c.id === id ? wireToChore(data) : c)));
      },
      successAction: beforePayload ? undoAction : undefined,
      onToastShown: () => {
        if (!beforePayload || newVersion === null) return;
        armUndo({
          kind: 'edit',
          choreId: id,
          beforePayload,
          afterPayload: payload,
          currentVersion: newVersion,
          outboxEntryId: null,
        });
      },
      onRollback: () =>
        setChores((prev) =>
          prev.map((c) => {
            if (c.id !== id) return c;
            const revert: Partial<Omit<Chore, 'id'>> = {};
            for (const [key, before] of changed) {
              if (sameValue(c[key], input[key])) Object.assign(revert, { [key]: before });
            }
            return { ...c, ...revert };
          }),
        ),
      onNotFound: id > 0 ? () => removeChoreLocal(id) : undefined,
      onConflict: () => setConflictChoreId(id),
      onNetworkFailure: () => {
        const entry = append({ type: 'edit', choreId: id, baseVersion, payload, householdId });
        const shown = showToast('neutral', OFFLINE_MESSAGE, beforePayload ? undoAction : undefined);
        if (shown && beforePayload) {
          armUndo({
            kind: 'edit',
            choreId: id,
            beforePayload,
            afterPayload: payload,
            currentVersion: null,
            outboxEntryId: entry.id,
          });
        }
      },
      successMessage: 'Changes saved',
      errorMessage: "Couldn't save your changes. Please try again.",
    });
  }

  async function handleDiscardConflict() {
    setConflictChoreId(null);
    await refetchChores();
  }

  function handleKeepEditing() {
    setEditingId(conflictChoreId);
    setConflictChoreId(null);
  }

  // A real top-level navigation to the Access-gated origin re-triggers the SSO
  // redirect that repopulates the session cookie. But `/` is NOT in the SW's
  // navigateFallbackDenylist, so while the service worker is active (the normal
  // returning-user case this fix targets) Workbox would answer the navigation
  // with the stale precached shell and never hit the network — Access would
  // never re-authenticate. So first tear the SW + caches down, THEN navigate:
  // with the SW gone the navigation reaches the network → Access re-auth, and
  // the SW simply re-installs after re-login (offline capability returns next
  // load). NOT react-router (client-only, never reaches Access) and NOT
  // location.reload() (the SW may still serve the cached shell).
  async function handleRetry() {
    // The teardown must NEVER block the recovery navigation: in the Safari/ITP/
    // private-browsing environment this targets, a storage/SW API call can
    // throw (or a registration/cache delete can reject). Swallow any such
    // failure via allSettled + try/finally so `window.location.assign('/')`
    // always runs — a Retry that silently does nothing is worse than the bug.
    try {
      const teardown: Promise<unknown>[] = [];
      if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        teardown.push(...registrations.map((registration) => registration.unregister()));
      }
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys();
        teardown.push(...keys.map((key) => caches.delete(key)));
      }
      await Promise.allSettled(teardown);
    } finally {
      const pending = pendingLinkStore.get().link;
      window.location.assign(pending ? linkUrl(pending) : '/');
    }
  }

  const editingChore = chores.find((c) => c.id === editingId);

  const visibleChores = useRoomFilter(chores, selectedRoom);
  const searchedChores = useChoreSearch(visibleChores, query);
  const shownChores = useStatusFilter(searchedChores, status, today, householdTimezone);
  const statusCounts = choreStatusCounts(searchedChores, today, householdTimezone);
  const showStrip = hasLoaded && !(isStale && chores.length === 0);
  const trimmedQuery = query.trim();
  const searchDisabled = isStale && chores.length === 0;
  // A disabled focused input does not reliably fire blur, so drop the stale focus flag when it disables.
  // Derive-during-render reset (React-supported) rather than an effect.
  if (searchDisabled && isSearchFocused) setIsSearchFocused(false);
  // Only a touch soft keyboard rides over the results, so only touch devices hide the deck.
  const deckHidden = isTouch && isSearchFocused && !searchDisabled;
  const isFiltering = trimmedQuery !== '' || status !== null;
  const noun = status ? STATUS_NOUN[status] : 'chores';
  const roomSuffix = selectedRoom !== 'all' ? ' in this room' : '';
  const noMatchMessage =
    trimmedQuery !== '' ? `No ${noun} match “${trimmedQuery}”${roomSuffix}.` : `No ${noun}${roomSuffix}.`;
  let searchStatus = '';
  if (isFiltering && chores.length > 0) {
    searchStatus =
      shownChores.length > 0
        ? `${shownChores.length} of ${visibleChores.length} chores${status ? ` · ${STATUS_SHORT[status]}` : ''}`
        : noMatchMessage;
  }

  const focusSentinel = useCallback(() => focusTargetRef.current?.focus({ preventScroll: true }), []);

  // ---- Chore link: find, ring, scroll to and focus the linked chore (Layout has cleared the filters) ----
  const orderedShownIds = applyOrder(shownChores, orderSnapshot?.ids ?? []).map((c) => c.id);
  const orderSignature = orderedShownIds.join(',');

  function finishLink() {
    pendingLinkStore.clear();
    if (onLinkFinished) onLinkFinished();
    else stripLinkParams();
  }

  // Asks for one fresh list per link (and again after reconnecting); offline, says so instead.
  function needFreshList(linkId: number, shown: boolean) {
    if (!navigator.onLine) {
      // A ringed chore shows no connection line: it is only waiting for a fresh list.
      if (!shown && !pendingLinkStore.get().listNeedsConnection) {
        pendingLinkStore.set({ listNeedsConnection: true });
      }
      return;
    }
    if (linkRequestedRef.current !== linkId) {
      linkRequestedRef.current = linkId;
      requestLink();
    }
  }

  // Says the chore is gone (once an Undo or Redo toast is not armed), then finishes the link.
  function reportLinkedChoreGone() {
    if (toastRef.current?.action) return;
    if (!showToast('error', NOT_FOUND_MESSAGE)) return;
    pendingLinkStore.set({ notice: null });
    // Only a row still ringed for this link can hold the focus to hand off.
    if (linkFocusedRef.current && linkRow !== null) focusSentinel();
    linkFocusedRef.current = false;
    setLinkRow(null);
    finishLink();
  }

  useEffect(() => {
    const { link, phase, waitingFor, linkId, layoutDone, shown } = linkState;
    const eligible =
      link !== null &&
      link.choreId !== null &&
      phase === 'open' &&
      waitingFor === null &&
      layoutDone === linkId &&
      link.householdId === getCurrentHouseholdId();
    if (!eligible) {
      // A wait or a household change ends the arming: the link is judged only by loads started later.
      linkArmRef.current = null;
      return;
    }
    if (linkArmRef.current?.linkId !== linkId) {
      linkArmRef.current = { linkId, counter: loadCounterRef.current };
      linkRequestedRef.current = null;
      linkDrainRef.current = null;
    }
    // Wait for a list: the mount load is already in flight.
    if (!hasLoaded) return;
    const choreId = link.choreId as number;
    const found = chores.some((c) => c.id > 0 && c.id === choreId);

    if (shown) {
      if (found) {
        if (!isStale) finishLink();
        else needFreshList(linkId, shown);
        return;
      }
      if (locallyDeletedRef.current.has(choreId)) {
        setLinkRow(null);
        finishLink();
        return;
      }
      // The link is an external store; applying its decision to this view's state is the sync.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (!isStale) reportLinkedChoreGone();
      return;
    }

    // After a switch the shared cache may hold the previous household: a cached hit does not count.
    if (found && !(link.switched && isStale)) {
      setLinkRow({ id: choreId, ring: true, key: linkId });
      linkFocusedRef.current = false;
      pendingLinkStore.set({ shown: true, listNeedsConnection: false });
      if (!isStale) finishLink();
      return;
    }

    const arm = linkArmRef.current;
    if (lastFresh !== null && arm !== null && lastFresh.counter > arm.counter) {
      if (lastFresh.ids.has(choreId)) {
        // A chore the person deleted here finishes silently. Otherwise it is in the answer but not on
        // screen (queued changes): once the queue has drained, ask for one list that is applied.
        if (locallyDeletedRef.current.has(choreId)) {
          finishLink();
        } else if (activeOutbox.getEntries().length === 0 && linkDrainRef.current !== linkId) {
          linkDrainRef.current = linkId;
          requestLink();
        }
        return;
      }
      reportLinkedChoreGone();
      return;
    }
    needFreshList(linkId, shown);
    // finishLink and the helpers are recreated every render; the link, the list and the load state are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkState, chores, hasLoaded, isStale, lastFresh, online, toast]);

  // Scroll to and focus the row once it is committed; after a re-sort scroll again while the ring is on.
  const linkRowId = linkRow?.id ?? null;
  const linkRowKey = linkRow?.key ?? null;
  const linkRowRing = linkRow?.ring ?? false;
  useEffect(() => {
    if (linkRowId === null || linkRowKey === null) {
      linkScrolledRef.current = null;
      return;
    }
    const el = document.querySelector<HTMLElement>(`[data-chore-id="${linkRowId}"]`);
    if (!el) return;
    const index = orderedShownIds.indexOf(linkRowId);
    const scrolled = linkScrolledRef.current;
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    if (scrolled === null || scrolled.key !== linkRowKey) {
      linkScrolledRef.current = { key: linkRowKey, index };
      el.scrollIntoView({ block: 'center', behavior });
      el.focus({ preventScroll: true });
      linkFocusedRef.current = true;
    } else if (linkRowRing && scrolled.index !== index) {
      scrolled.index = index;
      el.scrollIntoView({ block: 'center', behavior });
    }
    // orderedShownIds is derived from orderSignature; the row and the order are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkRowId, linkRowKey, linkRowRing, orderSignature]);

  // The first tap or key after the link removes only the ring; the focus target stays until focus leaves.
  useEffect(() => {
    if (!linkRowRing) return;
    function removeRing() {
      setLinkRow((cur) => (cur ? { ...cur, ring: false } : cur));
    }
    document.addEventListener('pointerdown', removeRing, true);
    document.addEventListener('keydown', removeRing, true);
    return () => {
      document.removeEventListener('pointerdown', removeRing, true);
      document.removeEventListener('keydown', removeRing, true);
    };
  }, [linkRowRing]);

  function handleLinkRowBlur() {
    linkFocusedRef.current = false;
    setLinkRow(null);
  }
  const handleScrollToTop = () => {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    focusSentinel();
  };

  function handleStatusSelect(bucket: StatusBucket) {
    if (status === bucket) {
      // A zero-count segment renders only while active, so clearing it unmounts the focused button.
      if (statusCounts[bucket] === 0) focusSentinel();
      setStatus(null);
    } else {
      setStatus(bucket);
    }
  }

  return (
    <div ref={rootRef} className="flex-1 flex flex-col">
      <div
        ref={focusTargetRef}
        data-testid="focus-target"
        tabIndex={-1}
        className="h-0 w-0 overflow-hidden outline-none"
      />
      {showStrip && <StatusCountStrip counts={statusCounts} active={status} onSelect={handleStatusSelect} />}
      <LinkAppLine belowStrip={showStrip} />
      {isStale &&
        (online ? (
          <StatusBanner
            tone="stale"
            message="Showing cached data. Your session may have expired — tap Retry to sign in."
            action={{ label: 'Retry', onClick: handleRetry }}
          />
        ) : (
          <StatusBanner
            tone="offline"
            message="You're offline — showing cached data. We'll reconnect automatically."
          />
        ))}
      <div className="p-4">
        {timezoneMismatch && (
          <span data-testid="timezone-mismatch-notice" className="block text-amber-400 text-xs mb-3">
            Your device is set to {cityLabel(deviceTimezone)} ({utcOffsetLabel(deviceTimezone)}), but this
            household runs on {cityLabel(householdTimezone)} ({utcOffsetLabel(householdTimezone)}) — due dates
            use the household's clock.
          </span>
        )}
        <div className="flex items-center gap-2 mb-3">
          <ChoreSearchInput
            ref={searchInputRef}
            value={query}
            onChange={setQuery}
            disabled={searchDisabled}
            onFocus={() => setIsSearchFocused(true)}
            onBlur={() => setIsSearchFocused(false)}
            onClearWhileDisabled={focusSentinel}
          />
          <button
            type="button"
            onClick={() => setIsSettingsOpen(true)}
            aria-label="Settings"
            title="Settings"
            className="h-11 w-11 flex-none flex items-center justify-center rounded-lg bg-gray-700 hover:bg-gray-600 text-white"
          >
            <Settings size={18} />
          </button>
        </div>
      </div>
      {/* Search result announcer: always mounted, a sibling of (not inside) the list's
          aria-live container below so list re-renders never double-announce. */}
      <div role="status" aria-live="polite" data-testid="search-announcer" className="sr-only">
        {searchStatus}
      </div>
      {/* Stable aria-live region (DD5): the container stays mounted at all times
          and only its children swap, so a transition between the can't-load
          block / benign-empty-room state / populated list is announced to
          screen readers independently of the StatusBanner's own role="status". */}
      {/* pb-4 only: the in-flow sticky Add Chore deck below keeps the last bar above it. */}
      <div aria-live="polite" className="flex-1 pb-4">
        {isStale && chores.length === 0 ? (
          <div data-testid="chores-unavailable" className="text-center py-8">
            <h3 className="text-amber-300 text-base font-semibold mb-2">Can't load your chores right now.</h3>
            <p className="text-gray-400 text-sm max-w-sm mx-auto">
              {online
                ? "We couldn't reach the server and there's no saved copy on this device. Check your connection, or tap Retry above to sign in again."
                : "We couldn't reach the server and there's no saved copy on this device. Check your connection — we'll reconnect automatically once you're back online."}
            </p>
          </div>
        ) : isFiltering && chores.length > 0 && shownChores.length === 0 ? (
          <div data-testid="chores-no-match" className="text-center">
            <p className="text-gray-400 text-center py-8 break-words">{noMatchMessage}</p>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const hadQuery = trimmedQuery !== '';
                setQuery('');
                setStatus(null);
                if (hadQuery) searchInputRef.current?.focus();
                else focusSentinel();
              }}
              className="min-h-[44px] px-4 rounded-lg bg-gray-700 hover:bg-gray-600 text-white text-sm"
            >
              Show all chores
            </button>
          </div>
        ) : chores.length > 0 && visibleChores.length === 0 ? (
          <p data-testid="chores-empty-room" className="text-gray-400 text-center py-8">
            No chores in this room.
          </p>
        ) : (
          <ChoreList
            chores={applyOrder(shownChores, orderSnapshot?.ids ?? [])}
            day={today}
            householdTimezone={householdTimezone}
            isSimulating={false}
            swipeStyle={swipeStyle}
            onComplete={handleComplete}
            onDelete={handleDelete}
            onEdit={setEditingId}
            onDialogOpenChange={handleRowDialogOpenChange}
            highlight={linkRow}
            linkNonce={linkState.linkId}
            onHighlightBlur={handleLinkRowBlur}
          />
        )}
      </div>
      {/* Sticky bottom deck: always mounted (addChoreRef must stay valid). On touch devices it is
          invisible (not hidden) while the search box is focused so it stays in flow and nothing shifts. */}
      <div
        data-testid="add-chore-deck"
        className={`sticky bottom-0 z-20 pointer-events-none -mx-4 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6${deckHidden ? ' invisible' : ''}`}
      >
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none backdrop-blur-md bg-gradient-to-t from-gray-900/90 via-gray-900/70 to-transparent deck-fade"
        />
        <div className="relative pointer-events-auto flex justify-center">
          <button
            ref={addChoreRef}
            type="button"
            onClick={() => setIsAddOpen(true)}
            className="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg min-h-[44px] w-full max-w-sm focus-visible:outline-2 focus-visible:outline-indigo-400"
          >
            + Add Chore
          </button>
        </div>
      </div>
      <ScrollToTopButton
        visible={pastThreshold && !deckHidden}
        onActivate={handleScrollToTop}
        onRelinquishFocus={focusSentinel}
      />
      {isSettingsOpen && (
        <SettingsModal
          swipeStyle={swipeStyle}
          onSwipeStyleChange={onSwipeStyleChange}
          onCancel={() => setIsSettingsOpen(false)}
        />
      )}
      {isAddOpen && (
        <ChoreFormModal
          mode="add"
          defaultRoomId={selectedRoom}
          rooms={rooms}
          householdTimezone={householdTimezone}
          onSubmit={handleAddSubmit}
          onCancel={() => setIsAddOpen(false)}
        />
      )}
      {editingChore && (
        <ChoreFormModal
          mode="edit"
          rooms={rooms}
          initialChore={editingChore}
          householdTimezone={householdTimezone}
          onSubmit={handleEditSubmit}
          onCancel={() => setEditingId(null)}
        />
      )}
      {conflictChoreId != null && (
        <ConfirmDialog
          message="This chore was changed elsewhere."
          confirmLabel="Discard my changes"
          cancelLabel="Keep editing"
          onConfirm={handleDiscardConflict}
          onCancel={handleKeepEditing}
        />
      )}
      <Toast toast={toast} onDismiss={dismissToast} paused={modalOpen} holding={undoInFlight} />
    </div>
  );
}
