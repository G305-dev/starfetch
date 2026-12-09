# Admin A3: Investment-Account Backfill Runbook

The A3 migration creates the **account of record** (`investment_accounts`) for investors who existed before A3. It also
links each existing portfolio to its owner's account. Anything that cannot be attributed with certainty is
**quarantined** together with its frozen financial totals. Nothing is ever guessed. The backfill **never activates an
account**: every account starts `PENDING_ACTIVATION` and needs a normal maker-checker activation in the Approval Center.

> **Status.** Implemented and tested on Linux (Node 24, PostgreSQL 17) with the e2e suite (IA-01, IA-14) and the
> smoke test of the built CLI. It has not been run on Windows, staging or production. **Do not run it against
> production without David's approval and a change ticket.**

## 1. Pre-conditions

| # | Check | How |
|---|---|---|
| 1 | Migration `20261213090000_admin_a3_investment_accounts` is applied | `npx prisma migrate status` |
| 2 | The A3 guards are installed (no fail-closed placeholder left) | `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` → `AUTHZ_PRIVILEGES_VERIFIED: … 15 guards enabled …` |
| 3 | The operator uses the **account-provisioning** credential `starfetch_account_provisioner` (preferred, decision A3-C3; grants from `ADMIN_A3_PROVISIONER_PRIVILEGES.sql`) or, break-glass only, the database owner | The runtime, CLI and auditor roles are refused with `BACKFILL_REQUIRES_OWNER` (exit 2) |
| 4 | The operator shell has the **same** `ADMIN_AUTHZ_EVIDENCE_KEY_ID` / `ADMIN_AUTHZ_EVIDENCE_KEY` as the backend, plus a complete admin configuration | Otherwise the command refuses (`ADMIN_CONFIG_*`) and the guards refuse unsealed rows |
| 5 | **Quiet window**: no investor writes (registrations, portfolio/holding/transaction imports) while it runs | Announce a maintenance window, or pause the importers |
| 6 | A database backup or snapshot exists from just before the run | Platform procedure |
| 7 | Change ticket reference (`--approval-ref`) and operator name (`--operator`) | 3–64 characters `[A-Za-z0-9._:/-]`; name 2–120 characters |

## 2. Run

Run from the backend folder after `npm run build`, with `DATABASE_URL` set to the **provisioning-role** URL. After the
backfill, new registrations are handled by the scheduled reconciliation job (`ADMIN_A3_PROVISIONING_RUNBOOK.md`).

PowerShell:

```powershell
$env:DATABASE_URL = "<provisioning-role URL>"
# 1. Dry run: the same code in one transaction that is rolled back; prints the full summary, writes nothing.
node dist/admin-cli/main.js investment-accounts-backfill --dry-run --operator "Jane Operator" --approval-ref CHG-1234
# 2. Review the summary (accounts per type, portfolios linked, quarantine reasons, verification.ok = true).
# 3. Real run (the per-invocation operator flag is mandatory).
node dist/admin-cli/main.js investment-accounts-backfill --i-am-the-authorized-operator --operator "Jane Operator" --approval-ref CHG-1234
# 4. Independent read-only verification (exit code 3 if anything is wrong).
node dist/admin-cli/main.js investment-accounts-backfill-verify; $LASTEXITCODE
node dist/admin-cli/main.js verify-audit-chain
```

**Record the `runId`** in the change ticket. It is printed by step 3 as `Backfill committed run=<runId> change=…` and
as `rollback reference: BACKFILL:<runId>`. It is also the audit `reasonCode` `BACKFILL:<runId>`
on the event `INVESTMENT_ACCOUNT_BACKFILL_COMPLETED`.

### What the run does

All of the following happens in **one database transaction** under a transaction-scoped advisory lock (key
`starfetch:a3:investment-account-backfill`), so two runs can never interleave:

1. Records a backfill run row (sealed with evidence; only an open run can seal backfill rows).
2. Creates one `PENDING_ACTIVATION` account (origin `BACKFILL`, reference `SFI-`/`SFJ-`/`SFC-…`) for each eligible
   owner: an individual investor, a joint account with members, or a corporate account with an application.
   Owners that already have an account are skipped, so a re-run is idempotent.
3. Links each portfolio to its owner's account. A portfolio is linked only when exactly one owner resolves.
4. Quarantines everything else, with counts and sums of its holdings and transactions:
   * `PORTFOLIO_OWNER_AMBIGUOUS`, `PORTFOLIO_OWNER_MISSING`, `PORTFOLIO_OWNER_NOT_INVESTOR`, `PORTFOLIO_OWNER_UNRESOLVED`
   * `CORPORATE_PORTFOLIO_*`
   * `JOINT_ACCOUNT_WITHOUT_MEMBERS`, `CORPORATE_ACCOUNT_WITHOUT_APPLICATION`
   * `ACCOUNT_CLOSED`, `ACCOUNT_ALREADY_HAS_PORTFOLIO`
5. **Verifies before commit**:
   * holding and transaction counts and sums are unchanged;
   * every portfolio is linked or quarantined;
   * every linked portfolio matches its account owner;
   * no ACTIVE account lacks a VERIFIED bank record;
   * every eligible individual investor has an account or a quarantine record.

   Any failure → `BACKFILL_VERIFICATION_FAILED`, the whole transaction rolls back, and nothing is written.
6. Writes the audit event and commits.

### Isolation level: READ COMMITTED + advisory lock (decision A3-D4)

The admin audit chain refuses REPEATABLE READ and SERIALIZABLE writers (SQLSTATE 0A000, A1 decision H-01). Admin code
therefore never sets an isolation level, and the backfill uses the default READ COMMITTED. Consistency comes from the
following:

* **The advisory lock** serializes backfill runs and rollbacks.
* **Self-verification of the totals inside the same transaction.** An investor write that lands during the run changes
  the totals or leaves a portfolio unclassified, so verification fails and the run rolls back. The run fails closed
  instead of committing a partial picture. This is why the **quiet window** (pre-condition 5) is required. If a run
  fails verification, re-run it in a quieter moment; the failure leaves nothing behind.

## 3. After the run

1. Open **Account quarantine** (`GET /admin/account-quarantine?status=OPEN`). Resolve each finding with a maker-checker
   `ACCOUNT_QUARANTINE_RESOLVE` request: `LINK_EXISTING_ACCOUNT`, `CREATE_ACCOUNT` or `NO_ACCOUNT`.
2. Activate accounts through normal `ACCOUNT_ACTIVATE` requests once KYC is approved and the bank record is VERIFIED.
3. Re-run `investment-accounts-backfill-verify` at any time. It is read-only.

## 4. Rollback

### 4.1 Before commit

The run is all-or-nothing. A failure, a verification failure or Ctrl-C before commit leaves **nothing** behind (no run
row, no account, no audit event).

### 4.2 After commit: `ADMIN_A3_BACKFILL_ROLLBACK.sql` (decision A3-D5)

Accounts, quarantine findings and runs **cannot be deleted** by any role in normal operation (row triggers, no DELETE
grant). The **only** sanctioned way back is this owner script, and only while the run is **still untouched by
governance**:

```powershell
psql "<owner URL>" -X -v ON_ERROR_STOP=1 -v operator="Jane Operator" -v approval_ref=CHG-1235 -v run_id=<runId> -f docs/admin/sql/ADMIN_A3_BACKFILL_ROLLBACK.sql
node dist/admin-cli/main.js investment-accounts-backfill-verify
```

It **refuses and changes nothing** (exit code 3, `refusing rollback: …`) when:

* the run does not exist or did not complete;
* a **later** run exists (roll back newest first);
* any account of the run moved past version 1 (an approved activation, amendment, suspension or closure);
* **any** approval request (pending or decided) targets an account or quarantine record of the run;
* a bank account record exists for an account of the run;
* a quarantine record of the run was resolved, or a resolution points to an account of the run.

When it succeeds, it does the following in one transaction, under the same advisory lock, with the A3 tables locked:

* unlinks the run's portfolios (`investmentAccountId = NULL`). Holdings and transactions are **never touched**;
* deletes the run's quarantine records, its accounts and the run row;
* appends the audit event `INVESTMENT_ACCOUNT_BACKFILL_ROLLED_BACK` (`actorKind CLI`, reasonCode `BACKFILL:<runId>`,
  with operator, ticket and counts), keeping the audit hash chain intact;
* re-enables every guard it disabled before commit.

The authz evidence ledger keeps every entry of the run: evidence is never destroyed. Afterwards
`investment-accounts-backfill-verify` reports the pre-backfill gaps again (portfolios neither linked nor quarantined,
investors without an account). That is expected, and a fresh backfill closes them.

### 4.3 Once governance has touched the run: forward-only

After any approval request, activation, bank record or quarantine resolution, rollback is **forward-only by design**.
Undoing an approved, audited decision by deleting rows would erase the record the maker-checker controls exist to
keep. Correct individual accounts through the normal requests instead: `ACCOUNT_AMEND`, `ACCOUNT_SUSPEND` or
`ACCOUNT_CLOSE` (CLOSE needs an empty portfolio). For a database-level disaster, restore the pre-run backup
(pre-condition 6) under the platform's recovery procedure. That is a platform decision, not something this script
does.

### 4.4 Removing A3 entirely

Phase A3 ships **no schema rollback script**. Dropping the A3 tables would destroy approved account decisions and bank
verifications. Disable the feature instead (`ADMIN_INVESTOR_ACCOUNTS_ENABLED` unset: every A3 route answers 503, and
the investor-side deactivation enforcement stays in force for deactivated investors). If the tables must go, that is a
new forward migration, reviewed separately (see `ADMIN_A3_DECISIONS.md`, A3-D5).
