# A4/A5 contract change log: 0.4.0-a4a5 → 0.5.0-a4a5 (final commercial-policy correction)

- Contract: `docs/admin/ADMIN_A4_A5_OPENAPI.{json,yaml}` (0.5.0-a4a5). Both renderings come from one generator, `docs/admin/tools/gen-a4a5-openapi.py`.
- Fixtures: `docs/admin/fixtures/a4a5/` has 78 fixtures (50 success, 28 error); 0.4.0 had 62. Every fixture is checked against the JSON Schema by `gen-a4a5-fixtures.py`, and every operation has at least one success fixture.
- Machine diff: `OPENAPI_DIFF_0.4.0_TO_0.5.0.txt`.
- Size changes:
  - Paths 25 → 29; operations 29 → 33.
  - Schemas 56 → 62; blockers 74 → 85.
  - Approval actions 17 → 18; state transitions 36.
- **Compatibility.** Every change adds something. No operation, schema, property, enum value or blocker was removed or renamed. The 29 operations from 0.4.0 keep their paths, methods, permissions, success statuses and request bodies. Only some descriptions changed, plus a few optional or response-only fields (listed below).
  - **CC-44 changes behaviour, not shape.** On five existing money actions, APPROVE can now return 403 `INDEPENDENT_ACTOR_REQUIRED` with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]` until a third person records a verification. That error code and its `context.blockers` shape already exist (0.3.0 D-03); only the blocker value is new.
  - **CC-39 changes values, not shape.** On the new default policy, rounded figures can differ from the 0.4.0 floor results by 1 kobo.
  - **Superseded policy.** A **new** term version can no longer select `SIMPLE_ACT365_FLOOR_V1`. Doing so returns 422 `CALCULATION_POLICY_SUPERSEDED`. Existing term versions and investments that use it are unchanged.
- CC-01 … CC-36 and the Emmanuel findings E-1 … E-4 are retained unchanged; see `CONTRACT_CHANGE_LOG.md` and `CONTRACT_CHANGE_LOG_0.3.0_TO_0.4.0.md`. The regression tests for E-1 … E-4 still pass in the parity spec.

## What management approved, and what it did not

The management response is recorded as **DEC-2**. It is dated and sourced, DEC-1 is kept alongside it, and it appears in `x-starfetch-decisions`. DEC-2 is a **commercial direction**. It is not detailed policy and it is not production authorization. To keep that distinction, the register adds a status, **`PRINCIPLE_APPROVED`**: the principle is approved, but the details and production sign-off are still pending. Anything with this status stays **blocked in production**, exactly like PENDING.

| DEC-2 item | Register effect | Production |
|---|---|---|
| #1 actual days, nearest kobo; maturity by default; monthly/quarterly where approved; 360 / 366 options; default 365 | POL-03, POL-19 → PRINCIPLE_APPROVED | Blocked (`POLICY_NOT_CONFIGURED`). Figures appear only in synthetic test mode |
| #2 custom part-principal rollover | POL-05 stays APPROVED (option added) | Still blocked by WHT (POL-16) and consent (POL-18) |
| #3 WHT before the penalty | POL-16: the *base* is decided (gross interest before the penalty). Applicability, exemptions, timing and remittance are **not** confirmed, so POL-16 stays PENDING | `TAX_POLICY_NOT_CONFIRMED` |
| #4 verified payments + reconciliation; incorrect payments flagged | POL-06 → PRINCIPLE_APPROVED; POL-07 stays PENDING | Evidence format, retention and partial/excess allocation are **not** approved |
| #5 Finance approves the chart and opening balances before migration | Recorded as a process step. POL-01 and POL-13 stay PENDING | Blocked |
| #6 initiator / verifier / approver | New POL-27 PRINCIPLE_APPROVED, as a design direction only. POL-09 and POL-15 stay PENDING | `money-flows.verify` is **proposed** and in no role. This does not confirm that staff exist |
| #7 JOINT restricted until Compliance confirms | POL-14 stays PENDING | JOINT stays blocked |
| — | New POL-25: penalty on periodic interest already paid. PENDING | Redemption after a paid period is blocked in **every** mode |
| — | New POL-26: WHT payable reconciliation and remittance. PENDING, design only | No remittance flow is implemented |

APPROVED is still exactly POL-04, 05, 21, 22, 23 and 24.

## Changes

| # | Area | Change | Why | Frontend impact |
|---|---|---|---|---|
| CC-37 | Register / decisions | Adds the `PRINCIPLE_APPROVED` register status; POL-25, POL-26 and POL-27; and the extensions `x-starfetch-decisions` (DEC-1, DEC-2 with source and items), `x-starfetch-calculation-policies` and `x-starfetch-three-person-actions`. `FinanceSummary.pendingPolicies[].status` may now be `PRINCIPLE_APPROVED` | Keeps commercial approval separate from policy detail and production authorization | Show PRINCIPLE_APPROVED as "approved in principle, not yet in force" |
| CC-38 | Calculation policies | New codes:<ul><li>`SIMPLE_ACT365_HALFUP_V2` (the **default** for new FIXED_NOTE terms when none is given)</li><li>`SIMPLE_ACT360_HALFUP_V1` (actual days / 360; this is **not** 30/360)</li><li>`SIMPLE_ACT366LEAP_HALFUP_V1` (days that fall in a leap calendar year / 366, other days / 365, split at each 1 January; marked pending)</li></ul>`SIMPLE_ACT365_FLOOR_V1` becomes **SUPERSEDED**: it is kept for booked versions and cannot be selected for new ones. `ProductTerms` and `RedemptionQuote` gain the read-only fields `dayCountConvention` (`ACT_365`, `ACT_360`, `ACT_366_LEAP`) and `roundingMode` (`FLOOR`, `HALF_UP`). `calculationPolicyStatus` may be `SUPERSEDED` or `PRINCIPLE_APPROVED` | DEC-2 #1 (POL-03) | A policy picker on terms that defaults to the server value. Show the day count and rounding next to figures |
| CC-39 | Rounding | New policies round to the **nearest kobo, ties up** (`(2n + d) div 2d`) on the exact integer rational. Interest, penalty and tax are each rounded once. Historical versions and posted journals are unchanged. Example: a 40,000,000 redemption at 1200 bps for 100 days gives tax 131,506.8, which rounds to **131,507** (floor gave 131,506) | DEC-2 #1 | Display server figures only; never recompute them |
| CC-40 | WHT base | `whtBase = GROSS_INTEREST`. WHT is 10% of gross attributable interest **before** the penalty, and the penalty does not reduce the tax base. Example: 40,000 interest → penalty 12,000, tax 4,000, net 24,000. `TAX_POLICY_NOT_CONFIRMED` still blocks production | DEC-2 #3 (POL-16, base only) | Label it "WHT (on gross interest)" |
| CC-41 | Periodic interest | `interestPaymentFrequency` accepts MONTHLY and QUARTERLY. SEMI_ANNUAL and ANNUAL still return `INTEREST_FREQUENCY_NOT_SUPPORTED`.<ul><li><strong>Periods.</strong> Created at booking and at rollover. Each period end is the start date plus k·m months; if that day doesn't exist in the month, it falls on the month's last day. Periods are only those that end before maturity. The final (stub) period settles with the maturity.</li><li><strong>Amounts.</strong> period amount = cumulative(end_k) − cumulative(end_{k−1}), for both interest and tax. The periods therefore add up exactly to the lifetime figure.</li><li><strong>Maturity and rollover.</strong> These pay only the remainder.</li></ul>No automatic payment and no compounding | DEC-2 #1 (POL-19) | A schedule tab |
| CC-42 | New `GET /investments/{investmentId}/interest-schedule` (`getInterestSchedule`, `investments.read`, PRODUCTS_INVESTMENTS) | `InterestSchedule {frequency, calculationPolicyCode, dayCountConvention, roundingMode, lifetimeInterestMinor, paidGrossMinor, paidTaxMinor, entries[], businessDate…}`. Each `InterestScheduleEntry` carries:<ul><li>`state`: SCHEDULED, DUE, SETTLED or FINAL</li><li>gross, tax and net, plus the cumulative figures</li><li>`estimated`</li><li>`availableActions.INTEREST_PAYMENT_SETTLEMENT` and its `stepUp` binding</li></ul>AT_MATURITY terms return `entries: []` | Server-authoritative schedule | Fixtures `getInterestSchedule.200.quarterly` and `.200.at-maturity` |
| CC-43 | New action `INTEREST_PAYMENT_SETTLEMENT`: `POST /interest-periods/{periodId}/change-requests` (`requestInterestPaymentSettlement`; maker `maturities.settlement.request`, checker `maturities.settlement.verify`; target `investment_interest_period`) | Body `{action, reason}`. Headers: CSRF, Idempotency-Key, If-Match (the period version) and step-up. Blockers: `INTEREST_PERIOD_NOT_DUE`, `PREVIOUS_INTEREST_PERIOD_UNPAID`, `INTEREST_PERIOD_NOT_SCHEDULED`. On approval, journal `INTEREST_PAYMENT` posts DR 5010 / CR 2310 (tax) / CR 2010 (net) to **investor cash only**. A withdrawal is a separate transaction. Settlement is idempotent: a period settles once (DB unique) | DEC-2 #1 and #4 | A "Settle period" button driven by `availableActions` |
| CC-44 | **Three distinct people** (POL-27 design) for INVESTMENT_REDEMPTION, INVESTMENT_ROLLOVER, MATURITY_SETTLEMENT, INTEREST_PAYMENT_SETTLEMENT, TRANSACTION_REVERSE and LEDGER_ADJUSTMENT.<br>New `POST /money-flow-verifications` (`verifyMoneyFlow`, permission `money-flows.verify` PROPOSED, 201): body `{approvalRequestId, requestPayloadHash, reason}`, with step-up `finance.money-flow.verify` / `admin_approval_request` / request id / request version / SHA-256 of the body.<br>New `GET /money-flow-verifications/{approvalRequestId}` (`getMoneyFlowVerification`, permission `finance.read`): `{required, requestStatus, requestVersion, requestPayloadHash, verification, canVerify, blockers, requiredPermission, stepUp}`. The verifier echoes `requestPayloadHash` in the POST body (the A2 approval view is unchanged and does not expose it) | <ul><li><strong>Verifier and approver.</strong> The verifier cannot be the maker. The approver cannot be the maker or the verifier. Both rules are enforced in the service and the database.</li><li><strong>Approve before verification.</strong> APPROVE returns 403 `INDEPENDENT_ACTOR_REQUIRED` with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]` and the request stays PENDING.</li><li><strong>Verification errors.</strong> `VERIFIER_NOT_INDEPENDENT` (403), `VERIFICATION_ALREADY_RECORDED` (409), a hash or version mismatch (409 `RESOURCE_VERSION_STALE`), and `VERIFICATION_NOT_APPLICABLE` (422).</li><li><strong>Records.</strong> Verification records are insert-only.</li><li><strong>Two-person actions.</strong> Non-money actions stay two-person. TRANSACTION_SETTLE and INVESTMENT_BOOK were already three-person (since 0.3.0).</li><li><strong>Not allowed.</strong> No SUPER_ADMIN grant, role-name shortcut, self-verification or bypass.</li></ul> | DEC-2 #6 (design direction, not a staffing confirmation) | Approval Center: a "Verify" step between request and approve. Use `getMoneyFlowVerification` for the button state. The approval detail flag `requiresIndependentVerification` is true for these actions |
| CC-45 | Custom partial-principal rollover | New option `CUSTOM_PARTIAL_PRINCIPAL`; the `rolloverOptions` maxItems goes from 2 to 3. `rollover-quote` takes the query parameter `rolloverPrincipalMinor`, and the INVESTMENT_ROLLOVER body takes the optional `rolloverPrincipalMinor`. Both are required for this option and rejected for the others.<ul><li><strong>Bounds.</strong> 1 ≤ amount ≤ source outstanding principal, and within the target term's min and max. Otherwise `ROLLOVER_AMOUNT_INVALID` or `AMOUNT_OUT_OF_RANGE`.</li><li><strong>Remainder.</strong> Remaining principal plus net interest goes to **investor cash** (no bank payment).</li><li><strong>Binding.</strong> The amount is bound into `quoteHash` along with the source version, the target version and `contentHash`, and the consent.</li></ul>`RolloverQuote` gains `rolloverPrincipalMinor`, `remainingInterestMinor`, `remainingTaxMinor`, `periodicInterestPaidMinor` and `periodicTaxPaidMinor` | DEC-2 #2 (POL-05) | An amount field when the option is chosen. Fixtures `getRolloverQuote.200.custom-partial`, `requestInvestmentChange.202.rollover-custom`, `.422.rollover-amount` |
| CC-46 | Redemption after paid periodic interest | If any period has been SETTLED, INVESTMENT_REDEMPTION is BLOCKED with `PAID_INTEREST_PENALTY_POLICY_PENDING` in every mode until POL-25 is decided. There is no claw-back and no double pay | The penalty on already-paid interest is undecided | Show the blocker label. Fixture `requestInvestmentChange.422.paid-interest` |
| CC-47 | Read-model additions | `InvestmentDetail.periodicInterest {frequency, interimPeriodCount, settledPeriodCount, paidGrossMinor, paidTaxMinor, paidNetMinor, nextDueDate}`; `MaturityListItem`, `MaturityDetail` and `RolloverRecord` gain `periodicInterestPaidMinor` and `periodicTaxPaidMinor`; `A4A5ApprovalDetails` gains 15 safe keys (period figures, cumulative and prior amounts, `rolloverPrincipalMinor`, `requiresIndependentVerification` …). Journal source `INTEREST_PAYMENT` and template `INTEREST_PAYMENT_SETTLED` are new | Transparency | Additive |
| CC-48 | Blockers (+11) | `CALCULATION_POLICY_SUPERSEDED`, `INDEPENDENT_VERIFICATION_REQUIRED`, `INTEREST_PERIOD_NOT_DUE`, `INTEREST_PERIOD_NOT_SCHEDULED`, `INTEREST_PERIOD_UNPAID`, `PAID_INTEREST_PENALTY_POLICY_PENDING`, `PREVIOUS_INTEREST_PERIOD_UNPAID`, `ROLLOVER_AMOUNT_INVALID`, `VERIFICATION_ALREADY_RECORDED`, `VERIFICATION_NOT_APPLICABLE`, `VERIFIER_NOT_INDEPENDENT`, each with a label in the Blocker schema | — | Map the labels; unknown codes still render through the generic fallback (CC-21) |

## Corrections to checkpoint 0.5.0 (`921ac670…`, published but not announced)

The early contract checkpoint zip `STARFETCH_ADMIN_A4_A5_CONTRACT_0.5.0_CHECKPOINT.zip` (sha256 `921ac6707d3873b247a968b81f72ece8de14416a736b26f53d38b9539d7ed58c`) had the errors below. The final contract in this package supersedes it. None of the corrections changes a path, method, schema shape, status code or error code.

| # | Checkpoint said | Final contract (as implemented and tested) |
|---|---|---|
| K-1 | `POST /money-flow-verifications` permission written as a combined/annotated string (`money-flows.verify (proposed, POL-09)`) | Permission key `money-flows.verify` exactly (a PROPOSED key in no role baseline; the route guard takes one key). |
| K-2 | `GET /money-flow-verifications/{approvalRequestId}` permission `finance.read` OR `money-flows.verify` | Permission `finance.read` only (one key per route). A verifier without `finance.read` cannot open the status view; FINANCE roles have it. |
| K-3 | Some prose (handoff, change log, matrices) gave approve-before-verification as "403 `INDEPENDENT_VERIFICATION_REQUIRED`", as if that were the error code | 403 `INDEPENDENT_ACTOR_REQUIRED` (the existing A2 code) with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]`, or `["VERIFIER_NOT_INDEPENDENT"]` when the approver is the verifier. |
| K-4 | Fixture `verifyMoneyFlow.409.stale`: no `context`, message "The request changed since you opened it…" | `context: {currentVersion}` (the request version), as every other `RESOURCE_VERSION_STALE`. Messages are display text, not contract. |

`info.description` stage line changed from "CONTRACT CHECKPOINT 0.5.0 — IMPLEMENTATION IN PROGRESS, NOT DEPLOYED" to "CONTRACT 0.5.0 — IMPLEMENTED AND TESTED IN THE SANDBOX, NOT DEPLOYED". The machine diff against 0.4.0 is byte-identical to the one in the checkpoint (additive only, 0 breaking).

## Worked examples (`x-starfetch-worked-examples.policy050`)

All amounts are in kobo at 12% unless stated, and are re-derived from `a4a5-interest.ts`:

- **Day count, 100,000,000 for 182 days (2027-01-01 → 2027-07-02):**
  - ACT/365 HALF_UP → 5,983,562 (floor would give 5,983,561).
  - ACT/360 → 6,066,667.
- **Leap-year split.** ACT366LEAP from 2027-12-01 to 2028-03-01 is 31 days at /365 plus 60 days at /366, giving 2,986,391.
- **Quarterly schedule from 2027-01-01, maturity 2028-01-01:**
  - Gross per period: 2,958,904; 2,991,781; 3,024,657; 3,024,658 (the final period).
  - Tax per period: 295,890; 299,179; 302,465; 302,466.
  - Totals are exactly 12,000,000 interest and 1,200,000 tax.
- **WHT before the penalty.** 40,000 interest → penalty 12,000, tax 4,000, net 24,000.
- **Custom rollover.** On a source of 1,000,000 with 100,000 interest and 10,000 tax, rolling 600,000 credits 490,000 to cash.

## Not changed

- A1 to A3 behaviour, and the 24 deployed migrations.
- Migrations 25 and 26 are preserved; 0.5.0 adds migration 27 only.
- Existing booked term versions and posted journals.
- DPM and NDPM remain unsupported (POL-20).
- Partial, excess and unidentified deposits remain exception-review only. No automatic allocation and no remittance are implemented.
