import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

const USER_ID = 1;
const HOUSEHOLD_ID = 1;

type ColumnInfo = { name: string; dflt_value: string | null; notnull: number };
type IndexInfo = { name: string; unique: number };

beforeEach(async () => {
  await env.DB.exec('DELETE FROM user_household_notifications');
  await env.DB.exec('DELETE FROM user_notifications');
  await env.DB.exec('DELETE FROM household_members');
  await env.DB.exec('DELETE FROM users');
  await env.DB.exec('DELETE FROM households');
  await env.DB.prepare('INSERT INTO users (id, email, is_admin) VALUES (?, ?, 0)')
    .bind(USER_ID, 'user@example.com')
    .run();
  await env.DB.prepare("INSERT INTO households (id, name, timezone) VALUES (?, 'Alpha', 'UTC')")
    .bind(HOUSEHOLD_ID)
    .run();
});

const insertOptIn = (userId: number, householdId: number) =>
  env.DB.prepare('INSERT INTO user_household_notifications (user_id, household_id) VALUES (?, ?)')
    .bind(userId, householdId)
    .run();

describe('migration 0015 add_user_household_notifications', () => {
  it('creates the table with the expected columns and an off-by-default enabled flag', async () => {
    const { results } = await env.DB.prepare(
      'PRAGMA table_info(user_household_notifications)',
    ).all<ColumnInfo>();

    expect(results.map((column) => column.name)).toEqual([
      'id',
      'user_id',
      'household_id',
      'enabled',
      'created_at',
      'updated_at',
    ]);
    const enabled = results.find((column) => column.name === 'enabled');
    expect(enabled?.dflt_value).toBe('0');
    expect(enabled?.notnull).toBe(1);
  });

  it('has a unique index on (user_id, household_id)', async () => {
    const { results } = await env.DB.prepare(
      'PRAGMA index_list(user_household_notifications)',
    ).all<IndexInfo>();

    const index = results.find((entry) => entry.name === 'idx_user_household_notifications_user_household');
    expect(index).toBeDefined();
    expect(index?.unique).toBe(1);
  });

  it('enforces the users foreign key', async () => {
    await expect(insertOptIn(99, HOUSEHOLD_ID)).rejects.toThrow(/FOREIGN KEY/);
  });

  it('enforces the households foreign key', async () => {
    await expect(insertOptIn(USER_ID, 99)).rejects.toThrow(/FOREIGN KEY/);
  });

  it('allows one row per (user, household) and rejects a duplicate', async () => {
    await insertOptIn(USER_ID, HOUSEHOLD_ID);

    await expect(insertOptIn(USER_ID, HOUSEHOLD_ID)).rejects.toThrow(/UNIQUE/);
  });

  it('rejects an enabled value other than 0 or 1', async () => {
    await expect(
      env.DB.prepare(
        'INSERT INTO user_household_notifications (user_id, household_id, enabled) VALUES (?, ?, 2)',
      )
        .bind(USER_ID, HOUSEHOLD_ID)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });
});
