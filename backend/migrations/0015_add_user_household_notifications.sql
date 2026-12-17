-- Migration number: 0015 	 add_user_household_notifications
-- Per-household notification opt-in, the first slice of #94: one row per
-- (user, household) recording whether that user wants push notifications for
-- that household. Nothing sends a notification from it yet; the user-level
-- switch in user_notifications stays the master.
--
-- Shape notes:
--   - A separate table rather than a column on household_members, so
--     household_members stays a pure join table and per-type preferences can
--     be added here later without touching membership.
--   - id + a separate UNIQUE index on (user_id, household_id) follows this
--     repo's convention (every table has an autoincrement id; natural keys get
--     their own UNIQUE index) — see user_notifications (0011). The UNIQUE index
--     backs the opt-in upsert.
--   - enabled defaults to 0, and a missing row also reads as off: a row is
--     written only by the user's first toggle, never on join or by an admin.
--     CHECK (enabled IN (0, 1)) keeps it a strict boolean, like the CHECKs on
--     join_requests.status (0007) and users.swipe_style (0010).
--   - user_id / household_id REFERENCES users(id) / households(id) with no
--     ON DELETE clause, matching every other table here; the cascades are
--     hand-rolled in admin-users.ts deleteUser()'s db.batch() and in
--     members.ts removeHouseholdMember(). Nothing deletes households today.
CREATE TABLE user_household_notifications (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL REFERENCES users(id),
    household_id  INTEGER NOT NULL REFERENCES households(id),
    enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    created_at    TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
    updated_at    TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);

CREATE UNIQUE INDEX idx_user_household_notifications_user_household
    ON user_household_notifications(user_id, household_id);
