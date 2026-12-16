# Admin A4 + A5 — contract decisions (backend, David)

Status: **IMPLEMENTED IN THE SANDBOX — SYNTHETIC ACCEPTANCE ONLY. NOT RELEASED, NOT DEPLOYED, NOT ENABLED.** Both feature flags stay
unset in production (see the no-go list in `ADMIN_A4_A5_RUNBOOKS.md`). The Stage 0 contract (`0.2.0-a4a5-stage0`) is
superseded by `0.3.0-a4a5`, which is superseded by the **policy-implementation correction `0.4.0-a4a5`** (management decisions of 2026-12-15, `ADMIN_A4_A5_POLICY_REGISTER.md`). Every difference is a numbered entry in §3 (CC-01…CC-23 up to 0.3.0, CC-24…CC-36 and E-1…E-4 for 0.4.0).

| | |
|---|---|
| Shared contract | `STARFETCH_A4_A5_SHARED_CONTRACT.md` v0.1 |
| Baseline | `d27d609c09ce3943dabe4a7fddb1b10d90228422`; backend tree `4b4cb6f84c1f34069379e3e3af05b343719f2df7` |
| origin/main at handoff | `ee8095d2055329329f0e7d5bf516285b145f180c`. The delta is frontend-only (7 files, 0 in `starfetch-investment-backend`); the backend tree is identical, so the backend stays pinned to `d27d609` (no rebase). |
| OpenAPI | `docs/admin/ADMIN_A4_A5_OPENAPI.yaml` + identical `.json`, current version `0.4.0-a4a5` (previous: `0.3.0-a4a5`; initial: `0.2.0-a4a5-stage0`, kept in the package under `contract/initial/`) |
| Fixtures | `docs/admin/fixtures/a4a5/*.json`: 62 synthetic fixtures (41 success, 21 error/blocked/conflict/stale), all validated against the contract; `index.json` lists them |
| Action matrix | `docs/admin/ADMIN_A4_A5_ACTION_MATRIX.md`, generated from the JSON |
| Single source of truth | `src/modules/admin/a4a5/a4a5.constants.ts`: actions, statuses, transitions, blockers + labels, policy register, chart of accounts, posting templates, limits |
| Generators | `docs/admin/tools/gen-a4a5-openapi.py` → `gen-a4a5-fixtures.py` → `gen-a4a5-matrix.py` |

Later corrections are made ONLY through a numbered entry in §3 (contract-change log), with a version bump of the OpenAPI.

---

## 1. Decisions

### D-01 Route surface
Exactly the 26 operations of shared contract §4 (22 paths), with no collapsed families and no extra routes:
- one `change-requests` endpoint per resource, with a discriminated `action` and a typed payload;
- `POST /finance/adjustment-requests`;
- direct writes only for non-financial staging: create/patch a DRAFT product, prepare a DRAFT investment or transaction, and import a statement.

There is no generic patch and no generic approve endpoint.

### D-02 One approval system
Every action is a row in the A2 `admin_approval_requests` table.
- The A2 Approval Center (`POST /approvals/{id}/approve|reject`, If-Match = request etag, step-up `governance.approve|reject`) is the only decision surface.
- Maker requests answer **202** with the unchanged A2 `ApprovalRequest` view (`details` = the safe A4/A5 summary).
- The A2 engine supplies, unchanged: maker ≠ checker (also DB-enforced), idempotency, If-Match, step-up binding, re-check under lock at approval, STALE/EXPIRED closure, audit and verifier evidence.

### D-03 Independence beyond maker ≠ checker
The `independentOf` column of the matrix lists earlier steps whose actors the checker must also differ from:

| Action | The checker must also differ from |
|---|---|
| `INVESTMENT_BOOK` | maker and checker of the approved `INVESTMENT_FUNDING_VERIFY` |
| `TRANSACTION_SETTLE` | maker and checker of the approved `TRANSACTION_APPROVE` |
| `RECONCILIATION_MATCH` / `RECONCILIATION_RESOLVE` | the staff member who imported the statement |

How it is enforced:
- A new optional handler hook in the A2 engine is called on APPROVE after the checker-permission check. It answers **403 `INDEPENDENT_ACTOR_REQUIRED`**, is audited as a denial, and the request **stays PENDING**: a wrong person trying does not close it.
- The Approval Center view reports `canApprove=false`, `blockedReason=INDEPENDENT_ACTOR_REQUIRED` for that viewer.
- Reject stays possible for any eligible checker, because a rejection changes nothing.

Minimum distinct people:
- 3 per investment: preparer/maker, funding verifier, booker;
- 3 per transaction: preparer/maker, approver, settlement verifier.

POL-15 records the staffing need. There is no bypass for missing personnel.

### D-04 Statuses: the request carries the workflow state
Subjects never take PENDING_APPROVAL / APPROVED / REJECTED / CANCELLED statuses; those live on the approval request (the shared contract allows this: "A workflow may use separate request status").
- Rejection, cancellation, expiry and STALE closure change **nothing** on the subject.
- `availableActions[X].state = PENDING_APPROVAL` + `approvalRequestId` show an open request.
- Status sets and the transition table are in `x-starfetch-state-machine` and in matrix §4. See CC-01..CC-02.

### D-05 Settlement and posting are one event
`TRANSACTION_SETTLE` with `outcome: SETTLED`, when approved by a `transactions.settle.verify` checker:
1. verifies the bound evidence;
2. writes the settlement record;
3. posts ONE balanced journal;
4. consumes/releases the reservation;
5. moves the transaction to **POSTED**.

All five happen in one database transaction. There is no SETTLED-but-unposted state. `outcome: FAILED` posts nothing and moves to FAILED.

Approving a transaction (`TRANSACTION_APPROVE`) never credits or pays money: DRAFT → AWAITING_SETTLEMENT.
- A WITHDRAWAL reserves posted available cash at that moment.
- It binds the account's current VERIFIED A3 bank record (id + version).

### D-06 Funding comes only from posted cash
`INVESTMENT_FUNDING_VERIFY`:
- checks the account's **posted** investor cash (ledger account 2010) minus ACTIVE reservations against the requested amount;
- creates one ACTIVE reservation (DB-unique per investment).

`INVESTMENT_BOOK`:
- consumes that reservation;
- posts `INVESTMENT_BOOKED` (DR 2010 / CR 2020, principal);
- schedules the maturity;
- all atomically.

One unit of funding cannot book twice: unique reservation per investment, reservation status forward-only, and a DB-maintained position row with `CHECK (reserved ≤ cash)`, see D-13. Unbooked instructions are never shown as holdings.

### D-07 Investments are bound to an exact term version
An instruction references the A3 investment account (`accountId`, never an investor user id), the product and `productTermVersionId`.
- At preparation the term version must equal the product's `publishedTermVersionId`.
- At every approval (approve, funding, booking) the product must still be PUBLISHED with the same published version; otherwise `PRODUCT_TERMS_CHANGED` / `PRODUCT_NOT_PUBLISHED` / `PRODUCT_DEACTIVATED` apply, and the request closes STALE if it was pending.
- A booked investment keeps its version forever. Term versions are immutable once APPROVED (DB trigger), and a new version never reprices existing investments.

### D-08 Products and term versions
- `POST /products` creates product v1 (DRAFT) with term version 1 (DRAFT). `PATCH /products/{id}/draft` edits only while the product is DRAFT.
- `PRODUCT_APPROVE` freezes the draft term version (APPROVED, `contentHash`) and moves the product to APPROVED.
- `PRODUCT_PUBLISH` sets `publishedTermVersionId` to an APPROVED version. It can be repeated to publish a newer approved version.
- `PRODUCT_TERMS_CHANGE`: the full new terms travel in the request payload. On approval they are inserted as APPROVED version n+1, NOT published. Publishing it is a separate `PRODUCT_PUBLISH`, decided by a distinct approver.
- `PRODUCT_DEACTIVATE` is terminal: no new instructions, and pending instructions go STALE at approval. Its maker key is proposed (D-18).

### D-09 Commercial terms are never invented
- Rates are integer basis points; amounts are integer minor units; tenor is in days.
- The only calculation policy is `SYNTHETIC_SIMPLE_ACT365_FLOOR`: floor(principal × bps × days / 3,650,000), BigInt only. It is **SYNTHETIC_TEST_ONLY** (POL-03 PENDING).
- In production policy mode, approving FIXED_NOTE terms that need it, and any maturity settlement, are BLOCKED (`POLICY_NOT_CONFIGURED`).
- There are no fees, taxes, penalties, FX or NAV.
- `expectedReturnMinor` is `null` when no supported policy applies (never 0). Valuation is `UNAVAILABLE` (null) until booked, then `BOOK_VALUE_PRINCIPAL`. `totalReturnMinor` is posted return only.

### D-10 Redemption and rollover (0.4.0: implemented; production-blocked on PENDING tax / accounting policies)
*Superseded text (0.3.0):* POL-04 and POL-05 were UNSUPPORTED, and both actions always returned 422 `ACTION_BLOCKED [POLICY_NOT_CONFIGURED]`.

*0.4.0:* POL-04 (early / partial redemption, 30 % penalty on the accrued interest attributable to the redeemed principal only) and POL-05 (rollover per approved terms plus recorded consent) are **APPROVED** by management (register). Both actions are implemented as maker-checker requests, with a server quote bound into the request (`quoteHash`, investment version, step-up payload). The arithmetic is in `ADMIN_A4_A5_DATA_MODEL.md` §6. Production remains BLOCKED for now, by `TAX_POLICY_NOT_CONFIRMED` (POL-16), `POLICY_NOT_CONFIGURED` (POL-03 calc basis, POL-17 accounts) and `PERMISSION_NOT_APPROVED` (POL-09). Under `synthetic-test-only` they run end to end (FL-16…FL-20). There is no auto-rollover. Partial redemption keeps the investment BOOKED.

Maturity settlement credits principal + computed return to investor cash (2010). Paying it out is a separate WITHDRAWAL with its own approval and evidence. There are no automatic transfers or payouts anywhere.

### D-11 Real-world evidence
`TRANSACTION_SETTLE (SETTLED)` carries:
- method, bank `settlementReference`, `valueDate`, `amountMinor`, `currency`;
- `evidenceReference` (case/document id, no personal data);
- `counterpartyMatchesVerifiedBankRecord: true` (an attestation that payer/payee = the account's VERIFIED A3 bank record);
- optionally an imported `statementLineId`.

At approval, each check below must pass, or the listed blocker applies:

| Check | Blocker |
|---|---|
| Amount equals the transaction amount exactly | `SETTLEMENT_AMOUNT_MISMATCH` |
| Currency equals the transaction currency | `SETTLEMENT_CURRENCY_MISMATCH` |
| The bank record is unchanged since approval (withdrawals) | `PAYOUT_BANK_RECORD_CHANGED` |
| The A3 bank record is still VERIFIED | `BANK_DETAILS_NOT_VERIFIED` |
| A given statement line matches exactly | `RECONCILIATION_MISMATCH` |
| The reference digest is unused (DB-unique) | `DUPLICATE_SETTLEMENT_REFERENCE` |

Staff never type payout details: the destination is the bound verified A3 record, shown masked. Approval or reference text alone never claims money moved.

### D-12 Partial, excess and duplicate payments
- **Exact amounts only (POL-07).** A partial or excess receipt cannot be settled as SETTLED. The verifier records `FAILED` with `PARTIAL_PAYMENT` / `EXCESS_PAYMENT`, and operations prepare a new exact draft.
- **The statement line** of the actual receipt stays UNMATCHED until it is resolved: either matched to the new exact transaction, or `RESOLVED` with `HANDLED_BY_NEW_TRANSACTION`.
- **Duplicate payments:**
  - a second settlement with the same bank reference is blocked (DB unique digest);
  - a second identical statement file → 409 `STATEMENT_ALREADY_IMPORTED`;
  - a line seen before → DUPLICATE + EXCEPTION `DUPLICATE_STATEMENT_LINE`.

### D-13 Ledger invariants (database-enforced)
- **Schema:**
  - one currency per journal; entries inherit it;
  - `currency` is a foreign key to `ledger_currencies` (seeded: NGN);
  - every amount is a BIGINT with `CHECK (> 0 AND < 10^15)`;
  - ledger account codes are a foreign key to the chart of accounts;
  - investor accounts (2010/2020) require an investment-account id, and others forbid one.
- **Integrity triggers:**
  - a DEFERRED constraint trigger checks at commit that every journal has ≥ 2 entries and debits = credits;
  - journals and entries are append-only (UPDATE/DELETE/TRUNCATE refused for every role, including the owner path through triggers);
  - one source event → at most one journal (`UNIQUE(sourceType, sourceId)`);
  - a reversal references its original (`UNIQUE(reversalOfJournalId)` = one reversal, never a reversal of a reversal);
  - "reversedBy" is derived from that link, so the original row is never updated.
- **Positions:**
  - a position row per (investment account, currency) holds cash, principal and reserved;
  - it is maintained only by SECURITY DEFINER triggers on entry/reservation insert and status change, with `CHECK (cash ≥ 0, principal ≥ 0, 0 ≤ reserved ≤ cash)`;
  - concurrent postings for the same account serialize on that row, so insufficient balance and parallel double-spend fail in the database even if the service check were bypassed;
  - the runtime has no write grant on positions.
- **Reversals:**
  - `TRANSACTION_REVERSE` (maker `transactions.reverse.request`, checker `transactions.reverse.approve`) posts one mirror journal;
  - reversing a DEPOSIT whose cash is already reserved, booked or withdrawn is blocked (`INSUFFICIENT_AVAILABLE_BALANCE`), which protects downstream dependencies;
  - the original journal stays immutable.

### D-14 Chart of accounts and posting templates (POL-01/02 PENDING)

| Code | Account | Class / normal side | Scope |
|---|---|---|---|
| 1010 | Client money bank clearing | ASSET / DEBIT | — |
| 2010 | Investor cash held | LIABILITY / CREDIT | per account |
| 2020 | Investor investment principal | LIABILITY / CREDIT | per account |
| 2990 | Adjustment suspense | LIABILITY / CREDIT | — |
| 5010 | Investment return expense | EXPENSE / DEBIT | — |

| Template | Debit | Credit |
|---|---|---|
| `DEPOSIT_SETTLED` | 1010 | 2010 |
| `WITHDRAWAL_SETTLED` | 2010 | 1010 |
| `INVESTMENT_BOOKED` | 2010 | 2020 |
| `MATURITY_SETTLED` | 2020 principal + 5010 return (omitted when 0) | 2010 principal + return |
| `REVERSAL` | mirror of the original | mirror of the original |
| `ADJUSTMENT` | 1010 / 2990 only | 1010 / 2990 only |

Any other mapping fails closed (`LEDGER_ACCOUNT_NOT_ALLOWED`). These are proposals for Finance to approve, not an approved accounting policy.

### D-15 Investor projection and source-of-truth boundary
- **Ledger tables** (`ledger_journals`, `ledger_entries`, positions) are the authoritative A4/A5 money records.
- **Legacy `portfolios`, `holdings`, `transactions`** rows are preserved untouched and stay read-only. There is no backfill, no opening balance and no write into them.
- **The investor reads** `/me/portfolio` and `/me/transactions` keep their exact response contracts and add, at read time, from the A3 account linked to the investor's portfolio (`portfolios.investmentAccountId`):
  - BOOKED investments as holdings: `id` = investment id, `valueMinor` = booked principal at book value, `quantity` null, `asOf` = booking time, `isDemo` false;
  - POSTED / REVERSED deposits and withdrawals as transactions: `id` = transaction id, `occurredAt` = settlement time, merged into the same `occurredAt desc, id desc` order and total.
- **Why read time:** reads see only committed ledger state, so propagation is atomic by construction, and there is no second copy that could diverge.
- **Not shown:** instructions, reservations, drafts and failed transactions are never shown. Investor cash (2010) has no field in the existing contract and is not added to it.
- **Not affected:** JOINT reads are unaffected (JOINT accounts cannot transact).

### D-16 Feature gates and order
- **Flags:** `ADMIN_PRODUCTS_INVESTMENTS_ENABLED=approved-v1` gates products, investments and maturities. `ADMIN_FINANCIAL_LEDGER_ENABLED=approved-v1` gates transactions and finance.
- **Prerequisites:** both also require `ADMIN_STAFF_GOVERNANCE_ENABLED` and `ADMIN_INVESTOR_ACCOUNTS_ENABLED` = `approved-v1`. Both default OFF. Enabling one never enables the other.
- **Order:** service auth → session → CSRF → flag (503 `FEATURE_UNAVAILABLE {feature}`) → permission (403).
- **Cross-feature actions:** A4 actions that reserve or post money (`FUNDING_VERIFY`, `BOOK`, `REDEMPTION`, `ROLLOVER`, `MATURITY_SETTLEMENT`) answer 503 `{feature: FINANCIAL_LEDGER}` when only A5 is off. Their `availableActions` state is `UNAVAILABLE` + `FEATURE_DEPENDENCY_UNAVAILABLE`.
- **Capabilities:** `GET /governance/capabilities` reports every A4/A5 action with `feature: ENABLED|UNAVAILABLE`.
- **A3 gate:** `ADMIN_INVESTOR_ACCOUNTS_ENABLED` stays unset in production. This handoff does not release A3.

### D-17 Policy mode
- **Unset (production default):** an action whose `policies` include a PENDING register entry is BLOCKED (`POLICY_NOT_CONFIGURED`, or `PERMISSION_NOT_APPROVED` for POL-09 keys).
- **`ADMIN_A4A5_POLICY_MODE=synthetic-test-only`** lets PENDING entries through for isolated synthetic environments. It is ignored (and logged) when `NODE_ENV=production`.
- **UNSUPPORTED** entries are blocked in every mode.
- `GET /finance/summary` shows `policyMode` and the register.

### D-18 Permissions
- **Existing catalogue keys are reused** as mapped in the matrix.
- **Three narrow keys are proposed** (POL-09): `products.deactivate.request`, `transactions.settle.request`, `maturities.settlement.request`. They are added to the catalogue but to no role baseline, and they block production use until approved.
- **SUPER_ADMIN:** `transactions.settle.request` and `maturities.settlement.request` join the DB-level forbidden list (financial execution path). The existing forbidden invariant is unchanged.
- **No generic approvers:** there is no `approvals.approve` / `approvals.reject`, and unrelated keys are never reused.
- **Role gaps reported:** FINANCE lacks `finance.approve` and `transactions.reverse.approve` today. These are reported, not granted, in the staffing register.

### D-19 Step-up
- **Maker requests:** operation `governance.request.<ACTION>`, bound to the action's target type, the target id (currency code for `ledger_currency`), the target version (= If-Match) and the SHA-256 of the exact body bytes. Every detail returns ready `stepUp.<ACTION>` bindings.
- **Decisions:** the unchanged A2 bindings.
- **Grant rules:** grants are single-use and expire. Replay, or a different operation/target/version/body → 403 `STEP_UP_INVALID`.
- **Direct staging writes** (create/patch draft, prepare, statement import) need no step-up, because they change no money and no published state.

### D-20 Statement import
- **Format:** strict JSON lines (no file upload), ≤ 300 lines, inside the unchanged 64 KiB admin body limit. Unknown fields → 400.
- **Dedup:** the statement fingerprint is the SHA-256 of the canonical content (DB-unique), giving 409 `STATEMENT_ALREADY_IMPORTED`. Each line also gets a line fingerprint.
- **References (revised, CC-17):**
  - stored only as a **keyed**, domain-separated HMAC-SHA256 digest (`starfetch.a5.bank-reference.v1\0` + the normalised reference;
    key `ADMIN_LEDGER_REFERENCE_DIGEST_KEY`, ≥ 32 bytes, never reused from another admin secret) together with its key id, plus a
    masked tail (≤ 4 characters); raw references are never stored, logged or returned;
  - the ledger feature stays OFF (fail closed) without a valid key and key id;
  - rotation: the old key moves to `ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS` (`keyId:secret,…`, max 8). Every key id ever used is
    registered in `ledger_reference_keys` with a check value; if a registered key is missing or changed, reference operations
    (settlement evidence, statement import, matching) are refused with `REFERENCE_KEY_ROTATED` instead of silently missing a
    duplicate. Duplicate detection searches every configured key; references are locked with sorted advisory locks per key/digest.
- **Matching:**
  - exact candidates (reference digest + amount + currency + direction + exactly one POSTED transaction) → CANDIDATE;
  - several candidates → EXCEPTION `RECONCILIATION_AMBIGUOUS`, never auto-matched;
  - none → UNMATCHED.
- **Effect:** importing never posts. Matching requires a separate maker and checker, and the checker must not be the importer. A match creates no money and posts nothing.

### D-21 Money and JSON
- Amounts are positive integer minor-unit decimal strings, 1–15 digits. Signed values appear only in balances.
- NGN is the only currency accepted for new records. Legacy rows in other currencies stay visible and separate.
- Totals are per currency; there are never mixed-currency sums.
- `null` = unavailable; it is never zero.
- The server uses BigInt and never floats.

### D-22 Envelopes, statuses and codes
`{data, meta:{requestId}}` and `{error:{code,message,context?,requestId}}`. Lists return `data: {items,page,pageSize,total}` (frontend PageMeta adds `totalPages = ceil(total/pageSize)`).

| Status | Codes |
|---|---|
| 400 | `VALIDATION_FAILED`, `IDEMPOTENCY_KEY_REQUIRED` |
| 401 | `UNAUTHENTICATED` (unsigned / disabled → the A1 generic 404) |
| 403 | `FORBIDDEN` (+`requiredPermission`), `CSRF_REJECTED`, `STEP_UP_REQUIRED`, `STEP_UP_INVALID`, `SELF_APPROVAL_FORBIDDEN`, `INDEPENDENT_ACTOR_REQUIRED` |
| 404 | `NOT_FOUND` |
| 409 | `RESOURCE_VERSION_STALE` (+`currentVersion`), `APPROVAL_ALREADY_PENDING`, `STATEMENT_ALREADY_IMPORTED`; decisions: `RESOURCE_VERSION_STALE` (request closed STALE), `APPROVAL_EXPIRED`, `APPROVAL_NOT_PENDING` |
| 422 | `ACTION_BLOCKED` (+`blockers`), `IDEMPOTENCY_KEY_REUSED` |
| 428 | `PRECONDITION_REQUIRED` |
| 429 | `RATE_LIMITED`: produced by the A2 step-up start endpoint (`POST /governance/step-up`), not by A4/A5 routes, which have no separate limiter |
| 503 | `FEATURE_UNAVAILABLE` (+`feature`) |

Blockers are string codes (`Blocker` enum) with deterministic English labels in `x-starfetch-blocker-labels`. A code the client does not know must be shown with `x-starfetch-blocker-fallback-label` and treated as BLOCKED.

### D-23 Adjustments
- `POST /finance/adjustment-requests` uses target `ledger_currency`, `targetId` = currency code and If-Match = the per-currency adjustment version from `GET /finance/summary`. There is one PENDING adjustment per currency.
- Lines may use 1010/2990 only, must balance, and post one ADJUSTMENT journal on approval by `finance.approve`.
- There is no balance overwrite, and investor accounts cannot be adjusted (use a reversal).

### D-24 Legacy data and opening balances
- No opening balances, no migration of legacy portfolio/holding/transaction values into the ledger, and no fabricated history (POL-13).
- The legacy migration plan is documented separately and rehearsed only on synthetic data.
- Upgrade rehearsal: legacy per-currency totals before = after the A4/A5 migration.

### D-25 Database custody (implementation plan, Stage 3)
- **Migration:** one forward migration after the 24 existing ones; the original 24 stay byte-exact. It widens the approval CHECKs for the new actions and target types and installs fail-closed `zz_authz_evidence_guard` placeholders on every new table (writes refused until the guards are installed).
- **Guards:** `ADMIN_A4A5_AUTHZ_GUARDS.sql` follows the A3 pattern (owner preflight, custody role, SECURITY DEFINER, evidence bound to a live APPROVED request and the verifier's consumed step-up grant). It is installed after the A3 guards and before the A3 provisioner. `reconcile()` and the monitor are extended.
- **Grants:** the A2 privilege matrix gains the new tables with least-privilege runtime/CLI/auditor grants. The A3 provisioner is not broadened.
- **Tests:** restricted-role tests and direct-SQL negatives prove that the runtime cannot forge a posting, approval, evidence, position or term change.

---

## 2. Frontend notes for Emmanuel
- Drive every button from `availableActions[ACTION].state`; never from role names.
  - Precedence: UNAVAILABLE > PENDING_APPROVAL > DENIED > BLOCKED > AVAILABLE.
  - `EDIT_DRAFT` (product) is a direct action without a step-up binding.
- For a maker request:
  1. freeze the exact body bytes;
  2. compute SHA-256;
  3. call `POST /governance/step-up` with `stepUp.<ACTION>` + `payloadHash`;
  4. send the request with `X-SF-Step-Up`, `If-Match: etag`, `Idempotency-Key`, `X-CSRF-Token`;
  5. on an uncertain retry, reuse the same key and the same bytes.
  - Expect 202 and then link to the Approval Center item. Do not show "done": it is PENDING.
- Decisions go only through the existing Approval Center. Show `viewer.blockedReason = INDEPENDENT_ACTOR_REQUIRED` with the label "A different person must perform this step."
- Money: render decimal strings without `Number()`; null → "Not available".
- Fixtures: `docs/admin/fixtures/a4a5/index.json`. All values are synthetic.

## 3. Contract-change log (relative to shared contract v0.1)

| # | Area | Change | Why | Frontend impact |
|---|---|---|---|---|
| CC-01 *(REDEEMED / ROLLED_OVER part superseded by CC-27)* | Investment status | `DRAFT, FUNDING_PENDING, FUNDED, BOOKED, MATURED, REDEEMED, ROLLED_OVER`. No `PENDING_APPROVAL`, `APPROVED`, `REJECTED`, `CANCELLED`. REDEEMED/ROLLED_OVER reserved (unreachable, POL-04/05) | Workflow state lives on the A2 request (D-04); rejection changes nothing; INVESTMENT_APPROVE goes straight to FUNDING_PENDING | Use `availableActions.*.state=PENDING_APPROVAL` for "awaiting approval" |
| CC-02 | Transaction status | `DRAFT, AWAITING_SETTLEMENT, POSTED, FAILED, REVERSED`. No `PENDING_APPROVAL`, `APPROVED`, `SETTLED`, `REJECTED`, `CANCELLED` | Settlement and posting are atomic (D-05), so a final POSTED status replaces a speculative SETTLED; request state is on the request | Same as CC-01 |
| CC-03 | Transaction types | `DEPOSIT`, `WITHDRAWAL` only. Investment booking and maturity settlement are journals (`sourceType`), not transactions; there is no "investment-related draft" transaction | Avoids two records for one money event | Investment money movements are on the investment/maturity detail and in the ledger |
| CC-04 | Maturity | `settlementTransactionId` → `settlementJournalId`; added `investmentReference`, `accountReference`, `actualReturnMinor`, `calculationPolicyCode`, `settledAt`, `etag`, `createdAt` | Maturity settlement credits investor cash through a journal; no bank transaction exists until a WITHDRAWAL | Link to `GET /finance/ledger/{journalId}` |
| CC-05 | Error code | New `ACTION_BLOCKED` (422, `context.blockers: Blocker[]`), same shape as A3 `ACCOUNT_ACTION_BLOCKED`; new `STATEMENT_ALREADY_IMPORTED` (409, `context.statementId`); new `INDEPENDENT_ACTOR_REQUIRED` (403 on decisions; also an A2 `viewer.blockedReason` value) | The A3 code name is account-specific | Map `ACTION_BLOCKED` like `ACCOUNT_ACTION_BLOCKED` |
| CC-06 | Product status | `DRAFT, APPROVED, PUBLISHED, DEACTIVATED`; term versions `DRAFT, APPROVED`. A terms change of an approved/published product is created APPROVED as version n+1 through `PRODUCT_TERMS_CHANGE` (the proposed terms ride in the request) instead of an editable draft | Draft editing only exists while the product itself is DRAFT, so no mutable draft hangs off a live product | `terms.draft` is non-null only for DRAFT products |
| CC-07 | Additive fields | Product: `etag`, `publishedTermVersion`; terms: `status`, `calculationPolicyCode`, `calculationPolicyStatus`, `contentHash`, `approvalRequestId`, `createdAt`; investment: `productReference`, `termVersion`, `requestedAmountMinor`, `etag`, `createdAt`, `updatedAt`; transaction: `direction` (server-derived), `updatedAt`, `etag`; journal: `sourceReference`, `postingTemplate`, totals, `entryCount`, entry `lineNo`/`ledgerAccountName`/`accountReference`/`investmentId`; statement: `importedByStaffId`, `duplicateLineCount`, `openItemCount`; line: `lineNo`, `reconciliationItemId`; reconciliation item: `statementId`, `statementReference`, `lineDate`, `direction`, `referenceMasked`, `matchedTransactionId`, `resolutionCode`, `etag`, timestamps; summary: `policyMode`, `reconciliationCounts.candidate/resolved`, `adjustments[]`, `pendingPolicies[]` | Needed for display, If-Match and step-up | Additive only |
| CC-08 | Statement import limit | ≤ 300 lines within the unchanged 64 KiB admin body limit | The admin transport limit is not raised | Split larger statements by period |
| CC-09 | Ledger positions (D-13 amended) | Cached positions are maintained by SECURITY INVOKER triggers + `ledger_positions_guard` (`pg_trigger_depth()`), not SECURITY DEFINER | `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` refuses any SECURITY DEFINER function in `public`; DEFINER stays confined to `admin_authz` | None |
| CC-10 | Booking / withdrawal order | Inside the posting transaction the reservation is closed FIRST, then the entries are posted (DB CHECK `reserved ≤ cash`) | Keeps the CHECK true at every statement | None |
| CC-11 | Reversal scope | `TRANSACTION_REVERSE` reverses only the FINANCIAL_TRANSACTION journal of that transaction (one mirror journal; a second reversal → 422). Booking / maturity journals are not reversible through it | A booking reversal would need a policy (POL-04/05) | Reverse button only on POSTED deposits/withdrawals |
| CC-12 | Deposit settlement | Settlement (SETTLED) needs ≥ 1 VERIFIED A3 bank record on the account (`BANK_DETAILS_NOT_VERIFIED`) and the attestation `counterpartyMatchesVerifiedBankRecord: true` (else `THIRD_PARTY_FUNDING_NOT_SUPPORTED`). The server records `bankRecordId`/`bankRecordVersion` | D-11: funds only from the investor's verified source | Show the blocker labels |
| CC-13 | New action `INVESTMENT_FUNDING_RELEASE` | FUNDED → `FUNDING_RELEASED` (terminal). Body `{action, reason, reasonCode}` with `reasonCode ∈ PRODUCT_DEACTIVATED, ACCOUNT_NOT_TRANSACTABLE, INSTRUCTION_WITHDRAWN, BOOKING_BLOCKED, OTHER`. Releases the ACTIVE reservation; posts nothing (permissions: see the action matrix) | Without it a funded instruction that cannot be booked would strand investor cash | New status, new availableActions entry, new Approval Center action label |
| CC-14 | Proposed permission keys | `products.deactivate.request`, `transactions.settle.request`, `maturities.settlement.request` added to the catalogue (105 keys). Grantable only through the maker-checker ROLE_DEFINITION_CHANGE; SUPER_ADMIN may never receive `transactions.settle.request` / `maturities.settlement.request` | Separate the evidence-entering maker from preparers | Show DENIED with `requiredPermission` until a role is approved |
| CC-15 | Settlement on a non-transactable account | If the A3 account is no longer ACTIVE when settlement evidence is approved, the evidence is still RECORDED as FAILED `ACCOUNT_NOT_TRANSACTABLE` (server-only failure code: accepted in responses, never in requests); nothing posts. The statement line becomes EXCEPTION `SETTLEMENT_NOT_POSTED`; resolution code `FUNDS_RETURNED_TO_SOURCE` added | Never lose evidence of money that arrived; never credit an inactive account | New enum values |
| CC-16 | Draft PATCH idempotency | `PATCH /products/{productId}/draft` requires `Idempotency-Key` (same key + same body → original result; different body → 422 `IDEMPOTENCY_KEY_REUSED`) | Uniform retry semantics for every write | Send the header |
| CC-17 | Keyed reference digest | See D-20 (revised): HMAC-SHA256 + key id, rotation via `ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS`, new blocker `REFERENCE_KEY_ROTATED` | Closes the unkeyed-digest residual risk recorded at Stage 0 | New blocker label |
| CC-18 | Approval Center details | `A4A5ApprovalDetails` gains the safe-summary keys the runtime returns: `productTermVersionId`, `terms`, `settlementMethod`, `bankRecordId`, `bankRecordVersion`, `statementLineId`, `lineNo`, `matchTransactionReference`, `dueDate`, `calculationPolicyCode`, `lines`, `reservationId`. The optional `SettlementEvidence.statementLineId` (already in Stage 0) is now enforced: the evidence must match that imported line | Strict response validation found them undocumented | Additive |
| CC-19 | Transaction DTO | `investmentId` removed from `TransactionListItem` / `TransactionDetail` (transactions are DEPOSIT/WITHDRAWAL only, CC-03) | The field was always null | Drop it from the adapter |
| CC-20 | Non-applicable actions | A step that does not apply to the current state is `UNAVAILABLE` with `blockers: []` and no `checkerPermission` (e.g. INVESTMENT_BOOK on a BOOKED investment). When the feature is off the entry is `UNAVAILABLE` with `['FEATURE_DEPENDENCY_UNAVAILABLE']`. Fixtures corrected | Matches the runtime precedence rule | Hide or disable the button for UNAVAILABLE |
| CC-21 | Racing approvals | When two approvals race for the same cash, the loser's request is closed STALE with the first blocker as `staleReason` (e.g. `INSUFFICIENT_AVAILABLE_BALANCE`); nothing changes | Serialised by row locks; never a negative available balance | Show "the situation changed; review again" |
| CC-22 | New blockers | `LEDGER_ENTRIES_MISMATCH`, `REFERENCE_KEY_ROTATED`, `RESERVATION_NOT_ACTIVE`, `STATEMENT_CONTENT_MISMATCH`, `STATEMENT_INCOMPLETE`, `STATEMENT_NOT_COVERED`, `THIRD_PARTY_FUNDING_NOT_SUPPORTED` (labels in `x-starfetch-blocker-labels`). `LEDGER_ENTRIES_MISMATCH` / `STATEMENT_*` are raised by database invariants | Database-enforced invariants surface as codes | Render with the label map; unknown codes → fallback label |
| CC-23 | Ledger off ⇒ money paths off | `ADMIN_FINANCIAL_LEDGER_ENABLED` unset ⇒ every money action, including the A4 investment money steps and their step-up issuance, returns 503 `FEATURE_UNAVAILABLE {feature: FINANCIAL_LEDGER}`. The ledger additionally needs `ADMIN_LEDGER_REFERENCE_DIGEST_KEY` + `_KEY_ID`; `ADMIN_A4A5_POLICY_MODE=synthetic-test-only` is ignored in production | Fail closed | Handle 503 per feature |

### 0.4.0-a4a5 entries (policy-implementation correction; full text, diff and evidence in `CONTRACT_CHANGE_LOG_0.3.0_TO_0.4.0.md`)

Emmanuel's findings:

| # | Finding | Root cause | Fix | Regression test |
|---|---|---|---|---|
| E-1 | `updateProductDraft.200.json` did not show the new name | The fixture was a spread copy of `createProduct.201` | The fixture is now derived from the PATCH body (`DRAFT_PATCH`), so every patched field is echoed and `PRODUCT_DRAFT_UPDATED` history is appended | parity spec "finding 1: updateProductDraft echoes the patched fields" |
| E-2 | Step-up `targetVersion` was 1 while the ETag was 2 | The copied `stepUp` block kept the old version | `stepUp` blocks are rebuilt from `actions(..., version)` for every fixture | "finding 2": for every resource fixture, `etag == "\"version\""`, each `stepUp.*.targetVersion == version`, and `operation == governance.request.<ACTION>` (checks more than 20 bindings) |
| E-3 | `Idempotency-Key` was missing on the PATCH fixture (CC-16) | Hand-written header block | The fixture header helper `H()` adds `Idempotency-Key` on every write operation whose OpenAPI declares it | "finding 3": each write fixture carries exactly the headers its operation declares (CSRF, Idempotency-Key, `If-Match` = `"n"`, step-up). Also, every maker 202 response has `target.version == If-Match` |
| E-4 | `GET /governance/capabilities` gave no collection-level authority for direct actions | The endpoint was A2-only and undocumented in the A4/A5 contract | Runtime extended and documented. See CC-24 | parity spec route-metadata test, plus the runtime e2e tests (see the evidence pack) |

| # | Area | Change | Why | Frontend impact |
|---|---|---|---|---|
| CC-24 | `GET /governance/capabilities` (new in this contract, `getCapabilities`) | Additive keys: `viewer {staffId, email, displayName, status, roles}`; `features.<F> {state, dependsOn}` for GOVERNANCE, INVESTOR_ACCOUNTS, PRODUCTS_INVESTMENTS, FINANCIAL_LEDGER and INVESTMENT_LIFECYCLE (= PRODUCTS_INVESTMENTS + FINANCIAL_LEDGER); `directActions.<K>` for PRODUCT_DRAFT_CREATE (`products.draft`), INVESTMENT_PREPARE (`investments.prepare`, completion depends on INVESTMENT_LIFECYCLE), TRANSACTION_PREPARE (`transactions.prepare`) and STATEMENT_IMPORT (`finance.statement-import`). Each entry carries `{state: AVAILABLE \| DENIED \| UNAVAILABLE, available, requiredPermission, hasPermission, feature, featureState, blockers, completionDependsOn, completionAvailable, requiresStepUp: false, requiresIdempotencyKey: true}`. A2/A3 keys are unchanged. The route needs a staff session only (self-service, no permission) and answers even when a feature is off | Collection-level "Create" buttons had no server-side authority before | Drive the create / prepare / import buttons from `directActions`. Show `requiredPermission` when the state is DENIED and blocker labels when it is UNAVAILABLE. Fixtures: `getCapabilities.200`, `.200.ledger-off`, `.401` |
| CC-25 | Term policy fields (`ProductTerms`, `ProductTermsInput`) | `interestPaymentFrequency` (only AT_MATURITY is usable; other values → `INTEREST_FREQUENCY_NOT_SUPPORTED`, POL-19), `earlyRedemptionAllowed`, `earlyRedemptionPenaltyBps` (default 3000 = 30% of the attributable interest), `partialRedemptionAllowed`, `minRedemptionMinor`, `minRemainingPrincipalMinor`, `rolloverOptions[]` (default none), `withholdingTaxPolicyCode` (default `WHT_10PCT_V1`) and the read-only `withholdingTaxPolicyStatus`. Approved term versions stay immutable: a change creates version n+1 | Management decisions POL-04/05 and POL-21..24 become configurable approved terms | New form fields. The defaults come from the server |
| CC-26 | New quote GETs | `GET /investments/{id}/redemption-quote?principalMinor=` and `GET /investments/{id}/rollover-quote?option=&targetTermVersionId=` (permission `investments.read`; both features required). Response: `{quote, blockers, requiredPermission, checkerPermission, canRequest, policyMode, quotedAt}`, and for rollover also `consentRequired, consentMethods`. `quote.quoteHash` binds the figures to the investment version and the policy versions | The server is authoritative for every figure, and the maker sees exactly what the checker will approve | Never compute interest, penalty or tax client-side. Display the quote and send `quoteHash` back |
| CC-27 | Investment / maturity lifecycle | REDEEMED and ROLLED_OVER can now be reached; they were reserved in 0.3.0 (CC-01). A **partial** redemption leaves the investment BOOKED (version +1); the remaining principal keeps its terms and the maturity is rescheduled on the outstanding principal. Maturity statuses: SCHEDULED, SETTLED, REDEEMED, ROLLED_OVER. New investment fields: `redeemedPrincipalMinor`, `outstandingPrincipalMinor`, `closedAt`, `rolledOverFromInvestmentId`, plus `redemptions[]` and `rollover` on the detail | POL-04, POL-05, POL-23 | Show outstanding principal. A partial is not terminal |
| CC-28 | New actions INVESTMENT_REDEMPTION, INVESTMENT_ROLLOVER (`POST /investments/{id}/change-requests`) | REDEMPTION body `{action, reason, principalMinor, quoteHash}`. ROLLOVER body `{action, reason, option, targetTermVersionId, quoteHash, consent {method ∈ SIGNED_INSTRUCTION \| RECORDED_CALL \| REGISTERED_EMAIL \| INVESTOR_PORTAL, reference, termsContentHash, consentedAt}}`. Unknown keys → 400. Consent must match the target term `contentHash`, and `consentedAt` must fall within [bookedAt, now]. The consent capturer (maker) cannot be the verifier (checker). Both actions use maker-checker with step-up bound to op, target, version and payload. Re-quoting at approval with different figures closes the request with `QUOTE_CHANGED` | Version-bound quotes and approvals. No rollover without recorded consent, and never an automatic rollover | New action labels and forms. Approval details gain the figure keys (CC-31) |
| CC-29 | Concurrency / duplicates | Only one of REDEMPTION, ROLLOVER or MATURITY_SETTLEMENT can be pending per investment (`CONFLICTING_REQUEST_PENDING`; the same action → 409 `APPROVAL_ALREADY_PENDING`). Redemptions are unique on (investment, version), so two partials racing on one version cannot both apply. A stale `If-Match` → 409 `RESOURCE_VERSION_STALE` | No double counting, no over-redemption, no redemption racing a maturity | Handle the conflict fixtures |
| CC-30 | WHT and maturity tax fields | Maturity list/detail gain `whtPolicyCode`, `whtRateBps`, `taxableReturnMinor`, `taxWithheldMinor`, `netReturnMinor`. Quotes and records keep gross interest, penalty, taxable interest, tax withheld and net as separate fields. WHT is POL-16 PENDING, so in production every redemption, rollover and taxed maturity settlement is blocked with `TAX_POLICY_NOT_CONFIRMED`. The 10% figures are only produced in `synthetic-test-only` mode, which is ignored in production | The 10% rate is instructed, but applicability, base, timing and remittance are not confirmed | Show the blocker. Never display an un-withheld figure as final |
| CC-31 | `A4A5ApprovalDetails` | +21 safe-summary keys: `redemptionType`, `principalMinor` figures (`accruedInterestMinor`, `grossInterestMinor`, `penaltyBps`, `penaltyMinor`, `taxableInterestMinor`, `whtPolicyCode`, `whtRateBps`, `taxWithheldMinor`, `netPayableMinor`, `outstandingBeforeMinor`, `outstandingAfterMinor`, `daysElapsed`), `quoteHash`, rollover `option`, `targetTermVersionId`, `sourcePrincipalMinor`, `newPrincipalMinor`, `cashCreditMinor`, `newMaturityDate`, `consent`. The `safePayload` allowlist is extended to match | The checker sees the exact figures being approved | Additive |
| CC-32 | Ledger accounts / posting templates | **Proposed** accounts 2310 (WHT payable) and 4010 (early-redemption penalty income), and templates REDEMPTION (DR 2020, 5010 / CR 4010, 2310, 2010), ROLLOVER (DR 2020 source, 5010 / CR 2310, 2020 new, 2010) and taxed MATURITY (DR 2020, 5010 / CR 2310, 2010). All are POL-17 PENDING Finance approval. Journals are balanced and immutable. No balance is overwritten or deleted | Finance must approve the chart of accounts | New account names in the ledger views |
| CC-33 | Policy register (`x-starfetch-policy-register`, `FinanceSummary.pendingPolicies[]`) | Each entry gains `source` (null unless approved). APPROVED with source "Management commercial decision (user instruction 2026-12-15)": POL-04 early redemption, full and partial, with a 30% penalty on only the interest attributable to the redeemed principal; POL-05 rollover per approved terms with recorded consent, never automatic; POL-21 simple interest in integer minor units; POL-22 interest at maturity by default, other frequencies only under approved terms; POL-23 configurable rate, tenor, limits, eligibility and options per immutable approved term version; POL-24 independent verification and maker-checker preserved. New PENDING: POL-16 WHT, POL-17 accounts/templates, POL-18 consent standard and options, POL-19 periodic schedules. New UNSUPPORTED: POL-20 DPM/NDPM guaranteed returns. All other pending accounting, compliance, operational and staffing policies are **unchanged** | Approval provenance | Render `source` |
| CC-34 | New blockers (18) | CONFLICTING_REQUEST_PENDING, DEDUCTIONS_EXCEED_INTEREST, EARLY_REDEMPTION_NOT_ALLOWED, INTEREST_FREQUENCY_NOT_SUPPORTED, PARTIAL_REDEMPTION_NOT_ALLOWED, QUOTE_CHANGED, REDEMPTION_AFTER_MATURITY, REDEMPTION_AMOUNT_INVALID, REDEMPTION_BELOW_MINIMUM, REDEMPTION_EXCEEDS_OUTSTANDING, REMAINING_PRINCIPAL_BELOW_MINIMUM, ROLLOVER_CONSENT_INVALID, ROLLOVER_CONSENT_REQUIRED, ROLLOVER_NOT_ALLOWED, ROLLOVER_OPTION_NOT_ALLOWED, ROLLOVER_TARGET_NOT_AVAILABLE, ROLLOVER_TERMS_MISMATCH, TAX_POLICY_NOT_CONFIRMED. Labels are in `x-starfetch-blocker-labels` | — | Use the label map |
| CC-35 | Calculation policies | `SIMPLE_ACT365_FLOOR_V1` is documented with `dayBasis` 365, start-inclusive and value-date-exclusive day counting, and floor-to-kobo rounding per component. It stays **PENDING** (POL-02/03): production quotes are blocked with `POLICY_NOT_CONFIGURED`. The runtime uses the policy's own day basis, not a hard-coded 365 | Recommendation documented but not approved | None |
| CC-36 | Worked examples (`x-starfetch-worked-examples`) | Synthetic figures for full, partial and repeated-partial redemption, maturity with WHT (including a balanced journal) and both rollover options. A unit test re-derives them from `a4a5-interest.ts` | So the UI can be checked against server arithmetic | Reference only |

## 4. Contract files
Current: `docs/admin/ADMIN_A4_A5_OPENAPI.{yaml,json}` (`0.4.0-a4a5`), fixtures `docs/admin/fixtures/a4a5/` (62, all validated, plus semantic fixture tests), matrix
`docs/admin/ADMIN_A4_A5_ACTION_MATRIX.md`. Regenerate in this order: `gen-a4a5-openapi.py` → `gen-a4a5-fixtures.py` → `gen-a4a5-matrix.py`.
Parity is enforced by `src/modules/admin/a4a5/admin-a4a5-openapi-parity.spec.ts` (routes, permissions, statuses, feature gates, action
families, blockers, reason codes) and by e2e FL-12 (every exercised runtime response validated strictly; 29/29 operations covered in 0.4.0).
The initial Stage 0 contract is in the package under `contract/initial/`. Never point anything at a real backend.
