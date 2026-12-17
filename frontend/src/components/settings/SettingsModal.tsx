import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type {
  ApiResponse,
  EnableNotificationsResult,
  HouseholdNotificationOptIn,
  NewNotificationPassword,
  NotificationStatus,
  SwipeStyle,
} from '@customTypes/SharedTypes';
import { apiFetch } from '../../utils/api';

type SwipeStyleOption = {
  value: SwipeStyle;
  label: string;
  description: string;
};

const SWIPE_STYLE_OPTIONS: SwipeStyleOption[] = [
  {
    value: 'ios',
    label: 'iOS',
    description: 'Swipe left to reveal edit and delete buttons, then tap one to confirm.',
  },
  {
    value: 'android',
    label: 'Android',
    description: 'Swipe right to delete, swipe left to edit — no separate tap to confirm.',
  },
];

const DEFAULT_STATUS: NotificationStatus = { provisioned: false, enabled: false };

// Which copyable field a copy button / failure alert belongs to.
type CopyField = 'username' | 'topic' | 'token' | 'password';

const RESET_FALLBACK_ERROR = 'Could not generate a new password. Try again.';

const COPY_BUTTON_CLASS = 'text-indigo-400 text-[13px] underline min-h-[44px] inline-flex items-center';

type TestMessage = { kind: 'ok' | 'err'; text: string };

type SettingsModalProps = {
  swipeStyle: SwipeStyle;
  onSwipeStyleChange: (swipeStyle: SwipeStyle) => void;
  onCancel: () => void;
};

export default function SettingsModal({ swipeStyle, onSwipeStyleChange, onCancel }: SettingsModalProps) {
  const [error, setError] = useState<string | null>(null);

  // Notifications section — self-contained local state (the modal is only mounted
  // while open, so this is isolated from useMe()).
  const [status, setStatus] = useState<NotificationStatus>(DEFAULT_STATUS);
  const [loading, setLoading] = useState(true);
  const [notifError, setNotifError] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<TestMessage | null>(null);
  const [actionPending, setActionPending] = useState(false); // shared Send-test/Disable guard (DD-6)
  const [testPending, setTestPending] = useState(false); // Send-test only: drives the "Sending..." label
  const [enabling, setEnabling] = useState(false); // dedicated enable-in-flight flag (DD-21)
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);
  const [copyErrorField, setCopyErrorField] = useState<CopyField | null>(null);

  // Per-household opt-ins under the master switch: null until the list loads.
  const [households, setHouseholds] = useState<HouseholdNotificationOptIn[] | null>(null);
  const [householdsError, setHouseholdsError] = useState<string | null>(null);
  const [pendingHouseholdId, setPendingHouseholdId] = useState<number | null>(null);

  // One-time password reveal + "generate a new password" flow. The password lives
  // only in this React state (never persisted) and disappears with the modal.
  const [revealedPassword, setRevealedPassword] = useState<string | null>(null);
  const [revealFromReset, setRevealFromReset] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [resetPending, setResetPending] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const toggleRef = useRef<HTMLInputElement>(null);
  const prevEnabled = useRef(status.enabled);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyPasswordRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const generateLinkRef = useRef<HTMLButtonElement>(null);
  const prevConfirmOpen = useRef(false);

  // Mount fetch of the current notification status (DD-8): a thrown/rejected call
  // sets the error and leaves status at its default off state.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/notifications');
        const body = (await res.json()) as ApiResponse<NotificationStatus>;
        if (cancelled) return;
        if (body.success && body.data) {
          setStatus(body.data);
        } else {
          setNotifError(body.error ?? 'Could not load notification settings');
        }
      } catch {
        if (!cancelled) setNotifError('Could not load notification settings');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Mount fetch of the per-household opt-ins: on failure households stays null
  // (no group renders) and the error shows in its place.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/notifications/households');
        const body = (await res.json()) as ApiResponse<HouseholdNotificationOptIn[]>;
        if (cancelled) return;
        if (body.success && body.data) {
          setHouseholds(body.data);
        } else {
          setHouseholdsError(body.error ?? 'Could not load households');
        }
      } catch {
        if (!cancelled) setHouseholdsError('Could not load households');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Return focus to the toggle after the enabled → disabled transition commits
  // (DD-22/DD-A) — an effect, not an inline post-setStatus focus(), so it runs
  // after React has removed the enabled-body panel.
  useEffect(() => {
    if (prevEnabled.current && !status.enabled) {
      toggleRef.current?.focus();
    }
    prevEnabled.current = status.enabled;
  }, [status.enabled]);

  // Clear any pending "Copied!" revert timer on unmount.
  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  // Focus moves to Copy password when the reveal box appears.
  useEffect(() => {
    if (revealedPassword) copyPasswordRef.current?.focus();
  }, [revealedPassword]);

  // Focus moves to Cancel when the confirm opens; when it closes back to the set-up
  // state (Cancel or a failed reset) focus returns to "Generate a new password".
  // After a successful reset or a Disable that link is unmounted, so this is a no-op.
  useEffect(() => {
    if (confirmOpen) {
      cancelRef.current?.focus();
    } else if (prevConfirmOpen.current) {
      generateLinkRef.current?.focus();
    }
    prevConfirmOpen.current = confirmOpen;
  }, [confirmOpen]);

  function handleBackdropClick(event: React.MouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) {
      onCancel();
    }
  }

  async function handleSelect(value: SwipeStyle) {
    if (value === swipeStyle) return;
    setError(null);
    const res = await apiFetch('/api/me/swipe-style', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ swipeStyle: value }),
    });
    const body = (await res.json()) as ApiResponse<{ swipeStyle: SwipeStyle }>;
    if (body.success && body.data) {
      onSwipeStyleChange(body.data.swipeStyle);
    } else {
      setError(body.error ?? 'Could not update swipe style');
    }
  }

  // The toggle is a status indicator once enabled (DD-5) and locked while enabling
  // (DD-21) or before the mount fetch resolves; it uses aria-disabled (not native
  // `disabled`, DD-D) so keyboard focus survives the transitions.
  const toggleChecked = enabling || status.enabled;
  const toggleDisabled = loading || enabling || status.enabled;

  function handleToggleChange() {
    // Guarded no-op (DD-D): never start an enable while aria-disabled.
    if (toggleDisabled) return;
    void handleEnable();
  }

  function handleToggleClick(event: React.MouseEvent<HTMLInputElement>) {
    // First line of defense: while the toggle is locked (enabling in flight or
    // already enabled — it's a status indicator per DD-5, not native `disabled`
    // per DD-D), stop the browser's native check-toggle from mutating the DOM
    // node at all. Without this, a click visually flips the box to unchecked even
    // though the guarded onChange no-ops and never reverts it.
    if (toggleChecked) event.preventDefault();
  }

  async function handleEnable() {
    setEnabling(true);
    setNotifError(null);
    try {
      const res = await apiFetch('/api/notifications/enable', { method: 'POST' });
      const body = (await res.json()) as ApiResponse<EnableNotificationsResult>;
      if (body.success && body.data) {
        // DD-C — render the enabled body straight off the response. The one-time
        // password is split off so it is held only in revealedPassword, never in status.
        const { password, ...nextStatus } = body.data;
        setStatus(nextStatus);
        setRevealedPassword(password ?? null);
        setRevealFromReset(false);
      } else {
        setNotifError(body.error ?? 'Could not set up notifications');
      }
    } catch {
      setNotifError('Could not set up notifications');
    } finally {
      setEnabling(false); // DD-21 — always clear; on failure status stays off, reverting the toggle
    }
  }

  // The master switch gates the household toggles (a UI rule; the server accepts
  // the choice either way), and one PUT at a time locks them all.
  const householdsLocked = !status.enabled || pendingHouseholdId !== null;

  async function handleHouseholdToggle(item: HouseholdNotificationOptIn) {
    if (householdsLocked) return;
    setHouseholdsError(null);
    setPendingHouseholdId(item.householdId);
    try {
      const res = await apiFetch(`/api/notifications/households/${item.householdId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ optedIn: !item.optedIn }),
      });
      const body = (await res.json()) as ApiResponse<HouseholdNotificationOptIn>;
      if (body.success && body.data) {
        const saved = body.data;
        setHouseholds((current) =>
          current
            ? current.map((entry) => (entry.householdId === saved.householdId ? saved : entry))
            : current,
        );
      } else {
        setHouseholdsError(body.error ?? 'Could not save household choice');
      }
    } catch {
      setHouseholdsError('Could not save household choice');
    } finally {
      setPendingHouseholdId(null);
    }
  }

  async function handleTest() {
    // Guarded no-op while a send is in flight or the reset-confirm box is open (the
    // button is aria-disabled, not natively disabled, so clicks still reach here).
    if (testPending || confirmOpen) return;
    setTestMsg(null); // DD-7 — clear any stale message synchronously before the request
    setTestPending(true);
    setActionPending(true);
    try {
      const res = await apiFetch('/api/notifications/test', { method: 'POST' });
      const body = (await res.json()) as ApiResponse<null>;
      // Check body.success ALONE — /test's success payload is { success: true,
      // data: null }, so a `&& body.data` guard would misread every send as failed.
      if (body.success) {
        setTestMsg({ kind: 'ok', text: 'Test notification sent — check your phone.' });
      } else {
        setTestMsg({ kind: 'err', text: body.error ?? 'Could not send test notification' });
      }
    } catch {
      setTestMsg({ kind: 'err', text: 'Could not send test notification' });
    } finally {
      setTestPending(false);
      setActionPending(false);
    }
  }

  // Reset all password-flow state (and the test message) so a later re-enable never
  // reopens with a stale password, confirm box, stuck in-flight flag, error or "Copied!".
  function clearPasswordFlowState() {
    setTestMsg(null);
    setRevealedPassword(null);
    setRevealFromReset(false);
    setConfirmOpen(false);
    setResetPending(false);
    setResetError(null);
    setCopiedField(null);
    setCopyErrorField(null);
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }

  // The reset said 409 (the server dropped the dead local row). Re-fetch the status
  // (the same load the mount effect uses) so the modal drops to the off state; if
  // that fails, fall back to DEFAULT_STATUS. A concurrent re-enable (enabled: true)
  // is applied as-is and shows no 409 message.
  async function handleResetConflict(message: string) {
    let next: NotificationStatus = DEFAULT_STATUS;
    try {
      const res = await apiFetch('/api/notifications');
      const body = (await res.json()) as ApiResponse<NotificationStatus>;
      if (res.ok && body.success && body.data) next = body.data;
    } catch {
      // Falls through to DEFAULT_STATUS.
    }
    clearPasswordFlowState();
    setStatus(next);
    setNotifError(next.enabled ? null : message);
  }

  async function handleDisable() {
    setActionPending(true);
    setNotifError(null);
    try {
      const res = await apiFetch('/api/notifications/disable', { method: 'POST' });
      const body = (await res.json()) as ApiResponse<NotificationStatus>;
      if (body.success && body.data) {
        setStatus(body.data); // DD-C — collapse back to the off state with no re-fetch
        clearPasswordFlowState();
      } else {
        setNotifError(body.error ?? 'Could not disable notifications');
      }
    } catch {
      setNotifError('Could not disable notifications');
    } finally {
      setActionPending(false);
    }
  }

  async function handleGenerate() {
    setResetError(null); // clear the previous message synchronously before the request
    setResetPending(true);
    try {
      const res = await apiFetch('/api/notifications/reset-password', { method: 'POST' });
      const body = (await res.json()) as ApiResponse<NewNotificationPassword>;
      if (body.success && body.data) {
        setRevealedPassword(body.data.password);
        setRevealFromReset(true);
      } else if (res.status === 409) {
        await handleResetConflict(body.error ?? RESET_FALLBACK_ERROR);
      } else {
        // Any failure lands back in the set-up state (the finally closes the confirm) with the error there.
        setResetError(body.error ?? RESET_FALLBACK_ERROR);
      }
    } catch {
      setResetError(RESET_FALLBACK_ERROR);
    } finally {
      setResetPending(false);
      setConfirmOpen(false); // success, failure and rejection all leave the confirm
    }
  }

  function handleCopy(value: string, field: CopyField) {
    setCopyErrorField(null); // clear any prior failure note on the next attempt (DD-E)
    navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedField(field);
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopiedField(null), 2000); // DD-11 — ~2s revert
      })
      .catch(() => {
        // DD-E — clipboard denied/insecure context: don't claim success; the value
        // is still visible above for manual selection.
        if (copyTimer.current) clearTimeout(copyTimer.current);
        setCopiedField(null);
        setCopyErrorField(field);
      });
  }

  // One labelled value row with its own copy button + failure alert, keyed by field
  // so only the clicked button shows "Copied!".
  function renderCopyField(
    label: string,
    value: string,
    field: CopyField,
    buttonLabel: string,
    buttonRef?: React.Ref<HTMLButtonElement>,
  ) {
    return (
      <div className="mb-1.5">
        <div className="text-[11px] text-gray-400 uppercase tracking-wide mb-0.5">{label}</div>
        <div className="text-xs text-gray-200 font-mono break-all">{value}</div>
        <button
          ref={buttonRef}
          type="button"
          onClick={() => handleCopy(value, field)}
          className={COPY_BUTTON_CLASS}
        >
          {copiedField === field ? 'Copied!' : buttonLabel}
        </button>
        {copyErrorField === field && (
          <p role="alert" className="text-red-400 text-xs mt-1">
            Couldn’t copy — select the {field} above.
          </p>
        )}
      </div>
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-start justify-center z-50 px-4 pt-4"
      onClick={handleBackdropClick}
      data-testid="settings-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
    >
      <div className="bg-gray-800 rounded-xl p-6 w-full max-w-md overflow-y-auto max-h-[90dvh]">
        <h3 id="settings-modal-title" className="text-white font-semibold text-lg mb-4">
          Settings
        </h3>
        <p className="text-gray-400 text-xs uppercase tracking-wide mb-2">Chore swipe style</p>
        <ul className="space-y-2" data-testid="swipe-style-list">
          {SWIPE_STYLE_OPTIONS.map((option) => (
            <li key={option.value}>
              <button
                type="button"
                onClick={() => handleSelect(option.value)}
                aria-current={option.value === swipeStyle}
                className={`w-full text-left px-3 py-2 rounded-lg ${
                  option.value === swipeStyle
                    ? 'bg-indigo-900/50 text-indigo-300'
                    : 'text-white hover:bg-gray-700'
                }`}
              >
                <div className="text-sm font-medium">{option.label}</div>
                <div className="text-xs text-gray-400 mt-0.5">{option.description}</div>
              </button>
            </li>
          ))}
        </ul>
        {error && <p className="text-red-400 text-sm mt-3">{error}</p>}

        <div className="mt-5 pt-5 border-t border-gray-700">
          <p className="text-gray-400 text-xs uppercase tracking-wide mb-2">Notifications</p>
          {!status.enabled && (
            <p className="text-gray-400 text-sm mb-3 leading-relaxed">
              Get push reminders on your phone via the ntfy app. Off by default — turn it on to set up.
            </p>
          )}

          <label className="flex items-center gap-2.5 min-h-[44px] text-gray-300 text-sm cursor-pointer">
            <input
              ref={toggleRef}
              type="checkbox"
              className="w-[18px] h-[18px] rounded accent-indigo-600"
              checked={toggleChecked}
              aria-disabled={toggleDisabled}
              onClick={handleToggleClick}
              onChange={handleToggleChange}
            />
            {status.enabled ? 'Push notifications enabled' : 'Enable push notifications'}
          </label>

          {enabling && (
            <p role="status" className="text-gray-400 text-sm mt-2.5">
              Setting up your notifications…
            </p>
          )}

          {households !== null && !loading && (
            <div
              role="group"
              aria-labelledby="notif-households-label"
              aria-describedby={status.enabled ? undefined : 'notif-households-hint'}
              className="mt-3"
            >
              <p id="notif-households-label" className="text-gray-300 text-sm">
                Notify me for these households
              </p>
              {!status.enabled && (
                <p id="notif-households-hint" className="text-gray-400 text-xs">
                  Turn on push notifications to choose households.
                </p>
              )}
              {households.length === 0 ? (
                <p className="text-gray-400 text-sm mt-1">No households yet.</p>
              ) : (
                households.map((item) => (
                  <label
                    key={item.householdId}
                    className="flex items-center gap-2.5 min-h-[44px] text-gray-300 text-sm cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      className="w-[18px] h-[18px] rounded accent-indigo-600"
                      checked={item.optedIn}
                      aria-disabled={householdsLocked}
                      onClick={(event) => {
                        // Stop the native check-toggle while locked (aria-disabled, not native
                        // `disabled`), as the master toggle does.
                        if (householdsLocked) event.preventDefault();
                      }}
                      onChange={() => void handleHouseholdToggle(item)}
                    />
                    <span className="[overflow-wrap:anywhere]">{item.householdName}</span>
                  </label>
                ))
              )}
            </div>
          )}
          {householdsError && (
            <p role="alert" className="text-red-400 text-sm mt-3">
              {householdsError}
            </p>
          )}

          {status.enabled && (
            <div className="mt-3.5">
              <div
                data-testid="ntfy-meta-card"
                className="bg-gray-900 border border-gray-700 rounded-lg p-4 flex flex-wrap gap-4 items-center"
              >
                <div className="shrink-0">
                  <div className="w-48 h-48 bg-white rounded-md p-2 flex items-center justify-center">
                    <QRCodeSVG
                      value={status.setupUrl ?? ''}
                      size={176}
                      marginSize={0}
                      title="Scan to open setup on your phone"
                    />
                  </div>
                  <p className="text-[11px] text-gray-400 text-center mt-1.5">
                    Scan to open setup on your phone
                  </p>
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] text-gray-400 uppercase tracking-wide mb-0.5">Server</div>
                  <div className="text-xs text-gray-200 font-mono break-all mb-2.5">{status.server}</div>
                  {renderCopyField('Topic', status.topic ?? '', 'topic', 'Copy topic')}
                  {renderCopyField('Access token', status.subscriberToken ?? '', 'token', 'Copy token')}
                  <p className="text-[11px] text-gray-400 leading-relaxed mt-1">
                    Server and topic are for manual setup — the ntfy setup page shows them too. The access
                    token is only for Android or other apps.
                  </p>
                </div>
              </div>

              {/* One grouped "Sign in to ntfy" set: Username directly above Password, which is
                  what a person typing into the iOS ntfy sign-in needs together. */}
              <div
                role="group"
                aria-labelledby="ntfy-signin-heading"
                data-testid="ntfy-signin"
                className="mt-3.5 bg-gray-900 border border-gray-700 rounded-lg p-4"
              >
                <div
                  id="ntfy-signin-heading"
                  className="text-[11px] text-gray-400 uppercase tracking-wide mb-2"
                >
                  Sign in to ntfy
                </div>
                {renderCopyField('Username', status.username ?? '', 'username', 'Copy username')}
                <div className="mt-2.5 pt-2.5 border-t border-gray-700">
                  {revealedPassword ? (
                    <div role="status" aria-live="polite">
                      {renderCopyField(
                        'Your ntfy password',
                        revealedPassword,
                        'password',
                        'Copy password',
                        copyPasswordRef,
                      )}
                      <p className="text-xs text-gray-300 leading-relaxed mt-2">
                        The ntfy app needs a sign-in to deliver your notifications, so we created one for you.
                        It&apos;s not a personal account, just the link between ntfy and your 4IRL apps.
                      </p>
                      <p className="text-xs text-gray-300 leading-relaxed mt-1.5">
                        You only enter it once. Your phone stays signed in.
                      </p>
                      {revealFromReset && (
                        <p className="text-xs text-gray-300 leading-relaxed mt-1.5">
                          Sign in again on each phone with this new password.
                        </p>
                      )}
                      <p className="text-xs text-amber-400 font-medium mt-1.5">Shown once. Copy it now.</p>
                    </div>
                  ) : confirmOpen ? (
                    <div role="status" aria-live="polite">
                      <div className="text-[11px] text-gray-400 uppercase tracking-wide mb-1">
                        ntfy password
                      </div>
                      <p className="text-sm text-gray-200 leading-relaxed">
                        Phones using the current password will stop getting notifications until they sign in
                        with the new one.
                      </p>
                      <div className="flex gap-2.5 mt-3">
                        <button
                          type="button"
                          onClick={handleGenerate}
                          disabled={resetPending || actionPending}
                          className="flex-1 min-h-[44px] bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium py-2 px-4 rounded-lg"
                        >
                          {resetPending ? 'Generating…' : 'Generate new password'}
                        </button>
                        <button
                          ref={cancelRef}
                          type="button"
                          onClick={() => setConfirmOpen(false)}
                          disabled={resetPending}
                          className="flex-1 min-h-[44px] bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-white font-medium py-2 px-4 rounded-lg"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <div className="text-[11px] text-gray-400 uppercase tracking-wide mb-1">
                        ntfy password
                      </div>
                      <p className="text-sm text-gray-200 leading-relaxed">
                        Your ntfy sign-in is set up and works for every 4IRL app. If you haven&apos;t signed
                        in on your phone yet, generate a password below.
                      </p>
                      <button
                        ref={generateLinkRef}
                        type="button"
                        onClick={() => setConfirmOpen(true)}
                        disabled={actionPending}
                        className={`${COPY_BUTTON_CLASS} disabled:opacity-50`}
                      >
                        Generate a new password
                      </button>
                      <p className="text-xs text-gray-400">
                        For a phone that isn&apos;t signed in yet, a new phone, or a lost password.
                      </p>
                      {resetError && (
                        <p role="alert" className="text-red-400 text-sm mt-2">
                          {resetError}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <a
                href={status.setupUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-3.5 w-full bg-indigo-600 hover:bg-indigo-700 text-white font-medium min-h-[44px] rounded-lg inline-flex items-center justify-center"
              >
                Set up the ntfy app →
              </a>
              <p className="text-xs text-gray-400 mt-1.5">
                Step-by-step for iPhone and Android. It also shows your server and topic.
              </p>

              <div className="flex gap-2.5 mt-4">
                <button
                  type="button"
                  onClick={handleTest}
                  // aria-disabled (not native disabled) while this send is in flight or the
                  // reset-confirm box is open, so keyboard focus stays on the button.
                  aria-disabled={testPending || confirmOpen ? true : undefined}
                  disabled={(actionPending && !testPending) || resetPending}
                  className={`flex-1 min-h-[44px] bg-gray-700 disabled:opacity-50 text-white font-medium py-2 px-4 rounded-lg ${testPending || confirmOpen ? 'opacity-50 cursor-not-allowed' : 'hover:bg-gray-600'}`}
                >
                  {testPending ? 'Sending...' : 'Send test notification'}
                </button>
                <button
                  type="button"
                  onClick={handleDisable}
                  disabled={actionPending || resetPending}
                  className="flex-1 min-h-[44px] bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-white font-medium py-2 px-4 rounded-lg"
                >
                  Disable
                </button>
              </div>

              {/* Always mounted so assistive tech announces the pending and ok text; an
                  error is a separate role="alert" so it is not announced twice. */}
              <div role="status" aria-live="polite" className="text-sm mt-3 text-green-400 empty:hidden">
                {testPending ? (
                  <span className="text-gray-300">Sending test notification...</span>
                ) : testMsg?.kind === 'ok' ? (
                  testMsg.text
                ) : null}
              </div>
              {!testPending && testMsg?.kind === 'err' && (
                <p role="alert" className="text-sm mt-3 text-red-400">
                  {testMsg.text}
                </p>
              )}
            </div>
          )}

          {notifError && (
            <p role="alert" className="text-red-400 text-sm mt-3">
              {notifError}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={onCancel}
          className="w-full mt-4 bg-gray-700 hover:bg-gray-600 text-white font-medium py-2 px-4 rounded-lg"
        >
          Close
        </button>
      </div>
    </div>,
    document.body,
  );
}
