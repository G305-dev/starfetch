# Admin A4 + A5 — runbooks: upgrade, rollback, forward-fix, deployment, feature gating, monitoring, policies, no-go

Status: **SYNTHETIC ACCEPTANCE ONLY. Nothing has been committed, pushed, deployed or enabled.**

Every step that touches a real database is a **future change-window step**: it needs a ticket and named operators, and it has not been performed. The commands are the ones proven in the sandbox (see `ADMIN_A4_A5_UPGRADE_REHEARSAL.md`).

---

## 0. No-go list: what must NOT happen with this package

1. **No production enablement.** `ADMIN_PRODUCTS_INVESTMENTS_ENABLED` and `ADMIN_FINANCIAL_LEDGER_ENABLED` stay **unset** in every non-test environment. This includes staging that carries real data.
2. **No enablement while any policy it depends on is PENDING.** Six management decisions are APPROVED (POL-04, POL-05, POL-21…POL-24; source and scope in `ADMIN_A4_A5_POLICY_REGISTER.md`). Every accounting, tax, compliance, operational and staffing policy (POL-01…03, 06…19) is still PENDING, and POL-20 is UNSUPPORTED. The code enforces this: with the flags on in production, every action that depends on a PENDING policy is BLOCKED (`POLICY_NOT_CONFIGURED`, `TAX_POLICY_NOT_CONFIRMED`, `PERMISSION_NOT_APPROVED`).
3. **No `ADMIN_A4A5_POLICY_MODE=synthetic-test-only`** outside an isolated synthetic environment. Production ignores it and reports it. Never set it anyway.
4. **No real money, bank references or investor data** in tests, fixtures, logs or screenshots. All fixtures are synthetic.
5. **No opening balances, no legacy backfill.** Legacy `portfolios`, `holdings` and `transactions` stay read-only (POL-13).
6. **No redemption, rollover or taxed maturity settlement in production until POL-16 (WHT), POL-17 (accounts 2310/4010), POL-03 (calc basis) and, for rollover, POL-18 (consent standard) are decided.** They are implemented (0.4.0) and blocked by `TAX_POLICY_NOT_CONFIRMED` / `POLICY_NOT_CONFIGURED`. Never auto-roll over. Never compute DPM/NDPM returns (POL-20).
7. **No JOINT investments** (POL-14).
8. **No granting of the proposed keys.** `products.deactivate.request`, `transactions.settle.request` and `maturities.settlement.request` stay ungranted until POL-09 is approved. When approved, they are granted only through ROLE_DEFINITION_CHANGE maker-checker. SUPER_ADMIN never receives the two settlement keys.
9. **No staffing below 3 independent eligible people per money flow** (POL-15).
10. **Database shortcuts:**
    - no `prisma migrate resolve`, `prisma db push` or `prisma format`;
    - no manual edit of an applied migration;
    - no SECURITY DEFINER function in `public`;
    - no runtime role with privileges on `admin_authz`;
    - no broadening of the A3 provisioner.
11. **No disabling guard triggers** (`zz_authz_evidence_guard`, ledger rule triggers), not even "temporarily".
12. **No reusing another admin secret** as `ADMIN_LEDGER_REFERENCE_DIGEST_KEY`. The config refuses it.
13. **No deleting an old reference-digest key** that is registered in `ledger_reference_keys`. That would break duplicate detection: operations then fail with `REFERENCE_KEY_ROTATED`.
14. **No commit, push, merge or deploy** of this package without David's review and the normal release approval.
15. **Do not rely on the Windows guide** until it has actually been run on Windows. Nobody has run it.

## 1. Upgrade (database + application), future change window

Preconditions:
- A3 (`ab5a55a`) is in production.
- A backup or point-in-time-restore point exists and has been tested.
- The change ticket names the DB owner operator.
- The authz monitor is CLEAN.
- `admin_authz.reconcile()` returns 0 findings.

| Step | Command (as the schema owner unless stated) | Expected |
|---|---|---|
| 1 | Record the pre-state: `SELECT count(*) FROM pg_tables WHERE schemaname='public'`, plus the authz monitor run | 72 tables; monitor CLEAN |
| 2 | `npx prisma migrate deploy` (candidate build) | 28 migrations; `20261214090000_admin_a4a5_products_ledger` (sha256 `305dc252…731a2`, unchanged since 0.3.0), `20261215090000_admin_a4a5_investment_policies` (sha256 `48cc993d…ba5d2c`, unchanged since 0.4.0), `20261216090000_admin_a4a5_final_policy` (sha256 `95af8c77…52b98`, unchanged since 0.5.0) and `20261217090000_admin_a4a5_schedule_binding` (sha256 `d175998b…3f7b0a`, additive, 0.5.1) applied. The 24 deployed migrations are byte-identical |
| 3 | `psql -v ON_ERROR_STOP=1 $SQLV -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql` | rc 0 (classifies the 20 new tables) |
| 4 | `… -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql` | rc 0 |
| 5 | `… -f docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql` (idempotent re-run) | rc 0 |
| 6 | `… -f docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql` | rc 0; installs the 15 A4/A5 table guards (incl. `investment_redemptions`, `investment_rollovers`, and 0.5.0 `investment_interest_periods`, `money_flow_verifications`) |
| 7 | `… -v provisioner_role=… -f docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql` | rc 0; 0 privileges on A4/A5 tables |
| 8 | `… -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` and `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` | `92 tables …match the matrix exactly`; `30 guards enabled` |
| 9 | As each role: `psql "<role url>" -v as=app\|cli\|aud\|prov -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql` | `A4A5_NEGATIVE_OK` for each role, `0 FAIL` |
| 10 | Deploy the candidate application **with both A4/A5 flags unset** | `/admin/products` … → 503 `FEATURE_UNAVAILABLE`; A1–A3 unchanged |
| 11 | Authz monitor run, plus `SELECT * FROM admin_authz.reconcile()` as the auditor | CLEAN / 0 findings |

`$SQLV` is `-v authz_role=… -v app_role=… -v cli_role=… -v auditor_role=…` with the production role names.

Steps 2–9 can run while the A3 application is still serving: A3 code does not touch the new tables. Between steps 2 and 3, the new tables have **no grants at all** (fail closed, as the rehearsal proved).

The upgrade step does not add a new monitor, workflow or secret. `admin-authz-monitor.yml`, `admin-a3-provisioning*.yml` and `backend-security.yml` are unchanged. The monitor script is identical in A3 and candidate and covers the A4/A5 tables through the extended `admin_authz.reconcile()` (§5).

## 2. Deployment and feature gating (D-16)

| Variable | Value for "on" | Default / production now |
|---|---|---|
| `ADMIN_PRODUCTS_INVESTMENTS_ENABLED` | exactly `approved-v1` | **unset** |
| `ADMIN_FINANCIAL_LEDGER_ENABLED` | exactly `approved-v1` | **unset** |
| `ADMIN_LEDGER_REFERENCE_DIGEST_KEY` | ≥ 32 random bytes, same encoding as the other admin secrets (`ADMIN_A2_PRODUCTION_CONFIG.md`); unique | unset |
| `ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID` | `[A-Za-z0-9._-]{1,64}` | unset |
| `ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS` | `keyId:secret,…` (max 8): every key that was ever current | unset |
| `ADMIN_A4A5_POLICY_MODE` | `synthetic-test-only` (synthetic environments only; ignored in production) | unset |

Behaviour:
- The flags are independent.
- Products, investments and maturities need `PRODUCTS_INVESTMENTS`. Transactions and finance need `FINANCIAL_LEDGER`.
- With the ledger off, every money step returns 503 `FEATURE_UNAVAILABLE {feature: FINANCIAL_LEDGER}`, including the A4 money steps and their step-up issuance. The detail view shows those actions as UNAVAILABLE with `FEATURE_DEPENDENCY_UNAVAILABLE`.
- The ledger turns itself off (fail closed) when the key or key id is missing or malformed, when the key reuses another admin secret, or when the previous-keys list is malformed. The log names the variable but never prints its value.
- Guard order: service auth → session → CSRF → feature → authorization. A disabled feature does not reveal whether a resource exists.

Recommended enablement order (a **future** release, only after §6 is closed):
1. products / investments in a synthetic staging environment;
2. the ledger in a synthetic staging environment;
3. production, only with an approved release ticket.

Disable = unset the flag and restart. Data stays and remains consistent, because every state change is atomic per approval.

**Key rotation:**
1. Generate a new key and key id.
2. Move the old pair into `…_PREVIOUS_KEYS`.
3. Deploy.
4. Never remove a key id that is still registered in `ledger_reference_keys`.

## 3. Rollback

**Application rollback (preferred, at any time while no A4/A5 data exists):**
1. Unset both flags.
2. Redeploy the A3 build `ab5a55a`.
3. Leave the schema in place.

The rehearsal showed the pinned A3 CLI and monitor working on the upgraded schema. Because A4/A5 is additive, A3 code ignores the 20 tables and the new functions.

After a rollback:
- Run VERIFY from the **candidate** tree (it knows the 92 tables). The A3 VERIFY would report the 20 new tables as unclassified.
- If A4/A5 approval requests exist, the A3 Approval Center would show action values it does not know. So an application rollback after enablement is a **forward-fix decision** (§4), not a routine step.

**Schema rollback:** there is intentionally **no** rollback SQL (as in A3, decision A3-D5).
- Journals, entries and settlements are append-only and protected against deletion and truncation by design.
- Dropping the tables would destroy financial evidence.

If the migration must be removed before any A4/A5 row exists (for example, it was applied to the wrong database), restore from the pre-change backup or point-in-time recovery taken in §1. Never use `migrate resolve` or manual DROP statements.

**Failed migration mid-way:** the migration file has no wrapping transaction, and Prisma does not add one. A failure can leave the migration partly applied and recorded as failed (Prisma error P3009 on the next deploy). In that case:
1. Restore the pre-change snapshot from §1, following the A2 recovery procedure (`ADMIN_A2_EMERGENCY_RECOVERY_RUNBOOK.md`), as the A3 production runbook does.
2. Fix the cause.
3. Re-run the upgrade.

Never use `prisma migrate resolve` and never mark the migration as applied by hand.

## 4. Forward-fix

Use forward-fix whenever data exists or the cause is a bug:
1. Unset the affected flag. Reads stay available through the other flag. A1–A3 are unaffected.
2. Keep the data. Do not edit ledger rows: they are append-only, and the guards refuse edits.
3. Correct money effects only through the normal actions:
   - a mistaken POSTED deposit or withdrawal: `TRANSACTION_REVERSE`;
   - a funded instruction that cannot be booked: `INVESTMENT_FUNDING_RELEASE`;
   - bank-clearing or suspense differences: `LEDGER_ADJUSTMENT` (1010 / 2990 only).
4. Fix code in a new migration or release. Never edit `20261214090000_admin_a4a5_products_ledger`, `20261215090000_admin_a4a5_investment_policies` or `20261216090000_admin_a4a5_final_policy` once it is applied anywhere.
5. Before re-enabling, run `admin_authz.reconcile()` and expect 0 findings. Finding codes:
   - `POSTING_MISSING`, `RESERVATION_MISSING` / `RESERVATION_STATE`;
   - `POSITION_MISSING` / `POSITION_MISMATCH`;
   - `JOURNAL_UNBALANCED` / `JOURNAL_LINEAGE` / `JOURNAL_ENTRIES_DIGEST_MISMATCH`;
   - `SETTLEMENT_LINEAGE`, `RECONCILIATION_LINEAGE`, `STATEMENT_INTEGRITY`.

   Any finding is an incident: follow `ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md`.

## 5. Monitoring (install / verify)

Nothing new to install. The existing authz monitor (`scripts/admin-authz-monitor.mjs`, workflow `admin-authz-monitor.yml`, secret `ADMIN_AUDITOR_DATABASE_URL`) calls `admin_authz.reconcile()`. After step 6 of §1, `reconcile()` also checks the A4/A5 tables, using the finding codes listed in §4.

Verify after the upgrade:
1. Run the monitor manually (`--dir <path>` locally, or `workflow_dispatch`).
2. Expect `"status":"CLEAN"`.

The auditor can page journal entries through `admin_authz.ledger_entries(after, limit)`. It returns at most 10,000 rows per call, so page by the last id. The auditor cannot SELECT the financial tables directly.

## 6. Pending policies and staffing

Owner sign-off is needed before any production enablement. The register is in `ADMIN_A4_A5_ACTION_MATRIX.md` §5 and the code is `A4A5_POLICY_REGISTER`.

| Id | Status | Owner | Topic |
|---|---|---|---|
| POL-01 | PENDING | Finance | Chart of accounts (1010/2010/2020/2990/5010) |
| POL-02 | PENDING | Finance | Posting templates |
| POL-03 | PENDING | Finance + Compliance | Return calculation (only a synthetic ACT/365 floor exists) |
| POL-04 | UNSUPPORTED | Finance + Compliance | Early / partial redemption |
| POL-05 | UNSUPPORTED | Finance + Compliance | Rollover |
| POL-06 | PENDING | Finance + Operations | Settlement evidence standard |
| POL-07 | PENDING | Finance | Partial / excess payments (exact only) |
| POL-08 | PENDING | Finance | Business date, time zone, cut-off |
| POL-09 | PENDING | Finance + Compliance | The three proposed permission keys |
| POL-10 | PENDING | Finance | Accounting and funding of returns (5010) |
| POL-11 | PENDING | Finance + Operations | Bank statement source / format / retention |
| POL-12 | PENDING | Finance | Manual adjustments (1010 / 2990 only) |
| POL-13 | PENDING | Finance + Compliance | Opening balances / legacy rows (none migrated) |
| POL-14 | PENDING | Compliance | JOINT eligibility |
| POL-15 | PENDING | Operations | Staffing |

Approving a policy is a **code change**: it updates the register status, plus a calculation policy where needed. That change goes through review and release. It is not an environment switch.

**Staffing (POL-15).** The engine enforces maker ≠ checker on every request and the extra independence rules in the matrix:
- the booker must differ from the funding verifier and its maker;
- the settlement verifier must differ from the approver of the transaction;
- the reconciliation checker must not be the statement importer.

Minimum: **3 distinct eligible people per investment** (preparer, funding verifier, booker) and **per transaction** (preparer, approver, settlement verifier). A fourth independent approver is recommended for absences. With fewer people, requests stay PENDING with `INDEPENDENT_ACTOR_REQUIRED`. That is the intended behaviour and must not be bypassed.

## 7. Production runbook: 0.4.0 policy implementation (redemption, rollover, WHT)

**Nothing in this section is to be executed now.** It is the order for a future, approved change window.

| # | Gate | Owner | Evidence required before the next step |
|---|---|---|---|
| 1 | Upgrade the DB + application with both A4/A5 flags **unset** (§1, steps 1–11) | DB owner + release manager | VERIFY lines (92 tables, 30 guards), NEGATIVE OK for 4 roles, reconcile() 0 findings |
| 2 | Decide POL-01/02/10/17: chart of accounts and posting templates, including 2310 WHT payable and 4010 penalty income | Finance | Signed decision; then code change: account registry status + template approval |
| 3 | Decide POL-03 and POL-08: day count, rounding, business date. The recommendation is ACT/365, floor to the kobo, WAT business date | Finance + Compliance | Signed decision; then `SIMPLE_ACT365_FLOOR_V1` → APPROVED in code (new release; the calc policy is versioned, so existing term versions keep theirs) |
| 4 | Decide POL-16: WHT applicability, exemptions, base (gross vs after penalty), deduction timing, remittance and reporting | Finance + Compliance (tax adviser) | Signed decision; then `WHT_10PCT_V1` → CONFIRMED, or a new `WHT_…_V2`. Remittance out of 2310 is **not implemented** and needs its own design |
| 5 | Decide POL-18 (consent evidence standard, retention, which options each product offers) | Compliance + Operations | Signed standard; product term versions list `rolloverOptions` through PRODUCT_TERMS_CHANGE (maker-checker) |
| 6 | Decide POL-09 / POL-15: role grants (ROLE_DEFINITION_CHANGE, maker-checker) and at least 3 eligible staff per money flow | Compliance + Operations | Approved role definitions; staffing roster |
| 7 | Enable `ADMIN_PRODUCTS_INVESTMENTS_ENABLED`, then `ADMIN_FINANCIAL_LEDGER_ENABLED` (each `approved-v1`, plus the reference-digest key), in a change window | Release manager | Capabilities show ENABLED. A synthetic smoke in a non-production copy first |
| 8 | First live redemption / rollover: supervised, small amount, both makers and checkers present | Finance + Operations | Journal balanced; `reconcile()` 0 findings; the investor statement matches the quote |

**Monitoring after activation:** the authz monitor (unchanged) plus `admin_authz.reconcile()` daily as the auditor. Its financial section also covers the 0.4.0 rows: redemption and rollover journals bound to their approval, redeemed principal = Σ redemptions, REDEEMED / ROLLED_OVER states backed by their record, journals balanced.

**Rollback of 0.4.0 alone:** set the flags unset (instant). Migration 26 is additive and may stay. If it must be removed before any 0.4.0 row exists, use a forward-fix migration that drops the two tables and the columns (never edit the applied migration). Once a redemption or rollover row exists, the only path is forward-fix (§4).

## 8. Production runbook: 0.5.0 final commercial policy (DEC-2) and migration 27

**Nothing in this section is to be executed now.** No deploy, migration, activation, commit, push or merge is authorised by this package. DEC-2 is a commercial decision; it does not approve the detailed policies listed as PENDING in `ADMIN_A4_A5_POLICY_REGISTER.md`, and it is not a production authorisation.

| # | Gate | Owner | Evidence required before the next step |
|---|---|---|---|
| 1 | Upgrade the DB + application with both A4/A5 flags **unset** (§1, steps 1–11; 28 migrations with the 0.5.1 erratum, §9) | DB owner + release manager | VERIFY lines (92 tables, 30 guards), NEGATIVE OK for 4 roles, reconcile() 0 findings |
| 2 | DEC-2 #5: Finance approves the chart of accounts (incl. 5010 investment return expense, 2310 withholding tax payable, 4010 early redemption penalty income) and the opening balances **before** any data migration (POL-01/02/10/17) | Finance | Signed approval naming each account and template; opening-balance file reconciled. Legacy data stays read-only until then |
| 3 | POL-16 details (applicability, exemptions, timing, remittance, reporting). DEC-2 #3 fixed only the base (10 % of gross attributable interest, before the penalty) | Finance + Compliance (tax adviser) | Signed decision; then `WHT_10PCT_V1` → CONFIRMED in a release. Remittance out of 2310 stays blocked (`TAX_POLICY_NOT_CONFIRMED`) |
| 4 | POL-09 / POL-15 / POL-27: role definitions that grant `money-flows.verify` (proposed, in no role today) through ROLE_DEFINITION_CHANGE (maker-checker), and a roster with at least three distinct eligible people per money flow | Compliance + Operations | Approved role definitions; roster. DEC-2 #6 is a design direction only, not a grant |
| 5 | POL-03/08/19: confirm the calculation policies to offer (ACT/365 default; ACT/360 and ACT/366-leap only where approved) and which products may pay MONTHLY / QUARTERLY | Finance | Signed list; product term versions through PRODUCT_TERMS_CHANGE |
| 6 | DEC-2 #7: JOINT stays restricted until Compliance confirms | Compliance | Written confirmation (not part of this release) |
| 7 | Enable flags in a change window (§2), synthetic smoke in a non-production copy first | Release manager | Capabilities ENABLED; smoke evidence |
| 8 | First live periodic interest settlement, custom rollover and three-person approval: supervised, small amounts | Finance + Operations | Journals balanced; reconcile() 0 findings; investor statement matches the schedule / quote |

### 8.1 Migration 27: what it adds

- Tables `investment_interest_periods` (schedule rows, SCHEDULED → SETTLED once, in order) and `money_flow_verifications` (insert-only).
- Columns on `investment_maturities` / `investment_rollovers` (periodic interest/tax already paid, rollover calculation policy, custom rollover principal).
- Trigger `admin_approval_requests_three_person`: APPROVED for the six money-flow actions needs a verification bound to the request version and payload hash, by someone other than the approver (SQLSTATE 42501). The verification table is read **only** for those six actions (nested condition): approvals of every other action, including the A2 authority-key / emergency-recovery path under the CLI role (which has no access to `money_flow_verifications`), never touch it (regression A2 R-10).
- Permission `money-flows.verify` (in no role) and the Super Admin deny-list 29 → 30.
- Fail-closed evidence placeholders on both new tables until `ADMIN_A4A5_AUTHZ_GUARDS.sql` runs.

### 8.2 Rollback of 0.5.0

- **Application:** unset both A4/A5 flags (instant). Redeploying the A3 build `ab5a55a` remains the supported application rollback (A3 code ignores all 20 A4/A5 tables; rehearsed on the 27-migration schema).
- **Do not** run the 0.4.0 application against the 27-migration schema with the flags on: its approvals of the six money-flow actions would be refused by the three-person trigger (fail closed). If 0.4.0 is required, keep both flags unset.
- **Schema:** there is no down migration (decision A3-D5). Migration 27 is additive and may stay with the flags off. If it must be removed **before any 0.5.0 row exists** (no `investment_interest_periods`, no `money_flow_verifications`, no rollover with `rolloverPrincipalMinor`), restore the pre-change backup / point-in-time recovery from §1. Never `migrate resolve`, never DROP by hand.
- **Failed mid-way:** as §3 (restore the snapshot, fix, re-run). The A3 → 25 → 26 → 27 path is rehearsed step by step.

### 8.3 Forward-fix for 0.5.0

- Data exists → forward-fix only (§4). Interest periods, verifications and journals are never edited.
- A wrongly settled period: no claw-back exists or is implemented. Correct through `LEDGER_ADJUSTMENT` only under an approved Finance decision; redemption after paid periodic interest stays BLOCKED (`PAID_INTEREST_PENALTY_POLICY_PENDING`).
- A stuck verification (request changed after verifying): the verification is bound to the old version/hash and no longer counts. The maker withdraws (or a checker rejects) the request and creates a new one.
- Code fixes go into migration 28+; never edit migration 27 after it is applied anywhere.

## 9. 0.5.1 erratum: migration 28 (schedule binding)

**Nothing in this section is to be executed now.** It ships with the same gates as §8 (flags unset first; no activation authorised).

### 9.1 What it adds

- Two `BEFORE` triggers and their functions; **no table, column, grant, permission or seed changes**, and no existing row is read or rewritten (they fire only on new writes).
- `investment_maturities_terms_binding` (BEFORE INSERT on `investment_maturities`): the schedule of a new maturity must equal what the immutable term and the executing approval imply — start = UTC date of the APPROVED `scheduleApprovalId`'s `executedAt` (for a rollover, also the rollover value date of that approval), due date = start + term tenor, `calculationPolicyCode` = the term's policy, `expectedReturnMinor` = `a4a5_interest_minor(policy, principal, rate, start, due)` (the same function the 0.5.0 CHECKs use: ACT/365 / ACT/360 / ACT/366-leap, FLOOR or HALF_UP, the historical floor default for NULL / legacy codes).
- `investments_terms_binding` (BEFORE UPDATE on `investments`, FUNDED → BOOKED only): an APPROVED `INVESTMENT_BOOK` approval must exist, `bookedAt` = its `executedAt`, and the start / maturity dates = the derived schedule.
- A disagreeing write raises `SCHEDULE_TERMS_MISMATCH` (SQLSTATE 23514); the whole approval transaction rolls back (request stays PENDING, nothing posts, reservation stays ACTIVE). The API computes the same figures itself, so legitimate requests are unaffected (FL-02, FL-06, FL-16..FL-25 green).
- Why: 0.5.0 bound the money arithmetic of settlements but not the booking / rollover schedule itself; a runtime-credential write with valid evidence could record a wrong expected return, policy or dates (proven: `fl25-prefix-*-050-schema.out`).

### 9.2 Verify

- `SELECT tgname FROM pg_trigger WHERE tgname IN ('investment_maturities_terms_binding','investments_terms_binding') AND NOT tgisinternal` → both rows.
- The upgrade rehearsal step 3d (A3 → 25 → 26 → 27 → 28) logs the sha256 and both triggers; VERIFY lines unchanged (92 tables, 30 guards), NEGATIVE OK for the four roles, reconcile() 0 findings.

### 9.3 Rollback / forward-fix

- Application: unset both A4/A5 flags (instant); the 0.5.0 application runs unchanged on the 28-migration schema (it writes the same derived figures).
- Schema: additive, may stay. If it must be removed, a forward-fix migration drops the two triggers and functions (never edit or `migrate resolve` the applied migration). Removing it re-opens finding 2a; do it only with the flags unset.
