# A4/A5 operational closeout: runbooks for migration 30, privileges, guards, Windows verification, release and rollback

Status: **implemented and tested in the sandbox. Not deployed. Owner approvals are pending.** Nothing in this document has been run
against production. No flag has been changed, no migration applied and no grant made. No decision has been recorded and no money
has moved. These runbooks describe what an authorised operator would do later, in a separately approved change window.
Nothing here is "production ready". Each step depends on the owner decisions listed in
`ADMIN_A4_A5_OPERATIONAL_DECISION_RECORD.md` (delivered outside the ZIP).

Bases used for this change set:
- **Production baseline:** main `5f8b0b112a91b180b4b63f0f2377cfcb026909c4` (PR #92). It has 28 migrations.
- **Combined baseline:** PR #93 head `72154e92…` (A6/A7 final + COMPAT FL28), tree `6cfff9546a7d…`. This adds migration 29, `20261218090000_admin_a7_notifications` (frozen, sha `7dd54f18…`).
- **This change set adds** exactly one migration: 30, `20261219090000_admin_a4a5_wht_remittance`. Its sha256 is pinned in `scripts/ops/A4A5_OPS_PINS.json`.

## 1. Migration runbook (migration 30)

What migration 30 adds. All of it is additive: no deployed migration and no existing row changes.

| Object | Purpose |
|---|---|
| `a4a5_release_decisions` | The single, insert-only, versioned decision record (value, approver, role, date, scope, evidence reference + sha256, effective version, content hash). UPDATE / DELETE / TRUNCATE are refused by a trigger, and a new version must supersede the previous one exactly. |
| `wht_remittance_batches` | WHT remittance batches (`SFW-…`). Pinned content (currency, period, authority, clearing account, amount, allocation count, schedule hash, policy basis / decision) is immutable. Only the state machine moves: DRAFT → AUTHORIZED / CANCELLED; AUTHORIZED → POSTED / FAILED / CANCELLED; POSTED → CORRECTED. |
| `wht_remittance_allocations` | One row per WHT 2310 credit allocated to a batch. Released only by the batch's AFTER trigger (cancel / fail / correct); never deleted. |
| Triggers on `financial_settlements` / `reconciliation_items` | A bank reference or statement line that evidences a WHT remittance cannot settle another movement, and the reverse is also refused. |
| `ledger_journals` CHECKs | New source types `WHT_REMITTANCE` / `WHT_CORRECTION` and the template shapes DR 2310 / CR clearing (correction = exact mirror). |
| `staff_permissions` seed | `finance.wht.prepare`, `finance.wht.approve` (catalogue rows only; **no role is granted them**). The Super Admin deny-list grows to 32. |
| Reconcile functions | Negative liability, schedule mismatch, allocation, posting, orphan, bank-reference reuse, source mismatch and decision tamper. All of these are reached through `admin_authz.reconcile()`. |

Order in a future change window (as for m29: separately approved, by the owner role, with flags unchanged):
1. Take the usual pre-change backup / point-in-time marker.
2. `prisma migrate deploy` with the owner role. It must apply **migration 29 (if not already deployed) and 30 only**. Compare the
   recorded checksums with the pins (`_prisma_migrations.checksum` = sha256 of `migration.sql`).
3. **Fail-closed check, before any privilege script.** The 3 new tables have zero grants for app, CLI, auditor, provisioner,
   worker and PUBLIC. The runtime cannot read them, so every new route answers its documented error.
4. Run the privilege and guard scripts (§2, §3) and then both VERIFY scripts.
5. Leave flags unchanged. Migration 30 changes nothing a user can see while the A5 flag stays off or in read-only inspection
   (`ADMIN_A4A5_READ_ONLY_ENABLED=approved-v1`). The 8 new routes answer 503 there (FL-27).

Rehearsed (`$W2/scripts/upgrade-rehearsal-ops.sh`, evidence `rehearsal-ops/summary.txt`). The rehearsal starts from a populated
m28 database written by the main application and checks:
- exactly 2 migrations are applied;
- every pre-existing row of every table is byte-identical (the only additions are the 2 catalogue permission rows);
- ledger totals per account and currency are identical;
- before the privilege scripts there are zero grants on the 13 new tables;
- VERIFY passes, with 105 tables and 41 guards;
- `reconcile()` reports 0 findings and the audit chain is intact;
- the main application still works on the m30 schema (flags-off rollback probe), before and after candidate data;
- all negative SQL passes.

Result of the sandbox run on 19 December 2026 (14:25:52 – 14:29:51Z, `REHEARSAL_OK`, exit 0):

| Check | Result |
|---|---|
| Starting point (m28) | Populated m28 base: 28 migrations, 92 tables VERIFIED, 30 guards. Seeded by the main application (investments 6, journals 8, ledger entries 20, approvals 32, audit events 352, staff 8) |
| Migrations applied | Exactly m29 `7dd54f18f862` and m30 `68340de00543`. The 28 deployed checksums are untouched |
| Data preserved | 91 table digests identical before migration, after migration and after the privilege scripts. Ledger totals per account and currency are identical (1010, 2010, 2020, 2310, 4010, 5010 / NGN) |
| Fail closed | Before the privilege scripts: 0 table and 0 column grants for the 5 roles and PUBLIC; SELECT denied 12/12 |
| VERIFY | 105 tables, 41 guards; `reconcile()` 0 findings; audit chain intact |
| Rollback probes | Main application on m30: probe #1 (approvals 32) OK; probe #2 with candidate records (approvals 42) OK; new-table rows unchanged |
| A4/A5 negative SQL | app 62 / cli 8 / aud 8 / prov 7, all 0 skipped |
| A7 negative SQL | wrk 64 / app 12 / cli 4 / aud 3 / prov 3, all 0 skipped |
| WHT negative SQL | app 20 (9 skipped because no WHT batch row exists in the rehearsal; with FL-29 data: 29 / 0 skipped) / cli 5 / aud 5 / prov 4 / wrk 6 |
| Authz monitor | rc 2 with the only finding `A7_REQUESTS_HELD=1`. This is the expected held request from the A7 seed, not a defect |

In the summary, the line labelled "new tables empty" lists the 14 system notification templates that m29 seeds. The label was
corrected in the script after the run, and the WHT and decision tables were empty.

There is no abort script for migration 30. Before any WHT or decision row exists, the tables can be dropped by a reviewed
forward-fix migration. Once a row exists, it is evidence: the only path is forward fixes and compensating corrections, never deletes.

## 2. Privilege runbook

`docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql` (the matrix, re-runnable) grants:

| Table | Runtime `starfetch_app` | CLI / auditor / provisioner / worker |
|---|---|---|
| `a4a5_release_decisions` | SELECT | none |
| `wht_remittance_batches` | SELECT, INSERT, UPDATE of the state-machine columns only (status, version, approvals, settlement evidence, journal ids, authz evidence) | none |
| `wht_remittance_allocations` | SELECT, INSERT, UPDATE (`active`, `releasedAt`, `releaseReason`) | none |

- Release decisions are written by the **owner role only**, through `ADMIN_A4A5_RELEASE_DECISION_RECORD.sql`. The script is a dry run by default.
- The auditor reaches WHT findings only through `admin_authz.reconcile()`. The auditor function list (`auditor_fns`) is deliberately unchanged.
- Verify with `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql`, which reports `DB_PRIVILEGES_VERIFIED: 105 tables …`.
- No role is granted `finance.wht.*` by this change set. Granting it is a governance action (maker-checker role change) after the owner decisions.

## 3. Guard runbook

`docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql` installs the custody evidence guard on both WHT tables, giving 41 guards in total.
`ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` reports `AUTHZ_PRIVILEGES_VERIFIED: … 50 guards enabled` (41 before the A8/A9 migration). Every journal source type,
including `WHT_REMITTANCE` and `WHT_CORRECTION`, is known to `a4a5_financial_findings` and `a4a5_live_approval`.

Negative proof is **additive**: `docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql`. Run it as each restricted role; it ends with ROLLBACK.

| Role | Checks | What is refused |
|---|---|---|
| app | 29 | Writing / altering / deleting release decisions; changing pinned batch content or allocation amounts; DELETE / TRUNCATE; disabling triggers; forging batches, allocations or WHT journals without evidence; illegal transitions (open → POSTED without evidence, CANCELLED revived, FAILED replayed, CORRECTED undone); re-pointing a posted journal or bank line; rewriting approval citations; version skips; re-activating or directly releasing allocations. |
| cli / aud / prov | 5 / 5 / 4 | Any read or write of the 3 tables. |
| wrk | 6 | Any read or write of the 3 tables and WHT journals. |

FL-29 runs this file for all five roles on batches it has just driven through every state, and requires **0 skipped**. The existing
`ADMIN_A4A5_NEGATIVE.sql` and `ADMIN_A7_NEGATIVE.sql` stay in force unchanged. For A7 worker checks G02 / G10 / G11 the integration
data set (NT-SEED) now builds the RETRYING, CANCELLED and HELD preconditions through the real API and worker, so those checks run
instead of skipping. The A7 code and scope are unchanged.

## 4. Windows verification (PowerShell 7, native PostgreSQL 17): permanent compatibility with PR #93

Before this change, `scripts/a6a7/a6a7-local.ps1` could only verify the original A6/A7 delivery. Prepare required
`HEAD == df5dd82` and an exact 166-path change set, setup required 29 migrations, and `A6A7_PINS.json` pins `approval.service.ts`,
which this change set modifies. On the combined tree, every run failed at prepare.

The fix is a pins **profile**: `-Pins <file>`.
- **Default (`A6A7_PINS.json`):** unchanged legacy behaviour. It still refuses any HEAD other than df5dd82 (re-checked).
- **`scripts/ops/A4A5_OPS_PINS.json`** checks by **content identity** instead of by HEAD:
  - The whole working tree is staged into a throw-away index (`GIT_INDEX_FILE`; the user's index is never touched) with
    `core.autocrlf=input`, so CRLF checkouts hash like LF. The pins file itself is removed, and `git write-tree` must equal
    `expectedTree`.
  - So the change set passes whether it sits uncommitted on main `5f8b0b11`, on a branch, or merged, as long as the content is identical.
  - Every changed file still matches its CRLF-normalised SHA-256 (230 pins), and migrations 29 / 30 match `migrationSha256`.
  - Setup expects `expectedMigrations` (30).
  - Verify also regenerates the A4/A5 OpenAPI, the 100 fixtures and the action matrix byte-identically and runs the fixture semantics check.
  - Integration also runs `ADMIN_A4A5_WHT_NEGATIVE.sql`. It requires `0 skipped` for every A7 role, and it requires the authz
    monitor to report exactly the deliberately seeded `A7_REQUESTS_HELD=1` and nothing else.
- **Tamper tests (Linux pwsh 7.4.6):**
  - a CRLF copy of a pinned file → pass;
  - a stray untracked file → tree mismatch;
  - an edit to an unpinned file → tree mismatch;
  - an edit to a pinned file → SHA mismatch.
- **Regenerate** the profile after any change: `python3 starfetch-investment-backend/docs/admin/tools/gen-a4a5-ops-pins.py`.

Run on Windows from the repository root, on main `5f8b0b11` with the cumulative patch applied (or the PR #93 branch plus the ops patch):

```powershell
pwsh -File starfetch-investment-backend\scripts\a6a7\a6a7-local.ps1 -Stage all -Port 55417 `
     -PgBin 'C:\Program Files\PostgreSQL\17\bin' -WorkDir "$env:LOCALAPPDATA\starfetch-a4a5-ops-local" `
     -Pins starfetch-investment-backend\scripts\ops\A4A5_OPS_PINS.json -RequireContractTools
```

PostgreSQL is started with `Start-Process pg_ctl` (stdout/stderr to files, bounded wait, explicit exit code) and polled with
`pg_isready`. Exit code 0 only when every stage passed. The summary is `<WorkDir>\logs\summary.txt`, and `-Stage artifact` writes a
sanitised evidence ZIP plus `.sha256`.

**Windows has NOT been run.** The authors ran the scripts only on Linux, with PowerShell 7.4.6 and PostgreSQL 17 binaries:
- prepare, setup and integration with the ops profile: all OK;
- the verify stage's contents (static, unit, full restricted e2e, contract) were run through the Linux acceptance script, not
  through pwsh, to avoid a second full suite.

Windows-only branches (`icacls`, `.exe` resolution, `%LOCALAPPDATA%`) have not run.

## 5. Release / activation runbook (document only: nothing here was done)

Prerequisites, in order. Each item belongs to a named owner, and none may be fabricated:
1. Named owners sign the pending decisions (decision record §3): at minimum POL-26 (WHT authority codes, the clearing account
   confirmed by Finance, the WHT policy codes) and POL-13 (the reconciled opening position at a cut-off date). Other PENDING
   policies block the actions that depend on them.
2. The owner role records each decision with `ADMIN_A4A5_RELEASE_DECISION_RECORD.sql`: a dry run first, then `-v commit_decision=1`.
3. A reviewed code change marks the register entry APPROVED and pins `{ effectiveVersion, approvedValueSha256 }` in
   `A4A5_RELEASE_PINS`. Compute the hash offline with `node scripts/ops/release-value-hash.mjs value.json --check POL-26|POL-13`.
   This is the same hash the database stores.
4. `GET /finance/release-policy` and `GET /finance/opening-state` must show the entries ACTIVE / READY, with checklist OS-1..6
   signed (OS-5 and OS-6 are manual).
5. Governance grants `finance.wht.prepare` / `finance.wht.approve` / `transactions.settle.verify` / `finance.approve` to **distinct**
   named staff (maker, verifier, approver) by maker-checker. There is no blanket financial-write role and no self-approval.
6. Flags. Only after the steps above, in a separately approved window:
   - **delete** `ADMIN_A4A5_READ_ONLY_ENABLED` (delete the variable; do not set it to `false` or empty);
   - set the full flags only on the Vercel projects `starfetch-api` and `starfetch`;
   - set the ledger reference digest secret only on `starfetch-api`;
   - leave the policy mode unset (production);
   - never touch `starfetch-admin`.

## 6. Rollback

- **Application rollback (flags off):** redeploy the previous application (main) on the m30 schema. This was rehearsed twice, before
  and after candidate rows. The old code reads the populated A1–A5 data and completes a maker-checker write; m29 / m30 rows are untouched.
- **Read-only fallback:** restore `ADMIN_A4A5_READ_ONLY_ENABLED=approved-v1`, which takes precedence; the parsing is fail-closed in
  Next and Nest. All A4/A5 writes, the 8 operational routes and quotes answer 503.
- **Data:** posted journals, remittance batches, allocations and decisions are evidence and are never edited or deleted. Errors are
  handled as follows:
  - wrong remittance: an approved `WHT_REMITTANCE_CORRECTION`, which mirrors the journal and releases the allocations;
  - batch not yet posted: `WHT_REMITTANCE_CANCEL`;
  - bank rejected or returned the payment: settle as `FAILED`;
  - wrong decision: a superseding decision version plus a new pin.
