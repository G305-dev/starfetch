# Admin A4 + A5 — data model, ERD, posting matrix and state transitions

Status: implemented in the sandbox, synthetic acceptance only. Not released, not deployed, not enabled.

Source of truth:
- schema: `prisma/schema.prisma` (16 new models)
- DDL: `prisma/migrations/20261214090000_admin_a4a5_products_ledger/migration.sql`
  (sha256 `305dc25282028d153396d4703623a8a66ae174172b5558c186df900a36c731a2`): 16 tables, 28 functions, 39 indexes, 49 triggers.
  The 24 earlier migrations are byte-identical.
- rules: `src/modules/admin/a4a5/a4a5.constants.ts`, which holds the statuses, transitions, chart of accounts, posting templates and blockers.
- action, permission and approval matrix: `ADMIN_A4_A5_ACTION_MATRIX.md`, generated from the OpenAPI.

Every foreign key is `ON DELETE RESTRICT ON UPDATE RESTRICT`. Money is `BIGINT` minor units with a currency code. JSON carries money as decimal strings.

## 1. ERD

```mermaid
erDiagram
  ledger_currencies ||--o{ product_term_versions : currency
  ledger_currencies ||--o{ ledger_journals : currency
  ledger_currencies ||--o{ ledger_entries : currency
  ledger_currencies ||--o{ ledger_positions : currency
  ledger_currencies ||--o{ ledger_reservations : currency
  ledger_currencies ||--o{ investments : currency
  ledger_currencies ||--o{ financial_transactions : currency
  ledger_currencies ||--o{ bank_statements : currency
  ledger_accounts ||--o{ ledger_entries : ledgerAccountCode

  products ||--o{ product_term_versions : productId
  products |o--o| product_term_versions : publishedTermVersionId
  products ||--o{ investments : productId
  product_term_versions ||--o{ investments : productTermVersionId
  investments ||--o{ investment_maturities : investmentId
  investments ||--o{ ledger_entries : investmentId

  ledger_journals ||--|{ ledger_entries : journalId
  ledger_journals |o--o| ledger_journals : reversalOfJournalId
  ledger_journals |o--o| financial_transactions : "journalId / reversalJournalId"
  ledger_journals |o--o| investment_maturities : settlementJournalId

  financial_transactions ||--o{ financial_settlements : transactionId
  ledger_reference_keys ||--o{ bank_statements : referenceKeyId
  bank_statements ||--|{ bank_statement_lines : statementId
  bank_statement_lines ||--|| reconciliation_items : statementLineId
  bank_statement_lines |o--o| financial_settlements : statementLineId

  investment_accounts ||--o{ investments : investmentAccountId
  investment_accounts ||--o{ financial_transactions : investmentAccountId
  investment_accounts ||--o{ ledger_positions : investmentAccountId
  investment_accounts ||--o{ ledger_reservations : investmentAccountId
  investment_accounts ||--o{ ledger_entries : investmentAccountId
  bank_account_records ||--o{ financial_transactions : payoutBankRecordId
  admin_approval_requests ||--o{ ledger_journals : approvalRequestId
  admin_approval_requests ||--o{ ledger_reservations : "approvalRequestId / closeApprovalId"
  staff_accounts ||--o{ products : createdByStaffId
```

`investment_accounts`, `bank_account_records`, `admin_approval_requests` and `staff_accounts` are existing A2/A3 tables, and A4/A5 does not change them. A4/A5 only widens the A2 approval CHECKs to accept the new action and target-type values. Every workflow FK into `admin_approval_requests` points at the A2 request whose approval caused the change.

## 2. Tables

| Table | Purpose | Key columns | Runtime (`starfetch_app`) writes |
|---|---|---|---|
| `ledger_currencies` | Enabled currencies, per-currency adjustment version | `code` PK, `adjustmentVersion` | column UPDATE (guarded) |
| `ledger_accounts` | Chart of accounts: 1010 / 2010 / 2020 / 2990 / 5010 (POL-01 PENDING) | `code` PK, `class`, `normalBalance`, `perInvestmentAccount` | none (SELECT) |
| `products` | Product header | `productReference`, `status`, `publishedTermVersionId`, `version` | INSERT, column UPDATE (guarded) |
| `product_term_versions` | Immutable once APPROVED; content-hashed | `productId`+`version`, `currency`, `minAmountMinor`, `tenorDays`, `annualRateBps`, `calculationPolicyCode`, `contentHash` | INSERT, column UPDATE (guarded) |
| `investments` | Instruction bound to an exact term version | `investmentReference`, `investmentAccountId`, `productTermVersionId`, `requestedAmountMinor`, `status`, approval ids per step | INSERT, column UPDATE (guarded) |
| `investment_maturities` | Scheduled at booking | `investmentId`, `dueDate`, `principalMinor`, `expectedReturnMinor`, `status`, `settlementJournalId` | INSERT, column UPDATE (guarded) |
| `financial_transactions` | DEPOSIT / WITHDRAWAL | `transactionReference`, `type`, `status`, `amountMinor`, `payoutBankRecordId/Version`, `journalId`, `reversalJournalId` | INSERT, column UPDATE (guarded) |
| `financial_settlements` | Settlement evidence (SETTLED or FAILED), append-only | `transactionId`, `outcome`, `method`, `referenceDigest` + `referenceKeyId`, `referenceMasked`, `failureCode`, `bankRecordId/Version`, `counterpartyAttested` | INSERT (guarded) |
| `ledger_journals` | Balanced posting header, append-only | `journalReference`, `sourceType`+`sourceId`, `postingTemplate`, `approvalRequestId`, `reversalOfJournalId`, `entriesDigest`, `postingTxid` | INSERT (guarded) |
| `ledger_entries` | Journal lines, append-only | `journalId`+`lineNo`, `ledgerAccountCode`, `direction`, `amountMinor`, `investmentAccountId`, `investmentId` | INSERT (deferred balance check) |
| `ledger_positions` | Cached per-account balances: cash, principal, reserved | PK (`investmentAccountId`,`currency`) | maintained only by triggers; direct writes refused (55000) |
| `ledger_reservations` | Holds available cash for a funded investment or an approved withdrawal | `sourceType`+`sourceId`, `amountMinor`, `status` ACTIVE/CONSUMED/RELEASED | INSERT, column UPDATE (guarded) |
| `ledger_reference_keys` | Registry of reference-digest key ids + check values (CC-17) | `keyId` PK, `checkValue` | INSERT |
| `bank_statements` | Imported statement, fingerprint-unique | `fingerprint`, `referenceKeyId`, `linesDigest`, `lineCount` | INSERT (guarded) |
| `bank_statement_lines` | Statement lines, append-only | `statementId`+`lineNo`, `referenceDigest`, `lineFingerprint`, `duplicateOfLineId` | INSERT |
| `reconciliation_items` | One per statement line | `statementLineId` unique, `status`, `candidateTransactionId`, `matchedTransactionId`, `mismatchReasonCode`, `resolutionCode` | INSERT, column UPDATE (guarded) |

"Guarded" means one of the 11 tables carrying `zz_authz_evidence_guard`, installed by `ADMIN_A4A5_AUTHZ_GUARDS.sql`. A write must carry `authzEvidence`. That evidence must be bound to a live APPROVED A2 request for the exact action, target and version, and to the checker's consumed step-up grant. It is verified by the `admin_authz` custody functions with the A2 evidence key. The runtime cannot mint it.

The 11 guarded tables are: `bank_statements`, `financial_settlements`, `financial_transactions`, `investment_maturities`, `investments`, `ledger_currencies`, `ledger_journals`, `ledger_reservations`, `product_term_versions`, `products` and `reconciliation_items`.

The CLI, auditor and provisioner have no table privileges on the 16 tables. The auditor reads only through `admin_authz.reconcile()` and `admin_authz.ledger_entries(after, limit)`, which returns at most 10,000 rows per call.

## 3. Database-enforced invariants (D-13)

- **Balanced journals:** every journal has at least 2 entries. Σ DEBIT = Σ CREDIT per journal and currency. This is checked by a deferred constraint trigger at commit, so a journal without entries cannot commit.
- **Append-only records:** journals, entries, settlements, statement lines and the reference-key registry are append-only. UPDATE, DELETE and TRUNCATE are refused.
- **Entry digest:** `entriesDigest` is computed in the database over the canonical entries. A later mismatch raises `LEDGER_ENTRIES_MISMATCH`, and `reconcile()` reports `JOURNAL_ENTRIES_DIGEST_MISMATCH`.
- **Positions:** `ledger_positions` is maintained only by SECURITY INVOKER triggers (CC-09). CHECKs ensure `cashMinor ≥ 0`, `principalMinor ≥ 0` and `0 ≤ reservedMinor ≤ cashMinor`.
- **Reservations:** each investment or withdrawal has at most one ACTIVE reservation. Closing a reservation (CONSUMED or RELEASED) needs an APPROVED request whose `targetId` is the reservation source.
- **One-time postings:** a transaction posts at most once and reverses at most once. A reversal mirrors exactly the original FINANCIAL_TRANSACTION journal (CC-11).
- **Immutable approved terms:** an APPROVED term version is immutable, and an investment is bound to exactly one term version.
- **Statements:** fingerprints are unique, and the line digest and line count are verified when the statement completes (`STATEMENT_INCOMPLETE` / `STATEMENT_CONTENT_MISMATCH`). There is exactly one reconciliation item per line.
- **Settlement:** the posted amount comes from the stored transaction, never from the settle request. SETTLED evidence must match amount, currency and value date, and carry a bound verified bank record.

## 4. Posting matrix (POL-01 / POL-02 PENDING)

| Event (template) | Trigger action | DR | CR | Amount | Positions effect |
|---|---|---|---|---|---|
| `DEPOSIT_SETTLED` | TRANSACTION_SETTLE (DEPOSIT, SETTLED) | 1010 Client money bank clearing | 2010 Investor cash held | transaction amount | cash + |
| `WITHDRAWAL_SETTLED` | TRANSACTION_SETTLE (WITHDRAWAL, SETTLED) | 2010 | 1010 | transaction amount | reservation CONSUMED first (CC-10), then cash − |
| `INVESTMENT_BOOKED` | INVESTMENT_BOOK | 2010 | 2020 Investor investment principal | principal | reservation CONSUMED first, then cash −, principal + |
| `MATURITY_SETTLED` | MATURITY_SETTLEMENT | 2020 (principal) + 5010 Investment return expense (gross return, omitted when 0) | **2310 WHT payable (tax, 0.4.0, POL-16/17)** + 2010 (principal + return − tax) | per maturity | principal −, cash + |
| `REDEMPTION_SETTLED` (0.4.0) | INVESTMENT_REDEMPTION | 2020 (redeemed principal) + 5010 (accrued interest on the redeemed principal) | 4010 Early-redemption penalty income (penalty) + 2310 (tax) + 2010 (net payable) | per quote | principal − redeemed, cash + net |
| `ROLLOVER_SETTLED` (0.4.0) | INVESTMENT_ROLLOVER | 2020 (source principal) + 5010 (gross interest) | 2310 (tax) + 2020 (new investment principal) + 2010 (cash credit, omitted when 0) | per quote | source principal −, new principal +, cash + credit |
| `REVERSAL` | TRANSACTION_REVERSE | same accounts, opposite direction | | same | mirror; blocked if the funds were already used |
| `ADJUSTMENT` | LEDGER_ADJUSTMENT | 1010 / 2990 Adjustment suspense only | 1010 / 2990 | as approved, balanced (2–10 lines) | none (investor accounts cannot be adjusted) |

These actions post nothing:
- TRANSACTION_APPROVE (a WITHDRAWAL only reserves);
- INVESTMENT_FUNDING_VERIFY (reserves);
- INVESTMENT_FUNDING_RELEASE (releases the reservation);
- TRANSACTION_SETTLE FAILED (releases the withdrawal reservation);
- RECONCILIATION_MATCH / RESOLVE;
- every product action.

Investor view (D-15): legacy `portfolios`, `holdings` and `transactions` are never written. `/me/portfolio` and `/me/transactions` keep their contracts. At read time they add BOOKED investments as holdings and POSTED / REVERSED deposits and withdrawals as transactions, taken from the A3 account linked to the portfolio. Reads only ever see committed ledger state, so no second copy can diverge. Instructions, reservations, drafts and failed transactions are never shown to the investor.

## 5. State transitions

| Entity | From → To | Action |
|---|---|---|
| Product | DRAFT → APPROVED | PRODUCT_APPROVE (the draft term version → APPROVED) |
| Product | APPROVED → PUBLISHED | PRODUCT_PUBLISH |
| Product | APPROVED / PUBLISHED → DEACTIVATED | PRODUCT_DEACTIVATE |
| Term version | (none) → APPROVED v n+1 | PRODUCT_TERMS_CHANGE (APPROVED / PUBLISHED products) |
| Investment | DRAFT → FUNDING_PENDING | INVESTMENT_APPROVE |
| Investment | FUNDING_PENDING → FUNDED | INVESTMENT_FUNDING_VERIFY (reservation ACTIVE) |
| Investment | FUNDED → FUNDING_RELEASED (terminal) | INVESTMENT_FUNDING_RELEASE (reservation RELEASED) |
| Investment | FUNDED → BOOKED | INVESTMENT_BOOK (reservation CONSUMED, maturity SCHEDULED) |
| Investment | BOOKED → MATURED | MATURITY_SETTLEMENT |
| Investment | BOOKED → BOOKED (version +1) | INVESTMENT_REDEMPTION, PARTIAL (`redeemedPrincipalMinor` +, maturity rescheduled on the outstanding principal) |
| Investment | BOOKED → REDEEMED (terminal, `closedAt`) | INVESTMENT_REDEMPTION, FULL (maturity → REDEEMED) |
| Investment | BOOKED → ROLLED_OVER (terminal) | INVESTMENT_ROLLOVER at a due maturity (maturity → ROLLED_OVER; new BOOKED investment with `rolledOverFromInvestmentId` and a new SCHEDULED maturity) |
| Maturity | SCHEDULED → SETTLED | MATURITY_SETTLEMENT (tax fields recorded) |
| Maturity | SCHEDULED → SCHEDULED (version +1) / REDEEMED | INVESTMENT_REDEMPTION partial / full |
| Maturity | SCHEDULED → ROLLED_OVER | INVESTMENT_ROLLOVER |
| Transaction | DRAFT → AWAITING_SETTLEMENT | TRANSACTION_APPROVE |
| Transaction | AWAITING_SETTLEMENT → POSTED / FAILED | TRANSACTION_SETTLE |
| Transaction | POSTED → REVERSED | TRANSACTION_REVERSE |
| Reconciliation item | UNMATCHED / CANDIDATE → MATCHED | RECONCILIATION_MATCH |
| Reconciliation item | UNMATCHED / CANDIDATE / EXCEPTION → RESOLVED | RECONCILIATION_RESOLVE |

These rules apply to every transition:
- A rejected, expired or STALE request changes nothing.
- At approval, the engine re-checks the maker's authority, the target version and every blocker.
- If a blocker appears between request and approval, the request is closed STALE, with the first blocker as `staleReason`.

The full permission, approval and independence rules (who may be maker, checker, and independent of whom) are in `ADMIN_A4_A5_ACTION_MATRIX.md` §1–§4.

## 6. 0.4.0 additions (migration 26 `20261215090000_admin_a4a5_investment_policies`, additive)

| Table / column | Purpose | Guarded by |
|---|---|---|
| `product_term_versions` + `interestPaymentFrequency`, `earlyRedemptionAllowed`, `earlyRedemptionPenaltyBps`, `partialRedemptionAllowed`, `minRedemptionMinor`, `minRemainingPrincipalMinor`, `rolloverOptions`, `withholdingTaxPolicyCode` | Configurable policy per immutable term version (POL-23). Included in `a4a5_term_content_hash()` | Immutability trigger, CHECKs |
| `investments` + `redeemedPrincipalMinor`, `closedAt`, `closedApprovalId`, `rolledOverFromInvestmentId` | Outstanding = invested − redeemed. Terminal close. Rollover link | Transition trigger re-checks each change against its redemption / rollover record |
| `investment_maturities` + `whtPolicyCode`, `whtRateBps`, `taxableReturnMinor`, `taxWithheldMinor`, `netReturnMinor` | Separate tax fields. Statuses SCHEDULED, SETTLED, REDEEMED, ROLLED_OVER | Transition trigger |
| `investment_redemptions` (insert-only) | One row per redemption: type, value date, days, principal, outstanding before/after, accrued interest, penalty bps and amount, WHT code / rate / taxable / withheld, net payable, `quoteHash`, investment and maturity version, maker / checker. Unique (investmentId, investmentVersion) | Evidence guard (sealed, approval-bound), arithmetic CHECKs, no UPDATE/DELETE |
| `investment_rollovers` (insert-only) | Source and new investment, target term version, option, figures, consent (method, reference, `consentedAt`, `consentTermsHash`, captured-by maker ≠ verified-by checker), `quoteHash` | Evidence guard. Consent hash = target content hash. `consentedAt` ∈ [source bookedAt, approval request createdAt] |
| Ledger accounts 2310, 4010 (proposed, POL-17) | WHT payable, early-redemption penalty income | Account registry |

**Arithmetic (C-D3).** interest = floor(P × bps × days / (10 000 × dayBasis)) with dayBasis from the calculation policy (365). The start date is inclusive, the value date exclusive. penalty = floor(interest × penaltyBps / 10 000). tax = floor(taxable × rateBps / 10 000), with taxable = gross interest (synthetic assumption; POL-16 decides the base). net = interest − penalty − tax ≥ 0 (otherwise `DEDUCTIONS_EXCEED_INTEREST`). All BigInt minor units; no floating point anywhere.

**Worked examples** (synthetic, minor units; also in the contract `x-starfetch-worked-examples` and re-derived by a unit test):

| Example | Interest | Penalty | Tax | Net payable |
|---|---|---|---|---|
| Full: 40,000,000 at 1200 bps, 100 days | 1,315,068 | 394,520 | 131,506 | 40,789,042 |
| Partial: 10,000,000 of 40,000,000, day 100 | 328,767 | 98,630 | 32,876 | 10,197,261 (remaining 30,000,000 keeps its terms) |
| Maturity: 25,000,000 at 1250 bps, 182 days | 1,558,219 | — | 155,821 | 26,402,398 (DR 2020 25,000,000 + DR 5010 1,558,219 = CR 2310 155,821 + CR 2010 26,402,398) |
