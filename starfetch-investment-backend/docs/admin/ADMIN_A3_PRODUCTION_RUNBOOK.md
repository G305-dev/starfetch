# Admin A3: Production Runbook (A2 → A3 upgrade, provisioning, enablement)

Status: **WRITTEN, NOT EXECUTED.** No step was run against staging or production. It was rehearsed end to end on a
synthetic loopback database with a Neon-like non-superuser owner (`scripts/upgrade-rehearsal.sh`, `REHEARSAL_OK`).
The A3 feature flag `ADMIN_INVESTOR_ACCOUNTS_ENABLED` **stays unset** at the end of this runbook. Enabling it is a separate,
approved release decision (§6).

Roles: **DBA** (owner/migration credential, platform), **Platform** (deploy, secrets, scheduler), **Operations lead**,
**Compliance lead**, **Change approver** (CAB). Every step records its output in the change ticket.

## 0. Go / no-go prerequisites

| # | Check |
|---|---|
| P1 | A2 is in production and healthy: `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` and `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` pass, `admin_authz.reconcile()` = 0 rows, audit chain intact. |
| P2 | The release commit contains exactly 24 migration folders; the 23 A2 migrations are byte-identical to production's `_prisma_migrations.checksum`; the A3 migration sha256 is `b8ccd55a8bb6dcdf2baf5f7d3c4c7f97c3029662907f602b391f328bf6ca3810`. |
| P3 | A fresh database snapshot / Neon branch point exists (record its id). |
| P4 | Staffing (decision A3-C14): at least two OPERATIONS members and one COMPLIANCE member with approved roles. A bank adoption needs three different people. |
| P5 | The account-provisioning role exists (created with SQL, §2) and its password is in the secret store. |
| P6 | Windows verification by David (`ADMIN_A3_WINDOWS_LOCAL_VERIFICATION.md`) returned green logs. |
| P7 | CAB approval reference for: migration, privilege scripts, backfill, the recurring provisioning job. |

## 1. Upgrade the database (DBA, owner credential, maintenance window not required)

The A3 migration only adds tables, columns with defaults, triggers and fail-closed placeholders; it does not rewrite A2 data.

```bash
ROLES="-v authz_role=starfetch_authz -v app_role=starfetch_app -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor"
# 1. Migration (owner)
npx prisma migrate deploy                                   # expect: 1 migration applied (20261213090000_admin_a3_investment_accounts)
# 2. Re-apply the candidate A2 privilege matrix and custody script (idempotent). REQUIRED: without it the A2 VERIFY
#    fails closed with 42 missing A3 grants (rehearsal finding, decision A3-C13).
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 $ROLES -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 $ROLES -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql
# 3. A3 custody guards (replace the placeholders; replaces admin_authz.reconcile() body, same signature and ACL)
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 $ROLES -f docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql
# 4. Provisioning-role grants
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v provisioner_role=starfetch_account_provisioner \
     -f docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql
# 5. Verify (both must pass; 15 guards)
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 $ROLES -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 $ROLES -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql
```

`$ROLES` holds the same role variables as the A2 runbook (`ADMIN_A2_DB_PRIVILEGES_RUNBOOK.md`); adjust the names if production uses different role names. Stop at the first non-zero exit.
**Expected state:** 72 public tables (A2: 67); grants on A2 tables unchanged; A3 tables refuse every write that lacks
custody evidence.

## 2. Provisioning role (Platform + DBA)

```sql
CREATE ROLE starfetch_account_provisioner LOGIN PASSWORD '<secret store>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
```
Create it with SQL, never via the Neon console/API (that adds `neon_superuser`). Run step 1.4 again afterwards if the
role was created later. The runtime keeps its existing credential; **no owner credential is added to any runtime or
scheduler.**

## 3. Deploy the backend (Platform)

Deploy the release image with `ADMIN_INVESTOR_ACCOUNTS_ENABLED` **unset**. Every A3 route then answers 503
`FEATURE_UNAVAILABLE` after authentication; A1/A2 and the investor app are unchanged. Smoke: the A2 regression checks
from `ADMIN_A2_PRODUCTION_CONFIG.md`, investor login/registration, `GET /governance/capabilities` shows the A3 actions with
`feature: 'UNAVAILABLE'`.

## 4. Initial backfill (Operations lead as operator, provisioning credential)

Follow `ADMIN_A3_BACKFILL_RUNBOOK.md` §1–§3: quiet window, dry run, review the summary (accounts per type, per-currency
totals before = after, quarantine reasons, verification OK), real run, `investment-accounts-backfill-verify` exit 0,
`verify-audit-chain` intact, `admin_authz.reconcile()` = 0 rows. Record the runId. Rollback only per §4.2 of that
runbook (untouched runs, newest first); otherwise forward-only.

## 5. Recurring provisioning job (Platform)

Schedule `investment-accounts-reconcile` + `investment-accounts-backfill-verify` every 15 minutes with concurrency 1,
the provisioning credential and the alerting in `ADMIN_A3_PROVISIONING_RUNBOOK.md` §3–§4. Confirm the first two
scheduled runs exit 0.

## 6. Enablement (separate release decision; NOT part of this change)

Only after a separate approval: set `ADMIN_INVESTOR_ACCOUNTS_ENABLED=approved-v1` (requires
`ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1`), assign the A3 permissions to staffed roles through the Approval Center,
and run the UI checklist in the handoff (§8). Disable = unset the flag (routes return 503; data stays).

## 7. Forward-fix and rollback

* Before the backfill: the A3 objects can stay; with the flag off they are inert. A schema rollback is **not** offered
  (decision A3-D5 d); restore from the P3 snapshot only for a failed migration, per the A2 recovery procedure.
* After the backfill, while untouched: `ADMIN_A3_BACKFILL_ROLLBACK.sql`.
* After any governance decision: forward-only (amend/suspend/close requests). Audited decisions are never deleted.

## 8. Sign-off record

| Step | Who | Output recorded | Exit code |
|---|---|---|---|
| 1.1–1.5 | DBA | migrate output, VERIFY notices | |
| 2 | DBA/Platform | role attributes (`rolsuper=f, rolinherit=f, …`) | |
| 3 | Platform | image digest, smoke results | |
| 4 | Operations lead | dry-run summary, runId, verify output | |
| 5 | Platform | schedule definition, first 2 runs | |
