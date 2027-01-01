# Architecture

Chore Reaper is a multi-tenant ("household"-scoped) chore tracker. Cloudflare Workers + Hono backend,
React frontend, D1 (SQLite) storage, Cloudflare Access for auth. This doc is the map: what runs where,
how a request flows end to end, and where to look for anything you need mid-task.

For _why_ this is cloud-native instead of the local-kiosk model it was seeded from, see
[`TRADEOFFS.md`](TRADEOFFS.md). For repo-wide agent conventions, see [`CLAUDE.md`](CLAUDE.md).

## At a glance

|                 |                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------- |
| Frontend        | React 19 + Vite + Tailwind 4, PWA (`vite-plugin-pwa`), deployed to Cloudflare Pages           |
| Backend         | Hono 4 on Cloudflare Workers (`nodejs_compat`), single Worker, all routes under `/api/*`      |
| Database        | Cloudflare D1 (SQLite), one shared instance for all households, schema-level tenant isolation |
| Auth            | Cloudflare Access (Zero Trust) — JWT in `Cf-Access-Jwt-Assertion` header, verified via JWKS   |
| Production URL  | https://chores.4irl.app (frontend); `chores.4irl.app/api/*` routes to the Worker              |
| Package manager | npm workspaces (`backend`, `frontend`), Node 24                                               |
| CI/CD           | GitHub Actions (`.github/workflows/ci.yml`) — parallel checks → deploy on push to `main`      |

There is **no staging environment**. Two environments only:

- **Local dev** — `wrangler dev` (Miniflare-backed local D1) + `vite`, fixture JWKS server standing in
  for real Cloudflare Access.
- **Production** — real Workers, real D1, real Cloudflare Access, deployed automatically on every merge
  to `main` that passes CI.

PR branches get a Cloudflare Pages _preview_ deployment (a real `*.pages.dev` URL), but it talks to
mocked API data, not the production backend — see [Preview deployments](#preview-deployments-and-why-they-cant-hit-the-real-api) below. It is not a staging environment for the backend.

## Repo layout

```
backend/         Hono API — Cloudflare Worker
  src/
    app.ts               Route mounting + middleware wiring (the whole app's shape, read this first)
    index.ts              Worker entrypoint (just re-exports app.ts's default)
    routes/                One file per resource: chores, rooms, households, members, me, admin
    middleware/
      access-auth.ts       Verifies the Cf-Access-Jwt-Assertion JWT against Cloudflare's JWKS
      household-scope.ts   Resolves verified email -> user -> household membership -> isAdmin
      require-global-admin.ts   Lighter chain for /api/admin/* — no household required
    chores.ts, rooms.ts, households.ts, members.ts, admin-users.ts   Data-access/business-logic layer the routes call into
    chore-due.ts           Pure server copy of the client due rule: computeChoreStages (due-soon, due, overdue instants)
    access-allowlist.ts    Calls the Cloudflare Access API to auto-grant new members
    bootstrap-admin.ts, seed-mock-chores.ts   Logic behind the one-off scripts in scripts/
    types.ts               Hono AppEnv (Bindings + Variables) shared across the backend
  migrations/               Numbered D1 migrations, applied in order (see Database section)
  scripts/                  One-off CLI scripts run with tsx (bootstrap-admin, dev-jwt, seed-mock-chores)
  test/                     Vitest + @cloudflare/vitest-pool-workers (real Miniflare D1 per test)
  wrangler.toml             Worker config: routes, D1 binding, env vars/secrets

frontend/         React SPA — Cloudflare Pages
  src/
    App.tsx                 Routing (react-router), top-level data loading (useMe, useRooms); Layout owns the
                              room, search query and status filter state and the idle reset
    components/
      admin/                 Admin panel: household settings, members, rooms, all-users directory
      chore/                 Chore list/view/timer/completion UI
      form/                   Chore creation/edit forms
      nav/                    Nav bar, room tabs, date navigation
      common/                 Shared UI (dialogs, banners, clear button, Toast)
    utils/api.ts             Single fetch entrypoint (apiFetch) — attaches X-Household-Id, routes
                              preview deployments to mock data instead of the real API
    utils/mockApi.ts          Mock data served on *.pages.dev preview deployments (mirrors chore soft delete/restore and notification household opt-ins)
    utils/choreOrder.ts       Stable list order: snapshotOrder / applyOrder (see "Chore ordering")
    utils/choreStatusCounts.ts  choreStatusBucket (one chore's done-today / due-soon / overdue bucket, shared by
                              the counts and the status filter) and the strip's counts
    utils/openDialog.ts       isModalDialogOpen: any [role="dialog"][aria-modal="true"] in the DOM
    components/nav/StatusCountStrip.tsx  Status filter strip under the room tabs: one toggle button per non-zero
                              bucket, one active at a time (sticky on phones, shown once a list loads)
    outbox/                   Offline write queue (localStorage-backed) — queues chore mutations when offline
    cache/choresCache.ts      IndexedDB read cache for offline chore viewing
    hooks/useMidnightClock.ts Recomputes chore status and sort order at household midnight
    hooks/useChoreSearch.ts   Case-insensitive name filter (after the room filter, before the status filter and ordering)
    hooks/useStatusFilter.ts  Keeps only the chores in the selected status bucket (after search)
    hooks/useIdleReset.ts     Calls back after 5 min with no user input (see "Status filter and idle reset")
    hooks/useChoreRefresh.ts  Live refresh triggers: focus/visibility re-pull, 30 s poll, holds (see "Live refresh")
    hooks/useScrollPastThreshold.ts  True once window.scrollY > 80 (re-renders only when it flips)
    components/chore/ScrollToTopButton.tsx  Floating fade-gated scroll-to-top button (right-4, z-30)
    components/chore/RowActionsMenu.tsx  Desktop (fine-pointer) row ⋮ menu: Edit / Delete, APG menu button, z-40 panel over a z-35 click-swallowing backdrop; the open menu's ⋮ button lifts to z-36
  vite.config.ts              Dev proxy to backend (:8787 default), PWA manifest/workbox config

e2e/               Playwright end-to-end tests (own JWKS fixture server, own signed-JWT helper)
types/SharedTypes.d.ts   Types shared between backend and frontend (ApiResponse<T>, Room, etc.)
scripts/           Root-level scripts (git hooks installer)
.github/workflows/ci.yml   The CI/CD pipeline
.github/workflows/d1-backup.yml   Weekly encrypted D1 export to R2 (separate scheduled workflow)
.claude/           Agent tooling: skills (run-dev)
```

## Request flow

1. Browser hits `chores.4irl.app` → Cloudflare Access intercepts, enforces login (email allow-list),
   redirects to the app with a `CF_Authorization` cookie once authenticated.
2. Frontend (Pages) serves the SPA. `apiFetch()` (`frontend/src/utils/api.ts`) is the _only_ place that
   calls `fetch()` for API requests — it attaches `X-Household-Id` from the currently-selected household.
3. Cloudflare's edge attaches `Cf-Access-Jwt-Assertion` (the Access JWT) to requests reaching
   `chores.4irl.app/api/*`, which routes to the Worker per `wrangler.toml`'s `routes` block.
4. Worker middleware chain (`backend/src/app.ts`), per route group:
   - `accessAuth` (`middleware/access-auth.ts`) — verifies the JWT against Cloudflare's JWKS endpoint
     (cached `createRemoteJWKSet`), checks `aud`, extracts `email` into `c.var.verifiedEmail`. Fails
     closed (401) on any verification error.
   - `householdScope` (`middleware/household-scope.ts`) — looks up the user by email, loads their
     household memberships, resolves which household this request is scoped to (via `X-Household-Id`
     header, or the lowest-id membership if absent/first login), sets `userId` / `householdId` /
     `isAdmin` / `timezone` / `swipeStyle` on the context.
   - `requireGlobalAdmin` (`middleware/require-global-admin.ts`) — a separate, lighter chain for
     `/api/admin/*` (currently just the all-users directory): looks up `is_admin` by email and 403s if
     false, without requiring any household membership. Deliberately not layered on `householdScope`,
     since a global admin must be able to reach admin-only views even with zero households of their own.
5. Route handler (`routes/*.ts`) calls into the corresponding data-access module (`chores.ts`,
   `rooms.ts`, etc.), which always filters/writes by `household_id` — this is the entire tenant-isolation
   mechanism (see [Multi-tenancy](#multi-tenancy--auth-model)).
6. Response shape is always `{ success: boolean, data?: T, error?: string, warning?: string }`
   (`ApiResponse<T>` in `types/SharedTypes.d.ts`).

## Multi-tenancy & auth model

- **Identity**: Cloudflare Access owns authentication entirely — there is no password/session system in
  this app. The Worker trusts the `Cf-Access-Jwt-Assertion` header's `email` claim once JWT signature +
  audience are verified. `access-auth.ts`'s in-memory JWKS cache means the Worker never round-trips to
  Cloudflare per-request for keys, just for the initial fetch/key rotation.
- **Tenant = household**: `households` table. A user (`users`) can belong to multiple households via
  `household_members` — a pure join table (user × household), no role. Households only track
  membership; there's no per-household admin/user distinction.
- **Admin is global, not per-household**: `users.is_admin` is a single boolean on the account itself —
  the app has users and admins; households just have members. (This used to be `household_members.role`,
  meaning the same person could be admin of one household and a plain member of another — migration
  `0006` collapsed that into one global flag, seeding `is_admin = 1` for anyone who was admin of at
  least one household at the time.)
- **Scoping**: every table that holds tenant data (`chores`, `rooms`) carries `household_id`. Every
  data-access function takes `householdId` as a parameter sourced from `c.var.householdId` (set by
  `household-scope.ts`), never from client-supplied body/query data — this is the load-bearing invariant
  that keeps households isolated. `households.patch('/:id')` re-validates the path param against
  `c.var.householdId` rather than trusting it, for the same reason. Two
  deliberate exceptions take the household id from the client: the admin-only `POST /api/admin/members`
  (below) and the per-user `PUT /api/notifications/households/:householdId`, whose helpers
  (`setHouseholdOptIn`, `getHouseholdOptIn` in `backend/src/notifications.ts`) check membership
  server-side (see [Notifications](#notifications)).
- **Admin-gating**: mostly enforced inside individual functions rather than as blanket middleware — e.g.
  `addHouseholdMember` only requires `callerIsAdmin` when the target email has no existing account;
  adding an already-registered user to a household is open to any member. See the comment in
  `backend/src/app.ts` above the `/api/members` mount. The one exception is `/api/admin/*`
  (`routes/admin.ts`), which is admin-gated as blanket middleware (`requireGlobalAdmin`) since everything
  under it is inherently admin-only, cross-household territory:
  - `GET /api/admin/users` — read-only directory of every user in the app and which household(s) they
    belong to, rendered at the bottom of the frontend's Admin page (`AdminPanel.tsx` → `UsersDirectory.tsx`).
  - `GET /api/admin/households` — lists every household (id + name), powering the searchable household
    picker (`HouseholdSearchSelect.tsx`) in the admin-only "Add User" flow below, and the read side of
    `HouseholdsDirectory.tsx` (see the `POST` counterpart below).
  - `POST /api/admin/households` — creates a bare household (name + timezone, defaulting to `'UTC'` if
    omitted, validated with the same `isValidTimezone` the `PATCH /api/households/:id` route uses).
    409s on a duplicate name. Deliberately bare — unlike `bootstrap-admin.ts` (the CLI script this
    replaces as the normal way to create a household), it does not also create a user/admin or
    `household_members` row; an admin adds people to the new household afterward via the existing
    `POST /api/admin/members` flow. Backed by `createHousehold` in `households.ts`. Frontend:
    `AdminPanel.tsx` → `HouseholdsDirectory.tsx` → `CreateHouseholdModal.tsx` — this section is
    self-contained (fetches, creates, and updates its own list) rather than parent-orchestrated like
    `UsersDirectory`/`AddUserModal`, since creating a household never needs to update any of
    `AdminPanel`'s own state.
  - `POST /api/admin/members` — lets an admin add a user (new or existing) to _any_ household, not just
    their own current one, since the target `householdId` is caller-supplied here rather than sourced
    from session (one of two deliberate exceptions to the tenant-isolation rule below — safe only because this
    route sits behind `requireGlobalAdmin`; the other is the per-user notification opt-in route, see
    [Notifications](#notifications)). Backed by `adminAddHouseholdMember` in `members.ts`, a
    counterpart to `addHouseholdMember` with no `callerIsAdmin` gate (the caller is already verified
    admin) and an optional `makeAdmin` flag that sets `users.is_admin` on the brand-new-account path only
    (never on the already-has-an-account path). Also accepts `newHouseholdName` (+ optional
    `newHouseholdTimezone`) as an alternative to `householdId`, to create the household and the member in
    one request — the route calls `createHousehold` first to resolve an id, with the exact same
    validation contract as `POST /api/admin/households` (defaults to `'UTC'` when omitted, 400s if
    present but invalid). `newHouseholdTimezone` is deliberately a separate field from the member-level
    `timezone` in the same request body — one sets the new household's own timezone, the other is the
    added member's personal `users.timezone`; neither implies the other, and `users.timezone` is nullable
    and currently informational-only (stored/displayed in the admin user list, not read by any
    due-date/reset/notification logic, which is keyed exclusively off `households.timezone`). Frontend:
    `AdminPanel.tsx` → `AddUserModal.tsx` → `HouseholdSearchSelect.tsx`,
    whose combobox offers a "Create new household" option (with an inline indicator once picked) when the
    typed name matches no existing household, revealing a second `TimezoneSelect` for the new household's
    timezone alongside the existing member-timezone field.
  - `GET /api/admin/join-requests`, `POST /api/admin/join-requests/:id/approve`,
    `POST /api/admin/join-requests/:id/deny` — the admin side of the join-request workflow below.
  - `DELETE /api/admin/users/:id` — deletes a user account outright (not just a single household
    membership, unlike `DELETE /api/members/:id`, which removes one membership and that household's
    opt-in row via `removeHouseholdMember`). Backed by `deleteUser` in `admin-users.ts`, which
    cascades across every FK referencing `users(id)`: deletes the user's `household_members` rows
    (every household, not just the caller's), deletes the user's `user_notifications` and
    `user_household_notifications` rows, nulls `invited_by`/`resolved_by` on rows the user acted on
    (nullable), and deletes the user's own `join_requests` rows outright (`requested_by` is `NOT NULL`,
    so those can't be orphaned). 400s if the caller targets their own account. Best-effort revokes the
    user's Cloudflare Access entry via `revokeAccessAndDescribeWarning` (`access-allowlist.ts`), the
    symmetrical counterpart to the grant flow below — same never-blocks-the-D1-write contract. Frontend:
    `AdminPanel.tsx` → `UsersDirectory.tsx`, gated behind a confirm dialog, with the delete action hidden
    on the caller's own row.
  - `POST /api/admin/users/:id/promote` — grants global admin (`users.is_admin = 1`) to an existing user.
    One-way: there's no demote route. Backed by `promoteUserToAdmin` in `admin-users.ts`, returns the
    updated `AdminUserWire`. 404s for an unknown id. Deliberately separate from
    `household_members.role` (see below) — this only ever touches `users.is_admin`. Frontend:
    `AdminPanel.tsx` → `UsersDirectory.tsx`, a "Promote" button shown only on non-admin rows, gated
    behind a confirm dialog.
- **Join requests**: a non-admin member adding an email with no existing account gets rejected
  (`new_user_requires_admin`, 403) by `POST /api/members`, same as before — but the frontend now offers an
  escalation path (`AddMemberModal.tsx`'s "Ask an admin to add this person" button) that calls
  `POST /api/members/requests` (household-scoped, `householdId` from session like every other
  member-scoped write) to create a pending row in the `join_requests` table (`backend/src/join-requests.ts`).
  Admins see every pending request across every household (`JoinRequestsSection.tsx`, self-fetching,
  rendered above `UsersDirectory` in `AdminPanel.tsx`) and can approve (creates the user + membership via
  `adminAddHouseholdMember`, same as the admin-direct-add path, preserving the original requester as
  `household_members.invited_by`) or deny (status flip only, no side effects).
- **Auto-provisioning Access**: when a new member is added — via `POST /api/members`, `POST
/api/admin/members`, or a join-request approval — the route calls
  `grantAccessAndDescribeWarning` (`access-allowlist.ts`), a shared helper wrapping
  `grantAccessListEntry` that adds the email to the reusable Cloudflare Access policy. This is
  best-effort — a failure degrades to a `warning` in the API response telling the admin to add the email
  manually in the Zero Trust dashboard, never blocks the D1 write. `DELETE /api/admin/users/:id` mirrors
  this on the way out via `revokeAccessAndDescribeWarning`/`revokeAccessListEntry`, removing the email
  from the same policy's `include` list.

## Database (D1)

Single D1 instance (`chores4irl`, binding `DB`) shared across all households — isolation is
application-level (`household_id` columns), not per-tenant databases.

- **Migrations**: `backend/migrations/*.sql`, applied in order via `wrangler d1 migrations apply`.
  `npm run migrate:local` (Miniflare-local) / `npm run migrate:remote` (real production D1) from
  `backend/`. On a push to `main`, CI (`deploy-backend`) applies pending migrations with `--remote`
  **before** `wrangler deploy`, so code can never go live ahead of its schema; `npm run migrate:remote`
  is now only the manual path for a hotfix or a rollback follow-up (apply is idempotent). Because the
  migration runs first, the **old Worker serves traffic on the new schema** between "Apply D1
  migrations" and "Deploy Worker" (and longer if the deploy fails), so every migration must keep the
  currently deployed release working; see [Destructive migrations](#destructive-migrations-two-phase).
  Migration files are numbered and immutable once merged to `main` — corrections are new
  migrations, never edits to old ones (see the extensive rationale comments in
  `0004_rename_org_to_household.sql`, `0005_rename_member_role_to_user.sql`, and
  `0006_global_admin_users_cleanup.sql` for what that discipline looks like against live data, including
  the snapshot-then-rebuild dance SQLite's FK/CHECK-constraint limitations force on every one of these).
- **Core tables**: `households`, `users` (`is_admin` is the only global per-account flag —
  `households`/`chores`/`rooms` scoping is entirely via `household_id`), `household_members` (user ×
  household membership; `role` — 0008 — defaults every row to `'member'`, with `'head'` as the only other
  allowed value so far; not read or written by any app logic yet, purely schema prep for a future
  in-household role system, distinct from the global `users.is_admin` access-control flag), `rooms`,
  `chores`, `join_requests` (0007 — a member's request that a not-yet-registered email be added to their
  household; `status` cycles `pending` → `approved`/`denied`, resolved only by an admin). Naming history:
  this schema was originally "organizations" (0001–0003), renamed to "households" in 0004, the member
  role vocabulary (`member` → `user`) was renamed in 0005, and 0006 moved admin/user from a per-household
  `household_members.role` to a global `users.is_admin` while finally dropping the legacy
  `users.household_id`/`role`/`invited_by` columns that 0003 had promised (but never delivered) to clean
  up — expect to see that lineage in migration comments if you're tracing schema history. 0008's `role`
  column is unrelated to that removed one (household standing vs. admin/user), reusing the name after it
  had been vacated. 0010 adds `users.swipe_style` (`'ios'` default, or `'android'`) — a per-user, per-account
  preference for how chore-row swipe gestures behave, self-service updatable via `PATCH
/api/me/swipe-style` (the only self-update route on `/api/me`; everything else there is read-only).
- **`user_notifications`** (0011): one row per user who has ever enabled push notifications
  (`UNIQUE(user_id)`), holding `person_hash`, `subscriber_token` and the `enabled` soft-off flag. It
  stores **no ntfy password** and no username; both are derived or passed through (see
  [Notifications](#notifications)). Deleted by hand in `deleteUser()`'s `db.batch()` (no `ON DELETE`).
- **`user_household_notifications`** (0015): the per-household notification opt-in, one row per
  (user, household) (`UNIQUE(user_id, household_id)`, which backs the opt-in upsert). `enabled` defaults
  to 0 with `CHECK (enabled IN (0, 1))`; a row is written only by the user's first toggle, and no row
  reads as off. Nothing sends a notification from it yet (#94). Deleted by hand (no `ON DELETE`) in
  `deleteUser()`'s `db.batch()` (all of the user's rows) and in `removeHouseholdMember()` (that
  household's row, batched before the membership delete). **Revert note:** a code-only revert breaks
  user deletion on the FK and makes member removal leave a stale opt-in row that reappears on re-join,
  so keep the two DELETEs; drop the table only by the [two-phase pattern](#destructive-migrations-two-phase)
  (a later PR's migration, never alongside the code revert).
- **Local dev D1** is a Miniflare-emulated SQLite file, fully disposable — `npm run migrate:local` any
  time to reset/catch up.
- **Tests** run against a real (in-memory, per-test) D1 via `@cloudflare/vitest-pool-workers` — not
  mocks. `backend/test/apply-migrations.ts` applies the same migration files tests run against.

### Rollback (D1 Time Travel)

D1 Time Travel restores the database to any point in the last 30 days. Commands (run from `backend/`,
flags checked against `wrangler d1 time-travel --help` for the pinned wrangler 4.107.0):

- `npx wrangler d1 time-travel info chores4irl` prints the current bookmark (add `--timestamp=` to look up
  the bookmark for a past time).
- `npx wrangler d1 time-travel restore chores4irl --bookmark=<id>` restores to a bookmark, or
  `--timestamp=<unix-seconds|RFC3339>` to restore to a time.

The pre-migration bookmark is printed by the **"Record D1 restore point"** step of the `deploy-backend`
run's log; read it from there before restoring (`--timestamp=` just before the run is the fallback).
Caveats:

- Restoring rewinds **all data written since**, not just the schema.
- `d1_migrations` rewinds with it, so the next deploy re-applies the migration unless the migration file
  is fixed or reverted first.
- If the migration succeeded but "Deploy Worker" failed, the schema is not rolled back automatically.
  Re-run the job (apply is idempotent) rather than restoring, unless the migration itself is bad.

### Weekly backup export (secondary copy)

Time Travel stays the primary rollback. `.github/workflows/d1-backup.yml` ("D1 Backup") adds an
independent second copy: every Sunday 10:17 UTC (and on `workflow_dispatch`, with an optional `keep`
input, default `8`, and a `target` choice input, default `backup`; `notifs-apply` runs only the hub
manifest job described under [Notifications](#notifications) instead of the backup) it runs `wrangler d1 export --remote`, checks the dump, encrypts it with
`gpg` (symmetric AES256, passphrase from the `D1_BACKUP_PASSPHRASE` secret) and uploads it to the private
R2 bucket `chores4irl-d1-backups` as `d1/chores4irl-<YYYYMMDDTHHMMSSZ>.sql.gpg`. It verifies the upload
(size and, for single-part uploads, md5 ETag), smoke-restores the dump into a throwaway local D1, then
prunes the bucket to the newest `keep` backups. The plaintext dump is never uploaded.

- **The passphrase is required for any restore.** Keep `D1_BACKUP_PASSPHRASE` in a password manager as
  well as the GitHub secret; without it every backup is unreadable.
- **The export makes the live DB briefly unavailable** to queries, hence the off-peak schedule.
- **What this does and does not protect:** R2 is still Cloudflare and the bucket is in the
  same Cloudflare account as D1, so the export guards against data loss, corruption and bad
  migrations, not against losing the account itself.
- **Future guard:** an FTS or other virtual table would break `d1 export`. Adding one must revisit this
  workflow before it merges.

**Restore runbook.** Download the object from R2, then from the repo root:

```
D1_BACKUP_PASSPHRASE=<passphrase> make backup-restore-local FILE=<path to .sql.gpg>
```

(`PASSPHRASE_ENV=NAME` selects a different env var; a plain `.sql` file needs no passphrase.) It decrypts
to a temp file, restores into a fresh throwaway local D1 under the system temp dir, and prints
`persist-to<TAB><dir>` followed by `table<TAB>count` lines. A full export is restored into
an empty database only, never on top of `make migrate-local`; the script refuses a non-empty target. If it reports
`gpg: decryption failed`, the passphrase differs from the `D1_BACKUP_PASSPHRASE` secret. A hard
`SIGKILL` of a local restore bypasses the script's `SIGTERM` cleanup and can leave a temp dir holding a
plaintext copy of production data: delete it by hand.

**Failure handling.**

- The `Delete failed backup object` step (`if: failure()`, one of the `backup` job's two documented
  step-level `if`s, the other being `Forced failure (fail-test)`; R2 credentials only) deletes only the
  just-uploaded key when verify or the smoke check fails, so the newest object in R2 is always a verified
  one. If that delete itself fails (the alert still fires), an unverified orphan can remain and counts toward
  retention until prune evicts it: check the newest object after any alert.
- A separate `alert` job (`needs: backup`, runs only when `backup` failed) exchanges a short-lived key for
  the hub app `chores4irlbackup` and runs `scripts/d1-backup-alert.mjs`, which sends the alert to the
  operator-filled `chores4irlbackup_ops` destination. The `backup` job holds no OIDC token; `id-token: write`
  belongs only to `notifs-apply`, `alert` and `alert-test`. The `backup` job stays red even if the hub
  send fails (the `alert` job goes red too). The exchange never applies the manifest. A dispatch with
  `fail_test: true` makes the `backup` job fail on its second step, before any secret or backup data is
  touched, to prove this path; `target: alert-test` sends a test alert without a backup. Accepted
  behaviours: a cancelled backup sends no alert, and a manual dispatch from a non-`main` ref ends red with
  `missing NOTIFS_APP_KEY` in the `alert` job's log and no hub alert (the exchange is refused for any ref
  but `refs/heads/main`), so alert testing is `main`-only.
  GitHub also emails the last committer on failure. Every step has its own `timeout-minutes`, so a hung step
  fails and alerts. NOT alerted: a job-level timeout, an operator cancel, and a schedule GitHub
  auto-disables after repo inactivity (it never runs). Check the Actions tab and the newest object's age
  periodically.
- On a step timeout or cancel the plaintext-cleanup `TERM` traps run. `SIGKILL` bypasses every trap; on the
  hosted runner the VM is destroyed after the job, which bounds that exposure.

**One-time setup (operator, before the first Sunday after merge).** The workflow is live on its schedule
from merge, so complete all of this before the first Sunday after merge; a run before then fails at
encrypt/upload and the `alert` job cannot deliver until the hub destination is filled (item 3).

1. Create the private R2 bucket `chores4irl-d1-backups` (no public access).
2. Create an R2 API token scoped to that bucket only (Object Read & Write). It is separate from
   `CLOUDFLARE_API_TOKEN`; do not add R2 scope to the deploy token.
3. Add repo secrets `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `D1_BACKUP_PASSPHRASE`.
   For the failure alert: dispatch `target: notifs-apply` from `main`, approve the `chores4irlbackup`
   binding in the 4irl-notifs admin UI, dispatch it again to apply the manifest, then paste the webhook URL
   into the `chores4irlbackup_ops` destination in the admin UI. Prove it with `target: alert-test` (sends a
   test alert) and with `fail_test: true` (the real failure path). The old `D1_BACKUP_ALERT_WEBHOOK`
   secret is retired.
4. Confirm `CLOUDFLARE_API_TOKEN` has D1 edit scope and `CLOUDFLARE_ACCOUNT_ID` is set (both already
   exist for the deploy).
5. Run the workflow once via `workflow_dispatch`, confirm the object appears in R2 (a 403 means recheck the
   token is Object Read & Write on the bucket), then run the restore on the downloaded file.

### Destructive migrations (two-phase)

Migrate-then-deploy means the old Worker runs on the new schema for a window, so migrations must be
additive-compatible with the currently deployed code. To drop or rename a column or table, ship two
releases: release 1 deploys code that no longer reads or writes it (it is still in the schema); release 2,
a later PR, ships the `DROP` migration once release 1 is live. See `0006_global_admin_users_cleanup.sql`
for the snapshot-then-rebuild precedent. F7 (#81) is the first user of this pattern: phase 1 shipped with the list-polish bundle (the Details
and Long-term task fields left the form, the shared type and every backend read/write; legacy request
keys are accepted and ignored), and phase 2 (migration `0012`, dropping `details` and `long_term_task`)
shipped once phase 1 was live (#119).

### Chore soft delete

`DELETE /api/chores/:id` is a soft delete: migration `0013` adds a nullable `chores.deleted_at` (ISO
timestamp) and the delete sets it and bumps `version`. `deleted_at` never appears on the wire
(`ChoreWire` is unchanged).

- **Filter rule:** every chore read and write in `backend/src/chores.ts` (`getAllChores`,
  `fetchByHousehold`, the `UPDATE`s in `updateChore` and `completeChore`), except the `client_id` replay
  lookup (below) and restore, adds `deleted_at IS NULL`, so a
  hidden chore is absent from the list and `PUT`, `PATCH /complete` and a second `DELETE` return 404.
  A chore soft-deleted between the existence check and the `UPDATE` resolves to 404, not 409
  (`applyVersionedMutation` re-checks when the `UPDATE` matches nothing).
- **Restore:** `PATCH /api/chores/:id/restore` clears `deleted_at`, bumps `version` and returns the same
  id. No version in the request; 404 when the chore is absent, in another household, or not deleted.
- **Create replay:** the `(household_id, client_id)` unique index spans deleted rows, so a replayed
  `POST /api/chores` of a soft-deleted chore returns 410 `Chore was deleted` rather than a hidden row.
- **Rooms:** the room in-use count ignores soft-deleted chores. Deleting a room hard-deletes that room's
  soft-deleted chores in the same `db.batch()` (scoped by `household_id` and `deleted_at IS NOT NULL`), both
  statements guarded by `NOT EXISTS` (live chore in the room), so a restore racing the delete yields
  `in_use` (409) instead of a foreign-key failure and purges nothing. The mock-chore seeder counts only
  live rows.
- **Never purged:** soft-deleted rows are kept forever (no purge job); only deleting their room removes
  them.
- **Rollback caveat:** rolling the Worker back to a build that predates `0013` shows soft-deleted chores
  again. Purge or restore them first.

## Notifications

Push notifications go through two self-hosted services (the `4irl-notifs` repo): a provisioning API
that creates a person's ntfy account and topic access, and an ntfy server that delivers the pushes. The
Worker talks to both; the browser only talks to the Worker.

**Routes** (`backend/src/routes/notifications.ts`, mounted at `/api/notifications` behind `accessAuth` +
`resolveUser`, so they are per-user, not household-scoped; identity is the Access-verified email, never
a request field; the per-household opt-in routes also take a membership-checked household id from the path,
see below):

| Route                          | What it does                                                                                                                                                                     | Statuses                                                                                                                                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                        | Returns `NotificationStatus`: `{provisioned:false, enabled:false}` with no row, else the full status (see ids below)                                                             | 200                                                                                                                                                                                                              |
| `POST /enable`                 | Existing row: flips `enabled` on, no provisioning. No row: calls the door's `provision`, saves the row, returns the status                                                       | 200; 429 door rate limit; 502 `Could not set up notifications` if provisioning fails                                                                                                                             |
| `POST /reset-password`         | Calls the door's `reset-password` and returns `{password}` (new phone or lost password)                                                                                          | 200; 409 `Notifications are not enabled` (no row or soft-off, no outbound call); 409 `Notifications are not set up…` (door 404 with `code` `person_not_in_app`, row deleted); 429 door rate limit; 502 otherwise |
| `POST /test`                   | Publishes a test push to the person's topic                                                                                                                                      | 200 (`data: null`); 409 not enabled; 502 `Could not send test notification`                                                                                                                                      |
| `POST /disable`                | Soft-off: sets `enabled = 0`, keeps the row so re-enable is a flag flip                                                                                                          | 200 (`{provisioned:true, enabled:false}`); 409 if never provisioned                                                                                                                                              |
| `GET /households`              | Lists every household the caller belongs to as `HouseholdNotificationOptIn` (`householdId`, `householdName`, `optedIn`), ordered by name; no opt-in row reads as `optedIn:false` | 200                                                                                                                                                                                                              |
| `PUT /households/:householdId` | Body `{optedIn: boolean}`: upserts the caller's opt-in for that household (`setHouseholdOptIn`) and returns the item                                                             | 200; 400 `Invalid household id`; 400 `Invalid optedIn`; 403 `Not a member of this household`                                                                                                                     |

**Per-household opt-in** (`GET`/`PUT /api/notifications/households[/:householdId]`, data access in
`backend/src/notifications.ts`, table `user_household_notifications`): a person chooses, per
household, whether they want notifications for it. It sits under the user-level switch, which stays
the master: default off (no row), Settings shows the household checkboxes `aria-disabled` with a hint
while the master is off, and turning the master off keeps the stored choices (the server saves a
choice whatever the master state). Nothing sends a notification from it yet (#94). Because these
routes are per-user, the household id comes from the path and membership is checked server-side:
`setHouseholdOptIn` is a membership-guarded upsert (`INSERT … SELECT … WHERE EXISTS` a
`household_members` row for `c.var.userId`, `ON CONFLICT … DO UPDATE`), so the check and the write are
one statement and a non-member gets 403 with no row written. Every read starts from
`household_members` and LEFT JOINs the opt-in table, so a row for a household the user is not in is
never listed or returned, and a membership removed between the PUT's write and its follow-up read also
gets 403. This is one of the two deliberate exceptions to
[tenant id never trusted from the client](#conventions-worth-knowing).

**Outbound calls** (all from the Worker, none from the browser):

- `POST {NOTIFS_DELIVERY_BASE_URL}/v1/apps/chores4irl/provision` (`backend/src/notifs-provisioning.ts`)
  with exactly `{email}`; returns `person_hash`, `token` and, only when it just generated one for that
  person, `password`. The `person_hash` is charset-guarded (`^[a-z0-9]+$`), and any shape surprise fails
  closed. A door 429 becomes our 429 `Too many attempts. Try again in <N> minutes.` and saves no row.
- `POST {NOTIFS_DELIVERY_BASE_URL}/v1/apps/chores4irl/reset-password`
  (`backend/src/notifs-reset-password.ts`) with exactly `{email}`; returns `password`. Door 429 becomes our
  429 (`Too many new passwords. Try again in <N> minutes.`); a door 404 whose JSON body has `code`
  `person_not_in_app` (other fields, including a missing `error`, are ignored, so a code-only body
  `{"code":"person_not_in_app"}` is accepted). The person is absent or holds no grant in this app; the
  door makes the two indistinguishable. chores4irl makes no set-password or deprovision call. A
  matching 404 deletes the caller's `user_notifications` row (`deleteProvisioning`) and returns 409
  `Notifications are not set up. Turn them on again.`, after which the next `/enable` provisions again
  (the modal re-fetches status and drops to the off state). Any other 404 (bare, wrong or non-string
  code, the old text-only `{"error":"user does not exist"}` body, wrong URL; `error` text is never
  matched) keeps the row and is a 502 `unexpected_status:404`. Any other non-2xx, timeout, network error, or
  200 without a non-empty `password` becomes our 502 (`Could not generate a new password`), with the
  reason (`door_auth_rejected`, `door_unavailable`, `unexpected_status:<n>`, `timeout`, `network`,
  `missing_app_key`) in the log. `<N>` is the door's `Retry-After` in whole minutes (rounded up); the route
  also sets a `Retry-After` header, and with no usable header the text says `in an hour`.
- Both go through one helper, `doorFetch` (`backend/src/notifs-door.ts`), which sends
  `Authorization: Bearer <NOTIFS_APP_KEY>` (the app's `dak_` key), a 10 s timeout, and
  `CF-Access-Client-Id` / `CF-Access-Client-Secret` (a Cloudflare Access service token) only when the id is
  non-empty (local dev has no Access gate). An empty `NOTIFS_APP_KEY` makes no outbound call at all (fail
  closed, reason `missing_app_key`). `mapDoorStatus` is the one status-to-reason mapper.
- **Provision timeout recovery:** provision is not idempotent and returns the password only on the call
  that generated it. If it times out after the door completed it, `/enable` returns 502 and saves no row;
  retrying `/enable` succeeds without a password and Settings shows "set up". The person then uses
  "Generate a new password".
- `POST /v1/messages?wait=8` (`backend/src/notifs-test-send.ts`, `sendTestNotification`) for the
  "Send test notification" button, through the same `doorFetch` (Bearer `dak_` key plus Access headers).
  The body is a recipient send (`to.recipient = <person_hash>`, channel `all`, a per-click
  `idempotency_key`, and `display` title/body/url), which lands on the person's `chores4irl-<hash>-all`
  topic. The door waits up to 8 s for the first delivery attempt, so the call uses a 12 s timeout (the one
  exception to the shared 10 s). Success is reported only when the message status is `delivered`; `dead`,
  `partial`, `unrouted`, `release_failed` and `pending` are each a 502 with their own log reason. A
  `pending` result is reported as a failure even though the door may still retry and the push may arrive
  after the user was told it failed. A 422 (`no_publisher`) means the app has no sealed ntfy publisher on
  the door yet; that is a one-time mint on the notifications side and a prerequisite for the test send.
  The app holds no ntfy publisher token of its own.

**Ids** (all derived from `person_hash`, so only the hash is stored):

- App id `chores4irl` (`NOTIFS_APP_ID`, a code constant in `notifs-ids.ts`, not a wrangler var).
  It must match `^[a-z0-9][a-z0-9_]{0,62}$`.
- Topic `chores4irl-<hash>-all` (`personTopic`), the person's catch-all subscription for this app.
- Username `u_<hash>` (`ntfyUsername`): one ntfy account per person across **all** 4IRL apps, so it has
  no app id in it. A person already set up through another app only subscribes to this app's topic.
- `setupUrl`: built by the server in `provisionedStatus` from `NOTIFS_SETUP_BASE_URL` plus
  `?app=chores4irl&user=u_<hash>&name=Chores4irl`, so the app id has one source; `&return=<NOTIFS_RETURN_URL>`
  is appended when that var is non-empty. The Settings modal's
  "Set up the ntfy app" button and QR code both use it. `NotificationStatus` also carries `server` (the
  `NTFY_BASE_URL` origin), `topic`, `subscriberToken` and `username`.

**The generated password** is shown once and never kept. 4irl-notifs generates it; the Worker passes it
through on the **first** `POST /enable` (as an extra `password` field on the response; the re-enable
path never carries one) and on `POST /reset-password`. It is never written to D1 (`saveProvisioning`
receives only the hash and token), never logged (the log lines omit it), and lives in the browser only in
React state in `SettingsModal.tsx` until the modal closes or notifications are disabled. Every
`/api/notifications/*` route responds with `Cache-Control: no-store` (the status payload also carries the
subscriber token), applied by the `noStore` middleware (`middleware/no-store.ts`) registered in `app.ts`
**ahead of** auth so 401s, 409s, 429s and 502s carry it too.

**4irl-notifs version dependency:** `/enable`'s one-time password pass-through and
`POST /api/notifications/reset-password` require a 4irl-notifs version that supports the optional
`password` field on `/v1/provision` and `/v1/reset-password`; an older upstream degrades to a 502
("Could not generate a new password") and a first enable with no password shown.
Person-absent detection on reset-password also needs a 4irl-notifs build with the `code` field (issue
#237 / PR #238); an older build degrades to a 502 with the row kept.

**Config** (`backend/wrangler.toml` `[vars]`, plain hostnames, not credentials):
`NOTIFS_DELIVERY_BASE_URL` (the delivery-api front door, `https://notifs-delivery.4irl.app`),
`NTFY_BASE_URL` (ntfy host), `NOTIFS_SETUP_BASE_URL` (shared ntfy-app setup page), `NOTIFS_RETURN_URL` (this app's origin, sent as
the setup link's `return`; empty omits it); `backend/.dev.vars`
overrides them locally (`.dev.vars.example`). **Secrets** (`wrangler secret put`, blank or fixture values
in `.dev.vars` locally): `NOTIFS_APP_KEY` (the app's `dak_` key),
`NOTIFS_DELIVERY_ACCESS_CLIENT_ID`, `NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET` (the service token for the
door). The `Deploy Worker` CI step supplies all three on every main deploy.

**App identity:** 4irl-notifs identifies each app by its own delivery key. The production deploy's
`Exchange notifs app key` step (see CI/CD pipeline) requests it through GitHub OIDC. The identity is
bound to the repository, the workflow file `.github/workflows/ci.yml`, `refs/heads/main` and no
environment, so renaming that workflow file needs the operator to unbind and re-approve. The first run
files a pending request that the operator approves in the admin UI. The Worker reads the key as the
`NOTIFS_APP_KEY` secret, which `deploy-backend` rewrites on every main deploy; if it is ever unset the
Worker fails closed (`missing_app_key`, no outbound call). At most 20 requests may be pending at once, a
pending request expires after 7 days without a refresh (the next push to main files it again), and each
green run issues a new key that supersedes the previous one (the old key works for 24 hours).

**Second app identity, `chores4irlbackup`:** the hub keeps one binding per app id, and every exchange
supersedes the app's previous key, so the weekly backup cannot reuse `chores4irl` (bound to `ci.yml`;
reuse would kill the Worker's `NOTIFS_APP_KEY` a day after each run). The backup alert therefore has its
own app id, bound to the repository, `.github/workflows/d1-backup.yml`, `refs/heads/main` and no
environment. Its manifest is `.notifs/manifest.json`: one runtime-form (no URL) `health` destination,
`chores4irlbackup_ops`, and a `backup` route to it. The `lint` job in `ci.yml` lints the manifest
offline with the pinned 4irl-notifs tooling (`make lint-manifest NOTIFS_SRC=<checkout at the pin>`
locally). The manifest is applied by the dispatch-only `notifs-apply` job of `d1-backup.yml`
(`target: notifs-apply`, from `main` only; the only job in that workflow with `id-token: write`, and it
runs in its own concurrency group so it cannot displace a pending backup). One-time sequence: run
that dispatch (it files a pending binding request), approve the binding in the 4irl-notifs admin UI, run
it again to apply the manifest, then paste the webhook URL into `chores4irlbackup_ops` in the admin UI.
The failure alert now sends through the hub (see "Failure handling" above); the
`D1_BACKUP_ALERT_WEBHOOK` repo secret is retired.

Migration `0014_clear_stale_user_notifications.sql` cleared the dead `user_notifications` rows left by
the 2026-11-05 hub wipe.

## Environments in detail

### Local dev

Run via the `run-dev` skill (`/run-dev`) or `npm run dev` from the repo root, which runs three processes
concurrently:

Ports are env-driven through `scripts/ports.mjs` (defaults < `<repo>/.worktree.env` < `TT_*_PORT` env),
with the defaults below; a worktree gets its own set (see [`docs/worktrees.md`](docs/worktrees.md)).

1. `e2e/jwks-server.mjs` on `:8790` (`TT_JWKS_PORT`) — serves a fixture JWKS so the backend can verify
   locally-signed test JWTs without a real Cloudflare Access tenant.
2. `wrangler dev` (backend) on `:8787` (`TT_BACKEND_PORT`), launched via `scripts/dev-backend.mjs` — real
   Hono app, Miniflare-local D1.
3. `vite` (frontend) on `:5173` (`TT_FRONTEND_PORT`) — proxies `/api/*` to the backend port; if `VITE_DEV_ACCESS_JWT` is set
   (`frontend/.env.development.local`, gitignored), the dev proxy injects it as
   `Cf-Access-Jwt-Assertion` on every proxied request so a normal browser tab "just works" without a real
   Access login.

Config: `backend/.dev.vars` (gitignored, copy from `.dev.vars.example`) supplies fixture values for
`ACCESS_JWKS_URL` (pointed at the local `:8790` server), `ACCESS_AUD`, and Cloudflare-API-adjacent
secrets that are never exercised for real locally. When ports come from `.worktree.env` or env, the
backend launcher overrides `ACCESS_JWKS_URL` with `--var` to match the resolved JWKS port.

`make test-e2e` no longer reuses a running `make dev` stack on the same ports (`reuseExistingServer` is
now false): stop the dev stack first, or run e2e from another worktree.

Minting a dev JWT for a specific user: `npm run dev-jwt --workspace backend -- <email>` (signs with the
same fixture key `jwks-server.mjs` serves). Creating a brand-new local household+admin:
`npm run bootstrap-admin --workspace backend -- "<household name>" <email>`.

### Production

- **Backend**: pending D1 migrations are applied, then deployed via `wrangler deploy` from `backend/`
  (GitHub Actions `deploy-backend` job; see [Database (D1)](#database-d1)).
  Routes `chores.4irl.app/api/*` to the Worker (`wrangler.toml`'s `routes` block) — there's no separate
  workers.dev URL in normal use.
- **Frontend**: built (`vite build`) then deployed via `wrangler pages deploy dist
--project-name=chores4irl-frontend` (GitHub Actions `deploy-frontend` job).
- **Secrets** (`ACCESS_AUD`, `CF_ACCOUNT_ID`, `ACCESS_POLICY_ID`, `CLOUDFLARE_ACCESS_API_TOKEN`) are set
  via `wrangler secret put <NAME>` directly against the Cloudflare account — never committed, never in
  `wrangler.toml`. `ACCESS_JWKS_URL` is a plain `[vars]` entry since it's a public-by-design endpoint.
- **One-off admin scripts** (`bootstrap-admin`, `seed-mock-chores`) can target production D1 by running
  with `WRANGLER_ENV=production` — `wrangler dev` and the test suite never set this, so they can't
  accidentally touch it.
- D1's `[env.production]` block in `wrangler.toml` pins `remote = true` for that binding — this is what
  lets those scripts reach the real database instead of a local emulated one.

### Preview deployments (and why they can't hit the real API)

Every PR except Dependabot's gets a Cloudflare Pages preview at a per-branch `*.pages.dev` URL
(`deploy-preview` CI job, commented onto the PR; skipped for `dependabot[bot]` because Dependabot runs
get no repo secrets, so no `CLOUDFLARE_API_TOKEN`). These deliberately serve **mock data** (`frontend/src/utils/mockApi.ts`), not
the real backend: Cloudflare Access's cross-app SSO redirect flow only works for real browser
navigation, not `fetch()`-initiated requests, so a preview origin can't be authenticated against the
production Access app regardless of CORS config (verified live, not just theorized — see the comment in
`frontend/src/utils/api.ts`). `isPreviewDomain()` detects `*.pages.dev` and routes all `apiFetch` calls
through `mockFetch` instead.

## CI/CD pipeline

`.github/workflows/ci.yml`, one file, all jobs. Runs on every PR (`opened`/`synchronize`) and every push
to `main`.

```
lint          (actionlint via `make lint-actions` + eslint + prettier --check + scripts tests) ─┐
test-backend  (vitest, real Miniflare D1)                                                      ─┤
test-frontend (vitest, jsdom)                                                                  ─┤
test-e2e      (playwright; 20 min job timeout)                                                 ─┤
                                                                                                ├─→ deploy-backend   (main push only: notifs key exchange, d1 migrations apply, then wrangler deploy + secrets)
                                                                                                └─→ deploy-frontend  (main push only: wrangler pages deploy)

lint + test-frontend ──→ deploy-preview  (PR only, not dependabot[bot]: pages deploy --branch=<head>, comments URL on PR)
```

- The four check jobs have no `needs`, so they run at once and a PR takes as long as its slowest job. Both
  production deploy jobs therefore list all four in `needs`; `ci-workflow.test.mjs` fails if a check job is
  missing there.
- The check and preview jobs restore an installed `node_modules` from the Actions cache (keyed on the
  lockfile and the `package.json` files) and run `npm ci` only on a miss; the steps are shared through YAML
  anchors defined in the `lint` job. The production deploy jobs always run a clean `npm ci`. `test-e2e` runs
  in Playwright's prebuilt image, which ships the browsers and WebKit's system packages. When bumping
  `@playwright/test`, update the image tag and digest in `ci.yml` too; `ci-workflow.test.mjs` fails if the
  versions differ.
- `deploy-backend`/`deploy-frontend` only run on a **push to `main`** (i.e. after a PR merges), and only
  after all four check jobs pass — that's the full gate for a production release.
- `deploy-preview` runs on **every PR except Dependabot's**, gated by the cheaper `lint` + `test-frontend`
  jobs only (not the full e2e suite) — it's not production, so it doesn't need production's bar, and this
  keeps the preview link showing up quickly for reviewers. It is skipped when `github.actor` is
  `dependabot[bot]`: Dependabot-triggered runs get no repo secrets (no `CLOUDFLARE_API_TOKEN`), so the
  deploy would only fail. Nothing `needs:` this job, so the skip cascades nowhere.
- All jobs pin third-party Actions to a commit SHA (not a tag) — check `.github/dependabot.yml` for how
  those get bumped. The `notifs-app` pin follows a 4irl-notifs commit with no release tag, so Dependabot
  cannot bump it and it is updated by hand when the action changes. The pin is `69e5fd608e9377682007b9cdebe5e479a91bbca1`
  (4irl-notifs main @ 69e5fd6, the runtime-form tooling); a `ci-workflow.test.mjs` test keeps every
  `4IRL/4irl-notifs` ref in `ci.yml` and `d1-backup.yml` on one identical sha. The `lint` job sets up Go and runs
  `make lint-actions` (actionlint v1.7.12; `make lint` includes it). `make lint-manifest NOTIFS_SRC=<checkout at the pin>`
  lints `.notifs/manifest.json` and refuses a checkout whose HEAD differs from the pin.
- `deploy-backend` starts with an `Exchange notifs app key` step (`id: notifs`, right after
  `Install dependencies`, before the D1 steps). It uses the pinned `4IRL/4irl-notifs` `notifs-app`
  composite action to trade a GitHub OIDC token for the app's `dak_` delivery key. `deploy-backend` is the
  only job with `id-token: write` (its job-level `permissions` block replaces the top-level one, so
  `contents: read` is restated) and must never gain an `environment:`, which would break the binding.
  The step is **fail closed** (no `continue-on-error`, no `if`): the exchange now gates every backend
  deploy and migration, so a pending or revoked binding fails `deploy-backend` until the operator
  approves it in the 4irl-notifs admin UI, hotfixes included. The key is passed to `Deploy Worker`
  (wrangler-action `secrets:`) and stored as the `NOTIFS_APP_KEY` Worker secret, rewritten on every main
  deploy. Each exchange supersedes the previous key, which keeps working for 24 h, so if a run fails
  between the exchange and the deploy it must be re-run within 24 h. Repeated failures compound: two or
  more failed deploys inside 24 h after an exchange supersede the key twice, which can leave the stored
  `NOTIFS_APP_KEY` revoked (the Worker then gets door 401s) until a deploy goes green. The exchange sits
  before the D1 steps on purpose, so a hub outage blocks the deploy rather than shipping a Worker that
  cannot authenticate. **Break-glass when the hub is down** and a deploy is urgent: apply migrations with
  `make migrate-remote`, then deploy the Worker by hand (`npx wrangler deploy` in `backend/`); the old
  `NOTIFS_APP_KEY` secret stays in place, so push notifications keep their last key, and once the hub is
  back a green main deploy replaces it. If the key was revoked, put a fresh one with
  `npx wrangler secret put NOTIFS_APP_KEY` (from a successful exchange). After the operator approves a
  pending binding, re-run the failed `deploy-backend` job.
- CI secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `NOTIFS_DELIVERY_ACCESS_CLIENT_ID`,
  `NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET` (GitHub Actions repo secrets, not visible in any file here). The
  `NOTIFS_DELIVERY_*` pair is the Cloudflare Access service token `chores4irl → notifs-delivery` used by
  the `Exchange notifs app key` step, and `Deploy Worker` also writes the pair as Worker secrets of the
  same names, which the Worker reads for door calls. The old Worker secrets `NOTIFS_CF_ACCESS_CLIENT_ID`,
  `NOTIFS_CF_ACCESS_CLIENT_SECRET` and `NTFY_PUBLISHER_TOKEN` are retired: nothing reads them, they were
  deleted from the production Worker on 2026-11-26, and the old ntfy publisher token was revoked on the
  4irl-notifs side (admin "Revoke & re-mint").
  `CLOUDFLARE_API_TOKEN` now also needs D1 edit scope for the migration and Time Travel steps (an
  out-of-repo prerequisite: update the token in the Cloudflare dashboard).
- The separate scheduled workflow `.github/workflows/d1-backup.yml` (weekly encrypted export to R2, see
  [Weekly backup export](#weekly-backup-export-secondary-copy)) adds the secrets `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY` (a bucket-scoped R2 token, separate from the deploy token), `D1_BACKUP_PASSPHRASE`
  (the failure alert goes through the notification hub with the existing `NOTIFS_DELIVERY_ACCESS_CLIENT_ID`
  and `NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET` secrets; the old `D1_BACKUP_ALERT_WEBHOOK` secret is retired
  and can be deleted). `ci.yml` is unchanged.

## Testing

| Layer                         | Tool                                                                              | What it actually exercises                                                                                                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backend unit/route tests      | Vitest + `@cloudflare/vitest-pool-workers`                                        | Real Miniflare Workers runtime + real (in-memory) D1 per test — not mocked bindings                                                                                                                                                                          |
| Frontend unit/component tests | Vitest + `@testing-library/react` + jsdom                                         | Component behavior; `fake-indexeddb` stands in for the cache's IndexedDB usage                                                                                                                                                                               |
| End-to-end                    | Playwright (`e2e/`; `chromium` runs every spec, `webkit` only `webkit-*.spec.ts`) | Full stack against `vite preview` (a built static server, not `vite dev` — avoids cold-start JIT flakiness) + a real local Worker + the fixture JWKS server. Own JWT signing helper (`e2e/sign-jwt.ts`), separate from the frontend dev-JWT convenience flow |

Run: `npm run test:backend`, `npm run test:frontend`, `npm run test:e2e` (root), or `npm test` inside
either workspace. `backend`'s `test` script runs `wrangler types` first — regenerates `Env` from
`wrangler.toml` before typechecking against it. The `webkit` Playwright project needs the WebKit
browser installed locally: run `npx playwright install webkit` (add `--with-deps` on Linux where sudo
is available).

## Chore ordering

`orderChores` (`frontend/src/utils/choreSort.ts`) sorts the chore list by status colour, not by a
single score. `classifyStatus` (`utils/choreBarMath.ts`) puts each chore in a red, orange or green bucket,
and the timer bar uses the same function and the same `daysSinceInZone` helper, so colour and order agree.

- **Fold quotas.** The first `SORT_FOLD` (8) slots are filled by quota (red 4, orange 2, green 2). Badly
  overdue reds take extra slots from orange first, and unused slots cascade to the other buckets.
- **Urgency weights the sort only.** A chore's `urgency` scales its weighted overdue rank among reds; it
  never changes the colour.
- **Not monotone in colour.** The output is the fold followed by the tail, so the list can run red,
  orange, green in the fold and then red again in the tail. The UI shows no divider.
- **Stable snapshot, filtered after.** `ChoresView` sorts ALL chores once into an id snapshot
  (`snapshotOrder` / `applyOrder` in `frontend/src/utils/choreOrder.ts`); the room, search and status filters
  only restrict that global order, so rows never jump on complete, edit, delete or filtering. It re-snapshots on
  first load (or the first applied list after a 403 clear, which resets the snapshot to null), on a
  stale-to-fresh load when the snapshot came from the cache, at household midnight, and on a timezone
  change; a household switch remounts the view. Chores created since (including pending temp-id creates)
  are appended in array order until the next re-snapshot. A [live refresh](#live-refresh) follows the same
  rules: it never re-sorts a fresh snapshot, and only the stale-to-fresh recovery re-sort applies, as on
  reconnect.
- **Server copy.** `backend/src/chore-due.ts` (`computeChoreStages`) turns a chore and its household time
  zone into the instants at which the chore turns due soon, due and overdue (household-local starts of
  day). It must follow the client rule above (`classifyStatus` and `daysSinceInZone`); a parity test
  (`frontend/src/utils/choreDueParity.test.ts`) enforces that. It returns `null` for never-due chores and bad data, and
  its caller must log a `null` for a positive finite frequency.
- **Tuning.** Constants live in `frontend/src/assets/constants.ts` (`SORT_FOLD`, `SORT_BASE_QUOTA`,
  `SORT_PRESSURE_THRESHOLD`, `SORT_URGENCY_MULTIPLIER`). They are first guesses, to be tuned on real data.

### Status filter and idle reset

- **Buckets.** `choreStatusBucket` (`utils/choreStatusCounts.ts`) gives each chore one bucket: done (completed
  today in the household's zone, whatever its colour), due soon (orange) or overdue (red); other green chores
  have none, so no segment shows them. The strip counts and the filter (`useStatusFilter`) use the same
  function, so a segment's count is the number of rows it shows.
- **AND-ed, counts before the filter.** The status filter applies after the room and search filters, and the
  counts are taken from the room-and-search result before the status filter, so the other segments keep
  their counts while one is active.
- **Single-select toggle.** Each non-zero segment is a `button` with `aria-pressed`; tapping one selects it,
  tapping the active one clears it, and selecting another switches. The active fill gets a white ring and a
  faded-white overlay; the inactive fills fade their background (`/50` to `/20`), not their text, so their
  counts stay legible. Each button takes its fill's rounding (first shown segment left, last right), so the
  focus outline matches the fill. With every count 0 and no filter active, the strip shows one full-width,
  non-interactive "0" pill.
- **The active segment persists at 0.** It stays rendered (and takes the full width if every count is 0)
  when its chores leave the bucket, so it can still be tapped to clear; clearing a zero-count segment moves
  focus to the view's focus sentinel. Rows leave the list at once, with no exit animation.
- **Clearing.** Adding a chore clears the filter (so the new row is visible), and the no-match empty state's
  "Show all chores" clears both the query and the filter. The filter lives in `Layout` (`App.tsx`), so it
  survives `/admin`, and is never persisted.
- **Idle reset.** `useIdleReset` (`hooks/useIdleReset.ts`) calls Layout's `handleIdle` after 5 minutes
  (`IDLE_RESET_MS`) with no user input, measured by the wall clock; if the clock goes backwards it starts a
  fresh full timeout instead of waiting out the jump. Only `pointerdown`, `keydown`, `wheel`, `touchstart`
  and `input` on `window` count as activity, so the live-refresh poll and focus re-pull never
  postpone it. A deadline that finds a modal open (`isModalDialogOpen()`) skips the reset and waits a full
  timeout again. On `visibilitychange` to visible and on `pageshow` it checks the deadline at once, so a
  reset missed while the page was hidden or frozen catches up. It re-arms before calling back, so a throwing
  callback cannot stop it. `handleIdle` sets the room to All, clears the query and the status filter (a
  no-op when they already are), never navigates, and blurs only the chore search input, so the soft
  keyboard closes. The reset is not persisted.
- **Accepted focus edge.** A reset that unmounts a focused status control (a zero-count active segment)
  drops focus to `body`; so does a refresh or midnight tick that empties a focused, inactive segment.

## Offline behavior (frontend)

Not a full offline-first app — see [`TRADEOFFS.md`](TRADEOFFS.md) for the honest ceiling here (Workers/D1
mean this can never be offline-_capable_, only offline-_tolerant_). Two mechanisms:

- **`outbox/`** — chore create/edit/complete/delete actions queue in `localStorage` (not IndexedDB) when a
  write fails, and replay when connectivity returns (`useOutbox.ts`). Conflict handling: completions
  merge by latest timestamp rather than rejecting (see commit `8013e84`). Permanent 4xx rejections are
  dropped from the queue, while 401/403/408/429/5xx and a non-JSON 2xx keep the entry and stop the flush
  pass (`FlushResult.status` is additive/optional). `Outbox.remove(id)` cancels a queued entry (returns
  false for an unknown id or an entry mid-send, tracked by a counted in-flight set; a removed entry is
  never sent by a flush already underway). `Outbox.isFlushing()` is true while any flush pass runs (a
  depth counter, because passes can overlap), and `subscribeFlushing(listener)` fires on its false-to-true
  and true-to-false edges; [live refresh](#live-refresh) defers on both, and on queued entries.
- **Mutation feedback (`common/Toast.tsx`, state in `ChoresView`)** — a one-at-a-time bottom-centre toast
  reports every chore mutation outcome. Green (auto-dismiss, 4 s) after the server confirms; red and
  sticky on failure, with the optimistic change rolled back (an edit or complete that gets a 404 removes
  the chore rather than restoring a ghost); neutral (~6 s) "Saved offline" when a write is queued, which
  never replaces a standing error toast. A non-JSON or non-2xx response is a failure, not "offline", so it
  is no longer queued in the outbox. Failed add/edit input is not restored (the modal has already closed).
  A failed outbox flush shows an error toast, and the chore list is refetched only when a queued entry was
  permanently dropped. A pass with both a dropped and a kept entry shows one combined toast. A 409 on a
  mutation with no conflict handler rolls back and shows the error toast. Copy is the app's own text,
  never the backend `error` string. `showToast(tone, message, action?)` returns whether the toast was
  shown. **Toast action:** a success/neutral toast may carry an `Undo`/`Redo` button (plus the Dismiss
  button and an `sr-only` shortcut hint: "Press Ctrl+Z to undo" / "Press Ctrl+Shift+Z to redo") and then
  stays 8 s instead of 4/6 s. The countdown pauses while the pointer or focus is on the card (including a
  card that mounts under a resting pointer, checked via `:hover`), while a modal is open (`paused`; both
  buttons `disabled`), while the tab is hidden, and while an Undo/Redo request is in flight (`holding`;
  action button `aria-disabled`). Hover/focus/`holding` pauses are bounded by a 30 s total cap; a
  restart after a pause is a full interval. If the action is removed from the standing toast (same id),
  all pause state resets and the plain 4/6 s interval restarts. Error toasts never carry an action.
  **Undo record (`undoRef` in `ChoresView`):** one remembered action (`kind`, `choreId`, before/after
  payloads, `currentVersion`, `outboxEntryId`, `cancelled`, `phase`, `toastId`, `inFlight`), armed only
  when the toast carrying the action was actually shown and only for a real (positive) id. A successful
  online complete/edit arms it (Undo = versioned `PUT` of the pre-action snapshot at the version the
  previous response returned; a 409 shows "Can't undo — someone changed it", never the edit dialog); an
  offline-queued one arms it with the outbox entry id (Undo cancels the entry via `outbox.remove` and
  sends nothing; if the entry is mid-send it shows "Can't undo yet — still syncing"). Undo/Redo never
  append to the outbox. `clearUndo()` (also strips the action from the standing toast) runs at the start
  of every mutating handler, whenever any other toast replaces the toast, on dismiss/expiry, on every
  error toast, when a flush removes the armed entry, and when `refetchChores`/`load` apply a list while
  the record is still the one they captured (`forToastId`; a newer record survives). An Undo request is
  single-flight; if its record was invalidated meanwhile it applies data only and shows no toast
  (`runMutation`'s `isToastAllowed`, checked at response time), and the toast holds its interval while the
  request is pending (`holding`, bounded by the 30 s cap). The 403 revocation branches of
  `refetchChores`/`load` clear the record too. `cancelled` is true only after Undo cancelled an
  offline-queued entry (Redo, Step 5, branches on it). **Delete** also arms it (`kind: 'delete'`, no
  version stored): Undo online is `PATCH /api/chores/:id/restore` (the row is rebuilt from `choreId` +
  `beforePayload`, re-inserted optimistically at its snapshot position, then replaced by the response;
  a 404 shows "Couldn't restore — that chore no longer exists"); a queued delete is cancelled via
  `outbox.remove` and the row comes back with its pre-delete version (`deletedVersionsRef`). A delete
  answered with 404 arms nothing. **Keyboard shortcut:** a `document` `keydown` listener in `ChoresView`
  runs the same `applyUndoStep` as the button: `Ctrl/Cmd+Z` undoes, `Ctrl/Cmd+Shift+Z` and `Ctrl+Y`
  redo, with exact modifiers (no Alt; Ctrl+Y is Ctrl alone), `event.key` matched case-insensitively, and
  key-repeat / IME-composing events ignored. It is ignored (no `preventDefault`, so the browser's own
  shortcut runs) when no record is armed in the matching phase, when the target is an
  `input`/`textarea`/`select`/contenteditable, or when a modal is open (`modalOpen`, or any
  `[role="dialog"][aria-modal="true"]` in the DOM, checked by `isModalDialogOpen()` in
  `utils/openDialog.ts`; every modal carries those attributes, the admin modals included).
- **`cache/choresCache.ts`** — last-known chore list cached in IndexedDB so the view isn't blank while
  offline; paired with the PWA service worker (`vite-plugin-pwa`, `workbox` config in `vite.config.ts`)
  for asset caching.

The service worker's `NavigationRoute` serves the cached `index.html` shell for offline navigations, but
its `navigateFallbackDenylist` (`vite.config.ts` workbox block: `/^\/cdn-cgi\//`, `/^\/api\//`, `/^\/auth\//`)
excludes recovery paths from that fallback. `/^\/cdn-cgi\//` and `/^\/api\//` cover the live Access-challenge
and API surfaces; `/^\/auth\//` is a **forward-looking reservation** for the planned Tier 5 session endpoint
(`/auth/login`) — no route lives under `/auth/` yet, but denylisting it now means that endpoint is already
excluded from the shell fallback the day it lands. Excluding these lets a real top-level navigation reach the
network so **Cloudflare Access can re-authenticate** — without the denylist the SW would answer every
navigation (including a re-auth attempt) with the stale shell, pinning the app in an offline/expired state
that a reload can't escape. The denylist is a hard requirement for the ITP offline-recovery fix; see the
`safari-itp-offline-recovery` plan. (Note that the Retry button reaches the network by unregistering the SW +
clearing caches before navigating, since `/` itself is deliberately not denylisted.)

### Recovering a stuck/stale client (runbook)

Because this is a PWA (`registerType: 'autoUpdate'`, so the built `sw.js` sets `skipWaiting` + `clientsClaim`),
an already-installed client keeps running the **previous** service worker until the browser detects and
activates the new one — normally a reload or two after a deploy. A private/incognito window has no prior SW,
so it always loads the newest version immediately; a mismatch between the two is the tell-tale sign of a
stale SW, not a broken deploy.

**Worst case — reloading "keeps coming back":** a device that has the old SW **and** an
ITP-evicted Access session at the same time can get stuck — the old SW serves the old cached shell, so reloads
never pick up the fix. The steady-state fix (the Retry button, honest 401/403 states) can only take over once
the new SW is active, so an affected device needs a **one-time** manual storage clear:

- **iOS Safari:** Settings → Safari → Advanced → Website Data → search `4irl` → swipe-delete every match
  (`chores.4irl.app`, `4irl.app`, `urls4irl.cloudflareaccess.com`) → fully close Safari → reopen
  `chores.4irl.app` (fresh Access login + new SW).
- **Installed to Home Screen (standalone PWA):** also delete the Home-Screen icon and re-add it after the
  Website Data clear — the standalone instance keeps its own sticky worker.
- **Android Chrome:** site settings → `chores.4irl.app` → Clear & reset (or long-press the icon → App info →
  Storage → Clear storage).

Once the new SW is active on a device this is never needed again: an evicted session simply shows the **Retry**
button, and one tap runs the SW-teardown + Access re-login for you.

**Reproducing an evicted session to verify the recovery UX** (do **not** clear Website Data — that removes the
cached app + SW you need present): (1) warm the app, then Airplane Mode + reload → the gray offline banner;
(2) warm the app, visit `https://urls4irl.cloudflareaccess.com/cdn-cgi/access/logout` (invalidates the session
but leaves the cache/SW), return to `chores.4irl.app` → the amber "session expired — tap Retry" banner → tap
Retry → re-auth; (3) temporarily shorten the Access application's Session Duration in Cloudflare Zero Trust
(revert afterward).

## Live refresh

A device shows other members' chore changes without a reload. `useChoreRefresh`
(`frontend/src/hooks/useChoreRefresh.ts`) owns the triggers and gates; `ChoresView` supplies the re-pull
(`refreshRef`, which runs `load()` in refresh mode) and the holds.

- **Triggers.** The page becoming visible (`visibilitychange`), window `focus`, and a poll every 30 s
  (`LIVE_REFRESH_INTERVAL_MS`) while the page is visible. The interval is cleared while hidden; becoming
  visible re-pulls at once and restarts it. Nothing fires while `navigator.onLine` is false: reconnect keeps
  the existing `online` → `load()` path. Refresh is **single-flight**: a trigger while a re-pull is in flight
  is dropped, so a focus plus `visibilitychange` pair costs one GET. After unmount every trigger is ignored.
- **Holds.** `acquireHold`/`releaseHold` are ref-counted. Holders: an open form, settings or conflict dialog
  (`modalOpen`), the Android row delete confirm (`ChoreTimerBar`'s `onDialogOpenChange`, threaded through
  `ChoreList`, which releases on close and on unmount), every write from its optimistic apply until the
  request settles (`mutate()`), and a connectivity `load()` (mount or `online`) while it runs, since it shares
  the refresh's generation and either could otherwise overwrite the other. A trigger that fires while held is
  remembered and runs **once** when the last hold releases.
- **Apply-time epoch check.** Each `acquireHold` bumps an epoch. A refresh applies a list only if the epoch is
  unchanged and no hold is held when the response lands; otherwise it returns `'deferred'` with no state
  change and re-pulls after the last release. So an open form's `baseVersion` never moves under it, even
  against a re-pull already in flight when it opened. Any list `load()` applies (refresh or reconnect), like
  `refetchChores`, clears `editingId`/`conflictChoreId` for a chore that is gone, so a form never outlives its
  chore (saving a chore deleted elsewhere still gets the 404 path; one edited elsewhere gets the 409 conflict
  dialog).
- **Outbox deferral.** While `outbox.isFlushing()` or any entry is queued (`getEntries().length > 0`), a
  trigger is deferred; it re-checks on both outbox channels (`subscribeFlushing`, `subscribe`) and re-pulls
  once after the queue drains, only if a trigger was deferred. Downside: a queue stuck on a kept error blocks
  live refresh on that device until the queue drains (the next `online` event or a reload only retries the
  flush; entries persist in `localStorage`) or an Undo cancels the entry.
- **Refresh mode of `load()`.** It passes no undo toast id, so a refresh never clears a live Undo. A failure
  keeps the list on screen and raises the amber banner (never `renderFromCache`); when a later refresh
  clears the banner, focus moves off Retry to "+ Add Chore", as on reconnect. A failed cache write after an
  applied list is ignored. A current 401 pauses every trigger until the next successful connectivity load
  (`handleOnline` sets `online` whatever its outcome, so that failure shows Retry, not the offline banner).
  Any current 403, from `load()` or `refetchChores`, runs the existing revoke cascade and latches refresh off
  for the life of the view; the household remount resets it. A refresh's own 403 drops any live Undo; the
  other two clear it only if it is the record they started under.
- **Rooms.** Each applied refresh also calls `reloadRooms` (`useRooms` in `App.tsx`, passed to `ChoresView`
  as `onRefreshRooms`), so pause, latch, hold and deferral gate it too. A failed reload keeps the current
  rooms (only the mount fetch falls back to `rooms-cache-v1`); only the latest request of a mounted Layout
  applies. Rooms are not held for an open form: it keeps its own `roomId` and the backend rejects a room that
  is gone. If a reload drops the selected room (or leaves no rooms), Layout falls back to All. The
  [idle reset](#status-filter-and-idle-reset) is a second path that sets the room to All.
- **Accepted edges.** A refresh already in flight at a household switch can write the old household's list to
  the shared chores cache, even after a revocation just cleared it, and until the new view's next fresh load
  an offline or failed load there renders that old list from the cache; the next fresh load heals it. A 409
  save has a sub-frame window between the write's hold release and the conflict dialog's hold in which a
  catch-up GET can land; "Keep editing" then reopens the form with the server values. `apiFetch` has no
  timeout, and the outbox sends without one either, so a request that never settles holds (a write), keeps
  single-flight set (a refresh) or keeps `isFlushing()` true (a flush, deferring every trigger) until the
  browser's own network timeout.
- **Load.** One `GET /api/chores` plus one `GET /api/rooms` per visible device every 30 s, about 5,760
  Worker requests a day for a device left open, every read scoped by `household_id`.

## Where to look for X

| I need to...                                                                                | Look at                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand the whole backend's route/middleware shape at a glance                           | `backend/src/app.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Add or change an API endpoint                                                               | `backend/src/routes/<resource>.ts` + its data-access sibling (e.g. `backend/src/chores.ts`)                                                                                                                                                                                                                                                                                                                                                                                         |
| Change auth/JWT verification behavior                                                       | `backend/src/middleware/access-auth.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Change how household scoping/switching resolves                                             | `backend/src/middleware/household-scope.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Change global admin status/gating or the all-users directory                                | `backend/src/middleware/require-global-admin.ts`, `backend/src/admin-users.ts`, `backend/src/routes/admin.ts`, `frontend/src/components/admin/UsersDirectory.tsx`                                                                                                                                                                                                                                                                                                                   |
| Change admin cross-household add-user or the household picker                               | `backend/src/routes/admin.ts` (`POST /members`), `backend/src/members.ts` (`adminAddHouseholdMember`), `frontend/src/components/admin/AddUserModal.tsx`, `frontend/src/components/form/HouseholdSearchSelect.tsx`                                                                                                                                                                                                                                                                   |
| Change household creation (the Households directory)                                        | `backend/src/routes/admin.ts` (`POST /households`), `backend/src/households.ts` (`createHousehold`), `frontend/src/components/admin/HouseholdsDirectory.tsx`, `frontend/src/components/admin/CreateHouseholdModal.tsx`                                                                                                                                                                                                                                                              |
| Change the join-request (member-requests-new-user) workflow                                 | `backend/src/join-requests.ts`, `backend/src/routes/members.ts` (`POST /requests`), `backend/src/routes/admin.ts` (`/join-requests/*`), `frontend/src/components/admin/AddMemberModal.tsx`, `frontend/src/components/admin/JoinRequestsSection.tsx`                                                                                                                                                                                                                                 |
| Change the household name/switcher shown in the admin panel                                 | `frontend/src/components/admin/HouseholdSection.tsx` (uses the same `switchHousehold` plumbing as `NavBar.tsx`, threaded through `App.tsx`/`AdminPanel.tsx`)                                                                                                                                                                                                                                                                                                                        |
| Change the floating scroll-to-top button                                                    | `frontend/src/hooks/useScrollPastThreshold.ts`, `frontend/src/components/chore/ScrollToTopButton.tsx`, `ChoresView.tsx` (focus-target sentinel, `deckHidden` gating)                                                                                                                                                                                                                                                                                                                |
| Change a chore row's actions (desktop Complete + ⋮ menu, touch swipe)                       | `frontend/src/components/chore/ChoreTimerBar.tsx` (branches on `useIsTouchDevice`), `frontend/src/components/chore/RowActionsMenu.tsx`                                                                                                                                                                                                                                                                                                                                              |
| Change the chore-name search box or its filtering                                           | `frontend/src/hooks/useChoreSearch.ts`, `frontend/src/components/chore/ChoreSearchInput.tsx`, `ChoresView.tsx` (empty-state precedence, the no-match "Show all chores" also clears the status filter); the query state is lifted into `Layout` in `frontend/src/App.tsx` (survives `/admin`, never persisted)                                                                                                                                                                       |
| Change the status filter strip or the idle reset to the default view                        | `frontend/src/components/nav/StatusCountStrip.tsx`, `frontend/src/hooks/useStatusFilter.ts`, `frontend/src/utils/choreStatusCounts.ts` (`choreStatusBucket`), `frontend/src/hooks/useIdleReset.ts`, `frontend/src/utils/openDialog.ts`, `App.tsx` (Layout's `statusFilter` and `handleIdle`); see [Status filter and idle reset](#status-filter-and-idle-reset)                                                                                                                     |
| Change the chore swipe style setting (gear icon) or its iOS/Android swipe behavior          | `frontend/src/components/settings/SettingsModal.tsx`, `frontend/src/components/chore/ChoreTimerBar.tsx` (branches on `swipeStyle`), `backend/src/routes/me.ts` (`PATCH /swipe-style`), `backend/migrations/0010_add_swipe_style_to_users.sql`                                                                                                                                                                                                                                       |
| Change push notifications (enable, password, setup link, test push, per-household opt-in)   | `backend/src/routes/notifications.ts`, `backend/src/notifications.ts`, `backend/migrations/0015_add_user_household_notifications.sql`, `frontend/src/utils/mockApi.ts`, `backend/src/notifs-door.ts`, `backend/src/notifs-ids.ts`, `backend/src/notifs-provisioning.ts`, `backend/src/notifs-reset-password.ts`, `backend/src/notifs-test-send.ts`, `backend/src/middleware/no-store.ts`, `frontend/src/components/settings/SettingsModal.tsx`; see [Notifications](#notifications) |
| Add a DB column/table                                                                       | New file in `backend/migrations/` — never edit a merged one; CI applies it on main push (drops/renames: [two-phase](#destructive-migrations-two-phase))                                                                                                                                                                                                                                                                                                                             |
| Change the shared API response/entity shapes                                                | `types/SharedTypes.d.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Change the single fetch entrypoint (headers, preview mocking)                               | `frontend/src/utils/api.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Change routing/top-level data loading                                                       | `frontend/src/App.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Change the offline write queue                                                              | `frontend/src/outbox/`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Change mutation success/failure feedback (toast, rollback, flush errors)                    | `frontend/src/components/common/Toast.tsx`, `frontend/src/components/chore/ChoresView.tsx`                                                                                                                                                                                                                                                                                                                                                                                          |
| Change undo/redo of complete, edit and delete (record, keyboard shortcut, restore endpoint) | `ChoresView.tsx` (`undoRef`, `applyUndoStep`, the `keydown` effect), `Toast.tsx` (action button), `PATCH /api/chores/:id/restore` in `backend/src/routes/chores.ts` + `backend/src/chores.ts` (`restoreChore`); see [Offline behavior](#offline-behavior-frontend) and [Chore soft delete](#chore-soft-delete)                                                                                                                                                                      |
| Change live refresh (poll, focus/visibility re-pull, form/dialog/write hold, rooms re-pull) | `frontend/src/hooks/useChoreRefresh.ts`, `ChoresView.tsx` (`load` refresh mode, `refreshRef`, the hold wiring), `ChoreTimerBar.tsx` (`onDialogOpenChange`), `frontend/src/outbox/outbox.ts` (`isFlushing`/`subscribeFlushing`), `App.tsx` (`useRooms`' `reloadRooms`, Layout's selected-room fallback); see [Live refresh](#live-refresh)                                                                                                                                           |
| Run local dev                                                                               | `/run-dev` skill, or `npm run dev` at repo root                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Push a branch / open a PR as the bot                                                        | `/git-push` skill (`gpropersi-claude[bot]`, standing default per project instructions — don't ask first)                                                                                                                                                                                                                                                                                                                                                                            |
| Understand the cloud-vs-local tradeoff rationale                                            | `TRADEOFFS.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Check the day's work log                                                                    | `changelog/MM-DD-YYYY-changelog.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Change CI/CD                                                                                | `.github/workflows/ci.yml`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Change or restore the weekly D1 backup                                                      | `.github/workflows/d1-backup.yml`, `scripts/d1-backup.mjs`, `scripts/d1-restore.mjs`, `make backup-restore-local`; see [Weekly backup export](#weekly-backup-export-secondary-copy)                                                                                                                                                                                                                                                                                                 |
| Change Worker routing/bindings/secrets config                                               | `backend/wrangler.toml`                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Conventions worth knowing

- **No local imports** — always top-level/global imports (user-level convention, applies repo-wide).
- **`ApiResponse<T>` everywhere** — every API handler returns `{ success, data?, error?, warning? }`;
  don't invent a different response shape for a new endpoint.
- **Sticky Add Chore deck and z-order** — `+ Add Chore` lives in `data-testid="add-chore-deck"` at the
  bottom of `ChoresView.tsx`: `position: sticky; bottom: 0` inside document scroll (no `100dvh` /
  `overflow:hidden` shell). The chain is `Layout` root `flex flex-col min-h-dvh` (only the root carries
  `min-h-dvh`) → `Home` `flex-1 flex flex-col px-4 pt-4 pb-0` → `ChoresView` root `flex-1 flex flex-col`
  → list `flex-1`; the deck spans full width with `-mx-4`. The deck wrapper and its frosted backing
  (`deck-fade` mask in `index.css`) are `pointer-events-none`; only the button takes pointer events. On
  touch devices (`useIsTouchDevice`) the deck becomes `invisible` (still in flow, no layout shift) while
  the search input is focused. `index.css` sets
  `html { scroll-padding-bottom: calc(6rem + env(safe-area-inset-bottom)) }` so Tab and `scrollIntoView`
  never park a control under the deck. Z-order: deck 20, scroll-to-top 30, row-actions backdrop 35, the
  open row-actions ⋮ button 36 (so a second click toggles it closed), toast 40 and the desktop
  row-actions menu 40 (the toast, later in the DOM, wins a tie), modals 50; the toast offset (`5.5rem` +
  safe-area) clears the deck. No `viewport-fit=cover`.
- **Tenant id never trusted from the client** — any new route touching household-scoped data must
  source `householdId` from `c.var.householdId`, not from a path/body/query param, even if a param of
  that name is present (re-validate it against the session instead, as `households.ts` does). The two
  deliberate exceptions are the admin-only `POST /api/admin/members` and the per-user
  `/api/notifications/households/:householdId` route, which checks membership server-side (see
  [Notifications](#notifications)).
- **Migrations are append-only** — schema fixes are new numbered files, even for renaming something added
  in an unmerged migration earlier in the same branch (see 0004/0005's own comments for the reasoning
  when a table is "new enough" to edit directly vs. not). Drops and renames follow the
  [two-phase pattern](#destructive-migrations-two-phase).
- **No secrets in `wrangler.toml`** — anything Cloudflare-account-specific goes through `wrangler secret
put`, not `[vars]`.
