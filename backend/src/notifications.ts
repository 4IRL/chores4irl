// DB-only data-access module for the user_notifications and
// user_household_notifications tables. Flat functions taking the D1 handle
// first. The user_notifications helpers return discriminated unions and do NO
// wire shaping — the NotificationStatus wire type is built by the route from
// getProvisioning(...) + env (DD-17), so getProvisioning is the one
// user_notifications read accessor. The household opt-in helpers are additional
// readers that return the shared HouseholdNotificationOptIn type directly (as
// chores.ts returns Chore).
import type { HouseholdNotificationOptIn } from '../../types/SharedTypes.js';

// Private snake_case shape of a user_notifications row as read from D1.
type UserNotificationRow = {
  person_hash: string;
  subscriber_token: string;
  enabled: number;
};

// The single row accessor. Returns null when the user has no row; otherwise the
// stored credentials plus the current enabled flag (soft-off preserves the row).
export async function getProvisioning(
  db: D1Database,
  userId: number,
): Promise<{ personHash: string; subscriberToken: string; enabled: boolean } | null> {
  const row = await db
    .prepare('SELECT person_hash, subscriber_token, enabled FROM user_notifications WHERE user_id = ?')
    .bind(userId)
    .first<UserNotificationRow>();

  if (!row) {
    return null;
  }

  return {
    personHash: row.person_hash,
    subscriberToken: row.subscriber_token,
    enabled: row.enabled === 1,
  };
}

// Insert-or-update the single per-user row (UNIQUE(user_id) index backs the
// upsert), always (re)setting enabled=1 and bumping updated_at — re-provisioning
// re-enables.
export async function saveProvisioning(
  db: D1Database,
  userId: number,
  { personHash, subscriberToken }: { personHash: string; subscriberToken: string },
): Promise<{ status: 'ok' }> {
  await db
    .prepare(
      `INSERT INTO user_notifications (user_id, person_hash, subscriber_token, enabled, updated_at)
       VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET
         person_hash = excluded.person_hash,
         subscriber_token = excluded.subscriber_token,
         enabled = 1,
         updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(userId, personHash, subscriberToken)
    .run();

  return { status: 'ok' };
}

// Hard-deletes the user's row (the door said the person is no longer registered
// with this app, so the local credentials are dead). The next enable provisions
// again. Idempotent: deleting a missing row is still ok.
export async function deleteProvisioning(db: D1Database, userId: number): Promise<{ status: 'ok' }> {
  await db.prepare('DELETE FROM user_notifications WHERE user_id = ?').bind(userId).run();
  return { status: 'ok' };
}

// Soft on/off toggle — never deletes the row, so the subscriber token/QR can be
// re-displayed on re-enable without re-provisioning. not_provisioned when the
// user has no row to toggle.
export async function setEnabled(
  db: D1Database,
  userId: number,
  enabled: boolean,
): Promise<{ status: 'ok' } | { status: 'not_provisioned' }> {
  const result = await db
    .prepare('UPDATE user_notifications SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?')
    .bind(enabled ? 1 : 0, userId)
    .run();

  if (result.meta.changes === 0) {
    return { status: 'not_provisioned' };
  }

  return { status: 'ok' };
}

// Private snake_case shape of a household opt-in row as read from D1. enabled is
// null when the user is a member but has never toggled that household.
type HouseholdOptInRow = {
  household_id: number;
  household_name: string;
  enabled: number | null;
};

const HOUSEHOLD_OPT_IN_SELECT = `SELECT hm.household_id AS household_id, h.name AS household_name, uhn.enabled AS enabled
  FROM household_members hm
  JOIN households h ON h.id = hm.household_id
  LEFT JOIN user_household_notifications uhn
    ON uhn.user_id = hm.user_id AND uhn.household_id = hm.household_id
  WHERE hm.user_id = ?`;

function toHouseholdOptIn(row: HouseholdOptInRow): HouseholdNotificationOptIn {
  return { householdId: row.household_id, householdName: row.household_name, optedIn: row.enabled === 1 };
}

// Every household the user belongs to, ordered by name, with their opt-in
// (no row = off). Driven by household_members, so a stray opt-in row for a
// household the user has left is never listed.
export async function listHouseholdOptIns(
  db: D1Database,
  userId: number,
): Promise<HouseholdNotificationOptIn[]> {
  const { results } = await db
    .prepare(`${HOUSEHOLD_OPT_IN_SELECT} ORDER BY h.name`)
    .bind(userId)
    .all<HouseholdOptInRow>();
  return results.map(toHouseholdOptIn);
}

// One household's opt-in for the user; null when the user is not a member.
export async function getHouseholdOptIn(
  db: D1Database,
  userId: number,
  householdId: number,
): Promise<HouseholdNotificationOptIn | null> {
  const row = await db
    .prepare(`${HOUSEHOLD_OPT_IN_SELECT} AND hm.household_id = ?`)
    .bind(userId, householdId)
    .first<HouseholdOptInRow>();
  return row ? toHouseholdOptIn(row) : null;
}

// Upserts the user's opt-in for one household, only if they are a member. One
// statement, so the membership check and the write cannot race a concurrent
// member removal. Returns true when a row was inserted or updated, false for a
// non-member (no row written). The WHERE on the SELECT is required: without it
// SQLite parses ON CONFLICT as part of a join rather than the upsert clause.
export async function setHouseholdOptIn(
  db: D1Database,
  userId: number,
  householdId: number,
  optedIn: boolean,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO user_household_notifications (user_id, household_id, enabled)
       SELECT ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM household_members WHERE user_id = ? AND household_id = ?)
       ON CONFLICT(user_id, household_id) DO UPDATE SET
         enabled = excluded.enabled,
         updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(userId, householdId, optedIn ? 1 : 0, userId, householdId)
    .run();
  return result.meta.changes > 0;
}
