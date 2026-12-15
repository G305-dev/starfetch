# Admin A4 + A5: policy register, approval sources and implementation status (0.5.0-a4a5)

The authoritative register in code is `A4A5_POLICY_REGISTER` in `src/modules/admin/a4a5/a4a5.constants.ts`. It is exposed through `GET /finance/summary` (`pendingPolicies[]`) and in the contract as `x-starfetch-policy-register`. Management decisions are exposed as `x-starfetch-decisions` (constant `A4A5_DECISIONS`).

The parity unit test (`admin-a4a5-openapi-parity.spec.ts`) fails when:

- the document and the code diverge;
- an APPROVED or PRINCIPLE_APPROVED entry has no source;
- an entry other than the six DEC-1 commercial decisions is APPROVED;
- the PRINCIPLE_APPROVED set differs from POL-03, 06, 19 and 27.

## 0. Decisions recorded (only actual approvals)

| Id | Recorded | Source | Content |
|---|---|---|---|
| DEC-1 | 2026-12-15 | Management commercial decision (user instruction 2026-12-15) | Configurable approved terms and simple interest; interest at maturity by default; early redemption with a 30% penalty on attributable interest (full and partial); rollover with consent; 10% WHT **subject to** Finance/Compliance confirmation; maker-checker preserved |
| DEC-2 | 2026-12-15 | Management response DEC-2 (user instruction, `STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md`, recorded 2026-12-15) | 1. Actual days, nearest kobo, maturity by default; monthly/quarterly where approved; 360 and 366 (leap) options; default 365. 2. Custom part-principal rollover. 3. WHT before the penalty. 4. Verified payments and reconciliation; incorrect payments flagged for review. 5. Finance approves categories and verifies balances before migration. 6. Initiator / verifier / approver. 7. JOINT stays restricted until Compliance confirms |

Three different things are recorded separately:

- **Commercial approval.** This is what DEC-1 and DEC-2 give.
- **Detailed policy approval.** Finance and Compliance own this, and none of it has been recorded.
- **Production authorization.** No feature activation, deployment or migration has been authorized. This package activates nothing.

DEC-2 approves **none** of the following: an evidence format, retention, partial or excess deposit allocation, any specific account or posting template, tax applicability, exemptions, timing or remittance, a staffing roster, or JOINT eligibility.

## 1. Status vocabulary

| Status | Meaning | Production |
|---|---|---|
| **APPROVED** | Decided by management (source recorded) and implemented as configurable, approved term behaviour | Usable, subject to the dependencies listed in each row |
| **PRINCIPLE_APPROVED** | Commercial principle approved by management (source recorded). Detailed rules and production authorization are still pending with the owner | **Blocked**, exactly like PENDING (`POLICY_NOT_CONFIGURED`, or `PERMISSION_NOT_APPROVED` for permission keys). It runs only in `synthetic-test-only` mode |
| **PENDING** | An owner has to decide. The architecture is implemented, but production use is blocked by a blocker code | **Blocked** |
| **UNSUPPORTED** | Not implemented by design | Refused in every mode |

## 2. APPROVED (DEC-1, plus the DEC-2 extension of POL-05)

| ID | Decision | Implementation | Evidence |
|---|---|---|---|
| POL-21 | Simple interest on principal, no compounding | Exact BigInt rational in `a4a5-interest.ts` (`interestMinor`), rounded once per component. The database re-derives the figures (m26 CHECKs; m27 SQL functions `a4a5_interest_minor` / `a4a5_round_minor`) | `a4a5-interest.spec.ts`, `a4a5-interest-policy.spec.ts`, parity worked examples |
| POL-22 | Interest at maturity by default; other frequencies only under approved terms | `interestPaymentFrequency` default `AT_MATURITY`. MONTHLY and QUARTERLY are accepted under POL-19 (PRINCIPLE_APPROVED). SEMI_ANNUAL and ANNUAL return `INTEREST_FREQUENCY_NOT_SUPPORTED` | parity, FL-22, FL-24 |
| POL-23 | Configurable immutable term versions | Unchanged from 0.4.0. New in 0.5.0: a new version must not select a SUPERSEDED calculation policy (`CALCULATION_POLICY_SUPERSEDED`), and a FIXED_NOTE draft without a policy receives the default `SIMPLE_ACT365_HALFUP_V2`. **Booked versions are never rewritten** | FL-01, FL-24 |
| POL-04 | Early redemption, full and partial, 30% penalty on attributable interest only | Unchanged from 0.4.0. New in 0.5.0: WHT is computed on gross interest before the penalty (DEC-2 #3). Redemption after paid periodic interest is BLOCKED (POL-25) | FL-16/17, FL-22 (redemption after paid interest blocked), `a4a5-interest-policy.spec.ts` (WHT 10% of the gross before the penalty) |
| POL-05 | Rollover with consent, never automatic. Options PRINCIPAL_ONLY, PRINCIPAL_PLUS_NET_INTEREST and (DEC-2 #2) **CUSTOM_PARTIAL_PRINCIPAL** | The custom amount must satisfy 1 ≤ `rolloverPrincipalMinor` ≤ source outstanding principal, and fall within the target term's min/max. The remainder plus net interest goes to investor cash (no bank payment). The quote binds the amount, the source version, the target version and `contentHash`, and the policy versions. Consent stays bound to the target `contentHash` | FL-18, FL-23 |
| POL-24 | Independent verification and maker-checker preserved | Unchanged from 0.4.0. Strengthened by POL-27 for sensitive money flows | A2/A3 suites, FL-02, FL-15, FL-21 |

## 3. PRINCIPLE_APPROVED (DEC-2; details and production authorization pending, so production stays blocked)

| ID | Owner | Principle approved | Implemented in 0.5.0 | Still pending (owner decision) |
|---|---|---|---|---|
| **POL-03** | Finance + Compliance | Actual days, nearest kobo, default day basis 365, with 360 and 366 (leap) options | Versioned codes `SIMPLE_ACT365_HALFUP_V2` (default), `SIMPLE_ACT360_HALFUP_V1` and `SIMPLE_ACT366LEAP_HALFUP_V1`. `SIMPLE_ACT365_FLOOR_V1` is SUPERSEDED: booked rows keep it, new versions cannot select it. Rounding is HALF_UP (ties up) on the exact integer rational, applied once each to interest, penalty and tax. Days are counted from the start date (inclusive) to the value date (exclusive) | Confirmation of: half-up tie-breaking; per-component rounding; the 366 option's **calendar-year split** (days in a leap calendar year count /366, other days /365; this is a proposal and marked pending); the accrual start/end convention |
| **POL-06** | Finance + Operations | Verified payments and reconciliation; incorrect payments flagged for review | Already enforced: exact matching; mismatch → FAILED plus exception review; verified bank records; legacy data read-only | Evidence format, retention, who may attest a payer/payee match |
| **POL-19** | Finance | Monthly and quarterly interest where the approved terms say so | Periods are generated at booking and rollover (table `investment_interest_periods`). Period ends are the start date plus k·m months, clamped to the month end. Amounts use cumulative rounding, so the periods add up exactly to the lifetime figure. Each period is settled by `INTEREST_PAYMENT_SETTLEMENT` (three-person, step-up, idempotent; settles once) to investor cash only. The final stub period settles with the maturity or rollover. No auto-pay, no compounding | Business-day/holiday adjustment (POL-08); confirmation of the month-end clamp and the short final period; penalty interaction (POL-25) |
| **POL-27** | Management + Operations | Three distinct functions: initiator, verifier, approver | Enforced in the service and the database for INVESTMENT_REDEMPTION, INVESTMENT_ROLLOVER, MATURITY_SETTLEMENT, INTEREST_PAYMENT_SETTLEMENT, TRANSACTION_REVERSE and LEDGER_ADJUSTMENT. Each needs an insert-only verification record (`money_flow_verifications`), the permission `money-flows.verify` (PROPOSED, POL-09, forbidden to SUPER_ADMIN), and step-up `finance.money-flow.verify` bound to the request version and body hash. Verifier ≠ maker; approver ∉ {maker, verifier} | Confirmation of the action mapping, named eligible staff (POL-15) and the role definition for `money-flows.verify` (POL-09). Non-money actions stay two-person |

## 4. PENDING (owner decision required; production is blocked until then)

| ID | Owner | Decision | Current behaviour |
|---|---|---|---|
| POL-01 | Finance | Chart of accounts (1010/2010/2020/2990/5010; 2310/4010 in POL-17). DEC-2 #5 agrees only the **process**: Finance approves categories and verifies balances before any migration | Proposed accounts only |
| POL-02 | Finance | Posting templates (now also `INTEREST_PAYMENT_SETTLED`: DR 5010 / CR 2310 / CR 2010) | Proposals |
| POL-07 | Finance | Partial or excess deposit allocation | Exact amount only. A mismatch → exception review (DEC-2 #4 confirms review, not allocation) |
| POL-08 | Finance | Business date, time zone, cut-off, holidays. **Recommendation:** WAT business date plus a Finance-owned holiday calendar | UTC calendar date in synthetic mode; due dates are not adjusted |
| POL-09 | Finance + Compliance | Proposed permission keys (now including `money-flows.verify`) | `PERMISSION_NOT_APPROVED` |
| POL-10 | Finance | Interest expense treatment and funding (5010) | Proposal |
| POL-11 | Finance + Operations | Statement source and format | Synthetic JSON lines |
| POL-12 | Finance | Adjustment accounts and evidence | 1010/2990 proposal |
| POL-13 | Finance + Compliance | Opening balances and legacy rows. DEC-2 #5 agrees the process only | None migrated; legacy rows read-only |
| POL-14 | Compliance | JOINT eligibility. DEC-2 #7 confirms it stays restricted | JOINT blocked |
| POL-15 | Operations | Staffing: enough distinct eligible people per function (three per sensitive money flow; a fourth recommended for cover) | Operational precondition; not confirmed |
| **POL-16** | Finance + Compliance | WHT 10% (instructed). **Base decided (DEC-2 #3): gross attributable interest before the penalty.** Applicability and exemptions by investor and product, deduction point, reporting and remittance are **not** confirmed | `TAX_POLICY_NOT_CONFIRMED` in production. `WHT_10PCT_V1.base = GROSS_INTEREST` |
| POL-17 | Finance | Accounts 2310 WHT payable and 4010 penalty income | Proposal |
| POL-18 | Compliance + Operations | Consent evidence standard and per-product rollover options (now also the custom amount) | Placeholder methods |
| **POL-25** | Finance + Compliance | Penalty on periodic interest **already paid** when redeeming early | `PAID_INTEREST_PENALTY_POLICY_PENDING`: redemption after any settled period is **blocked in every mode**. No claw-back, no deduction from principal, no double pay |
| **POL-26** | Finance + Compliance | WHT payable (2310) reconciliation and remittance (period, evidence, independent approval, filing) | Design only (`ADMIN_A4_A5_FINANCE_COMPLIANCE_APPROVAL_MATRIX.md` §3). Nothing is remitted or reversed out of 2310 |

## 5. UNSUPPORTED

| ID | Item | Why |
|---|---|---|
| POL-20 | DPM / NDPM redemption, rollover and returns | Valuation-based. No guaranteed or computed return is ever shown. FIXED_NOTE only |

## 6. Summary: implemented / approved / unresolved / operationally blocked

| Requirement | Implemented | Approved | Unresolved | Blocked in production |
|---|---|---|---|---|
| Simple interest, exact integers | ✔ | ✔ POL-21 | — | Via POL-03 |
| ACT/365 (default), ACT/360, leap-366, nearest kobo | ✔ | Principle only, POL-03 | Tie-break, cross-year split, accrual convention | ✔ |
| Maturity default; monthly/quarterly schedules and settlement | ✔ | ✔ POL-22 + principle POL-19 | Business days, month-end confirmation, POL-25 | ✔ |
| Early redemption (full/partial), 30% penalty | ✔ | ✔ POL-04 | WHT confirmation, accounts, POL-25 after paid interest | ✔ |
| Rollover with consent, including the custom partial amount | ✔ | ✔ POL-05 | Consent standard (POL-18), WHT | ✔ |
| WHT 10% on gross interest before the penalty | ✔ (separate fields, versioned) | Rate instructed; base decided | Applicability, timing, remittance (POL-16/26) | ✔ |
| Three distinct people for sensitive money flows | ✔ (service + DB) | Principle only, POL-27 | Staff, mapping sign-off, permission role (POL-09/15) | ✔ |
| Verified payments / reconciliation / exception review | ✔ | Principle only, POL-06 | Evidence format, retention, allocation (POL-07) | ✔ |
| Chart / opening balances | Proposals | Process only (DEC-2 #5) | POL-01/13 | ✔ |
| JOINT accounts | Blocked | Restriction confirmed (DEC-2 #7) | POL-14 | ✔ |
| Feature activation | Flags off by default | **Not approved** | Change window | ✔ (nothing activated) |
