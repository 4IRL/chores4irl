import type { PendingLinkState } from './pendingLink';

export const CONNECTION_COPY = "This link needs a connection. It opens when you're back online.";

/**
 * The waiting line inside a dialog, or '' when it must stay empty: only while a dialog holds a link
 * that is not yet shown, not parked by a sign-in or failed refresh and not ending. A link that needs
 * a connection says that instead.
 */
export function dialogLineText(state: PendingLinkState): string {
  const { link } = state;
  if (!link || state.shown || state.parked || state.phase === 'fallback') return '';
  if (state.waitingFor?.kind !== 'dialog') return '';
  if (state.phase === 'needs-connection' || state.listNeedsConnection) return CONNECTION_COPY;
  return `The linked ${link.choreId === null ? 'household' : 'chore'} opens when you close this.`;
}

/**
 * The admin page's waiting line, or '' when it must stay empty: only while unsaved admin text holds a
 * link that is not yet shown, not parked by a sign-in or failed refresh and not ending. A link that
 * needs a connection says that instead.
 */
export function adminLineText(state: PendingLinkState): string {
  const { link, waitingFor } = state;
  if (!link || state.shown || state.parked || state.phase === 'fallback') return '';
  if (waitingFor?.kind !== 'admin') return '';
  if (state.phase === 'needs-connection' || state.listNeedsConnection) return CONNECTION_COPY;
  return `The linked ${link.choreId === null ? 'household' : 'chore'} opens when you ${waitingFor.label}.`;
}

/** The app line's copy for the current state, or '' when it must stay empty. */
export function appLineText(state: PendingLinkState, switchHold: boolean): string {
  const { link } = state;
  if (!link) return '';
  // A dialog or admin line speaks alone, so nothing is announced twice.
  if (state.waitingFor?.kind === 'dialog' || state.waitingFor?.kind === 'admin') return '';
  const needsConnection = (state.phase === 'needs-connection' || state.listNeedsConnection) && !state.shown;
  if (needsConnection) return CONNECTION_COPY;
  if (switchHold && state.waitingFor === null && state.phase === 'resolve' && !state.parked) {
    return `The linked ${link.choreId === null ? 'household' : 'chore'} opens when the Undo message closes.`;
  }
  return '';
}
