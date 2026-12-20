# A4/A5 contract change log: 0.5.1-a4a5 → 0.7.0-a4a5-ops (operational closeout)

0.7.0-a4a5-ops is **additive** to 0.5.1-a4a5. The paths, schemas and fixtures of 0.5.1 are unchanged in shape. The version
skips 0.6.x because `0.6.0-a6a7` is the A6/A7 contract (`ADMIN_A6_A7_OPENAPI.json`), which is also unchanged except for the
documented `AccountBalances` link.

| | 0.5.1-a4a5 | 0.7.0-a4a5-ops |
|---|---|---|
| Paths / operations | 29 / 33 | 36 / 41 |
| Schemas | 62 | 76 |
| Approval actions | 18 | 22 (`WHT_REMITTANCE_AUTHORIZE`, `_SETTLE`, `_CANCEL`, `_CORRECTION`) |
| Fixtures | — | 100 (68 success, 32 error), all schema-valid, 0 semantic problems |
| Action matrix | — | 22 rows, 42 transitions |

## New operations (tags: Finance operational closeout; WHT remittance)

The 8 new operations, all behind the A5 ledger feature:
- `getReleasePolicy`;
- `getWhtSchedule`, `listWhtRemittanceBatches`, `prepareWhtRemittanceBatch` (201), `getWhtRemittanceBatch`,
  `requestWhtRemittanceChange` (202 ApprovalRequest);
- `getOpeningState`, `getAccountBalanceContract`.

During read-only inspection all of them answer 503. The 15-route inspection allowlist is unchanged.

## New schemas

- **Release policy:** `ReleasePolicy`, `ReleasePolicyEntry`, `ReleasePolicyAction`.
- **WHT:** `WhtSchedule`, `WhtScheduleLine`, the liability roll-forward / totals / proposal objects, `WhtRemittanceBatch` (+ allocation,
  journal and list types), and the prepare / change request bodies (cancel, correction, settle POSTED and settle FAILED variants).
- **Opening state:** `OpeningState` (readiness, rows, checklist).
- **Balance contract:** `BalanceContract` (`balance-contract/1`: per-currency available / posted / reserved / postedPrincipal as
  `{ minor | null, state }`, completeness and reasons, reservations).

## New blockers (22)

- **Release policy:** `RELEASE_POLICY_NOT_ACTIVE`, `RELEASE_POLICY_STALE`, `RELEASE_POLICY_MISMATCH`, `RELEASE_DECISION_INTEGRITY`,
  `OPENING_STATE_NOT_RECORDED`.
- **Schedule:** `WHT_SCHEDULE_EMPTY`, `WHT_SCHEDULE_STALE`, `WHT_SCHEDULE_MISMATCH`.
- **Source:** `WHT_SOURCE_UNCLASSIFIED`, `WHT_SOURCE_MISMATCH`, `WHT_SOURCE_ALREADY_ALLOCATED`.
- **Configuration and period:** `WHT_AUTHORITY_NOT_CONFIGURED`, `WHT_CLEARING_ACCOUNT_NOT_APPROVED`, `WHT_PERIOD_NOT_CLOSED`,
  `WHT_LIABILITY_NEGATIVE`.
- **Batch state:** `WHT_BATCH_NOT_DRAFT`, `WHT_BATCH_NOT_AUTHORIZED`, `WHT_BATCH_NOT_POSTED`, `WHT_BATCH_TRANSITION`.
- **Bank evidence:** `WHT_BANK_DEBIT_REQUIRED`, `WHT_BANK_DEBIT_MISMATCH`, `BANK_REFERENCE_ALREADY_USED`.

## Behaviour changes on existing operations (production mode only; synthetic mode unchanged)

- Availability, prepare, quote, money-flow verification and approval now also check the **release state**. A policy-dependent
  action needs the baseline approval or a pinned, intact owner decision. Every money action also needs POL-13 READY. In
  production this change set records no decision, so these actions report the new release blockers instead of only the register
  blockers.
- Two actions are exempt because they depend on no policy:
  - `INVESTMENT_FUNDING_RELEASE`, which posts nothing and only releases a reservation. It is listed as the release action of
    `INVESTMENT_FUNDING_VERIFY`, so a stranded reservation can always be resolved.
  - `WHT_REMITTANCE_CANCEL`.
- The approval detail allowlist gains the WHT keys `batchReference`, `authorityCode`, `allocationCount`, `scheduleHash`,
  `clearingAccountCode`, `referenceMasked` and `journalId`. There are no digests.

## Database (migration 30, additive)

The migration adds:
- tables `a4a5_release_decisions`, `wht_remittance_batches` and `wht_remittance_allocations`;
- journal source types `WHT_REMITTANCE` / `WHT_CORRECTION`;
- the permissions `finance.wht.prepare` / `finance.wht.approve` as catalogue rows only (the Super Admin deny-list becomes 32);
- reconcile findings.

See `ADMIN_A4_A5_OPS_RUNBOOKS.md`.
