# Admin A4 + A5 — action, permission, approval, step-up and state matrix

GENERATED from `ADMIN_A4_A5_OPENAPI.json` (0.2.0-a4a5-stage0) by `docs/admin/tools/gen-a4a5-matrix.py`. Do not edit by hand.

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
| `INVESTMENT_BOOK` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.prepare` | `investments.book` | INVESTMENT_FUNDING_VERIFY | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02 | FUNDED → BOOKED: one balanced journal (DR 2010 / CR 2020), reservation consumed, maturity scheduled, holding projected. |
| `INVESTMENT_REDEMPTION` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.redemption.request` | `investments.redemption.approve` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-04 | Not implemented (POL-04 UNSUPPORTED): always blocked. |
| `INVESTMENT_ROLLOVER` | `POST /investments/{investmentId}/change-requests` | `investment` | `investments.rollover.request` | `investments.rollover.approve` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-05 | Not implemented (POL-05 UNSUPPORTED): always blocked. |
| `MATURITY_SETTLEMENT` | `POST /maturities/{maturityId}/change-requests` | `investment_maturity` | `maturities.settlement.request` (PROPOSED) | `maturities.settlement.verify` | — | PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER | POL-01, POL-02, POL-03, POL-08, POL-09, POL-10 | SCHEDULED → SETTLED, investment → MATURED: one journal (DR 2020 principal, DR 5010 return, CR 2010 payable). No payout: paying out is a separate WITHDRAWAL. |
| `TRANSACTION_APPROVE` | `POST /transactions/{transactionId}/change-requests` | `financial_transaction` | `transactions.prepare` | `transactions.approve` | — | FINANCIAL_LEDGER | POL-01 | DRAFT → AWAITING_SETTLEMENT (WITHDRAWAL: reserves available cash, binds the verified A3 bank record). Approval never credits or pays money. |
| `TRANSACTION_SETTLE` | `POST /transactions/{transactionId}/change-requests` | `financial_transaction` | `transactions.settle.request` (PROPOSED) | `transactions.settle.verify` | TRANSACTION_APPROVE | FINANCIAL_LEDGER | POL-01, POL-02, POL-06, POL-07, POL-09 | AWAITING_SETTLEMENT → POSTED (settlement evidence verified + one balanced journal, atomically) or → FAILED (no journal, reservation released). |
| `TRANSACTION_REVERSE` | `POST /transactions/{transactionId}/change-requests` | `financial_transaction` | `transactions.reverse.request` | `transactions.reverse.approve` | — | FINANCIAL_LEDGER | POL-01, POL-02 | POSTED → REVERSED: one mirror journal linked to the original (once); blocked when the funds were already used. |
| `RECONCILIATION_MATCH` | `POST /finance/reconciliation/{itemId}/change-requests` | `reconciliation_item` | `finance.reconcile` | `finance.reconcile.approve` | STATEMENT_IMPORT (the importer) | FINANCIAL_LEDGER | POL-11 | UNMATCHED/CANDIDATE → MATCHED to one POSTED transaction (exact amount, currency, direction, reference). Creates no money. |
| `RECONCILIATION_RESOLVE` | `POST /finance/reconciliation/{itemId}/change-requests` | `reconciliation_item` | `finance.reconcile` | `finance.reconcile.approve` | STATEMENT_IMPORT (the importer) | FINANCIAL_LEDGER | POL-11 | UNMATCHED/CANDIDATE/EXCEPTION → RESOLVED with a resolution code. Creates no money. |
| `LEDGER_ADJUSTMENT` | `POST /finance/adjustment-requests` | `ledger_currency` | `finance.adjustment.request` | `finance.approve` | — | FINANCIAL_LEDGER | POL-01, POL-12 | One balanced ADJUSTMENT journal between allowed accounts (1010, 2990). No balance overwrite; investor accounts cannot be adjusted. |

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
| `POST /transactions` | `transactions.prepare` | none | Prepare a DRAFT DEPOSIT or WITHDRAWAL (no step-up; never posts) |
| `POST /finance/statements` | `finance.statement-import` | none | Import (stage) a bank statement — never posts to the ledger |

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
| investment | `INVESTMENT_BOOK` | FUNDED | BOOKED | journal INVESTMENT_BOOKED; reservation CONSUMED; maturity SCHEDULED; holding projected |
| investment | `MATURITY_SETTLEMENT` | BOOKED | MATURED | journal MATURITY_SETTLED; holding projection closed |
| maturity | `SYSTEM` | (new) | SCHEDULED | created by INVESTMENT_BOOK |
| maturity | `MATURITY_SETTLEMENT` | SCHEDULED | SETTLED | principal + return credited to investor cash; no payout |
| transaction | `DIRECT` | (new) | DRAFT | POST /transactions (transactions.prepare) |
| transaction | `TRANSACTION_APPROVE` | DRAFT | AWAITING_SETTLEMENT | WITHDRAWAL: reservation ACTIVE + verified bank record bound |
| transaction | `TRANSACTION_SETTLE` | AWAITING_SETTLEMENT | POSTED | outcome SETTLED: evidence + one balanced journal, atomically |
| transaction | `TRANSACTION_SETTLE` | AWAITING_SETTLEMENT | FAILED | outcome FAILED: no journal; reservation RELEASED |
| transaction | `TRANSACTION_REVERSE` | POSTED | REVERSED | one mirror journal; the original stays immutable |
| reconciliation_item | `SYSTEM` | (new) | UNMATCHED | CANDIDATE | EXCEPTION | created by POST /finance/statements |
| reconciliation_item | `RECONCILIATION_MATCH` | UNMATCHED, CANDIDATE | MATCHED | records agreement with a POSTED transaction; posts nothing |
| reconciliation_item | `RECONCILIATION_RESOLVE` | UNMATCHED, CANDIDATE, EXCEPTION | RESOLVED | resolution code; posts nothing |
| statement | `SYSTEM` | IMPORTED | RECONCILED | when its last open item is MATCHED or RESOLVED |

Rejection, cancellation, expiry and STALE closure of a request change NOTHING on the subject (no REJECTED / CANCELLED subject status; the request carries it).

## 5. Pending policy register

| Id | Status | Owner | Decision needed |
|---|---|---|---|
| POL-01 | PENDING | Finance | Chart of accounts and account classification (proposed codes 1010/2010/2020/2990/5010). |
| POL-02 | PENDING | Finance | Posting templates for deposit, withdrawal, investment booking, maturity settlement, reversal. |
| POL-03 | PENDING | Finance + Compliance | Return calculation policy (rate basis, day count, rounding, start/end dates). Only SYNTHETIC_SIMPLE_ACT365_FLOOR exists, for synthetic tests. |
| POL-04 | UNSUPPORTED | Finance + Compliance | Early / partial redemption (penalties, accrued return, notice). Not implemented: INVESTMENT_REDEMPTION is always blocked. |
| POL-05 | UNSUPPORTED | Finance + Compliance | Rollover (new terms, capitalised return, consent). Not implemented: INVESTMENT_ROLLOVER is always blocked. |
| POL-06 | PENDING | Finance + Operations | Settlement evidence standard (accepted methods, retention, who may attest a payer/payee match). |
| POL-07 | PENDING | Finance | Partial / excess payments: exact amount only; a mismatch blocks settlement and is handled by FAILED + a new exact draft. |
| POL-08 | PENDING | Finance | Business date, time zone and cut-off for maturity due dates (synthetic: UTC calendar date). |
| POL-09 | PENDING | Finance + Compliance | Proposed permission keys products.deactivate.request, transactions.settle.request, maturities.settlement.request. |
| POL-10 | PENDING | Finance | Accounting treatment and funding of investment returns (proposed expense account 5010). |
| POL-11 | PENDING | Finance + Operations | Bank statement source, format and retention (synthetic JSON lines only). |
| POL-12 | PENDING | Finance | Manual adjustments: allowed accounts (proposed: 1010 and 2990 only) and evidence. |
| POL-13 | PENDING | Finance + Compliance | Opening balances and legacy portfolio/transaction rows: none are migrated; legacy rows stay read-only. |
| POL-14 | PENDING | Compliance | JOINT account eligibility (A3 joint activation is blocked; JOINT products cannot be invested in). |
| POL-15 | PENDING | Operations | Staffing: the code enforces at least three distinct eligible people per investment (preparer, funding verifier, booker) and per transaction (preparer, approver, settlement verifier); a fourth independent approver is recommended. |
