import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  deleteProvisioning,
  getHouseholdOptIn,
  getProvisioning,
  listHouseholdOptIns,
  saveProvisioning,
  setEnabled,
  setHouseholdOptIn,
} from '../src/notifications.js';
import { seedAdditionalMembership, seedHouseholdMember } from './helpers/seed.js';

const USER_ID = 1;

beforeEach(async () => {
  await env.DB.exec('DELETE FROM user_household_notifications');
  await env.DB.exec('DELETE FROM user_notifications');
  await env.DB.exec('DELETE FROM household_members');
  await env.DB.exec('DELETE FROM users');
  await env.DB.exec('DELETE FROM households');
  await env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, 0)')
    .bind(USER_ID, 'user@example.com')
    .run();
});

describe('getProvisioning', () => {
  it('returns null when no user_notifications row exists', async () => {
    expect(await getProvisioning(env.DB, USER_ID)).toBeNull();
  });

  it('returns personHash/subscriberToken/enabled for an existing row', async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });

    expect(await getProvisioning(env.DB, USER_ID)).toEqual({
      personHash: 'hash-1',
      subscriberToken: 'tk_1',
      enabled: true,
    });
  });

  it("reflects the row's current enabled value", async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });
    await setEnabled(env.DB, USER_ID, false);

    expect((await getProvisioning(env.DB, USER_ID))?.enabled).toBe(false);
  });
});

describe('deleteProvisioning', () => {
  it('returns ok and changes nothing when the user has no row', async () => {
    expect(await deleteProvisioning(env.DB, USER_ID)).toEqual({ status: 'ok' });
    expect(await getProvisioning(env.DB, USER_ID)).toBeNull();
  });

  it("deletes only the given user's row, leaving other users' rows untouched", async () => {
    await env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, 0)')
      .bind(2, 'user2@example.com')
      .run();
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });
    await saveProvisioning(env.DB, 2, { personHash: 'hash-2', subscriberToken: 'tk_2' });

    expect(await deleteProvisioning(env.DB, USER_ID)).toEqual({ status: 'ok' });

    expect(await getProvisioning(env.DB, USER_ID)).toBeNull();
    expect(await getProvisioning(env.DB, 2)).toEqual({
      personHash: 'hash-2',
      subscriberToken: 'tk_2',
      enabled: true,
    });
  });
});

describe('saveProvisioning', () => {
  it('inserts then updates in place on re-call, keeping exactly one row', async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-2', subscriberToken: 'tk_2' });

    const countRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM user_notifications WHERE user_id = ?')
      .bind(USER_ID)
      .first<{ n: number }>();
    expect(countRow?.n).toBe(1);
    expect(await getProvisioning(env.DB, USER_ID)).toEqual({
      personHash: 'hash-2',
      subscriberToken: 'tk_2',
      enabled: true,
    });
  });

  it('resets enabled to 1 on re-call, re-enabling a previously soft-off row', async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });
    await setEnabled(env.DB, USER_ID, false);

    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });

    expect((await getProvisioning(env.DB, USER_ID))?.enabled).toBe(true);
  });

  it('bumps updated_at on an in-place update', async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });
    // Backdate deterministically — CURRENT_TIMESTAMP has 1s granularity, so a
    // same-second re-call could otherwise land on an identical value.
    await env.DB.prepare("UPDATE user_notifications SET updated_at = '2000-01-01 00:00:00' WHERE user_id = ?")
      .bind(USER_ID)
      .run();

    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });

    const row = await env.DB.prepare('SELECT updated_at FROM user_notifications WHERE user_id = ?')
      .bind(USER_ID)
      .first<{ updated_at: string }>();
    expect(row?.updated_at).not.toBe('2000-01-01 00:00:00');
  });
});

describe('setEnabled', () => {
  it('soft-off retains personHash/subscriberToken and flips enabled to false', async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });

    const result = await setEnabled(env.DB, USER_ID, false);

    expect(result).toEqual({ status: 'ok' });
    expect(await getProvisioning(env.DB, USER_ID)).toEqual({
      personHash: 'hash-1',
      subscriberToken: 'tk_1',
      enabled: false,
    });
  });

  it('re-enables a soft-off row', async () => {
    await saveProvisioning(env.DB, USER_ID, { personHash: 'hash-1', subscriberToken: 'tk_1' });
    await setEnabled(env.DB, USER_ID, false);

    const result = await setEnabled(env.DB, USER_ID, true);

    expect(result).toEqual({ status: 'ok' });
    expect((await getProvisioning(env.DB, USER_ID))?.enabled).toBe(true);
  });

  it('returns not_provisioned when the user has no user_notifications row', async () => {
    expect(await setEnabled(env.DB, USER_ID, false)).toEqual({ status: 'not_provisioned' });
  });
});

describe('household opt-in helpers', () => {
  const insertHousehold = (id: number, name: string) =>
    env.DB.prepare("INSERT INTO households (id, name, timezone) VALUES (?, ?, 'UTC')").bind(id, name).run();

  beforeEach(async () => {
    // Name order differs from id order so ORDER BY h.name is exercised.
    await insertHousehold(1, 'Bravo');
    await insertHousehold(2, 'Alpha');
    await seedAdditionalMembership(USER_ID, 1);
    await seedAdditionalMembership(USER_ID, 2);
  });

  it('lists every household the user belongs to, ordered by name, off when no row exists', async () => {
    expect(await listHouseholdOptIns(env.DB, USER_ID)).toEqual([
      { householdId: 2, householdName: 'Alpha', optedIn: false },
      { householdId: 1, householdName: 'Bravo', optedIn: false },
    ]);
  });

  it('inserts then updates a single row on repeated set calls', async () => {
    expect(await setHouseholdOptIn(env.DB, USER_ID, 2, true)).toBe(true);
    expect(await listHouseholdOptIns(env.DB, USER_ID)).toEqual([
      { householdId: 2, householdName: 'Alpha', optedIn: true },
      { householdId: 1, householdName: 'Bravo', optedIn: false },
    ]);

    expect(await setHouseholdOptIn(env.DB, USER_ID, 2, false)).toBe(true);
    expect(await listHouseholdOptIns(env.DB, USER_ID)).toEqual([
      { householdId: 2, householdName: 'Alpha', optedIn: false },
      { householdId: 1, householdName: 'Bravo', optedIn: false },
    ]);
    const countRow = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM user_household_notifications WHERE user_id = ? AND household_id = 2',
    )
      .bind(USER_ID)
      .first<{ n: number }>();
    expect(countRow?.n).toBe(1);
  });

  it('returns false and writes no row for a household the user is not a member of', async () => {
    await insertHousehold(3, 'Charlie');

    expect(await setHouseholdOptIn(env.DB, USER_ID, 3, true)).toBe(false);

    const { results } = await env.DB.prepare(
      'SELECT id FROM user_household_notifications WHERE household_id = 3',
    ).all();
    expect(results).toHaveLength(0);
  });

  it("reads back one household's opt-in, and null for a household the user is not a member of", async () => {
    await insertHousehold(3, 'Charlie');
    await setHouseholdOptIn(env.DB, USER_ID, 2, true);

    expect(await getHouseholdOptIn(env.DB, USER_ID, 2)).toEqual({
      householdId: 2,
      householdName: 'Alpha',
      optedIn: true,
    });
    expect(await getHouseholdOptIn(env.DB, USER_ID, 3)).toBeNull();
  });

  it('does not list a non-member household even when a stray opt-in row exists', async () => {
    await insertHousehold(3, 'Charlie');
    await env.DB.prepare(
      'INSERT INTO user_household_notifications (user_id, household_id, enabled) VALUES (?, 3, 1)',
    )
      .bind(USER_ID)
      .run();

    expect(await listHouseholdOptIns(env.DB, USER_ID)).toEqual([
      { householdId: 2, householdName: 'Alpha', optedIn: false },
      { householdId: 1, householdName: 'Bravo', optedIn: false },
    ]);
  });

  it("does not leak another member's opt-in", async () => {
    await seedHouseholdMember({ id: 2, householdId: 1, email: 'user2@example.com' });
    expect(await setHouseholdOptIn(env.DB, 2, 1, true)).toBe(true);

    expect(await listHouseholdOptIns(env.DB, USER_ID)).toEqual([
      { householdId: 2, householdName: 'Alpha', optedIn: false },
      { householdId: 1, householdName: 'Bravo', optedIn: false },
    ]);
    expect(await getHouseholdOptIn(env.DB, USER_ID, 1)).toEqual({
      householdId: 1,
      householdName: 'Bravo',
      optedIn: false,
    });
  });
});
