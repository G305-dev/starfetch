# Emmanuel: Admin A4/A5 operational closeout, consolidated frontend / BFF handoff (19 December 2026)

Contract: **`ADMIN_A4_A5_OPENAPI.json` 0.7.0-a4a5-ops** (36 paths, 41 operations, 76 schemas, 22 approval actions, 107 blockers).
Fixtures: **`ADMIN_A4_A5_FIXTURES.json`** (100 synthetic fixtures, 68 success and 32 error). Both are delivered next to this file
and are byte-identical to `docs/admin/` in the patch.

Status: implemented and tested in the sandbox. **Not deployed. Owner approvals are pending. Not production ready.** In production
mode every money action stays blocked until the named owners decide (see `ADMIN_A4_A5_OPERATIONAL_DECISION_RECORD.md`). The UI must
show those blocks; it must never work around them.

What this handoff covers:
- It is **additive** to `EMMANUEL_ADMIN_A4_A5_FRONTEND_HANDOFF.md` (0.5.1 / read-only inspection) and the A6/A7 handoff. Nothing
  existing changes shape. The A6 finance reads keep their shapes and still answer 503 during inspection.
- Your frontend patch is **not a blocker**. The only item pending on your side is the real Next BFF → Nest integration test.
- No change to `starfetch-admin` (Vercel) is needed or allowed.

## 1. New routes (all under `/api/v1/admin`, A5 ledger feature, BFF-signed, no-store)

| Operation | Method / path | Permission | Notes |
|---|---|---|---|
| getReleasePolicy | GET `/finance/release-policy` | `finance.read` | Production / synthetic mode; per policy: register status, activation (`ACTIVE`, `NOT_ACTIVE`, `STALE`, `MISMATCH`, `INTEGRITY`), blocker, expected pin, recorded decision; per action: policies, dependencies, blockers |
| getWhtSchedule | GET `/finance/wht/schedule?currency&periodStart&periodEnd[&whtPolicyCode]` | `finance.read` | Every WHT 2310 credit with traced source, policy version, investor account, classification, state; liability roll-forward; proposal (amount + schedule hash) |
| listWhtRemittanceBatches | GET `/finance/wht/remittance-batches[?status&currency]` | `finance.read` | Paged list |
| prepareWhtRemittanceBatch | POST `/finance/wht/remittance-batches` | `finance.wht.prepare` | 201 DRAFT. **Idempotency-Key required.** Body pins `expectedAmountMinor` + `expectedScheduleHash` from the schedule proposal; a stale proposal → 422 `WHT_SCHEDULE_STALE` |
| getWhtRemittanceBatch | GET `/finance/wht/remittance-batches/{batchId}` | `finance.read` | Detail: allocations, journals, history (`event`), `availableActions` |
| requestWhtRemittanceChange | POST `/finance/wht/remittance-batches/{batchId}/change-requests` | maker per action | **202** ApprovalRequest (receipt). Needs If-Match, step-up (payload hash), Idempotency-Key |
| getOpeningState | GET `/finance/opening-state[?currency]` | `finance.read` | POL-13 readiness, rows, checklist OS-1..6 |
| getAccountBalanceContract | GET `/finance/balance-contract/{accountId}[?currency]` | `finance.read` | `balance-contract/1` |

During read-only inspection (`ADMIN_A4A5_READ_ONLY_ENABLED=approved-v1`), all 8 routes answer **503**. They are deliberately not in the
15-route inspection allowlist, which is unchanged.

## 2. WHT remittance flow (three distinct people, nothing moves money without a verified bank debit)

```
schedule (read) → prepare DRAFT (maker, finance.wht.prepare)
  → WHT_REMITTANCE_AUTHORIZE   checker finance.wht.approve      DRAFT → AUTHORIZED   (posts NOTHING)
  → WHT_REMITTANCE_SETTLE      checker transactions.settle.verify
        outcome POSTED + evidence {statementLineId, bankReference, valueDate, evidenceReference}
                                   AUTHORIZED → POSTED: one journal DR 2310 / CR approved clearing account
        outcome FAILED + failureCode + evidenceReference      AUTHORIZED → FAILED (no journal; allocations released)
  → WHT_REMITTANCE_CANCEL      checker finance.wht.approve      DRAFT|AUTHORIZED → CANCELLED (allocations released)
  → WHT_REMITTANCE_CORRECTION  checker finance.approve          POSTED → CORRECTED (mirror journal; allocations released)
```

Change-request bodies (`reason` is always required):
- **cancel:** `reasonCode` SCHEDULE_ERROR / POLICY_CHANGED / DUPLICATE_BATCH / OTHER.
- **correction:** `reasonCode` PAYMENT_RETURNED_BY_BANK / REMITTED_IN_ERROR / AMOUNT_ERROR / OTHER.
- **settle:** the POSTED or FAILED shapes shown above.

Rules the UI must respect:
- **Use `availableActions` only.** States are AVAILABLE, DENIED, BLOCKED, PENDING_APPROVAL and UNAVAILABLE. For BLOCKED, show the
  blocker labels.
- **Never offer an action client-side** because of a status or role you inferred yourself.
- **Maker, verifier and approver are distinct.** Self-verification and self-approval are refused:
  - 403 `INDEPENDENT_VERIFICATION_REQUIRED` (when the checker acts before the independent verification);
  - 403 `INDEPENDENT_ACTOR_REQUIRED` (when the same person acts twice).
- **Error conventions:**
  - stale If-Match → 409; missing If-Match → 428 / 409 (as documented);
  - missing Idempotency-Key → 400; key reused with a different body → 422 `IDEMPOTENCY_KEY_REUSED`;
  - short reason → 400.
- **Bank references** are shown masked only (`referenceMasked`, e.g. `****1234`). The response never contains TIN, bank details,
  full references or digests.

**202 receipt vs detail shapes.** `POST …/change-requests` returns the ApprovalRequest receipt. Its `details` carry only these
allowlisted keys: `batchReference`, `authorityCode`, `allocationCount`, `scheduleHash`, `clearingAccountCode`, `referenceMasked`,
`journalId`, plus the generic approval keys. There are no digests. Re-read the batch detail (GET) after approval to get the new
state; do not derive it from the receipt.

WHT blockers you may see:

| Group | Blockers |
|---|---|
| Release policy | `RELEASE_POLICY_NOT_ACTIVE`, `RELEASE_POLICY_STALE`, `RELEASE_POLICY_MISMATCH`, `RELEASE_DECISION_INTEGRITY`, `OPENING_STATE_NOT_RECORDED` |
| Schedule | `WHT_SCHEDULE_EMPTY`, `WHT_SCHEDULE_STALE`, `WHT_SCHEDULE_MISMATCH` |
| Source | `WHT_SOURCE_UNCLASSIFIED`, `WHT_SOURCE_MISMATCH`, `WHT_SOURCE_ALREADY_ALLOCATED` |
| Configuration and period | `WHT_AUTHORITY_NOT_CONFIGURED`, `WHT_CLEARING_ACCOUNT_NOT_APPROVED`, `WHT_PERIOD_NOT_CLOSED`, `WHT_LIABILITY_NEGATIVE` |
| Batch state | `WHT_BATCH_NOT_DRAFT`, `WHT_BATCH_NOT_AUTHORIZED`, `WHT_BATCH_NOT_POSTED`, `WHT_BATCH_TRANSITION` |
| Bank evidence | `WHT_BANK_DEBIT_REQUIRED`, `WHT_BANK_DEBIT_MISMATCH`, `BANK_REFERENCE_ALREADY_USED` |

`BLOCKER_LABELS` in the contract gives display text for each.

Schedule line states: ELIGIBLE, ALLOCATED, REMITTED, UNCLASSIFIED, SOURCE_MISMATCH. Batch statuses: DRAFT, AUTHORIZED, POSTED,
FAILED, CANCELLED, CORRECTED.

The liability roll-forward is: opening + credits − remittances − corrections (± other movements) = closing. It includes
`identityHolds` and `negative` flags; show a warning if either is off.

## 3. Unknown is never zero (opening state and balance contract)

- **Amounts.** Each amount is `{ minor: string | null, state }`, where `state` is VERIFIED, VERIFIED_ZERO, LEDGER_ONLY or UNKNOWN.
  - `minor = null` and `UNKNOWN` → render **"unknown"**. Never render `0` or `—`.
  - Only `VERIFIED_ZERO` may be rendered as 0.
- **Completeness.** `completeness` is COMPLETE, INCOMPLETE or UNKNOWN. Show `completenessReasons`, for example
  `PROJECTION_INCONSISTENT` or `OPENING_STATE_NOT_RELEASED`.
- **Identity.** available + reserved = posted, for cash (2010). Principal (2020) is separate. Reservations are listed only when
  `viewerCanReadReservations`.
- **Opening state.** `readiness` is NOT_RECORDED, RECORDED_INVALID, RECORDED_MISMATCH, RECORDED_NOT_RELEASED or READY.
  - Until READY, every figure the backend cannot vouch for is `null`.
  - The checklist OS-1..6 is display-only; OS-5 and OS-6 are manual sign-offs by Finance.
  - **There is no import or seeding UI.** Opening balances are new-business-only, after Finance records a reconciled position.

## 4. Release policy panel (suggested)

Show `mode`, which is PRODUCTION or SYNTHETIC_TEST_ONLY. Show a red banner if it is synthetic outside dev/test.

Per entry, show: policy id, register status, activation and the recorded decision. The recorded decision is the approver, date,
version and scope, or "not recorded".

Per action, show its blockers.

This panel is read-only. There is no client path that can approve or activate a policy, and none must be built.

## 5. Fixtures to drive the screens (in `ADMIN_A4_A5_FIXTURES.json`)

| Area | Fixtures |
|---|---|
| Release policy | `getReleasePolicy.200.production` (all 5 money actions blocked), `.synthetic` |
| WHT schedule | `getWhtSchedule.200.eligible`, `.after-correction`, `.production-blocked`, `.503` |
| WHT batches | `prepareWhtRemittanceBatch.201`, `.422.stale`, `.422.production`; `getWhtRemittanceBatch.200.draft` / `.posted` / `.corrected`; `listWhtRemittanceBatches.200` |
| WHT change requests | `requestWhtRemittanceChange.202.authorize` / `.settle` / `.correction`, `.422.production` |
| Opening state | `getOpeningState.200.not-recorded`, `.recorded-not-released` |
| Balance contract | `getAccountBalanceContract.200`, `.200.unknown` |
| Maturity | `getMaturity.200.settled-with-wht` |

Fixture data is synthetic. The authority (`SYNTH-AUTHORITY`) and clearing account (1010) are placeholders, not decisions.

## 6. BFF / Nest integration (pending on your side, not a blocker)

The real Next BFF → Nest test needs to check:
- the 8 routes signed by the BFF;
- the 202 receipt vs detail shapes above, over restricted HTTP;
- 503 for all 8 routes while `ADMIN_A4A5_READ_ONLY_ENABLED=approved-v1`;
- the precedence of that variable, with fail-closed parsing in both Next and Nest. A malformed value counts as inspection, never as full access.

Backend e2e (FL-12) validates every exercised response strictly against the OpenAPI.

## 7. Go / no-go (frontend view)

| Item | State |
|---|---|
| Contract 0.7.0-a4a5-ops + fixtures | GO for build-out against fixtures |
| Showing WHT / opening / balance screens in production | NO-GO: backend not deployed; owner decisions POL-13 / 16 / 17 / 26 (and others) pending |
| Any money action in production | NO-GO: blocked by release policy until decisions are recorded and pinned, and distinct staff are granted |
| Real Next BFF ↔ Nest test | PENDING (your patch) |
