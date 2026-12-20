# Admin A4 + A5 — action, permission, approval, step-up and state matrix

GENERATED from `ADMIN_A4_A5_OPENAPI.json` (0.7.0-a4a5-ops) by `docs/admin/tools/gen-a4a5-matrix.py`. Do not edit by hand.

Every action is a maker REQUEST (202, PENDING) decided only in the A2 Approval Center. The engine enforces maker ≠ checker and
re-checks maker authority, target version and every blocker at approval; `Independent of` lists the earlier actors the checker must
ALSO differ from (403 INDEPENDENT_ACTOR_REQUIRED, request stays PENDING). Proposed keys are not in any role baseline and block
production use (PERMISSION_NOT_APPROVED) until POL-09 is approved.

## 1. Actions

| Action | Route | Target type | Maker permission | Checker permission | Independent of (maker + checker of) | Feature(s) | Policies | Effect on approval |
|---|---|---|---|---|---|---|---|---|
| `PRODUCT_APPROVE` | `POST /products/{productId}/change-requests` | `product` | `products.draft` | `products.approve` | — | PRODUCTS_INVESTMENTS | — | Draft term version → APPROVED (immutable); product DRAFT → APPROVED. |
| `PRODUCT_PUBLISH` | `POST /products/{productId}/change-requests` | `product` | `products.publish` | `products.approve` | — | PRODUCTS_INVESTMENTS | — | Product → PUBLISHED with publishedTermVersionId = an APPROVED term version. |
| `PRODUCT_DEACTIVATE` | `POST /products/{productId}/change-requests` | `product` | `products.deactivate.request` (PROPOSED) | `products.approve` | — | PRODUCTS_INVESTMENTS | POL-09 | Product → DEACTIVATED (no new instructions; existing investments keep their term version). |
| `PRODUCT_TERMS_CHANGE` | `POST /products/{productId}/change-requests` | `product` | `products.rate-change.request` | `products.approve` | — | PRODUCTS_INVESTMENTS | — | New APPROVED term version n+1 (not published; existing investments unchanged). |
| `INVESTMENT_APPROVE` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.prepare` | `investments.approve` | — | PRODUCTS_INVESTMENTS | — | DRAFT → FUNDING_PENDING (no money moves). JOINT accounts stay blocked (JOINT_ACCOUNT_NOT_SUPPORTED, POL-14). |
| `INVESTMENT_FUNDING_VERIFY` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.prepare` | `investments.funding.verify` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01 | FUNDING_PENDING → FUNDED: reserves posted, available investor cash (one ACTIVE reservation per investment). |
| `INVESTMENT_FUNDING_RELEASE` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.prepare` | `investments.funding.verify` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | — | FUNDED → FUNDING_RELEASED (terminal): the ACTIVE reservation is RELEASED (available cash restored). Controlled, audited resolution of a stranded reservation; posts nothing. |
| `INVESTMENT_BOOK` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.prepare` | `investments.book` | INVESTMENT_FUNDING_VERIFY | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02 | FUNDED → BOOKED: one balanced journal (DR 2010 / CR 2020), reservation consumed, maturity scheduled, holding projected. |
| `INVESTMENT_REDEMPTION` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.redemption.request` | `investments.redemption.approve` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02, POL-03, POL-04, POL-08, POL-16, POL-17, POL-21, POL-27 | Early FULL or PARTIAL redemption at the server quote: one journal REDEMPTION_SETTLED (DR 2020 principal, DR 5010 attributable interest, CR 4010 penalty, CR 2310 tax, CR 2010 net). PARTIAL keeps BOOKED with reduced outstanding principal; FULL → REDEEMED. No payout. |
| `INVESTMENT_ROLLOVER` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.rollover.request` | `investments.rollover.approve` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02, POL-03, POL-05, POL-08, POL-16, POL-17, POL-18, POL-21, POL-27 | At maturity, with recorded consent and an independent money-flow verification: source → ROLLED_OVER, new BOOKED investment on the consented term version (principal only, principal plus net interest, or a custom part of the principal); one journal ROLLOVER_SETTLED; whatever is not rolled over is credited to investor cash (2010). No bank payout. |
| `MATURITY_SETTLEMENT` | `POST /maturities/{maturityId}/change-requests` | `investment_maturity` | `maturities.settlement.request` (PROPOSED) | `maturities.settlement.verify` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02, POL-03, POL-08, POL-09, POL-10, POL-16, POL-17, POL-21, POL-22, POL-27 | SCHEDULED → SETTLED, investment → MATURED: one journal (DR 2020 outstanding principal, DR 5010 interest, CR 2310 tax, CR 2010 net payable). No payout: paying out is a separate WITHDRAWAL. |
| `INTEREST_PAYMENT_SETTLEMENT` | `POST /interest-periods/{periodId}/change-requests` | `investment_interest_period` | `maturities.settlement.request` (PROPOSED) | `maturities.settlement.verify` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02, POL-03, POL-08, POL-09, POL-10, POL-16, POL-17, POL-19, POL-21, POL-22, POL-27 | A due periodic interest period (monthly / quarterly terms) → SETTLED, after an independent money-flow verification: one journal INTEREST_PAYMENT (DR 5010 interest, CR 2310 tax, CR 2010 net) credited to investor cash. No bank payout (a separate WITHDRAWAL), no compounding. |
| `TRANSACTION_APPROVE` | `POST /transactions/{transactionId}/change-requests` | `financial_transaction` | `transactions.prepare` | `transactions.approve` | — | FINANCIAL_LEDGER | POL-01 | DRAFT → AWAITING_SETTLEMENT (WITHDRAWAL: reserves available cash, binds the verified A3 bank record). Approval never credits or pays money. |
| `TRANSACTION_SETTLE` | `POST /transactions/{transactionId}/change-requests` | `financial_transaction` | `transactions.settle.request` (PROPOSED) | `transactions.settle.verify` | TRANSACTION_APPROVE | FINANCIAL_LEDGER | POL-01, POL-02, POL-06, POL-07, POL-09 | AWAITING_SETTLEMENT → POSTED (settlement evidence verified + one balanced journal, atomically) or → FAILED (no journal, reservation released). |
| `TRANSACTION_REVERSE` | `POST /transactions/{transactionId}/change-requests` | `financial_transaction` | `transactions.reverse.request` | `transactions.reverse.approve` | — | FINANCIAL_LEDGER | POL-01, POL-02, POL-27 | POSTED → REVERSED: one mirror journal linked to the original (once); blocked when the funds were already used. |
| `RECONCILIATION_MATCH` | `POST /finance/reconciliation/{itemId}/change-requests` | `reconciliation_item` | `finance.reconcile` | `finance.reconcile.approve` | STATEMENT_IMPORT (the importer) | FINANCIAL_LEDGER | POL-11 | UNMATCHED/CANDIDATE → MATCHED to one POSTED transaction (exact amount, currency, direction, reference). Creates no money. |
| `RECONCILIATION_RESOLVE` | `POST /finance/reconciliation/{itemId}/change-requests` | `reconciliation_item` | `finance.reconcile` | `finance.reconcile.approve` | STATEMENT_IMPORT (the importer) | FINANCIAL_LEDGER | POL-11 | UNMATCHED/CANDIDATE/EXCEPTION → RESOLVED with a resolution code. Creates no money. |
| `LEDGER_ADJUSTMENT` | `POST /finance/adjustment-requests` | `ledger_currency` | `finance.adjustment.request` | `finance.approve` | — | FINANCIAL_LEDGER | POL-01, POL-12, POL-27 | One balanced ADJUSTMENT journal between allowed accounts (1010, 2990). No balance overwrite; investor accounts cannot be adjusted. |
| `WHT_REMITTANCE_AUTHORIZE` | `POST /finance/wht/remittance-batches/{batchId}/change-requests` | `wht_remittance_batch` | `finance.wht.prepare` (PROPOSED) | `finance.wht.approve` (PROPOSED) | — | FINANCIAL_LEDGER | POL-01, POL-02, POL-09, POL-16, POL-17, POL-26, POL-27 | DRAFT → AUTHORIZED: the pinned schedule (allocations, amount, authority, period, policy) is authorised for payment. Posts NOTHING and moves no money; three distinct people. |
| `WHT_REMITTANCE_SETTLE` | `POST /finance/wht/remittance-batches/{batchId}/change-requests` | `wht_remittance_batch` | `finance.wht.prepare` (PROPOSED) | `transactions.settle.verify` | WHT_REMITTANCE_AUTHORIZE | FINANCIAL_LEDGER | POL-01, POL-02, POL-06, POL-09, POL-11, POL-26 | AUTHORIZED → POSTED only against the verified bank DEBIT of exactly this remittance (journal WHT_REMITTANCE_POSTED: DR 2310 / CR the approved clearing account), or → FAILED (no journal; allocations released). |
| `WHT_REMITTANCE_CANCEL` | `POST /finance/wht/remittance-batches/{batchId}/change-requests` | `wht_remittance_batch` | `finance.wht.prepare` (PROPOSED) | `finance.wht.approve` (PROPOSED) | — | FINANCIAL_LEDGER | — | DRAFT / AUTHORIZED → CANCELLED (terminal): allocations released; posts nothing. No policy dependency (release path). |
| `WHT_REMITTANCE_CORRECTION` | `POST /finance/wht/remittance-batches/{batchId}/change-requests` | `wht_remittance_batch` | `finance.wht.prepare` (PROPOSED) | `finance.approve` | WHT_REMITTANCE_SETTLE | FINANCIAL_LEDGER | POL-01, POL-02, POL-09, POL-26, POL-27 | POSTED → CORRECTED: one compensating mirror journal (DR clearing / CR 2310); the original journal stays immutable; allocations released; three distinct people. |

## 1a. Distinct people per money flow (0.5.0, DEC-2 #6 design direction — POL-27 PRINCIPLE_APPROVED, not a staffing confirmation)

| Action | Distinct people | Independent verification | Verifier permission | Rule |
|---|---|---|---|---|
| `PRODUCT_APPROVE` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `PRODUCT_PUBLISH` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `PRODUCT_DEACTIVATE` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `PRODUCT_TERMS_CHANGE` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `INVESTMENT_APPROVE` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `INVESTMENT_FUNDING_VERIFY` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `INVESTMENT_FUNDING_RELEASE` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `INVESTMENT_BOOK` | THREE (preparer, funding verifier, booker independent of both — since 0.3.0) | — | — | maker ≠ checker (A2 engine) |
| `INVESTMENT_REDEMPTION` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `INVESTMENT_ROLLOVER` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `MATURITY_SETTLEMENT` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `INTEREST_PAYMENT_SETTLEMENT` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `TRANSACTION_APPROVE` | TWO (maker, checker) | — | — | maker ≠ checker (A2 engine) |
| `TRANSACTION_SETTLE` | THREE (preparer, approver, settlement verifier independent of both — since 0.3.0) | — | — | maker ≠ checker (A2 engine) |
| `TRANSACTION_REVERSE` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `RECONCILIATION_MATCH` | TWO + importer independence (creates no money) | — | — | maker ≠ checker (A2 engine) |
| `RECONCILIATION_RESOLVE` | TWO + importer independence (creates no money) | — | — | maker ≠ checker (A2 engine) |
| `LEDGER_ADJUSTMENT` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `WHT_REMITTANCE_AUTHORIZE` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |
| `WHT_REMITTANCE_SETTLE` | TWO + independence (preparer ≠ settlement verifier; verifier ≠ authoriser) | — | — | maker ≠ checker (A2 engine) |
| `WHT_REMITTANCE_CANCEL` | TWO (maker, checker finance.wht.approve) | — | — | maker ≠ checker (A2 engine) |
| `WHT_REMITTANCE_CORRECTION` | THREE (initiator, independent verifier, approver — 0.5.0) | REQUIRED: `POST /money-flow-verifications` | `money-flows.verify` (PROPOSED) | verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database) |

Three-person flows: the A2 approval stays PENDING and APPROVE returns 403 `INDEPENDENT_ACTOR_REQUIRED` with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]` until an insert-only verification
record exists for the current request version and payload hash. Verification step-up: `finance.money-flow.verify` / `admin_approval_request` /
request id / request version / SHA-256 of the verification body. No role-name shortcut, no SUPER_ADMIN grant, no self-verification; the
database rejects a verifier equal to the maker and an approver equal to the maker or the verifier.

## 2. Step-up bindings

| Step | operation | targetType | targetId | targetVersion | payloadHash |
|---|---|---|---|---|---|
| Maker request | `governance.request.<ACTION>` | action target type | resource id (path); currency code for `ledger_currency` | resource version = If-Match | SHA-256 of the exact request body bytes |
| Approve / reject (A2, unchanged) | `governance.approve` / `governance.reject` | `admin_approval_request` | approval request id | request version = If-Match | SHA-256 of the decision body bytes |

Grants are single-use, expire, and are bound to the session; a different operation, target, version or body digest is rejected (403 STEP_UP_INVALID).

## 3. Direct (non-approval) operations

| Operation | Permission | Step-up | Effect |
|---|---|---|---|
| `POST /products` | `products.draft` | none | Create a DRAFT product with its first DRAFT term version (no step-up, no approval) |
| `PATCH /products/{productId}/draft` | `products.draft` | none | Change a DRAFT product (name and/or the DRAFT term version) — 200 |
| `POST /investments` | `investments.prepare` | none | Prepare a DRAFT investment instruction for an A3 account (no step-up, no money) |
| `POST /money-flow-verifications` | `money-flows.verify` | none | Record the independent verification of a pending three-person money-flow request (201) |
| `POST /transactions` | `transactions.prepare` | none | Prepare a DRAFT DEPOSIT or WITHDRAWAL (no step-up; never posts) |
| `POST /finance/statements` | `finance.statement-import` | none | Import (stage) a bank statement — never posts to the ledger |
| `POST /finance/wht/remittance-batches` | `finance.wht.prepare` | none | Prepare a DRAFT WHT remittance batch pinning the eligible schedule (201; no money, no journal) |

Reads: every GET requires its read permission (`products.read`, `investments.read`, `maturities.read`, `transactions.read`, `finance.read`).

## 4. State machine

| Subject | Via | From | To | Note |
|---|---|---|---|---|
| product | `DIRECT` | (new) | DRAFT | POST /products (products.draft) |
| product | `PRODUCT_APPROVE` | DRAFT | APPROVED | the DRAFT term version becomes APPROVED (immutable) |
| product | `PRODUCT_PUBLISH` | APPROVED, PUBLISHED | PUBLISHED | publishedTermVersionId := an APPROVED version |
| product | `PRODUCT_DEACTIVATE` | APPROVED, PUBLISHED | DEACTIVATED | terminal; existing investments keep their version |
| product | `PRODUCT_TERMS_CHANGE` | APPROVED, PUBLISHED | SAME | adds APPROVED term version n+1 (not published) |
| term_version | `DIRECT` | (new) | DRAFT | created with the product; replaced by PATCH /draft while the product is DRAFT |
| term_version | `PRODUCT_APPROVE` | DRAFT | APPROVED | frozen: no column may change afterwards |
| term_version | `PRODUCT_TERMS_CHANGE` | (new) | APPROVED | inserted directly as APPROVED version n+1 |
| investment | `DIRECT` | (new) | DRAFT | POST /investments (investments.prepare) |
| investment | `INVESTMENT_APPROVE` | DRAFT | FUNDING_PENDING | no money moves |
| investment | `INVESTMENT_FUNDING_VERIFY` | FUNDING_PENDING | FUNDED | ACTIVE reservation of posted available cash |
| investment | `INVESTMENT_FUNDING_RELEASE` | FUNDED | FUNDING_RELEASED | reservation RELEASED by the same approval; terminal; posts nothing |
| investment | `INVESTMENT_BOOK` | FUNDED | BOOKED | journal INVESTMENT_BOOKED; reservation CONSUMED; maturity SCHEDULED; holding projected |
| investment | `MATURITY_SETTLEMENT` | BOOKED | MATURED | journal MATURITY_SETTLED; holding projection closed |
| investment | `INVESTMENT_REDEMPTION` | BOOKED | BOOKED | PARTIAL: journal REDEMPTION_SETTLED; outstanding principal reduced; maturity principal and interest recomputed |
| investment | `INVESTMENT_REDEMPTION` | BOOKED | REDEEMED | FULL: journal REDEMPTION_SETTLED; terminal; maturity REDEEMED |
| investment | `INVESTMENT_ROLLOVER` | BOOKED | ROLLED_OVER | at maturity with consent: journal ROLLOVER_SETTLED; terminal; maturity ROLLED_OVER |
| investment | `INVESTMENT_ROLLOVER` | (new) | BOOKED | the NEW investment of a rollover: new reference, consented term version, new maturity |
| maturity | `SYSTEM` | (new) | SCHEDULED | created by INVESTMENT_BOOK |
| maturity | `MATURITY_SETTLEMENT` | SCHEDULED | SETTLED | principal + interest - tax credited to investor cash; no payout |
| maturity | `INVESTMENT_REDEMPTION` | SCHEDULED | SCHEDULED | PARTIAL: principal := outstanding, expected interest recomputed, version +1 |
| maturity | `INVESTMENT_REDEMPTION` | SCHEDULED | REDEEMED | FULL redemption closes the schedule |
| maturity | `INVESTMENT_ROLLOVER` | SCHEDULED | ROLLED_OVER | interest and tax settled into the rollover journal |
| maturity | `INVESTMENT_ROLLOVER` | (new) | SCHEDULED | schedule of the NEW investment |
| interest_period | `SYSTEM` | (new) | SCHEDULED | interim periods created by INVESTMENT_BOOK / INVESTMENT_ROLLOVER for MONTHLY / QUARTERLY terms; the final period settles with the maturity |
| interest_period | `INTEREST_PAYMENT_SETTLEMENT` | SCHEDULED | SETTLED | due, previous periods settled, independently verified: journal INTEREST_PAYMENT; net interest credited to investor cash |
| money_flow_verification | `DIRECT` | (new) | VERIFIED | POST /money-flow-verifications (money-flows.verify, step-up); insert-only; verifier ≠ initiator, later approver ≠ verifier |
| transaction | `DIRECT` | (new) | DRAFT | POST /transactions (transactions.prepare) |
| transaction | `TRANSACTION_APPROVE` | DRAFT | AWAITING_SETTLEMENT | WITHDRAWAL: reservation ACTIVE + verified bank record bound |
| transaction | `TRANSACTION_SETTLE` | AWAITING_SETTLEMENT | POSTED | outcome SETTLED: evidence + one balanced journal, atomically |
| transaction | `TRANSACTION_SETTLE` | AWAITING_SETTLEMENT | FAILED | outcome FAILED: no journal; reservation RELEASED |
| transaction | `TRANSACTION_REVERSE` | POSTED | REVERSED | one mirror journal; the original stays immutable |
| reconciliation_item | `SYSTEM` | (new) | UNMATCHED | CANDIDATE | EXCEPTION | created by POST /finance/statements |
| reconciliation_item | `RECONCILIATION_MATCH` | UNMATCHED, CANDIDATE | MATCHED | records agreement with a POSTED transaction; posts nothing |
| reconciliation_item | `RECONCILIATION_RESOLVE` | UNMATCHED, CANDIDATE, EXCEPTION | RESOLVED | resolution code; posts nothing |
| statement | `SYSTEM` | IMPORTED | RECONCILED | when its last open item is MATCHED or RESOLVED |
| wht_remittance_batch | `DIRECT` | (new) | DRAFT | POST /finance/wht/remittance-batches (finance.wht.prepare): pins the schedule (allocations of posted 2310 credits, amount, authority, period, policy, hash) |
| wht_remittance_batch | `WHT_REMITTANCE_AUTHORIZE` | DRAFT | AUTHORIZED | three distinct people; posts nothing; moves no money |
| wht_remittance_batch | `WHT_REMITTANCE_SETTLE` | AUTHORIZED | POSTED | verified bank DEBIT of exactly this remittance: journal WHT_REMITTANCE_POSTED (DR 2310 / CR approved clearing) |
| wht_remittance_batch | `WHT_REMITTANCE_SETTLE` | AUTHORIZED | FAILED | no journal; allocations released (terminal) |
| wht_remittance_batch | `WHT_REMITTANCE_CANCEL` | DRAFT, AUTHORIZED | CANCELLED | no journal; allocations released (terminal); no policy dependency |
| wht_remittance_batch | `WHT_REMITTANCE_CORRECTION` | POSTED | CORRECTED | one compensating mirror journal (DR clearing / CR 2310); the original stays immutable; allocations released |

Rejection, cancellation, expiry and STALE closure of a request change NOTHING on the subject (no REJECTED / CANCELLED subject status; the request carries it).

## 5. Pending policy register

| Id | Status | Owner | Decision needed |
|---|---|---|---|
| POL-01 | PENDING | Finance | Chart of accounts and account classification (proposed codes 1010/2010/2020/2990/5010; 2310/4010 proposed in POL-17). DEC-2 #5 agrees the PROCESS (Finance approves the categories and verifies balances before any migration); no account is approved yet. |
| POL-02 | PENDING | Finance | Posting templates for deposit, withdrawal, investment booking, maturity settlement (with tax line), redemption, rollover, reversal. |
| POL-03 | PRINCIPLE_APPROVED | Finance + Compliance | Interest calculation: actual days, nearest-kobo rounding, default day basis 365, with selectable 360 and leap-year 366 options (DEC-2 #1). PENDING details: half-up tie-breaking (proposed), component rounding, the cross-year treatment of the 366 option (proposed: calendar-year segment split), accrual start/end convention. |
| POL-04 | APPROVED | Management | Early redemption allowed (full and partial) under approved terms: penalty = 30% of the accrued interest attributable to the redeemed principal only; never charged on principal; the remaining principal keeps its terms. |
| POL-05 | APPROVED | Management | Rollover allowed under approved terms with recorded, verifiable investor consent for the exact target term version; never automatic. Options: principal only, principal plus net interest (DEC-1) and a custom part of the principal with the rest paid to investor cash (DEC-2 #2). |
| POL-06 | PRINCIPLE_APPROVED | Finance + Operations | Verified payments and reconciliation; incorrect payments are flagged for review (DEC-2 #4). PENDING details: settlement evidence format, retention, who may attest a payer/payee match. |
| POL-07 | PENDING | Finance | Partial / excess deposit allocation. DEC-2 #4 confirms exception review only: exact amount matching stays; a mismatch blocks settlement and is handled by FAILED + review + a new exact draft. |
| POL-08 | PENDING | Finance | Business date, time zone, cut-off and holiday convention for value dates and maturity due dates (synthetic: UTC calendar date). |
| POL-09 | PENDING | Finance + Compliance | Proposed permission keys products.deactivate.request, transactions.settle.request, maturities.settlement.request and money-flows.verify (0.5.0 independent verifier). |
| POL-10 | PENDING | Finance | Accounting treatment and funding of investment interest (proposed expense account 5010). |
| POL-11 | PENDING | Finance + Operations | Bank statement source, format and retention (synthetic JSON lines only). |
| POL-12 | PENDING | Finance | Manual adjustments: allowed accounts (proposed: 1010 and 2990 only) and evidence. |
| POL-13 | PENDING | Finance + Compliance | Opening balances and legacy portfolio/transaction rows: none are migrated; legacy rows stay read-only. DEC-2 #5: Finance verifies balances before any migration (process agreed, no balance approved). |
| POL-14 | PENDING | Compliance | JOINT account eligibility. DEC-2 #7 confirms joint activation stays restricted until Compliance confirms bank ownership / signing requirements (A3 joint activation blocked; JOINT_ACCOUNT_NOT_SUPPORTED). |
| POL-15 | PENDING | Operations | Staffing: enough distinct eligible people for every function (initiator, verifier, approver; see POL-27). Not confirmed: no named eligible staff and no sign-off recorded. |
| POL-16 | PENDING | Finance + Compliance | Withholding tax: 10% rate as instructed by management; taxable base = gross attributable interest BEFORE any early-redemption penalty (DEC-2 #3, Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)). Applicability / exemptions by investor and product, deduction point, reporting and remittance are NOT confirmed: TAX_POLICY_NOT_CONFIRMED in production. |
| POL-17 | PENDING | Finance | Proposed accounts 2310 Withholding tax payable and 4010 Early redemption penalty income, and their use in the redemption / rollover / maturity templates. |
| POL-18 | PENDING | Compliance + Operations | Rollover consent evidence standard (accepted methods, retention, who may capture / verify) and which rollover options (principal only / principal plus net interest) each product offers. |
| POL-19 | PRINCIPLE_APPROVED | Finance | Periodic interest: monthly and quarterly payment where the approved terms say so (DEC-2 #1). Implemented: schedules, cumulative-rounded period accrual, independently authorized settlement to investor cash. PENDING details: business-day / holiday adjustment of due dates (POL-08), confirmation of the month-end and short-final-period conventions. |
| POL-20 | UNSUPPORTED | Finance + Compliance | DPM / NDPM redemption, rollover and returns: valuation-based, never a guaranteed or computed return; not implemented. |
| POL-21 | APPROVED | Management | Fixed-income products use SIMPLE interest on principal (no compounding), computed by the backend in integer minor units. |
| POL-22 | APPROVED | Management | Interest is paid at maturity by default; any other payment frequency only under approved terms (see POL-19). |
| POL-23 | APPROVED | Management | Rate, tenor, limits, eligible account types, redemption and rollover options are configurable per immutable, maker-checker approved term version. |
| POL-24 | APPROVED | Management | Independent verification and maker-checker are preserved for every financial action (no self-approval, no Super Admin bypass). |
| POL-25 | PENDING | Finance + Compliance | Early redemption after periodic interest was already paid: whether and how the 30% penalty applies to interest already paid (no silent claw-back, no principal deduction, no double payment). Until decided the combination is BLOCKED in every mode (PAID_INTEREST_PENALTY_POLICY_PENDING). |
| POL-26 | PENDING | Finance + Compliance | WHT payable (2310) liability reconciliation and remittance: period, evidence, approval and filing. Design only; no remittance is implemented, nothing is remitted automatically. |
| POL-27 | PRINCIPLE_APPROVED | Management + Operations | Three distinct functions for sensitive money movement: initiator (prepares), verifier (independently checks evidence and figures), approver (final authorization) (DEC-2 #6). Enforced in code (service + database) for redemption, rollover, maturity settlement, periodic interest settlement, transaction reversal and ledger adjustment. PENDING: confirmation of the mapping, eligible staff and sign-off. |
