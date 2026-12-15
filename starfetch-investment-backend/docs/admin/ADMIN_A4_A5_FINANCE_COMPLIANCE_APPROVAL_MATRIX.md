# A4/A5: Finance and Compliance approval matrix (one page, 0.5.0-a4a5)

This page lists the decisions still needed **before production**. Nothing on it is approved unless the "Recorded" column cites a decision. Each recommendation is a proposal from engineering, not a decision. Production stays blocked by the blocker code shown until the owner records a dated decision, which then goes into `A4A5_POLICY_REGISTER` with its source.

## 1. Decisions required

| # | Area | Owner | Recommendation (proposal) | Decision required | Recorded | Blocker until decided |
|---|---|---|---|---|---|---|
| F-1 | Chart of accounts | Finance | 1010 client bank clearing, 2010 investor cash, 2020 investor principal, 2310 WHT payable, 2990 adjustment suspense, 4010 penalty income, 5010 investment return expense | Approve or replace each account, its class and its normal balance | Process only (DEC-2 #5) | `POLICY_NOT_CONFIGURED` (POL-01/17) |
| F-2 | Journal templates | Finance | DEPOSIT, WITHDRAWAL, BOOKING, MATURITY (with a tax line), REDEMPTION (DR 2020, DR 5010; CR 4010, CR 2310, CR 2010), ROLLOVER, INTEREST_PAYMENT (DR 5010 / CR 2310 / CR 2010), REVERSAL, ADJUSTMENT | Approve each template line by line (`ADMIN_A4_A5_DATA_MODEL.md` posting matrix) | — | POL-02 |
| F-3 | Interest-expense funding | Finance | 5010 expensed at settlement; no accrual journal until Finance requires one | Accrual vs cash basis; funding source | — | POL-10 |
| F-4 | Calculation details | Finance + Compliance | HALF_UP ties up; each component rounded once; start date inclusive, value date exclusive; 366 option split by calendar year | Confirm, or give alternatives | Principle (DEC-2 #1) | POL-03 |
| F-5 | Periodic schedule details | Finance | Month-end clamp; short final period settles with maturity; cumulative rounding | Confirm; holiday/business-day roll (with F-9) | Principle (DEC-2 #1) | POL-19 |
| F-6 | Penalty after paid periodic interest | Finance + Compliance | Option A: penalty only on unpaid accrued interest. Option B: penalty on total attributable interest, netted from unpaid interest first, **never from principal**, and needing explicit investor consent for any shortfall | Choose A or B, or forbid early redemption on periodic products | — | `PAID_INTEREST_PENALTY_POLICY_PENDING` (POL-25) |
| C-1 | Tax applicability | Compliance (tax adviser) | 10% WHT on gross interest before the penalty (base decided) | Which investors and products are liable, exemptions and evidence of exemption | Base only (DEC-2 #3) | `TAX_POLICY_NOT_CONFIRMED` (POL-16) |
| C-2 | Tax timing | Compliance + Finance | Deduct at the point interest is credited to investor cash (each period, maturity, redemption, rollover) | Confirm the deduction point and the credit-note treatment of any correction | — | POL-16 |
| C-3 | WHT remittance | Finance + Compliance | Monthly remittance from 2310. Three-person flow: preparer builds the return from posted 2310 credits; independent verifier ties it to the ledger and statements; approver authorizes the payment. The payment is matched by reconciliation, then a REMITTANCE journal posts DR 2310 / CR 1010 | Period, filing, evidence, approval chain, payment channel | — | POL-26 (design only; **not implemented**) |
| C-4 | Settlement evidence and retention | Finance + Operations | Bank reference plus statement line, verifier attestation, retained for the statutory period set by Compliance | Evidence format, retention period, who may attest | Principle (DEC-2 #4) | POL-06/11 |
| C-5 | Partial / excess deposits | Finance | Keep exact matching; mismatch → exception review → FAILED plus a new exact draft; no automatic allocation | Confirm, or define allocation rules | Review confirmed (DEC-2 #4) | POL-07 |
| C-6 | Opening balances and legacy data | Finance + Compliance | Finance verifies per-investor balances against bank and custody records. Migration is a separate, approved, reconciled load; legacy rows stay read-only | Approve the balances file, cut-off date and sign-off | Process only (DEC-2 #5) | POL-13 |
| C-7 | Business timing | Finance | WAT business date; cut-off 17:00 WAT; Finance-owned holiday calendar | Time zone, cut-off, holidays | — | POL-08 |
| C-8 | Rollover consent | Compliance + Operations | Accept signed instruction, recorded call, registered email and portal; consent bound to the target terms hash; capturer ≠ verifier | Accepted methods, retention, per-product options including the custom amount | — | POL-18 |
| O-1 | Staffing and permissions | Operations + Compliance | Three named people per sensitive money flow, plus a fourth for cover. Approve a role that holds `money-flows.verify` (never SUPER_ADMIN) | Named eligible staff; role definitions for the proposed keys | Principle (DEC-2 #6) | POL-09/15/27 |
| O-2 | JOINT accounts | Compliance | Keep blocked | Bank ownership / signing rules | Restriction confirmed (DEC-2 #7) | POL-14 |

## 2. Approval sequence (suggested)

1. Finance: F-1, F-2, F-3, C-7.
2. Compliance with a tax adviser: C-1, C-2.
3. Finance + Compliance: F-4, F-5, F-6, C-3, C-4, C-5, C-8.
4. Operations: O-1 (names, then the role definition through the A2 `ROLE_DEFINITION_CHANGE` maker-checker flow).
5. Finance verifies opening balances (C-6).
6. Separately, a production change authorization: feature flags, migration window and rollback owner. This is **not** given by any item above.

## 3. WHT payable reconciliation and remittance (design only, POL-26; not implemented)

- **Liability.** 2310 is credited only by posted journals (REDEMPTION, MATURITY, ROLLOVER, INTEREST_PAYMENT). Every credit carries the investment, account, gross base, rate and policy version, so each kobo can be traced to a source document.
- **Reconciliation.** For each period, Σ 2310 credits − Σ 2310 debits = the remittable balance, broken down per investor (for the tax certificates). Differences go to exception review. No automatic correction.
- **Remittance (proposed action `WHT_REMITTANCE`).** Target: a remittance batch (period, amount, schedule hash). Initiator, then an independent verifier (the `POST /money-flow-verifications` pattern), then an approver. Step-up binds the batch version and hash. Effect: an outgoing payment instruction (manual bank) plus journal DR 2310 / CR 1010, posted only after the bank debit is matched by reconciliation.
- **Not done.** No filing format, schedule, deadline or tax-authority rule is assumed. None of this is implemented until C-1 to C-3 and F-1/F-2 are decided.
