# Admin A6 / A7 — staged production migration, monitoring, roll-forward and release gates

Status: the upgrade rehearsal **has been run** on Linux in the sandbox (2026-12-17, `REHEARSAL_OK`). It covered 28 → 29 on a populated
synthetic database, with privileges, abort before A7 data, abort refusal after A7 data, the flags-off application rollback and
the pinned A3 provisioning CLI / monitors (final run 19:23:51–19:28:36Z). A failed m29 deploy and its recovery were rehearsed
separately (`SCRATCH_MIGRATE_OK`).
Results and limits are in `ADMIN_A6_A7_UPGRADE_REHEARSAL.md`. Not run: production-sized data, Windows, a real environment. Nothing
here is a release approval, and nothing is production ready.

## 1. Migration

- The 28 deployed migrations are unchanged byte-for-byte.
- Migration 29 is `20261218090000_admin_a7_notifications`: additive only. It adds 10 tables, CHECKs, integrity triggers and 14
  seeded system templates (all DRAFT; nothing is approved).
- A6 adds **no** migration.

## 2. Staged order (production, by the operator; nothing here was run against production)

1. Back up. Confirm `_prisma_migrations` shows exactly the 28 applied migrations.
2. Deploy the code with every A7 flag unset. Old code paths are unaffected.
3. Run `prisma migrate deploy` (applies migration 29 only).
4. Run the privilege SQL in the order given in `ADMIN_A6_A7_CONFIGURATION_AND_SECRETS.md` §4; both VERIFY scripts must report OK.
5. Run the monitor (`scripts/admin-authz-monitor*.mjs`): no findings expected; the existing A2/A3/A4/A5 checks must still pass.
6. Leave every A7 flag off until its gate below is passed.

## 3. Roll-back / roll-forward

- **Never drop committed delivery or finance evidence to roll back.**
- To disable: unset the flags. All A7 routes then return 503 `FEATURE_UNAVAILABLE` (admin) or the generic 404 (investor inbox), and
  the worker refuses to run.
- To fix the schema: write a new forward migration. Migration 29's tables stay; they are inert while the flags are off.
- **Application rollback (flags off, previous release):** rehearsed. The previous release (`df5dd82`) boots on the migration-29
  schema, reads its data and completes a maker → checker write. This holds before and after immutable A7 records exist, and it
  leaves those records untouched (rehearsal steps 10 and 13).
- **Abort of migration 29 before any A7 data exists:** `docs/admin/sql/ADMIN_A7_M29_ABORT.sql`, run as the owner in one
  transaction. It returns the schema exactly to the migration-28 state and deletes the m29 `_prisma_migrations` row, so a later
  `prisma migrate deploy` re-applies it cleanly. It was rehearsed at both abort points:
  - right after deploy;
  - after the full privilege / custody setup.

  In both cases the fingerprint was identical to m28, data was unchanged, and the re-apply gave an identical result. It **refuses**
  and changes nothing as soon as any A7 record exists beyond the m29 system-template seed, or any A7 approval request exists
  (rehearsed, step 12). From then on: flags off plus a forward fix only.
- If a deploy failed: Prisma reports P3018 and leaves the m29 row in `_prisma_migrations` with `finished_at` NULL. On
  PostgreSQL the migration script runs as one implicit transaction, so the database keeps **no** m29 object and the three
  approval CHECKs are unchanged. This was rehearsed with a collision injected after the CHECK replacement
  (`scripts/scratch-migrate.sh`, `SCRATCH_MIGRATE_OK`). Recovery:
  1. Verify that no A7 table exists.
  2. Remove the cause.
  3. Run `prisma migrate resolve --rolled-back 20261218090000_admin_a7_notifications`.
  4. Run `prisma migrate deploy` again.

  The abort script refuses this state (the m29 row is not recorded as completely applied). Do not edit `_prisma_migrations` by
  hand. If any A7 object does exist after a failure (not observed), stop and restore from the backup in step 1.

## 4. Release gates (independent)

| Gate | Scope | Preconditions |
|---|---|---|
| G-A6 | A6 reads (trial balance, balances, obligations) | The A4/A5 ledger / products gates are already open under approved policy. A6 adds no write. Reviewers accept that the labels are proposals (POL-01) |
| G-A7-1 | A7 admin (templates, settings, manual-notification drafting, approvals, staff inbox) | Role definitions with `notifications.*` approved via A2 (POL-09); staffing (POL-15); `ADMIN_NOTIFICATIONS_ENABLED` |
| G-A7-2 | Transactional delivery (in-app events, investor inbox, e-mail) | G-A7-1; approved templates; `NOTIFICATION_EVENTS_ENABLED`, `INVESTOR_INBOX_ENABLED`; for e-mail, `NOTIFICATION_EMAIL_ENABLED` + SMTP + worker role / secret + the workflow enabled with the reviewed commit (G-A7-3) |
| G-A7-3 | Scheduled dispatch | Worker role provisioned; `NOTIFICATION_WORKER_DATABASE_URL` secret; workflow ref updated; `NOTIFICATION_DISPATCH_ENABLED` |
| G-A7-4 | Marketing delivery | **Blocked by D-37.** Requires a Compliance standard, a code release changing `D37_CONSENT_STANDARD_APPROVED`, and a new custody guard. Not configuration |

## 5. Monitoring

Read-only:

- `GET /admin/notifications/deliveries?status=UNCERTAIN|FAILED|RETRYING`;
- the worker summary JSON (`leasesExpiredToUncertain`, `requestsHeld`, `emailWaiting`, `stoppedBy`);
- the existing A2 monitor.

Nothing is purged.

## 6. What still stands between this package and any release

Implementation is complete for the scoped A6 reads and A7 controls. Every gate in §4 is still **closed**. Opening one requires the
external decisions in `ADMIN_A6_A7_CARRY_FORWARD_REGISTER.md` §10 and the operational steps below. None of them can be completed by code:

1. Code review and merge by the repository owners (nothing was committed, pushed or merged).
2. The policy decisions for the chosen gate (POL-09 / POL-15 for G-A7-1; approved templates for G-A7-2; D-37 for G-A7-4).
3. The production operator runs §2 with a backup, in a change window.
4. Windows local verification by a developer (`ADMIN_A6_A7_WINDOWS_LOCAL_VERIFICATION.md`), if Windows is a supported workstation.
5. Frontend / BFF integration by Emmanuel against `ADMIN_A6_A7_OPENAPI.yaml` (not started; nothing claimed).
