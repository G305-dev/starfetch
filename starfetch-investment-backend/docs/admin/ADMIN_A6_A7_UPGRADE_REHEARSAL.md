# Admin A6 + A7 — upgrade rehearsal (migration 28 → migration 29 `20261218090000_admin_a7_notifications`)

Result: **`REHEARSAL_OK`**, run on Linux on 2026-12-17 (19:23:51Z start, 19:28:36Z end) against the final A6/A7 working tree. A companion failed-deploy check, `SCRATCH_MIGRATE_OK`, is described in its own section below.
- Environment: Node 24.23.0, PostgreSQL 17.12. Owner `starfetch_test_role` (`super=f createrole=f bypassrls=f`). Runtime identities use the production role **names** with throwaway sandbox passwords.
- Database: the synthetic sandbox database `starfetch_test`, recreated at the start. The destructive test guards allow only this database. It was recreated again afterwards by `db-setup.sh`.
- Script: `evidence/scripts/upgrade-rehearsal-a67.sh`, a sandbox-only bash script. Helpers live in `evidence/scripts/rehearsal/`: `fingerprint.sql` and `zz-a67-rollback-probe.e2e-spec.ts`.
- Logs: `evidence/logs/rehearsal-a67/`. `summary.txt` is the step log; every number below is quoted from it. Per-step outputs, fingerprints, data digests and the old-object diff sit next to it.
- Earlier runs on the same day:
  - Two stopped in the rehearsal's own helpers, not in the upgrade: a type cast in `fingerprint.sql` and a misclassification in the step-8 diff checker.
  - One complete `REHEARSAL_OK` run (18:53Z) predates two later additions: step 15 (pinned A3 CLI / monitors) and the abort script's refusal of a failed-deploy record.
  - One stopped because the pinned CLI was started without its synthetic admin configuration.

  The run below is the complete run after all of these.

| | |
|---|---|
| Previous release (the m28 state, and the target of a flags-off application rollback) | `df5dd82e16f0e7141da0cb8b1783146dd8d68a99`. A disposable `git worktree` with its own generated Prisma client (no A7 models), its own migrations (28) and its own privilege / custody SQL set |
| Candidate | The working tree: `df5dd82` + the A6/A7 change set. 29 migrations. The 28 historical migrations are **byte-identical** (`git diff df5dd82 -- prisma/migrations` is empty); only `20261218090000_admin_a7_notifications/` is new |
| m29 checksum | `_prisma_migrations.checksum` = `7dd54f18f8620dfbc423586e6afd578c9881fee1b298f156fdac73252e239163`, the C2 m29 sha |
| Abort script | `docs/admin/sql/ADMIN_A7_M29_ABORT.sql`, sha256 `df22e8c80a3f1edfb78ae3cc4f05b25a0e372ae142cc68c5d81a6e5a24e39fff` |
| Pinned A3 provisioning CLI (what production runs) | `ab5a55acba87e8fb1e21164ed062b4767b3a58e7`. Built from `git archive` (`dist/admin-cli/main.js`) with its own generated Prisma client (24 migrations, no A4–A7 models). Its `node_modules` were copied from the base install: the two lock files differ only in `semver` patch versions (6.3.1 → 6.3.2, 7.8.5 → 7.8.6) |

## Steps and results

| # | Step | Result |
|---|---|---|
| 1 | m28 state: fresh database, **base** `prisma migrate deploy`, then the **base** privilege / custody SQL set (A2 matrix, A2 custody, synthetic evidence key, A3 guards, A4/A5 guards, A3 provisioner, both VERIFY scripts) | 28 migrations, last `20261217090000_admin_a4a5_schedule_binding`. `DB_PRIVILEGES_VERIFIED: 92 tables …`. `AUTHZ_PRIVILEGES_VERIFIED: … 30 guards enabled`. The base set applies no A7 worker privileges (checked) |
| 2 | Populated A4/A5 data written by the **base** application: `FL-SEED` from the base A4/A5 suite, restricted roles. Then the **pinned A3 CLI** at m28 | `INTEGRATION_SEED_OK investments=6 journals=8 interestPeriods=3 verifications=2 staff=8`. Pinned CLI: runtime role refused (rc 2); reconcile rc 0; verify rc 0 |
| 3 | BEFORE snapshot | Schema fingerprint: 4 394 lines (relations, columns, constraints, indexes, triggers, functions with body hash / SECURITY DEFINER / owner, types, and every ACL entry exploded and sorted). Data digests for all 91 public tables (41 non-empty). Counts: `admin_approval_requests=32 admin_audit_events=353 financial_transactions=4 investment_accounts=2 investments=6 ledger_journals=8 staff_accounts=8` |
| 4 | Candidate `prisma migrate deploy` | Applied **exactly 1** migration (`20261218090000_admin_a7_notifications`). Checksum = the C2 m29 sha |
| 5 | Fail-closed before any privilege script | **0** table grants and **0** column grants on the 10 A7 tables for app / CLI / auditor / provisioner / worker / PUBLIC. A runtime `SELECT` was **denied 15/15** (5 roles × 3 tables). The m29 public helpers keep the default PUBLIC EXECUTE: they are trigger functions and pure hash helpers that grant no table access |
| 6 | **ABORT A**, deploy-window abort (no A7 data, no A7 privileges yet): `ADMIN_A7_M29_ABORT.sql` | `A7_M29_ABORT_OK`. Schema fingerprint **identical to m28** (4 394 lines). All 91 data digests unchanged. 28 migrations recorded. A second run **refuses** (`A7_ABORT_REFUSED: migration … is not recorded`). Redeploy re-applied m29; fingerprint identical to the first deploy (4 843 lines) |
| 7 | Candidate privilege / custody setup (A2 matrix incl. the A7 rows, A2 custody, A3, A4/A5, `ADMIN_A7_AUTHZ_GUARDS.sql`, `ADMIN_A7_WORKER_PRIVILEGES.sql`) plus VERIFY | `DB_PRIVILEGES_VERIFIED: 102 tables x 7 privileges x 3 roles …`. `AUTHZ_PRIVILEGES_VERIFIED: … 40 guards enabled …`. `A7_WORKER_PRIVILEGES_OK` |
| 8 | AFTER vs BEFORE | All 91 data digests **unchanged**. Old-object diff (`08-old-object-diff.txt`): **3** replaced CHECKs (`admin_approval_requests_action / _target_type / _target_shape`, all `convalidated=true` on the 32 existing approval requests), **574** new A7 objects / grants, **20** additions on old objects, **0** other removals, **0** unexpected. The 20 additions are all custody / worker grants: custody `SELECT(id, role)` on `users` and `SELECT(jointAccountId, userId)` on `joint_account_members`; worker column `SELECT` on `users`, `staff_accounts`, `investment_accounts`, `investor_deactivations`, `joint_account_members`, plus `CONNECT` and `USAGE ON SCHEMA public`. No runtime / CLI / auditor / provisioner grant on any old object changed |
| 9 | **ABORT B**, VERIFY-failed abort (full A7 privileges and guards, still no A7 data) | `A7_M29_ABORT_OK`. Fingerprint **identical to m28**, including the dropped custody functions and the revoked custody / worker grants. Data unchanged. Redeploy plus the privilege setup gave a fingerprint identical to step 7 (4 988 lines): the cycle is repeatable |
| 10 | Rollback probe #1: the **base application** on the m29 schema, before any A7 record (restricted roles) | `ROLLBACK_PROBE_OK investments=6 journals=8 approvalsBefore=32`. Reads of investments, transactions, finance summary and ledger, plus one real maker → checker change request (`PRODUCT_APPROVE`) through the A2 engine. That request inserts into `admin_approval_requests` under the m29 CHECKs and passes the custody evidence guards |
| 11 | A7 data written by the **candidate** application: `NT-SEED` (restricted roles plus the dedicated `starfetch_notification_worker` role, in-process fake SMTP sink) | `A7_SEED_OK templates=16 templateVersions=16 requests=2 messages=2 deliveries=4 attempts=2 events=10 settingsVersions=1 approvals=5`. The flow: settings change, transactional template with CTA, marketing template, approved send, worker run, inbox read, approved campaign with publish blocked, second worker run |
| 12 | Abort with A7 evidence present | **Refused**: `A7_ABORT_REFUSED: notification_template_versions has 2 staff-created row(s): forward fix only`. Schema fingerprint and all data digests unchanged by the refused run (one transaction, nothing applied) |
| 13 | Rollback probe #2: the **base application** on the m29 schema **with** immutable A7 records | `ROLLBACK_PROBE_OK investments=6 journals=8 approvalsBefore=38`. A7 row counts unchanged by the base application |
| 14 | Negative SQL, evidence reconcile, audit chain | `ADMIN_A4A5_NEGATIVE.sql`: app 62, CLI 8, auditor 8, provisioner 7 refusals, 0 skipped. `ADMIN_A7_NEGATIVE.sql`: worker 61 (3 skipped, see below), app 12, CLI 4, auditor 3, provisioner 3, 0 skipped. `admin_authz.reconcile()`: **0 findings**. `admin_audit_chain_first_break()`: **intact**, with base and candidate writers interleaved. `a7_monitor_stats()` readable by the auditor |
| 15 | **Pinned A3 provisioning CLI** (`ab5a55a`) on the m29 schema with A7 data; candidate CLI; A3 watchdog; authz monitors | Runtime role refused (rc 2). Pinned verify rc 0, idempotent reconcile rc 0. A late investor registration makes the pinned verify signal the backlog (rc **3**); reconcile rc 0 then verify rc 0. Candidate CLI verify rc 0. Watchdog query (auditor), intact / clean / fresh: `true,true,true`. `admin-authz-monitor.mjs --full` as auditor: pinned, base and candidate scripts all rc 0, `"status":"CLEAN"` |

## What this proves

- **m29 is additive on the deployed schema.**
  - The upgrade touches no data in any pre-existing table: 91/91 digests are identical before and after migration plus privileges.
  - The only change to a pre-existing object is the documented replacement of three `admin_approval_requests` CHECKs, and those validate against the existing rows.
  - The only new grants on pre-existing objects are the custody and worker column grants listed above.
- **New A7 tables are fail-closed** until the privilege scripts run. No runtime role can read them in that window.
- **The abort works before A7 data exists.** `ADMIN_A7_M29_ABORT.sql` returns the database exactly to the m28 schema at both abort points:
  - right after deploy;
  - after the full privilege setup.

  Afterwards m29 can be re-applied, giving the identical result. Once A7 evidence exists the script refuses and changes nothing; from then on the only way forward is a forward fix.
- **Flags-off application rollback works.** The previous release (`df5dd82`) boots on the m29 schema, reads its data and completes a maker → checker write. This holds both before and after immutable A7 records exist. A7 records are left untouched.
- The A2 / A3 / A4 / A5 negative suites, evidence reconciliation and the audit hash chain stay clean on the upgraded schema. The new A7 negative suite passes for every identity.
- **The production-pinned A3 provisioning CLI keeps working on the upgraded schema with A7 data.** That covers verify, idempotent reconcile, and backlog detection and repair after a late registration. The A3 watchdog and the authz monitor scripts of all three versions report clean.
- **A failed m29 deploy leaves no partial schema on PostgreSQL** (see the failed-deploy section). The documented recovery works: `prisma migrate resolve --rolled-back`, then deploy.

## What it does not prove

- **Not a production database and not production-sized data.** All data is synthetic and small. Lock durations and runtimes of m29 on production volumes were not measured.
- **Linux only.** The Windows / PowerShell path was not run (see `ADMIN_A6_A7_WINDOWS_LOCAL_VERIFICATION.md`).
- **Limited rollback coverage.** The rollback probe covers a representative subset of the base application (A4/A5 reads, one A2 / A4 maker-checker write). It is not the full base e2e suite running on the m29 schema.
- **No real mail.** Deliveries were handed to an in-process fake SMTP sink, so no mail provider was contacted. No scheduler ran.
- **No flags in any real environment.** A7 flags were enabled only inside the synthetic test application. No environment had a flag activated.
- **Three worker refusals not exercised.** `ADMIN_A7_NEGATIVE.sql` as the worker skipped 3 checks whose preconditions the seed does not create (`G02` accept without a claim on a QUEUED delivery, `G10` release a held dispatch, `G11` revive a cancelled request). The script never counts an UPDATE of zero rows as a refusal, so these are reported as skipped, not passed.
- **David's V2 not included.** The rehearsal does not include V2 (`21d7c644…`, not merged) or the FL-28 follow-up. Compatibility with V2 is evidenced separately (compat run).
- **The worker role is not dropped by the abort.** `starfetch_notification_worker` is a cluster-level role and the abort only revokes its privileges in this database; drop it separately if wanted. In this sandbox the role already existed from earlier setup runs, so the step-1 m28 state contained the role with no privileges in the fresh database.
- **Not a release approval.** Nothing was committed, pushed, merged or deployed, and nothing here is production-ready sign-off.

## The abort script (`ADMIN_A7_M29_ABORT.sql`)

Run it as the schema owner in one transaction:

```
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v authz_role=<custody role> -v worker_role=<notification worker role> \
     -f docs/admin/sql/ADMIN_A7_M29_ABORT.sql
```

It **refuses**, changing nothing, unless all of these hold:
- the m29 row is recorded;
- `notification_templates` and `notification_template_versions` hold only the 14 + 14 fixed-id system rows seeded by m29 (`a7000000-0000-4000-8000-…` / `…-8001-…`, `versionNo = 1`);
- the other 8 A7 tables are empty;
- no approval request uses an A7 action or target type.

If those hold, it performs these steps in order:
1. Revokes every privilege of the worker role.
2. Revokes the two custody column grants.
3. Drops the 10 A7 tables.
4. Drops the 13 m29 public functions.
5. Drops the A7 custody functions through `SET LOCAL ROLE` to the custody role.
6. Restores the three CHECKs byte-for-byte from migration 27 (m28 did not change them).
7. Deletes the m29 `_prisma_migrations` row.

On success it prints `A7_M29_ABORT_OK`. It does not touch the pre-existing `admin_reject_mutation()`, which m29 reuses but did not create.

## Failed deploy and recovery (`scripts/scratch-migrate.sh`, `SCRATCH_MIGRATE_OK`)

The A4/A5 scratch-migration check, adapted for A6/A7. It runs on throwaway databases `a67_scratch` / `a67_scratch2`, which are dropped at the end. Log: `evidence/logs/scratch-migrate-a67.out`.

1. Fresh database at m28 using the base migrations.
2. A collision is injected late in m29: a pre-existing `admin_a7_authz_guard_pending()`, which m29 creates at line 755, after replacing the CHECKs. The candidate `prisma migrate deploy` **fails** with P3018. What remains is **0 A7 tables, 0 m29 functions, 0 triggers**, the three CHECKs byte-identical to m28 (md5 compared), and a `_prisma_migrations` row with `finished_at` NULL. Prisma runs the migration script as one implicit transaction, so PostgreSQL rolled back the whole file.
3. `ADMIN_A7_M29_ABORT.sql` **refuses** this state (`… is not completely applied (failed or rolled-back record): use prisma migrate resolve --rolled-back …`) and changes nothing.
4. Recovery as in the runbook: remove the cause, run `prisma migrate resolve --rolled-back 20261218090000_admin_a7_notifications`, then `prisma migrate deploy`. Applied (rc 0).
5. Schema and trigger verification:
   - 10 tables, 13 functions, 30 triggers;
   - seed 14/14 templates and 14/14 versions;
   - `zz_authz_evidence_guard` on all 10 A7 tables, bound to the fail-closed `admin_a7_authz_guard_pending()` until `ADMIN_A7_AUTHZ_GUARDS.sql` replaces it;
   - an owner INSERT into `marketing_consent_events` is refused with `AUTHZ_GUARD_NOT_INSTALLED`;
   - the replaced CHECKs carry the A7 values;
   - checksum = the C2 m29 sha.
6. m29 also applies as one explicit transaction (`psql -1`) on a second fresh m28 database, with the same object counts. An operator who applies it this way must record it with `prisma migrate resolve --applied`.

## How to re-run (sandbox only)

1. `bash scripts/db-setup.sh`. This restores the standard state afterwards too; the rehearsal leaves the database in the rehearsed state for inspection.
2. Build the CLIs: the pinned A3 CLI (`git archive ab5a55a`, then `prisma generate` and `nest build` under `~/.cache/a67/pinned`) and the candidate CLI (`nest build`).
3. `bash scripts/upgrade-rehearsal-a67.sh`. It creates a disposable base worktree at `df5dd82`, and it needs `PRIV_SRC` support in `priv-setup.sh` to apply the base SQL set. Optionally run `bash scripts/scratch-migrate.sh` afterwards; it reuses that worktree.
4. Check `logs/rehearsal-a67/summary.txt` for `REHEARSAL_OK`. Any failed assertion stops the run with `REHEARSAL_FAILED: <reason>`.

Never point the script at a non-sandbox database. It drops and recreates `starfetch_test`, and the destructive guards refuse any other database name.
