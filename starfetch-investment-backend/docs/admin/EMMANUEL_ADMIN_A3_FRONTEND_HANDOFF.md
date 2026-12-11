# Admin A3 → Frontend Handoff (Emmanuel): Investor & Account Management, read-only Portfolios

**Contract revision:** 1.1.0-a3c (Phase A3 + acceptance correction). §0 lists everything that changed since 1.0.0-a3.

**Backend status:** implemented and sandbox-tested (Linux, restricted database roles). Windows verification by David is
pending. A3 is **not deployed** and production activation is not approved.

**Machine-readable contract:** `docs/admin/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml` (13 operations) and the identical
JSON rendering `ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.json`. Regenerate both with
`python3 docs/admin/tools/gen-a3-openapi.py docs/admin/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml` (the blocker codes and
labels are read from the backend constants). The unit test `admin-a3-openapi-parity.spec.ts` fails if the files and the
controller drift apart, and the e2e test IA-28 validates the real responses (200/202/400/403/409/422/428/503) **strictly**
against the JSON: every field the backend returns is documented. The A1 contract (auth, MFA,
sessions) and the A2 contract (governance, Approval Center) are unchanged.

**Do not redesign.** A3 fills the existing **Users & Accounts** (`/admin/users`, permission `investors.read`) and
**Portfolios** (`/admin/portfolios`, permission `portfolios.read`) sections. It also adds A3 request types to the existing
**Approvals** section. No new sidebar item is needed.

## 0. What changed in 1.1.0-a3c (acceptance correction)

| Area | Change | What the UI does |
|---|---|---|
| Blockers | A blocker is a **code string** (`"KYC_NOT_APPROVED"`), never an object. 1.0.0-a3 documented `{code, message}` by mistake; the backend always returned strings. | Render with the label map `x-starfetch-blocker-labels` (in the OpenAPI file, §4.1). Unknown code → `x-starfetch-blocker-fallback-label`; never hide it and never treat it as available. |
| Bank change while ACTIVE | **New blocker `ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE`.** An ACTIVE (or RESTRICTED) account's bank details cannot be replaced: suspend it first (approved `ACCOUNT_SUSPEND`), then adopt + verify, then request reactivation. Nothing is suspended or reactivated automatically. | Show the blocker on the BANK_DETAILS_CHANGE button with a hint "Suspend the account first". |
| Bank change If-Match | **`If-Match` is required** on `bank-details/change-requests` (missing → 428). 1.0.0-a3 said optional. | Send the account `etag` (`BankDetails.accountVersion`). |
| Bank source states | `BankDetails.source.state` is `OK`, `MISSING`, `INCOMPLETE`, `NOT_APPROVED` or `UNAVAILABLE` (+ `reason`). BANK_DETAILS_CHANGE availability follows it (`BANK_DETAILS_MISSING`, `BANK_SOURCE_INCOMPLETE`, `BANK_SOURCE_NOT_APPROVED`, `BANK_SOURCE_UNAVAILABLE`, `JOINT_BANK_SOURCE_NOT_SUPPORTED`). | Show the state text next to the source card. |
| Bank records | New `matchesSource` (false = the investor revised their bank details since this record was adopted) and `verify.allowedDecisions` (a stale record can only be REJECTED). `sourceVersion` is an integer. | Offer only the decisions in `allowedDecisions`. |
| Account bank summary | `AccountDetail.bankDetails` has `redacted` and `matchesSource`. Viewers without `bank-details.read` get `redacted: true` and `bankName`/`accountNumberMasked` = null. | Show "Hidden (no permission)". |
| Investor list | `accountType` filter = identity type `INDIVIDUAL`/`CORPORATE`/`UNCLASSIFIED` (`JOINT` → 400); new `jointMember=true|false` filter; new `accountStatus` value **`NOT_ELIGIBLE`** (unclassified investor). New row fields `kycSource`, `corporateAccountId`, `jointMember`. Counts always equal the rows. | Add a "Joint member" filter; render NOT_ELIGIBLE as "Not eligible (no account type)". |
| Quarantine | New `availableActions.RESOLVE`, `pendingApprovalRequestId`, `totalsCurrency` (`NGN`…/`MIXED`/`NONE`) and `totalsByCurrency`. A resolved record's `resolution` is the **outcome** (`LINKED_EXISTING`, `CREATED_ACCOUNT`, `NO_ACCOUNT`); the request body still uses `LINK_EXISTING_ACCOUNT`/`CREATE_ACCOUNT`/`NO_ACCOUNT`. | Drive the Resolve button from `availableActions`; never add sums across currencies. |
| Portfolios | New `holdingsValueByCurrency[]` and `multiCurrency`. `holdingsValueMinor` is **NGN only**. | When `multiCurrency`, show one line per currency and label the NGN figure "NGN only". |
| Approvals | `details` of A3 requests is documented (`A3ApprovalDetails`); the 202 body is the unchanged A2 approval view. | No change. |
| Envelope | Success bodies also carry `meta: { requestId }` (unchanged A2 behaviour, now documented). | No change. |
| Staffing | A bank adoption needs **three different people**: maker (OPERATIONS), checker (COMPLIANCE), verifier (another OPERATIONS member). Two people cannot complete it. | Explain `VERIFIER_NOT_INDEPENDENT` in the verify dialog. |

## 1. Transport (unchanged)

The transport is the same as A1/A2. Calls go browser → admin BFF (`/api/admin-gateway`) → backend. The BFF signs each
request with HMAC. Mutations carry `X-CSRF-Token`. Responses are `{ data }` or `{ error: { code, message, context?, requestId } }`,
with `Cache-Control: no-store`. Amounts are **integer minor-unit strings**: use the existing `money()` helper and never
call `Number()` on them. Bank account numbers are masked (`******1234`). The backend stores only the last four digits.

## 2. Feature availability

All A3 routes return **503 FEATURE_UNAVAILABLE** after authentication unless the backend has **both**
`ADMIN_INVESTOR_ACCOUNTS_ENABLED=approved-v1` and `ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1`.
`GET /governance/capabilities` (A2) also reports the A3 actions, for example
`actions.ACCOUNT_ACTIVATE = { request, decide, makerPermission, feature: 'ENABLED' | 'UNAVAILABLE' }`. Render the
UNAVAILABLE state from that response; do not hide the sections.

## 3. Endpoints (prefix `/api/v1/admin`)

| Method & path | Permission | Purpose | Success |
|---|---|---|---|
| GET `investors?page&pageSize&q&accountType&jointMember&accountStatus&kycStatus&deactivated` | `investors.read` | Users & Accounts list | 200 page |
| GET `investors/{investorId}` | `investors.read` | Investor profile modal | 200 |
| POST `investors/{investorId}/deactivation-requests` | `investors.deactivate.request` | Maker request `INVESTOR_DEACTIVATE` | **202** |
| GET `accounts/{accountId}` | `accounts.read` | Account detail | 200 |
| POST `accounts/{accountId}/activation-requests` | `accounts.activate.request` | Maker request `ACCOUNT_ACTIVATE` | **202** |
| POST `accounts/{accountId}/change-requests` | `accounts.read` route + change permission (§5) | `ACCOUNT_AMEND` / `ACCOUNT_SUSPEND` / `ACCOUNT_CLOSE` | **202** |
| GET `accounts/{accountId}/bank-details` | `bank-details.read` | Masked bank history and investor source | 200 |
| POST `accounts/{accountId}/bank-details/change-requests` | `bank-details.change.request` | Maker request `BANK_DETAILS_CHANGE` | **202** |
| POST `bank-details/{bankDetailsId}/verification` | `bank-details.verify` | Independent manual verification (direct action) | 200 |
| GET `account-quarantine?page&pageSize&status=OPEN\|RESOLVED` | `accounts.read` | Backfill reconciliation queue | 200 page |
| POST `account-quarantine/{quarantineId}/resolution-requests` | `accounts.update.request` | Maker request `ACCOUNT_QUARANTINE_RESOLVE` | **202** |
| GET `portfolios?page&pageSize&accountId&investorId&linked&accountReference` | `portfolios.read` | Portfolio list (read-only) | 200 page |
| GET `portfolios/{portfolioId}?page&pageSize` | `portfolios.read` | Holdings plus paged transactions | 200 |

Unknown query parameters return 400 VALIDATION_FAILED. Do not send empty filters. The existing `apiRequest` already
drops empty values.

### 3.1 Paged lists → `PageMeta` (no frontend type change)

A3 lists return `data: { items, page, pageSize, total }`. The existing `list<T>()` helper expects `data: T[]` plus `meta`.
Map them in the BFF gateway or in a thin adapter:

```ts
const { items, page, pageSize, total } = payload.data;
return { data: items, meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
```

### 3.2 Field mapping to the existing provisional DTOs

* **`Investor`** (list rows): A3 returns exactly `investorId, accountId, accountReference, displayName, emailMasked,
  accountType, accountStatus, kycStatus, kycSource, corporateAccountId, jointMember, jointMemberships, deactivated,
  createdAt, updatedAt`. Values to know:
  * `accountType` is the person's identity type: `INDIVIDUAL`, `CORPORATE` or **`UNCLASSIFIED`** (no account type chosen
    yet; never counted as INDIVIDUAL). A person is never `JOINT`: joint membership is `jointMember` / `jointMemberships`
    and the `jointMember=true|false` filter. `accountType=JOINT` returns 400.
  * `accountStatus` is the primary account's status (`PENDING_ACTIVATION`, `ACTIVE`, `RESTRICTED`, `SUSPENDED`, `CLOSED`),
    otherwise `QUARANTINED` (open reconciliation finding), **`NOT_ELIGIBLE`** (UNCLASSIFIED investor: no account is
    provisioned until a type is chosen) or `NO_ACCOUNT` (eligible; the next scheduled reconciliation run creates it).
  * For a CORPORATE investor, `kycStatus` and `corporateAccountId` come from the selected corporate application (the most
    recent APPROVED one, otherwise the most recent one); `kycSource` says which source the KYC status comes from.
  * Every value shown on a row is a filter value that returns that row, and `total` counts exactly the filtered rows.
* **`Account`**: `accounts/{id}` provides `accountId, accountReference, displayName, accountType, status, kycStatus`.
* **`Eligibility`**: derive it from the account detail:
  * `complianceApproved = kycStatus === 'APPROVED'`
  * `investmentEligible = transactionEligible = status === 'ACTIVE'`
  * `restrictions` = the blocker codes of `availableActions` (§4), plus the status when it is not ACTIVE.
* **`PortfolioSummary`** (`/portfolios/by-solution`, used by the current Portfolios page): **not provided by A3**; the
  route stays 404. Holdings record an `instrumentLabel` and a book `valueMinor` only. There is no investment-solution
  code and no amount invested, and `contracts.ts` says not to synthesize metrics. The by-solution summary belongs to the
  valuation/investments phase. For A3, show the portfolio list and the detail instead. Show `valuationStatus:
  'BOOK_VALUE_AS_RECORDED'` as "Book value (as recorded)".

## 4. Drive every button from `availableActions` (never from role names)

Investor and account detail responses (and the bank-details response) include:

```jsonc
"availableActions": {
  "ACTIVATE": { "state": "BLOCKED", "requiredPermission": "accounts.activate.request", "checkerPermission": "accounts.activate.approve",
                "blockers": ["BANK_DETAILS_NOT_VERIFIED"] }
},
"stepUp": { "ACCOUNT_ACTIVATE": { "operation": "governance.request.ACCOUNT_ACTIVATE", "targetType": "investment_account", "targetId": "…", "targetVersion": 1 } }
```

| `state` | UI |
|---|---|
| `AVAILABLE` | Enabled button |
| `DENIED` | Hide the button, or show it disabled with "You do not have permission" |
| `BLOCKED` | Disabled; list the labels of `blockers` (§4.1) |
| `PENDING_APPROVAL` | Disabled; link to `/admin/approvals?id={approvalRequestId}` |
| `UNAVAILABLE` | Disabled (for example, a bank record that is no longer pending) |

Keys of `availableActions` → key of the matching `stepUp` binding:

| Response | `availableActions` key | `stepUp` key |
|---|---|---|
| Investor detail | `DEACTIVATE` | `stepUp.DEACTIVATE` (operation `governance.request.INVESTOR_DEACTIVATE`) |
| Account detail | `ACTIVATE` / `UPDATE` / `SUSPEND` / `CLOSE` / `BANK_DETAILS_CHANGE` | `stepUp.ACCOUNT_ACTIVATE` / `ACCOUNT_AMEND` / `ACCOUNT_SUSPEND` / `ACCOUNT_CLOSE` / `BANK_DETAILS_CHANGE` (keyed by approval action) |
| Bank details | `BANK_DETAILS_CHANGE` | `stepUp.BANK_DETAILS_CHANGE` |
| Bank record (each history item) | `verify: { state, blockers, allowedDecisions }` | `verify.stepUp` (operation `accounts.bank-details.verify`) |
| Quarantine record | `availableActions.RESOLVE` (+ `pendingApprovalRequestId`) | `stepUp.RESOLVE` |

### 4.1 Blocker labels

`Blocker` is a string union (see `components.schemas.Blocker.enum`). The English labels are in the OpenAPI root under
`x-starfetch-blocker-labels` (generated from the backend's `BLOCKER_LABELS`, so they never drift). Use them verbatim;
for a code that is not in the map (a newer backend), show `x-starfetch-blocker-fallback-label` ("This action is not
available right now.") and keep the button disabled. The most common codes:
* `KYC_NOT_APPROVED`, `JOINT_MEMBER_KYC_NOT_APPROVED`
* `BANK_DETAILS_MISSING`, `BANK_DETAILS_NOT_VERIFIED`, `BANK_DETAILS_UNCHANGED`
* `OWNERSHIP_QUARANTINED`, `OWNER_DEACTIVATED`
* `INVESTOR_HAS_ACTIVE_ACCOUNT` (suspend or close the account before deactivating the investor)
* `PORTFOLIO_HAS_HOLDINGS` (an account cannot be closed while its portfolio has holdings)
* `ACCOUNT_CLOSED` (final; no further action)
* `NO_CHANGE`, `VERIFIER_NOT_INDEPENDENT`
* `ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE` (an ACTIVE account's bank details cannot be replaced; suspend first)
* `BANK_SOURCE_CHANGED` (the investor revised their bank details after adoption; adopt and verify again)
* `BANK_SOURCE_NOT_APPROVED`, `BANK_SOURCE_INCOMPLETE`, `BANK_SOURCE_UNAVAILABLE`, `JOINT_BANK_SOURCE_NOT_SUPPORTED`

## 5. Maker requests (202) and step-up

Every A3 mutation except bank verification is a **request**. Nothing changes until a **different** eligible staff member
approves it in the Approval Center. Use the A2 flow unchanged:

1. Build the exact JSON body you will send.
2. `POST governance/step-up { operation, targetType, targetId, targetVersion, payloadHash: sha256(body bytes) }`. Take
   these values from `stepUp.<ACTION>` in the detail response.
3. `POST auth/step-up/verify { challengeId, code }` → token.
4. Send the request with `X-SF-Step-Up: <token>`, `Idempotency-Key: <fresh per intent>` and `If-Match: "<version>"`
   (required on every maker request, including bank-details change requests). Send exactly the bytes you hashed: the
   BFF forwards and signs the raw body, nothing re-serializes it.
5. The response is **202** with the approval request. Show "Submitted for approval". Refetch the detail: the action now
   shows `PENDING_APPROVAL`.

| UI action | Path | Body | Change permission | targetType / If-Match |
|---|---|---|---|---|
| Deactivate investor | `investors/{id}/deactivation-requests` | `{ reasonCode, reason }` | `investors.deactivate.request` | `investor_user` / investor `etag` (`"0"` until deactivated) |
| Activate account | `accounts/{id}/activation-requests` | `{ reason }` | `accounts.activate.request` | `investment_account` / account `etag` |
| Rename account | `accounts/{id}/change-requests` | `{ change: 'UPDATE', displayName: string \| null, reason }` | `accounts.update.request` | same |
| Suspend account | `accounts/{id}/change-requests` | `{ change: 'SUSPEND', reasonCode, reason }` | `accounts.suspend.request` | same |
| Close account (final) | `accounts/{id}/change-requests` | `{ change: 'CLOSE', reasonCode, reason }` | `accounts.close.request` | same |
| Adopt the investor's current bank details | `accounts/{id}/bank-details/change-requests` | `{ reason }` **only** | `bank-details.change.request` | same (If-Match **required**; account must be PENDING_ACTIVATION or SUSPENDED) |
| Resolve quarantine | `account-quarantine/{id}/resolution-requests` | `{ resolution, reason, accountId? }` | `accounts.update.request` | `account_quarantine` / quarantine `etag` |

* `reason`: 8–2000 characters, shown to the checker.
* `reasonCode` values:
  * Deactivation: `INVESTOR_REQUEST`, `DECEASED`, `REGULATORY_INSTRUCTION`, `FRAUD_RISK`, `DUPLICATE_PROFILE`, `OTHER`.
  * Suspension: `COMPLIANCE_REVIEW`, `REGULATORY_INSTRUCTION`, `FRAUD_RISK`, `INVESTOR_REQUEST`, `OTHER`.
  * Closure: `INVESTOR_REQUEST`, `DECEASED`, `REGULATORY_INSTRUCTION`, `DUPLICATE_ACCOUNT`, `OTHER`.
* **Staff never type bank details.** The change request adopts the investor's own verified source (shown under
  `source` in the bank-details response). Any extra field returns 400.

> **Gap in the current provisional UI (no backend workaround).** `UsersPage.tsx` posts
> `investors/{id}/deactivation-requests` with `{ reason }` only, without `reasonCode`, step-up or If-Match. A3 answers
> **400 VALIDATION_FAILED** (`reasonCode`). With a reasonCode but no step-up token it answers **403 STEP_UP_REQUIRED**.
> The dialog needs a reason-code select plus the step-up flow above, as the A2 staff dialogs already do.

### 5.0 Replacing the bank details of an ACTIVE account (new flow)

1. Request `SUSPEND` (reason code e.g. `INVESTOR_REQUEST`), approved by a checker → account SUSPENDED.
2. Request the bank-details change (adopts the investor's current source) → approved → record PENDING_VERIFICATION.
3. A third person verifies it → VERIFIED (the previous record becomes SUPERSEDED).
4. Request `ACTIVATE` → approved → ACTIVE.

If the investor revises their bank details again between any of these steps, the pending step fails closed (STALE / only
REJECTED allowed / activation blocked with `BANK_SOURCE_CHANGED`) and the adoption must be repeated. A rejected change or
verification leaves the account SUSPENDED.

### 5.1 Bank verification (the one direct action, 200)

`POST bank-details/{bankDetailsId}/verification` with body `{ decision: 'VERIFIED' | 'REJECTED', method, reference, note? }`.
* `method` is one of `MANUAL_BANK_STATEMENT`, `MANUAL_BANK_LETTER`, `MANUAL_CANCELLED_CHEQUE`, `MANUAL_OTHER_DOCUMENT`.
* `reference` is 3–120 characters (the document or case reference checked).
* Required headers: CSRF, `Idempotency-Key`, `If-Match: "<record version>"` and a step-up from `verify.stepUp` (operation
  `accounts.bank-details.verify`).
* The verifier must be independent of the change request (not its maker or checker). Otherwise the backend answers
  **403 SELF_APPROVAL_FORBIDDEN**, and `verify.state` is already `BLOCKED` with `VERIFIER_NOT_INDEPENDENT`.
* Offer only `verify.allowedDecisions`. A record whose source moved on allows `REJECTED` only.
* Staffing: maker, checker and verifier are three different people; a team of two cannot complete a bank adoption.

### 5.2 Approval Center (A2 screen, new request types)

A3 requests appear in `GET approvals` with these actions: `INVESTOR_DEACTIVATE`, `ACCOUNT_ACTIVATE`, `ACCOUNT_AMEND`,
`ACCOUNT_SUSPEND`, `ACCOUNT_CLOSE`, `BANK_DETAILS_CHANGE`, `ACCOUNT_QUARANTINE_RESOLVE`. Target types are `investor_user`,
`investment_account`, `account_quarantine` and `bank_account_record`.
* Render `details` (`A3ApprovalDetails` in the OpenAPI file). They carry labels only: account reference, owner kind,
  change, from/to status, reason code, display names, bank name and masked number, source, resolution and linked account
  reference.
* Approve/reject exactly as for staff requests. When an approval runs into a business rule that changed since the
  request was made, the backend answers 422 `ACCOUNT_ACTION_BLOCKED` with `context.blockers`. A changed version makes
  the request STALE (409). Show the message and refetch; do not retry.

## 6. Errors

| Status / code | Meaning | UI |
|---|---|---|
| 400 `VALIDATION_FAILED` | Bad body or query (unknown parameter, missing reasonCode, …) | Field message |
| 403 `FORBIDDEN` | Missing permission (including the change-specific permission) | "You do not have permission" |
| 403 `STEP_UP_REQUIRED` / `STEP_UP_INVALID` | Step-up missing, or not bound to this exact body/version | Restart step-up |
| 403 `SELF_APPROVAL_FORBIDDEN` | Bank verifier not independent | Explain |
| 404 `NOT_FOUND` | Unknown investor/account/record | Not-found state |
| 409 `RESOURCE_VERSION_STALE` | Someone changed the record (`context.currentVersion`) | Refetch, then let the user retry |
| 409 `APPROVAL_ALREADY_PENDING` | One open request per target and action | Link to the pending request |
| 422 `ACCOUNT_ACTION_BLOCKED` | Business rule (`context.blockers`) | List the blockers |
| 422 `IDEMPOTENCY_KEY_REUSED` | Same key with a different body | Generate a new key per intent |
| 428 `PRECONDITION_REQUIRED` | If-Match missing | Send the `etag` |
| 503 `FEATURE_UNAVAILABLE` | A3 or governance flag off | UNAVAILABLE state |

## 7. Loading, empty and read-only states

* Portfolio detail `readOnly: true`: there is no edit control anywhere in Portfolios.
* Holdings are capped at 200 (newest `asOf` first). Transactions are paged with `page`/`pageSize`.
* `holdingsValueMinor` is the NGN sum only. When `multiCurrency` is true, show `holdingsValueByCurrency` (one line per
  currency) and label the NGN figure "NGN only". Never add amounts of different currencies.
* Deactivated investors: show a "Deactivated" badge (`deactivated: true`) and the `deactivation` block (date, reason
  code, sessions revoked). Deactivation is permanent: there is no reactivate action in A3.
* Quarantine: a list with the reason code, the subject and the frozen financial totals. The two sums are in
  `totalsCurrency`; when it is `MIXED` (several currencies) or `NONE`, show `totalsByCurrency` instead. Drive the Resolve
  button from `availableActions.RESOLVE`; while a request is open it is `PENDING_APPROVAL` with `pendingApprovalRequestId`.

## 8. Test checklist for the UI

1. With the A3 flag off, every A3 screen shows UNAVAILABLE (503) and capabilities report `feature: 'UNAVAILABLE'`.
2. A MARKETING user gets 403 on `investors`. An INVESTMENT_MANAGER can list investors but gets 403 on `accounts/{id}`.
3. Activation is blocked until KYC is approved and the bank record is VERIFIED, and the blockers render.
4. Maker → 202 → the action shows PENDING_APPROVAL. Another staff member approves in Approval Center → the status
   changes. The maker cannot approve their own request.
5. A bank change by maker A, approved by checker B, can be verified by C. A and B see `VERIFIER_NOT_INDEPENDENT`.
6. Close is blocked with `PORTFOLIO_HAS_HOLDINGS` while holdings exist.
7. A deactivated investor cannot sign in to the investor app, and their sessions are revoked.
8. A stale If-Match gives 409; refetch and the retry succeeds.
9. Lists page correctly through `PageMeta`.
10. An ACTIVE account shows BANK_DETAILS_CHANGE blocked with `ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE`; after an approved
    suspension the change is available.
11. A role with `accounts.read` but without `bank-details.read` sees the account's bank summary as hidden (`redacted`).
12. A blocker code missing from the label map renders the fallback label.
13. A multi-currency portfolio shows per-currency lines and never one total.
