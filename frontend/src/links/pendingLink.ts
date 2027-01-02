// Chore links: `/?household=<id>&chore=<id>` (or household only). See ARCHITECTURE.md "Links".
// The pending link lives in a module-level store (above App's `loading` gate, so a household
// switch cannot lose it) and is mirrored to sessionStorage (so a reload or Retry keeps it).

import { useSyncExternalStore } from 'react';
import { isModalDialogOpen } from '../utils/openDialog';

export interface ChoreLinkTarget {
  householdId: number;
  choreId: number | null;
}

export interface PendingLink extends ChoreLinkTarget {
  /** True once the link has switched household. */
  switched: boolean;
}

export type WaitReason = { kind: 'dialog' } | { kind: 'admin'; label: string } | { kind: 'save' };

/**
 * What a component tells the store it is holding a link for. `save`: a write the app started is
 * unsettled; `admin`: unsaved admin text (`label` is the action phrase, verb included); `undo`: an
 * Undo or Redo toast is armed (holds household switches only, so it never becomes `waitingFor`).
 */
export type LinkBlock = { kind: 'save' } | { kind: 'admin'; label: string } | { kind: 'undo' };

/** How a save ended: `failed` means the write ended with an error on screen. */
export type BlockOutcome = 'ok' | 'failed';

export type LinkPhase = 'resolve' | 'needs-connection' | 'fallback' | 'open';

export interface PendingLinkState {
  link: PendingLink | null;
  /** New on every capture. */
  linkId: number;
  phase: LinkPhase;
  parked: boolean;
  waitingFor: WaitReason | null;
  layoutDone: number | null;
  listNeedsConnection: boolean;
  shown: boolean;
  /** Household name still to be announced; outlives clear(). */
  notice: string | null;
}

export const LINK_MIRROR_KEY = 'pending-chore-link-v1';
export const HOUSEHOLD_PARAM = 'household';
export const CHORE_PARAM = 'chore';
export const OPEN_CHORE_LINK_MESSAGE = 'open-chore-link';

const ID_PATTERN = /^[1-9]\d{0,15}$/;

function parseId(value: string): number | null {
  if (!ID_PATTERN.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Parses a query string into a link target, or null when it is not a valid link. */
export function parseChoreLink(search: string): ChoreLinkTarget | null {
  const params = new URLSearchParams(search);
  const rawHousehold = params.get(HOUSEHOLD_PARAM);
  if (rawHousehold === null) return null;
  const householdId = parseId(rawHousehold);
  if (householdId === null) return null;
  const rawChore = params.get(CHORE_PARAM);
  if (rawChore === null) return { householdId, choreId: null };
  const choreId = parseId(rawChore);
  if (choreId === null) return null;
  return { householdId, choreId };
}

/** Builds `/?household=<id>[&chore=<id>]`. */
export function linkUrl(link: ChoreLinkTarget): string {
  const base = `/?${HOUSEHOLD_PARAM}=${link.householdId}`;
  return link.choreId === null ? base : `${base}&${CHORE_PARAM}=${link.choreId}`;
}

function hasLinkParams(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.has(HOUSEHOLD_PARAM) || params.has(CHORE_PARAM);
}

function emptyState(linkId: number, notice: string | null): PendingLinkState {
  return {
    link: null,
    linkId,
    phase: 'resolve',
    parked: false,
    waitingFor: null,
    layoutDone: null,
    listNeedsConnection: false,
    shown: false,
    notice,
  };
}

function readMirror(): PendingLink | null {
  try {
    const raw = sessionStorage.getItem(LINK_MIRROR_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const { householdId, choreId, switched } = parsed as Record<string, unknown>;
      if (
        typeof householdId === 'number' &&
        Number.isSafeInteger(householdId) &&
        householdId > 0 &&
        (choreId === null || (typeof choreId === 'number' && Number.isSafeInteger(choreId) && choreId > 0)) &&
        typeof switched === 'boolean'
      ) {
        return { householdId, choreId, switched };
      }
    }
  } catch {
    // fall through: malformed or unreadable mirror
  }
  removeMirror();
  return null;
}

function writeMirror(link: PendingLink): void {
  try {
    sessionStorage.setItem(LINK_MIRROR_KEY, JSON.stringify(link));
  } catch {
    // sessionStorage unavailable: the store keeps working in memory
  }
}

function removeMirror(): void {
  try {
    sessionStorage.removeItem(LINK_MIRROR_KEY);
  } catch {
    // sessionStorage unavailable: nothing to remove
  }
}

type Listener = () => void;

// Any event time above this is on the epoch clock (ms since 1970), below it on `performance.now()`.
const EPOCH_CLOCK_FLOOR_MS = 1e12;

function sameWait(a: WaitReason | null, b: WaitReason | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === 'admin' && b.kind === 'admin' ? a.label === b.label : true;
}

class PendingLinkStore {
  private state: PendingLinkState = emptyState(0, null);
  private listeners = new Set<Listener>();
  private blockListeners = new Set<Listener>();
  // What holds a link. `waitingFor` is derived from these (first of dialog, admin, save), so a new
  // link is captured already waiting: no consumer can see it with `waitingFor` unset.
  private dialogHeld = false;
  private blocks = new Map<string, LinkBlock>();
  private failedHoldCount = 0;
  private failedHoldListening = false;
  private failedHoldAddedAt = 0;
  private failedHoldAddedWall = 0;

  get = (): PendingLinkState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Merges a partial state; a changed `link` is mirrored to sessionStorage. */
  set = (patch: Partial<PendingLinkState>): void => {
    const next = { ...this.state, ...patch };
    if ('link' in patch && patch.link !== this.state.link) {
      if (next.link) writeMirror(next.link);
      else removeMirror();
    }
    this.state = next;
    this.notify();
  };

  /** Ends the link and removes its mirror; the notice survives. */
  clear = (): void => {
    removeMirror();
    this.releaseFailedHolds();
    this.state = { ...emptyState(this.state.linkId, this.state.notice), waitingFor: this.deriveWait() };
    this.notify();
  };

  /** Starts a new link in `resolve`. Same ids as the current link or the mirror keep `switched`. */
  capture = (target: ChoreLinkTarget): void => {
    const previous = this.state.link ?? readMirror();
    const sameAsPrevious =
      previous !== null && previous.householdId === target.householdId && previous.choreId === target.choreId;
    const link: PendingLink = { ...target, switched: sameAsPrevious ? previous.switched : false };
    writeMirror(link);
    // A dialog that opened this instant may not have been seen by the observer yet; the observer
    // releases the hold when that dialog closes.
    if (!this.dialogHeld && isModalDialogOpen()) this.dialogHeld = true;
    this.state = {
      ...emptyState(this.state.linkId + 1, this.state.notice),
      link,
      waitingFor: this.deriveWait(),
    };
    this.notify();
  };

  /** Test helper: back to a pristine store, mirror removed. */
  reset = (): void => {
    removeMirror();
    this.dialogHeld = false;
    this.blocks.clear();
    this.releaseFailedHolds();
    this.state = emptyState(0, null);
    this.notify();
    this.notifyBlocks();
  };

  /** Called by `useModalDialogOpen`: whether a modal dialog is open (after its handoff recheck). */
  setDialogHeld = (held: boolean): void => {
    if (this.dialogHeld === held) return;
    this.dialogHeld = held;
    this.refreshWait();
  };

  isDialogHeld = (): boolean => this.dialogHeld;

  /**
   * Registers (`block`) or releases (`null`) a hold. A save release reports how the write ended; a
   * `failed` one keeps holding a waiting link until the next tap or key, released after that input's
   * own action has run (`click` or `keyup`, never `pointerdown`).
   */
  setBlock = (id: string, block: LinkBlock | null, outcome: BlockOutcome = 'ok'): void => {
    if (block) {
      this.blocks.set(id, block);
    } else {
      const previous = this.blocks.get(id);
      this.blocks.delete(id);
      if (previous?.kind === 'save' && outcome === 'failed' && this.state.link !== null) this.addFailedHold();
    }
    this.refreshWait();
    this.notifyBlocks();
  };

  /** True while an Undo or Redo toast is armed (holds household switches only). */
  getUndoHeld = (): boolean => {
    for (const block of this.blocks.values()) if (block.kind === 'undo') return true;
    return false;
  };

  subscribeBlocks = (listener: Listener): (() => void) => {
    this.blockListeners.add(listener);
    return () => {
      this.blockListeners.delete(listener);
    };
  };

  private addFailedHold(): void {
    this.failedHoldCount += 1;
    this.blocks.set(`failed-save:${this.failedHoldCount}`, { kind: 'save' });
    // Input that began before the hold (the press that started the save) must not release it.
    this.failedHoldAddedAt = performance.now();
    this.failedHoldAddedWall = Date.now();
    if (this.failedHoldListening) return;
    this.failedHoldListening = true;
    // Bubble phase on the document: React's own handlers (at the root) have already run.
    document.addEventListener('click', this.onInputAfterFailure);
    document.addEventListener('keyup', this.onInputAfterFailure);
  }

  private onInputAfterFailure = (event: Event): void => {
    // Browsers stamp events on the `performance.now()` clock; jsdom stamps them with the epoch clock.
    const addedAt =
      event.timeStamp > EPOCH_CLOCK_FLOOR_MS ? this.failedHoldAddedWall : this.failedHoldAddedAt;
    if (event.timeStamp < addedAt) return;
    this.releaseFailedHolds();
    this.refreshWait();
    this.notifyBlocks();
  };

  private releaseFailedHolds(): void {
    for (const id of [...this.blocks.keys()]) if (id.startsWith('failed-save:')) this.blocks.delete(id);
    if (!this.failedHoldListening) return;
    this.failedHoldListening = false;
    document.removeEventListener('click', this.onInputAfterFailure);
    document.removeEventListener('keyup', this.onInputAfterFailure);
  }

  private deriveWait(): WaitReason | null {
    if (this.dialogHeld) return { kind: 'dialog' };
    let save = false;
    for (const block of this.blocks.values()) {
      if (block.kind === 'admin') return { kind: 'admin', label: block.label };
      if (block.kind === 'save') save = true;
    }
    return save ? { kind: 'save' } : null;
  }

  private refreshWait(): void {
    const next = this.deriveWait();
    if (sameWait(next, this.state.waitingFor)) return;
    this.state = { ...this.state, waitingFor: next };
    this.notify();
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }

  private notifyBlocks(): void {
    this.blockListeners.forEach((listener) => listener());
  }
}

export const pendingLinkStore = new PendingLinkStore();

/** React binding: the current store state, re-rendering on every change. */
export function usePendingLink(): PendingLinkState {
  return useSyncExternalStore(pendingLinkStore.subscribe, pendingLinkStore.get);
}

/** Ends the link the way a manual household switch does: link, mirror, notice and address parameters. */
export function dropPendingLink(): void {
  pendingLinkStore.clear();
  pendingLinkStore.set({ notice: null });
  stripLinkParams();
}

export function stripLinkParams(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete(HOUSEHOLD_PARAM);
  url.searchParams.delete(CHORE_PARAM);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}

/**
 * Reads the link from the address. A valid link is captured (its parameters stay until it
 * finishes); an invalid one has both parameters removed; with no link parameters at all, a
 * mirrored link (a reload that lost the query) is restored when `restoreMirror` is set.
 */
export function captureLinkFromLocation(restoreMirror = true): void {
  const search = window.location.search;
  if (hasLinkParams(search)) {
    const target = parseChoreLink(search);
    if (target) pendingLinkStore.capture(target);
    else stripLinkParams();
    return;
  }
  if (!restoreMirror) return;
  const mirrored = readMirror();
  if (mirrored) pendingLinkStore.capture(mirrored);
}

/** Pushes a same-origin link URL and captures it, without dispatching `popstate`. */
export function openChoreLink(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.origin);
  } catch {
    return;
  }
  if (parsed.origin !== window.location.origin) return;
  const target = parseChoreLink(parsed.search);
  if (!target) return;
  window.history.pushState(null, '', parsed.pathname + parsed.search + parsed.hash);
  pendingLinkStore.capture(target);
}

function onServiceWorkerMessage(event: MessageEvent): void {
  const data: unknown = event.data;
  if (typeof data !== 'object' || data === null) return;
  const { type, url } = data as Record<string, unknown>;
  if (type !== OPEN_CHORE_LINK_MESSAGE || typeof url !== 'string') return;
  openChoreLink(url);
}

function onPopState(): void {
  captureLinkFromLocation(false);
}

let listenersInstalled = false;

/** Installs the `popstate` and service-worker `message` listeners once. */
export function installLinkListeners(): void {
  if (listenersInstalled || typeof window === 'undefined') return;
  listenersInstalled = true;
  window.addEventListener('popstate', onPopState);
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', onServiceWorkerMessage);
  }
}

/** Exposed for tests that stub `navigator.serviceWorker` after import. */
export function uninstallLinkListeners(): void {
  if (!listenersInstalled) return;
  listenersInstalled = false;
  window.removeEventListener('popstate', onPopState);
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.removeEventListener('message', onServiceWorkerMessage);
  }
}

if (typeof window !== 'undefined') {
  captureLinkFromLocation();
  installLinkListeners();
}
