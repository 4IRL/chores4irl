import { Hono } from 'hono';
import type {
  ApiResponse,
  EnableNotificationsResult,
  HouseholdNotificationOptIn,
  NewNotificationPassword,
  NotificationStatus,
} from '../../../types/SharedTypes.js';
import {
  deleteProvisioning,
  getHouseholdOptIn,
  getProvisioning,
  listHouseholdOptIns,
  saveProvisioning,
  setEnabled,
  setHouseholdOptIn,
} from '../notifications.js';
import { NOTIFS_APP_DISPLAY_NAME, NOTIFS_APP_ID, ntfyUsername, personTopic } from '../notifs-ids.js';
import { provisionUser } from '../notifs-provisioning.js';
import { resetPassword } from '../notifs-reset-password.js';
import { sendTestNotification } from '../notifs-test-send.js';
import type { BaseEnv } from '../types.js';

// Per-user notification routes, mounted behind accessAuth + resolveUser (BaseEnv,
// the narrower per-user context — notifications are per-user, not household-
// scoped). This route is the ONLY place the NotificationStatus wire type is
// built: from getProvisioning(...) (the DB-only row accessor) plus env (DD-17).
// The household opt-in routes return HouseholdNotificationOptIn as built by
// src/notifications.ts.
const notifications = new Hono<BaseEnv>();

// Cache-Control: no-store on every notifications route is applied in app.ts
// (middleware/no-store.ts), ahead of auth, because these responses can carry a
// generated ntfy password or the subscriber token.

// "Try again in N minutes." text for a door 429: N = ceil(seconds / 60), minimum
// 1, singular at 1. Without a known Retry-After the text ends "in an hour."
function waitText(retryAfterSeconds: number | undefined): string {
  if (retryAfterSeconds === undefined) {
    return 'Try again in an hour.';
  }
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

// Response headers for a 429: Retry-After is set only when the value is known.
function retryAfterHeaders(retryAfterSeconds: number | undefined): Record<string, string> {
  return retryAfterSeconds === undefined ? {} : { 'Retry-After': String(retryAfterSeconds) };
}

// Builds the provisioned/enabled wire status from a stored row's credentials.
// server is the full origin (scheme + host) so the frontend never prepends a
// scheme (DD-B); topic and username are derived locally from the person hash,
// and setupUrl is the shared setup-page link with the app, username and display
// name filled in (server-authoritative so the app id has one source).
function provisionedStatus(
  env: BaseEnv['Bindings'],
  personHash: string,
  subscriberToken: string,
  enabled: boolean,
): NotificationStatus {
  const username = ntfyUsername(personHash);
  const setupUrl = new URL(env.NOTIFS_SETUP_BASE_URL);
  setupUrl.searchParams.set('app', NOTIFS_APP_ID);
  setupUrl.searchParams.set('user', username);
  setupUrl.searchParams.set('name', NOTIFS_APP_DISPLAY_NAME);
  // Empty means unset: omit the param. The setup page drops invalid values itself.
  if (env.NOTIFS_RETURN_URL) setupUrl.searchParams.set('return', env.NOTIFS_RETURN_URL);
  return {
    provisioned: true,
    enabled,
    server: new URL(env.NTFY_BASE_URL).origin,
    topic: personTopic(personHash),
    subscriberToken,
    username,
    setupUrl: setupUrl.toString(),
  };
}

notifications.get('/', async (c) => {
  const row = await getProvisioning(c.env.DB, c.var.userId);
  const data: NotificationStatus = row
    ? provisionedStatus(c.env, row.personHash, row.subscriberToken, row.enabled)
    : { provisioned: false, enabled: false };
  return c.json({ success: true, data } satisfies ApiResponse<NotificationStatus>);
});

notifications.post('/enable', async (c) => {
  // Re-enable path (DD-19): a row already exists (e.g. after a prior soft-off) —
  // skip provisioning entirely so the existing token/QR are preserved, just flip
  // the soft-off flag back on and echo the stored credentials.
  const existing = await getProvisioning(c.env.DB, c.var.userId);
  if (existing) {
    await setEnabled(c.env.DB, c.var.userId, true);
    const data = provisionedStatus(c.env, existing.personHash, existing.subscriberToken, true);
    return c.json({ success: true, data } satisfies ApiResponse<NotificationStatus>);
  }
  // (The existing-row branch never carries a password: provisioning was not re-run.)

  // First-time enable: provisioning IS the primary action, so a failure is a
  // real error (502), not a degraded warning.
  const result = await provisionUser(c.env, c.var.verifiedEmail);
  if (result.status === 'rate_limited') {
    return c.json(
      {
        success: false,
        error: `Too many attempts. ${waitText(result.retryAfterSeconds)}`,
      } satisfies ApiResponse<never>,
      429,
      retryAfterHeaders(result.retryAfterSeconds),
    );
  }
  if (result.status === 'failed') {
    return c.json(
      { success: false, error: 'Could not set up notifications' } satisfies ApiResponse<never>,
      502,
    );
  }

  // Built before saving so an invalid/missing NOTIFS_SETUP_BASE_URL or NTFY_BASE_URL
  // throws before any persistence side effect.
  const data: EnableNotificationsResult = {
    ...provisionedStatus(c.env, result.personHash, result.subscriberToken, true),
    password: result.password,
  };
  // saveProvisioning deliberately receives only the hash and token: the generated
  // password is passed through to the browser once and never stored.
  await saveProvisioning(c.env.DB, c.var.userId, {
    personHash: result.personHash,
    subscriberToken: result.subscriberToken,
  });
  return c.json({ success: true, data } satisfies ApiResponse<EnableNotificationsResult>);
});

// Generates a new ntfy password for a new phone or a lost one. Gated like /test:
// no provisioning row or soft-off fails closed with 409 and no outbound call.
// The email comes only from the verified Access identity, never the request.
notifications.post('/reset-password', async (c) => {
  const row = await getProvisioning(c.env.DB, c.var.userId);
  if (!row || !row.enabled) {
    return c.json(
      { success: false, error: 'Notifications are not enabled' } satisfies ApiResponse<never>,
      409,
    );
  }

  const result = await resetPassword(c.env, c.var.verifiedEmail);
  switch (result.status) {
    case 'rate_limited':
      return c.json(
        {
          success: false,
          error: `Too many new passwords. ${waitText(result.retryAfterSeconds)}`,
        } satisfies ApiResponse<never>,
        429,
        retryAfterHeaders(result.retryAfterSeconds),
      );
    case 'person_not_in_app':
      // The hub no longer knows this person: the local row is dead. Drop it so the
      // next /enable provisions through the door.
      await deleteProvisioning(c.env.DB, c.var.userId);
      return c.json(
        {
          success: false,
          error: 'Notifications are not set up. Turn them on again.',
        } satisfies ApiResponse<never>,
        409,
      );
    case 'failed':
      return c.json(
        { success: false, error: 'Could not generate a new password' } satisfies ApiResponse<never>,
        502,
      );
    case 'ok': {
      const data: NewNotificationPassword = { password: result.password };
      return c.json({ success: true, data } satisfies ApiResponse<NewNotificationPassword>);
    }
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled reset-password result: ${JSON.stringify(unhandled)}`);
    }
  }
});

notifications.post('/test', async (c) => {
  const row = await getProvisioning(c.env.DB, c.var.userId);
  if (!row || !row.enabled) {
    return c.json(
      { success: false, error: 'Notifications are not enabled' } satisfies ApiResponse<never>,
      409,
    );
  }

  const result = await sendTestNotification(c.env, row.personHash, c.var.userId);
  if (result.status === 'failed') {
    return c.json(
      { success: false, error: 'Could not send test notification' } satisfies ApiResponse<never>,
      502,
    );
  }

  return c.json({ success: true, data: null } satisfies ApiResponse<null>);
});

notifications.post('/disable', async (c) => {
  const result = await setEnabled(c.env.DB, c.var.userId, false);
  if (result.status === 'not_provisioned') {
    return c.json(
      { success: false, error: 'Notifications are not enabled' } satisfies ApiResponse<never>,
      409,
    );
  }

  // Full NotificationStatus so the frontend can setStatus(body.data) straight off
  // this response (DD-C); server/topic/token are omitted — the collapsed off-state
  // UI doesn't read them.
  const data: NotificationStatus = { provisioned: true, enabled: false };
  return c.json({ success: true, data } satisfies ApiResponse<NotificationStatus>);
});

// Per-household opt-in under the user-level master. The household id comes from
// the path, so membership is checked server-side: setHouseholdOptIn writes only
// when the caller is a member (in the same statement), else 403. The choice is
// saved whatever the master state, so turning the master off keeps it.
notifications.get('/households', async (c) => {
  const data = await listHouseholdOptIns(c.env.DB, c.var.userId);
  return c.json({ success: true, data } satisfies ApiResponse<HouseholdNotificationOptIn[]>);
});

notifications.put('/households/:householdId', async (c) => {
  const householdId = Number(c.req.param('householdId'));
  if (Number.isNaN(householdId)) {
    return c.json({ success: false, error: 'Invalid household id' } satisfies ApiResponse<never>, 400);
  }
  const body = await c.req.json<Record<string, unknown>>();
  if (typeof body.optedIn !== 'boolean') {
    return c.json({ success: false, error: 'Invalid optedIn' } satisfies ApiResponse<never>, 400);
  }
  // A null read after a successful write (membership removed in between) gets
  // the same 403 as a non-member.
  const data = (await setHouseholdOptIn(c.env.DB, c.var.userId, householdId, body.optedIn))
    ? await getHouseholdOptIn(c.env.DB, c.var.userId, householdId)
    : null;
  if (!data) {
    return c.json(
      { success: false, error: 'Not a member of this household' } satisfies ApiResponse<never>,
      403,
    );
  }
  return c.json({ success: true, data } satisfies ApiResponse<HouseholdNotificationOptIn>);
});

export default notifications;
