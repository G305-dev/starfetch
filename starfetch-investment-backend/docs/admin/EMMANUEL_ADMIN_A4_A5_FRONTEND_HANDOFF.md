# Admin A4 + A5 → Frontend Handoff (Emmanuel): Products, Investments, Maturities, Transactions, Finance

| | |
|---|---|
| Contract | `docs/admin/ADMIN_A4_A5_OPENAPI.yaml` / `.json`, **0.5.1-a4a5** (erratum of 0.5.0-a4a5; no schema, path, body, status or permission change). 29 paths, 33 operations, 62 schemas, 18 actions, 85 blockers |
| Fixtures | `docs/admin/fixtures/a4a5/`: 79 synthetic fixtures (51 success, 28 error/blocked) plus `index.json`; also as one file `ADMIN_A4_A5_FIXTURES_0.5.1.json`. All are validated against the contract and, since 0.5.1, against money / chronology / binding rules (below) |
| Matrix | `docs/admin/ADMIN_A4_A5_ACTION_MATRIX.md` (actions, permissions, independence, step-up, state machine, policies) |
| Change log | 0.5.0 → 0.5.1: `CONTRACT_CHANGE_LOG_0.5.0_TO_0.5.1.md` (ER-1..ER-3). 0.4.0 → 0.5.0: `CONTRACT_CHANGE_LOG_0.4.0_TO_0.5.0.md` (CC-37..CC-48). 0.3.0 → 0.4.0: `CONTRACT_CHANGE_LOG_0.3.0_TO_0.4.0.md` (E-1..E-4 retained, CC-24..CC-36). Earlier: `ADMIN_A4_A5_CONTRACT_DECISIONS.md` §3, CC-01 … CC-23 |
| Policy register | `docs/admin/ADMIN_A4_A5_POLICY_REGISTER.md` (approved management decisions with source; pending owners) |
| Local backend | `docs/admin/ADMIN_A4_A5_INTEGRATION_ENVIRONMENT.md` (HTTPS, synthetic DB, seeded maker/checker accounts) |
| Backend status | Implemented and tested with synthetic data only. **Not deployed, not enabled.** Develop against fixtures or the local synthetic integration backend, never against a real one |

## 0.5.1 What changed in 0.5.1 (erratum — read this first)

No contract change: same operations, schemas, fields, enums, statuses and permissions. Swap the contract and fixture files; nothing in the client has to change unless you copied fixture **values**.

1. **Corrected fixture values** (they were schema-valid but internally inconsistent):
   - `getInvestment.200.partially-redeemed` (SFV-…303) is now its own cash-funded scenario: product SFP-…203, term version 1 at 1200 bps (the rate the quotes use), principal 40,000,000; `funding.amountMinor` **40,000,000** with status CONSUMED, redeemed 10,000,000, outstanding / current value 30,000,000, its own booking journal, reservation and history (created 1 Dec, booked 2 Dec, redeemed 12 Mar 2027), version 5.
   - **`funding` is historical**: the consumed cash reservation of the original booking. It never shrinks after a redemption; show it as "Funded" and use `outstandingPrincipalMinor` / `currentValueMinor` for what remains.
   - `quotedAt` of every quote is now on its `valueDate`; request `createdAt` / `expiresAt` (+7 days) follow each request's own time; the withdrawal fixture has its own history.
   - The half-up and production-blocked redemption quotes now belong to their own investments / terms (SFV-…306 / SFV-…307), because one term version has one policy.
   - SFV-…301 fixtures in synthetic mode show the term's tax code `WHT_10PCT_V1` (`PENDING_CONFIRMATION`) — the runtime always shows the term's code; only the investment SFV-…303 has the synthetic code `SYNTHETIC_WHT_10PCT_GROSS`.
   - The custom partial rollover is applied to SFV-…301's own figures (roll 15,000,000 of 25,000,000; 11,402,398 credited to investor cash). The term lists the option `CUSTOM_PARTIAL_PRINCIPAL`.
2. **New fixture `getInvestment.200.rollover-funded`**: the investment a rollover creates. `funding: null` **and** `booking: null` (the money moved in the rollover journal), `rolledOverFromInvestmentId` set, `rollover.role: SUCCESSOR`, version 1, empty `history`. Render "Funded by rollover of …" instead of a funding card; keep both fields nullable.
3. **Server-side only:** the database now also refuses a booking or rollover whose maturity schedule (dates, policy, expected return) differs from the term (migration 28). The API already computes these figures, so you will not see a new error in normal use.

## 0.5. What changed in 0.5.0

All changes are additive: the 29 existing operations keep their paths, bodies, permissions and statuses. Details are in CC-37..CC-48.

1. **New screens and calls**
   - `GET /investments/{id}/interest-schedule`: a schedule tab with entries in states SCHEDULED, DUE, SETTLED or FINAL. Each entry has gross, tax, net, cumulative figures and `estimated`. AT_MATURITY terms return `entries: []`.
   - `POST /interest-periods/{periodId}/change-requests` `{action: 'INTEREST_PAYMENT_SETTLEMENT', reason}`: drive the button from `entries[].availableActions` and use `entries[].stepUp` (If-Match = the period version).
   - `GET` and `POST /money-flow-verifications`: the **Verify** step (below).
2. **Three people for money actions.** This applies to INVESTMENT_REDEMPTION, INVESTMENT_ROLLOVER, MATURITY_SETTLEMENT, INTEREST_PAYMENT_SETTLEMENT, TRANSACTION_REVERSE and LEDGER_ADJUSTMENT. The approval detail shows `requiresIndependentVerification: true`.
   - In the Approval Center, call `GET /money-flow-verifications/{approvalRequestId}`.
   - If `canVerify`, show **Verify**. Collect step-up with the returned `stepUp` binding (`finance.money-flow.verify` / `admin_approval_request` / id / request version) and the SHA-256 of the exact body bytes.
   - Then `POST /money-flow-verifications` `{approvalRequestId, requestPayloadHash, reason}`. Take `requestPayloadHash` and `requestVersion` from the GET response.
   - Approve stays disabled until `verification` is present: the server answers 403 `INDEPENDENT_ACTOR_REQUIRED` with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]` otherwise.
   - Show `VERIFIER_NOT_INDEPENDENT`, `VERIFICATION_ALREADY_RECORDED` and stale (409) using the fixtures.
3. **Calculation display**
   - Terms and quotes now show `dayCountConvention` (ACT_365, ACT_360, ACT_366_LEAP) and `roundingMode` (FLOOR for historical rows, HALF_UP for new policies).
   - New terms default to `SIMPLE_ACT365_HALFUP_V2`. `SIMPLE_ACT365_FLOOR_V1` is SUPERSEDED (it shows on old versions and cannot be selected for new ones).
   - Never compute figures client-side: rounding can differ from 0.4.0 by 1 kobo.
4. **WHT** is 10% of **gross** interest before the penalty, and is still blocked in production (`TAX_POLICY_NOT_CONFIRMED`).
5. **Custom rollover.** Option `CUSTOM_PARTIAL_PRINCIPAL` needs `rolloverPrincipalMinor` on both the quote (query) and the request (body).
   - The cash leg (remaining principal plus net interest) is credited to investor cash, never paid to a bank automatically.
   - Errors: `ROLLOVER_AMOUNT_INVALID`, `AMOUNT_OUT_OF_RANGE`, and `QUOTE_CHANGED` if the amount or quote moved.
6. **Redemption after paid periodic interest** is blocked: `PAID_INTEREST_PENALTY_POLICY_PENDING` (label provided).
7. **Policy status.** `pendingPolicies[].status` may be `PRINCIPLE_APPROVED`: show it as "approved in principle, not in force". Production gating does not change.
8. **New fixtures (16):**
   - `getInterestSchedule.200.quarterly` and `.at-maturity`;
   - `requestInterestPaymentSettlement.202` and `.422.not-due`;
   - `verifyMoneyFlow.201`, `.403.not-independent`, `.409.already`, `.409.stale` and `.422.not-applicable`;
   - `getMoneyFlowVerification.200.pending` and `.verified`;
   - `getRolloverQuote.200.custom-partial`;
   - `requestInvestmentChange.202.rollover-custom`, `.422.rollover-amount` and `.422.paid-interest`;
   - `getRedemptionQuote.200.half-up`.

## 0.4. What changed in 0.4.0

**Your four findings are fixed:**

| # | Finding | Now |
|---|---|---|
| E-1 | `updateProductDraft.200.json` did not show the new name | The fixture echoes every patched field (`name: "Synthetic 182-day Fixed Note (rev)"`) and appends `PRODUCT_DRAFT_UPDATED` to the history |
| E-2 | Step-up `targetVersion` 1 with ETag `"2"` | Every `stepUp.<ACTION>.targetVersion` equals `version` and the ETag of the same response. A unit test checks every fixture |
| E-3 | `Idempotency-Key` missing on the PATCH fixture | Every write fixture carries exactly the headers its operation declares (CSRF, Idempotency-Key, If-Match, X-SF-Step-Up). Test-enforced |
| E-4 | No collection-level authority on capabilities | `GET /governance/capabilities` now returns `viewer`, `features` and `directActions` (below). It is documented in this contract and tested against the real runtime response (e2e FL-20) |

**Capabilities (drive the "New product", "Prepare investment", "New transaction" and "Import statement" buttons from this):**

```jsonc
{
  "viewer": { "staffId": "…", "email": "…", "displayName": "…", "status": "ACTIVE", "roles": ["FINANCE"] },
  "features": {
    "PRODUCTS_INVESTMENTS": { "state": "ENABLED", "dependsOn": ["GOVERNANCE", "INVESTOR_ACCOUNTS"] },
    "FINANCIAL_LEDGER":     { "state": "UNAVAILABLE", "dependsOn": ["GOVERNANCE", "INVESTOR_ACCOUNTS"] },
    "INVESTMENT_LIFECYCLE": { "state": "UNAVAILABLE", "dependsOn": ["PRODUCTS_INVESTMENTS", "FINANCIAL_LEDGER"] }
    // + GOVERNANCE, INVESTOR_ACCOUNTS
  },
  "directActions": {
    "PRODUCT_DRAFT_CREATE": { "state": "AVAILABLE", "requiredPermission": "products.draft", "hasPermission": true, "blockers": [], "requiresIdempotencyKey": true, … },
    "INVESTMENT_PREPARE":   { "state": "AVAILABLE", "completionDependsOn": "INVESTMENT_LIFECYCLE", "completionAvailable": false, … },
    "TRANSACTION_PREPARE":  { "state": "UNAVAILABLE", "blockers": ["FEATURE_DEPENDENCY_UNAVAILABLE"], … },
    "STATEMENT_IMPORT":     { "state": "UNAVAILABLE", … }
  }
  // A2/A3 keys unchanged: governance, permissions, actions, …
}
```

`state` is `AVAILABLE` (show it), `DENIED` (show it disabled with `requiredPermission`) or `UNAVAILABLE` (feature off: show the "not available" state). `completionAvailable: false` means a draft can be prepared, but funding, booking and settlement cannot finish while the ledger is off. Fixtures: `getCapabilities.200`, `getCapabilities.200.ledger-off`, `getCapabilities.401`.

**Early redemption (full and partial) and rollover:** new actions on `POST /investments/{id}/change-requests`.

1. **Quote first** (read-only, `investments.read`):
   - `GET /investments/{id}/redemption-quote?principalMinor=10000000`
   - `GET /investments/{id}/rollover-quote?option=PRINCIPAL_PLUS_NET_INTEREST&targetTermVersionId=<uuid>`

   The response is `{quote, blockers, canRequest, requiredPermission, checkerPermission, policyMode, quotedAt}`, and for rollover also `consentRequired, consentMethods`. **Display the server figures only. Never compute interest, penalty or tax in the browser.**
2. **Request** with the `quoteHash` from the quote, through step-up as usual:
   - `{action: "INVESTMENT_REDEMPTION", reason, principalMinor, quoteHash}`
   - `{action: "INVESTMENT_ROLLOVER", reason, option, targetTermVersionId, quoteHash, consent: {method, reference, termsContentHash, consentedAt}}`

   `consent.termsContentHash` must be `quote.target.contentHash`. Unknown keys → 400.
3. If the figures change before the checker approves (for example the next day), the approval closes the request **STALE `QUOTE_CHANGED`**. Show "the quote changed; request again".

Quote figures (all minor-unit strings), shown as separate fields:
- `principalMinor`, `accruedInterestMinor` (interest on the redeemed principal only), `penaltyMinor` (30% of that interest; never on principal);
- `taxableInterestMinor`, `taxWithheldMinor` (WHT 10%), `netInterestMinor`, `netPayableMinor`;
- `outstandingBeforeMinor` / `outstandingAfterMinor`, `remainingExpectedReturnMinor` (the remaining principal keeps its terms).

| Situation | Response | Fixture |
|---|---|---|
| Partial / full / repeated partial quote | 200 | `getRedemptionQuote.200.partial` / `.full` / `.repeated-partial` |
| Production: WHT not confirmed (POL-16) | 200 with `blockers: [TAX_POLICY_NOT_CONFIRMED, …]`, `quoteHash: null`, `canRequest: false` | `getRedemptionQuote.200.production-blocked` |
| Amount above outstanding | 422 `ACTION_BLOCKED` `REDEMPTION_EXCEEDS_OUTSTANDING` | `requestInvestmentChange.422.over-redemption` |
| Figures changed | 422 `QUOTE_CHANGED` (at request) / STALE (at approval) | `requestInvestmentChange.422.quote-changed` |
| Another redemption / rollover / settlement pending | 422 `CONFLICTING_REQUEST_PENDING` (same action → 409 `APPROVAL_ALREADY_PENDING`) | `.422.conflict`, `.409.pending` |
| Stale If-Match | 409 `RESOURCE_VERSION_STALE` | `.409.stale` |
| Partial approved | Investment stays **BOOKED** (version +1), `outstandingPrincipalMinor` drops, history `INVESTMENT_PARTIALLY_REDEEMED` | `getInvestment.200.partially-redeemed`, `requestInvestmentChange.202.redemption-partial` |
| Full approved / rolled over | `REDEEMED` / `ROLLED_OVER` (terminal). Rollover creates a new BOOKED investment with `rolledOverFromInvestmentId`; detail `rollover.role` = `SOURCE` / `SUCCESSOR` | `requestInvestmentChange.202.rollover`, `getRolloverQuote.200` |
| Maturity settled with WHT | `taxableReturnMinor`, `taxWithheldMinor`, `netReturnMinor` on the maturity | `getMaturity.200.settled-with-wht` |

**New term fields** (product forms): `interestPaymentFrequency` (only `AT_MATURITY` is usable), `earlyRedemptionAllowed`, `earlyRedemptionPenaltyBps` (3000), `partialRedemptionAllowed`, `minRedemptionMinor`, `minRemainingPrincipalMinor`, `rolloverOptions[]`, `withholdingTaxPolicyCode` (`WHT_10PCT_V1`), and the read-only `withholdingTaxPolicyStatus`. **New blockers:** 18 (labels in `x-starfetch-blocker-labels`). `pendingPolicies[]` items gain `source`.

**Production reality:** WHT, accounts 2310/4010, the consent standard and the calc basis are PENDING. On a real deployment, redemption, rollover and taxed settlement show as BLOCKED with those codes until Finance/Compliance decide. Build the blocked states as first-class screens.

## 0. What changed since the Stage 0 handoff (0.2.0 → 0.3.0)

The diff below is computed from the two OpenAPI files. Everything else (routes, schemas, headers) is unchanged. No schema or route was removed.

| Change | CC | What you do |
|---|---|---|
| New action `INVESTMENT_FUNDING_RELEASE` (body `{action, reason, reasonCode}`); new investment status `FUNDING_RELEASED` (terminal); added to `ApprovalRequest.action` | CC-13 | New button on FUNDED investments, new status badge, new Approval Center label. `reasonCode` ∈ `PRODUCT_DEACTIVATED, ACCOUNT_NOT_TRANSACTABLE, INSTRUCTION_WITHDRAWN, BOOKING_BLOCKED, OTHER` |
| `InvestmentChangeBody.oneOf` grows from 5 to 6 variants (order: …FUNDING_VERIFY, **FUNDING_RELEASE**, BOOK, REDEMPTION, ROLLOVER) | CC-13 | Discriminate on `action`, never on index |
| `PATCH /products/{productId}/draft` now **requires `Idempotency-Key`** | CC-16 | Send it, the same key on retries of the same bytes |
| `investmentId` removed from `TransactionListItem` / `TransactionDetail` | CC-19 | Drop it from the adapter (it was always null) |
| Settlement `failureCode` in responses may be `ACCOUNT_NOT_TRANSACTABLE` (server-only; not accepted in requests) | CC-15 | Label it "Account not transactable — funds must be returned" |
| Reconciliation `mismatchReasonCode` + `SETTLEMENT_NOT_POSTED`; `resolutionCode` + `FUNDS_RETURNED_TO_SOURCE` | CC-15 | New labels; RESOLVE is offered on such EXCEPTION items |
| `settlementMethod` enum in approval details (`MANUAL_BANK_STATEMENT`, `MANUAL_BANK_CONFIRMATION`, `MANUAL_TRANSFER_RECEIPT`) | CC-18 | Display only |
| `A4A5ApprovalDetails` adds `productTermVersionId, terms, settlementMethod, bankRecordId, bankRecordVersion, statementLineId, lineNo, matchTransactionReference, dueDate, calculationPolicyCode, lines, reservationId` | CC-18 | Optional display fields on the Approval Center item |
| 7 new blockers: `LEDGER_ENTRIES_MISMATCH, REFERENCE_KEY_ROTATED, RESERVATION_NOT_ACTIVE, STATEMENT_CONTENT_MISMATCH, STATEMENT_INCOMPLETE, STATEMENT_NOT_COVERED, THIRD_PARTY_FUNDING_NOT_SUPPORTED` | CC-17, CC-22 | Use `x-starfetch-blocker-labels`; unknown code → `x-starfetch-blocker-fallback-label` |
| Non-applicable actions are `UNAVAILABLE` with `blockers: []` and no `checkerPermission` (feature off: `['FEATURE_DEPENDENCY_UNAVAILABLE']`) | CC-20 | Disable or hide; do not show a blocker list |

Relative to the shared contract v0.1 (before Stage 0), CC-01 … CC-08 still apply. In short:
- the workflow state lives on the A2 request, not on the resource;
- transactions are DEPOSIT / WITHDRAWAL only and use `POSTED` instead of `SETTLED`;
- maturity links to a journal;
- there are new error codes `ACTION_BLOCKED`, `STATEMENT_ALREADY_IMPORTED` and `INDEPENDENT_ACTOR_REQUIRED`;
- statement import is limited to 300 lines.

## 1. Transport (unchanged from A1–A3)

The call path is browser → admin BFF (`/api/admin-gateway`) → backend, with an HMAC-signed request.
- Responses are `{ data }` or `{ error: { code, message, context?, requestId } }`, with `Cache-Control: no-store`.
- Mutations carry `X-CSRF-Token`.
- **Every write** also carries `Idempotency-Key` (`^[A-Za-z0-9_-]{16,64}$`, fresh per user intent and reused on retry).
- Change requests additionally carry `If-Match: "<etag>"` and `X-SF-Step-Up: <token>`.
- **Money** is integer minor units as **decimal strings** (`"25000000"`). Use `money()` and never `Number()`. `null` means "Not available".
- Dates are `YYYY-MM-DD`; timestamps are ISO-8601 UTC.
- Bank references are never returned raw, only `referenceMasked` (≤ 4 trailing characters).

## 2. Feature availability

| Section | Backend flag (both stay unset in production) | When off |
|---|---|---|
| Products, Investments, Maturities | `ADMIN_PRODUCTS_INVESTMENTS_ENABLED=approved-v1` | 503 `FEATURE_UNAVAILABLE`, `context.feature = "PRODUCTS_INVESTMENTS"` |
| Transactions, Finance (summary, ledger, statements, reconciliation, adjustments) | `ADMIN_FINANCIAL_LEDGER_ENABLED=approved-v1` | 503 `FEATURE_UNAVAILABLE`, `context.feature = "FINANCIAL_LEDGER"` |

With products on and the ledger off:
- Investment pages load.
- Money actions (FUNDING_VERIFY, FUNDING_RELEASE, BOOK, MATURITY_SETTLEMENT) are `UNAVAILABLE` with `FEATURE_DEPENDENCY_UNAVAILABLE`.
- Requesting one, or its step-up, returns 503 `FINANCIAL_LEDGER`.

Show a per-section "not available" state. Do not hide the navigation. Fixtures: `listProducts.503.json`, `listTransactions.503.json`, `requestInvestmentChange.503.dependency.json`.

## 3. Operations (prefix `/api/v1/admin`)

| Method + path | operationId | Permission | Headers (besides auth) | Success | Fixture |
|---|---|---|---|---|---|
| GET `/products` (`page, pageSize, q, status, solutionCode`) | listProducts | products.read | — | 200 page | listProducts.200(.empty) |
| POST `/products` `{name, solutionCode, terms}` | createProduct | products.draft | CSRF, Idempotency-Key | 201 | createProduct.201 |
| GET `/products/{productId}` | getProduct | products.read | — | 200 | getProduct.200 |
| PATCH `/products/{productId}/draft` | updateProductDraft | products.draft | CSRF, Idempotency-Key, If-Match | 200 | updateProductDraft.200 |
| POST `/products/{productId}/change-requests` | requestProductChange | maker permission of the action | CSRF, Idempotency-Key, If-Match, X-SF-Step-Up | 202 | requestProductChange.202 |
| GET `/investments` (`accountId, productId, status, currency, q`) | listInvestments | investments.read | — | 200 | listInvestments.200 |
| POST `/investments` `{accountId, productId, productTermVersionId, requestedAmountMinor, currency}` | createInvestment | investments.prepare | CSRF, Idempotency-Key | 201 (DRAFT) | createInvestment.201 |
| GET `/investments/{investmentId}` | getInvestment | investments.read | — | 200 | getInvestment.200(.draft-blocked) |
| POST `/investments/{investmentId}/change-requests` | requestInvestmentChange | per action | CSRF, Idempotency-Key, If-Match, X-SF-Step-Up | 202 | requestInvestmentChange.* |
| GET `/maturities` (`dueFrom, dueTo, accountId, status`) | listMaturities | maturities.read | — | 200 | listMaturities.200 |
| GET `/maturities/{maturityId}` | getMaturity | maturities.read | — | 200 | getMaturity.200 |
| POST `/maturities/{maturityId}/change-requests` | requestMaturitySettlement | maturities.settlement.request | CSRF, Idempotency-Key, If-Match, X-SF-Step-Up | 202 | requestMaturitySettlement.202 |
| GET `/transactions` (`accountId, type, status, currency, dateFrom, dateTo, q`) | listTransactions | transactions.read | — | 200 | listTransactions.200 |
| POST `/transactions` `{accountId, type, amountMinor, currency, note}` | createTransaction | transactions.prepare | CSRF, Idempotency-Key | 201 (DRAFT) | createTransaction.201 / .400 |
| GET `/transactions/{transactionId}` | getTransaction | transactions.read | — | 200 | getTransaction.200(.withdrawal-pending-settlement) / .404 |
| POST `/transactions/{transactionId}/change-requests` | requestTransactionChange | per action | CSRF, Idempotency-Key, If-Match, X-SF-Step-Up | 202 | requestTransactionChange.* |
| GET `/finance/summary` | getFinanceSummary | finance.read | — | 200 | getFinanceSummary.200(.empty) |
| GET `/finance/ledger` (`accountId, currency, dateFrom, dateTo, journalReference, sourceType`) | listJournals | finance.read | — | 200 | listJournals.200 |
| GET `/finance/ledger/{journalId}` | getJournal | finance.read | — | 200 | getJournal.200 |
| GET `/finance/statements` (`status, currency, dateFrom, dateTo`) | listStatements | finance.read | — | 200 | listStatements.200 |
| POST `/finance/statements` `{sourceLabel, currency, periodFrom, periodTo, lines[≤300]}` | importStatement | finance.statement-import | CSRF, Idempotency-Key | 201 | importStatement.201 / .409.duplicate |
| GET `/finance/statements/{statementId}` (`page, pageSize` for lines) | getStatement | finance.read | — | 200 | getStatement.200 |
| GET `/finance/reconciliation` (`status, currency, statementId, dateFrom, dateTo`) | listReconciliationItems | finance.read | — | 200 | listReconciliationItems.200 |
| GET `/finance/reconciliation/{itemId}` | getReconciliationItem | finance.read | — | 200 | getReconciliationItem.200 |
| POST `/finance/reconciliation/{itemId}/change-requests` | requestReconciliationChange | finance.reconcile | CSRF, Idempotency-Key, If-Match, X-SF-Step-Up | 202 | requestReconciliationChange.202 |
| POST `/finance/adjustment-requests` `{currency, reason, reasonCode, evidenceReference, lines[2–10]}` | requestLedgerAdjustment | finance.adjustment.request | CSRF, Idempotency-Key, If-Match (`adjustments[].etag` of the currency), X-SF-Step-Up | 202 | requestLedgerAdjustment.202 |

All lists use the A3 `PageMeta`. Status codes, as in A3:
- 400: validation;
- 401;
- 403: permission, step-up, independence;
- 404: unknown id, checked before the feature-dependency check of an action;
- 409: stale version, pending duplicate, already imported;
- 422: `ACTION_BLOCKED`, idempotency key reused with a different body;
- 428: If-Match missing;
- 503.

## 4. Drive every button from `availableActions` (never from role names)

Each detail response has `availableActions[ACTION] = { state, requiredPermission, checkerPermission?, approvalRequestId?, blockers[] }` (`AvailableAction`) and `stepUp[ACTION]` (`StepUpBinding`: operation, targetType, targetId, targetVersion).

- **Precedence:** `UNAVAILABLE > PENDING_APPROVAL > DENIED > BLOCKED > AVAILABLE`.
- **States:**
  - UNAVAILABLE: hide or disable. `blockers` is `[]` when the step does not apply, or `['FEATURE_DEPENDENCY_UNAVAILABLE']`.
  - PENDING_APPROVAL: link to the Approval Center item.
  - DENIED: "You do not have permission" and show `requiredPermission`.
  - BLOCKED: list the blocker labels.
  - AVAILABLE: enable.
- `EDIT_DRAFT` (product) is a direct action (PATCH), without step-up.
- REDEMPTION and ROLLOVER are always BLOCKED (`POLICY_NOT_CONFIGURED`, POL-04/05 unsupported).
- With production policy mode, every action that depends on a PENDING policy is BLOCKED (`POLICY_NOT_CONFIGURED` / `PERMISSION_NOT_APPROVED`). Expect this until the business approves the policies. `GET /finance/summary` returns `policyMode` and `pendingPolicies[]`, so show a banner from them.

## 5. Maker requests (202) and step-up (A2 flow, unchanged)

1. Build and **freeze the exact JSON body bytes**.
2. `POST governance/step-up { operation: "governance.request.<ACTION>", targetType, targetId, targetVersion, payloadHash: sha256(body bytes) }`. Take the values from `stepUp.<ACTION>`. For `LEDGER_ADJUSTMENT`, `targetId` is the currency code (e.g. `NGN`) and `targetVersion` is that currency's `version` from `GET /finance/summary` → `adjustments[]` (send its `etag` as If-Match; `adjustments[].availableActions.LEDGER_ADJUSTMENT` drives the button).
3. `POST auth/step-up/verify { challengeId, code }` → token.
4. Send the request with `X-SF-Step-Up`, `If-Match: "<etag>"`, `Idempotency-Key` and `X-CSRF-Token`, using exactly the hashed bytes.
5. You get **202** with the A2 approval request (`status: PENDING`). Show "Submitted for approval", **never "done"**. Refetch the detail.

Bodies (every body has `action` and `reason`, 8–2000 characters):

| Action | Extra body fields |
|---|---|
| PRODUCT_APPROVE, PRODUCT_PUBLISH, PRODUCT_DEACTIVATE | — (PUBLISH: the APPROVED term version is chosen by the server) |
| PRODUCT_TERMS_CHANGE | `terms` (the full proposed term object) |
| INVESTMENT_APPROVE, INVESTMENT_FUNDING_VERIFY, INVESTMENT_BOOK | — |
| INVESTMENT_FUNDING_RELEASE | `reasonCode` (see §0) |
| MATURITY_SETTLEMENT | as in the contract (`MaturityChangeBody`) |
| TRANSACTION_APPROVE | — |
| TRANSACTION_SETTLE, SETTLED | `outcome: "SETTLED", evidence: { method, settlementReference, valueDate, amountMinor, currency, evidenceReference, counterpartyMatchesVerifiedBankRecord: true, statementLineId? }` (fixture `requestTransactionChange.202.settle.json`). The amount must equal the stored transaction amount; the server never posts the request amount |
| TRANSACTION_SETTLE, FAILED | `outcome: "FAILED", failureCode ∈ NOT_RECEIVED, PARTIAL_PAYMENT, EXCESS_PAYMENT, PAYMENT_RETURNED, PAYER_NOT_VERIFIED, OTHER; evidenceReference` |
| TRANSACTION_REVERSE | `reasonCode ∈ SETTLEMENT_ERROR, PAYMENT_RETURNED, DUPLICATE_POSTING, OTHER` |
| RECONCILIATION_MATCH / RESOLVE | see `ReconciliationChangeBody` (MATCH: the transaction to match; RESOLVE: `resolutionCode`) |
| LEDGER_ADJUSTMENT | `currency, reasonCode ∈ BANK_CHARGE, BANK_ERROR, SUSPENSE_CLEARING, OTHER; evidenceReference; lines[2–10]` (accounts 1010 / 2990 only, balanced) |

The contract (`*ChangeBody`, `AdjustmentBody`) is authoritative for exact field formats.

**Approval Center.** Decisions use only the existing A2 screen. Show the A4/A5 actions with their labels and the safe `details` summary (CC-18).
- If the viewer did an earlier step, `viewer.blockedReason = INDEPENDENT_ACTOR_REQUIRED`. Label: "A different person must perform this step." The viewer may still reject.
- A request can close as **STALE** with `staleReason` (e.g. `INSUFFICIENT_AVAILABLE_BALANCE`) when the situation changed before approval. Show "The situation changed; review again."

## 6. Errors

| HTTP / code | Meaning | UI |
|---|---|---|
| 422 `ACTION_BLOCKED` `context.blockers[]` | Action not allowed now | Show the blocker labels (`requestInvestmentChange.422.blocked.json`) |
| 409 `RESOURCE_VERSION_STALE` | If-Match outdated | Refetch, then let the user retry (`…409.stale.json`) |
| 409 `APPROVAL_ALREADY_PENDING` | Same action already pending | Link to the pending item (`…409.pending.json`) |
| 409 `STATEMENT_ALREADY_IMPORTED` `context.statementId` | Duplicate statement | Link to the statement |
| 403 `STEP_UP_REQUIRED` / `STEP_UP_INVALID` | Missing, expired or mismatched step-up | Restart step-up with the exact body |
| 403 permission | `requiredPermission` | "You do not have permission" |
| 403 `INDEPENDENT_ACTOR_REQUIRED` | Checker did an earlier step | Label above |
| 428 `PRECONDITION_REQUIRED` | If-Match missing | Frontend bug: always send it |
| 422 `IDEMPOTENCY_KEY_REUSED` | Same key, different body | Frontend bug: new key per intent |
| 503 `FEATURE_UNAVAILABLE` | Feature off | Section "not available" |

## 7. Test checklist for the UI

- 0.4.0: the four capability buttons follow `directActions` (AVAILABLE / DENIED / UNAVAILABLE). Redemption and rollover screens show only server quote figures and send `quoteHash`. A partial redemption keeps the investment BOOKED. QUOTE_CHANGED and CONFLICTING_REQUEST_PENDING are handled. Rollover consent captures method, reference and time, with `termsContentHash` taken from the quote.

- Every fixture renders, including the `.empty`, `.503`, `.401` and `.404` fixtures.
- 0.5.1: `getInvestment.200.rollover-funded` renders with no funding and no booking card; `getInvestment.200.partially-redeemed` shows Funded 40,000,000 / Redeemed 10,000,000 / Outstanding 30,000,000.
- No `Number()` on money anywhere. Large values (e.g. `"5000000000"`) render exactly.
- Buttons follow `availableActions` for all 5 states. Unknown blocker codes fall back to the generic label.
- Step-up hash = SHA-256 of the exact bytes sent. A retry reuses the same key and the same bytes.
- 202 shows "Submitted for approval". The Approval Center shows the new actions, independence blocking and STALE.
- Investor money and bank references are only ever shown masked or as minor-unit strings. Investor cash (account 2010) has no field in the investor app (D-15).
