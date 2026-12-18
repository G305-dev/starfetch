# Admin A6 + A7 → Frontend Handoff (Emmanuel): Finance reads, Notifications, Campaigns, Inboxes

**Contract:** `ADMIN_A6_A7_OPENAPI.json` (version `0.6.0-a6a7`; the YAML is the same document). **Fixtures:** `ADMIN_A6_A7_FIXTURES.json` (95 fixtures; the same files are under `docs/admin/fixtures/a6a7/`).
**What changed versus 0.5.1:** `CONTRACT_CHANGE_LOG_0.5.1_TO_0.6.0-a6a7.md`. The A4/A5 0.5.1 contract is **unchanged, byte for byte**.

> **Status.** The backend is IMPLEMENTED and tested in a sandbox, but NOT DEPLOYED. Every gate defaults OFF, and no environment has them on.
> No frontend work or integration has been done or verified against this contract. Nothing in this document claims that it has.
> Where this handoff and the JSON contract differ, **the contract wins**. Please report the difference.

## 1. Transport (unchanged from A1–A5)

- **Admin routes:** browser → admin BFF (`/api/admin-gateway`) → backend `/api/v1/admin/...`. Requests are HMAC-signed by the BFF (`SF-ADMIN-HMAC-V1`) and carry the staff session cookie `__Host-sf_admin_session`.
- **Envelope:** `{ data, meta: { requestId } }` or `{ error: { code, message, fields?, context?, requestId } }`. Every response is `Cache-Control: no-store`, including denials.
- **Every write** carries `X-CSRF-Token`. The draft and maker writes also carry `Idempotency-Key` (`^[A-Za-z0-9_-]{16,64}$`), fresh per user intent and reused on retry.
- **Governed writes** also carry `If-Match: "<etag>"` and `X-SF-Step-Up: <token>`. §5 says which.
- Every resource has `etag = "\"<version>\""`. Send it back unchanged as `If-Match`.
- **Lists** are `{ items, page, pageSize, total }`, with pageSize ≤ 100 (inbox ≤ 50). **Unknown or repeated query parameters → 400** `VALIDATION_FAILED`, so send only the documented ones.
- **Money** (A6) is integer minor units as **decimal strings**. Use the existing `money()` helper and never `Number()`. `null` means "Not available", and **never zero**.
- **Dates and times:**
  - dates are `YYYY-MM-DD` and are UTC calendar dates;
  - timestamps are ISO-8601 UTC; display them in WAT;
  - `scheduledFor` must be UTC with a `Z` suffix (an offset such as `+01:00` returns 400), at least 300 s ahead and at most 90 days ahead.

### 1.1 BFF allowlist additions

These need a new, separate operation table, in the same pattern as `operations-a45.ts`; do not add rows to the A2/A3/A45 tables.
- **32 admin operations**, all under `/api/v1/admin`: the 3 A6 operations, the 21 notification operations and the 8 campaign operations. Each row is in `x-starfetch-route-matrix`, which gives: method, path, operationId, permission, selfService, feature, csrf, idempotencyKey, ifMatch, stepUp and approvalAction.
- **New path parameters:**
  - `accountId` (A6);
  - `templateId`, `versionId`, `requestId`, `deliveryId`, `messageId` (notifications);
  - `campaignId` (campaigns).
  - All are UUIDs.
- **New query vocabularies:**
  - trial balance: `currency` (required, `NGN`), `asOf`, `dateFrom`, `dateTo`;
  - obligations: `kind`, `dueState`, `currency`, `accountId`, `dueFrom`, `dueTo`;
  - templates: `category`, `audience`, `status`;
  - deliveries: `status`, `channel`, `requestId`;
  - inbox: `unreadOnly`;
  - all lists: `page`, `pageSize`.
- **New step-up operations** (the BFF step-up registry):
  - `governance.request.NOTIFICATION_TEMPLATE_APPROVE`, `governance.request.NOTIFICATION_SEND`, `governance.request.CAMPAIGN_APPROVE`, `governance.request.NOTIFICATION_RETRY`, `governance.request.NOTIFICATION_SETTINGS_CHANGE`;
  - `notifications.request.cancel`, `campaigns.request.cancel`, `campaigns.publish`.
  - The full list is `x-starfetch-step-up-operations`.
- **The staff inbox is self-service.** It needs no permission, only a valid staff session.
- **The investor inbox (3 routes, `/api/v1/me/notifications*`) is NOT an admin route.** It uses the investor bearer token and the existing investor CSRF (`sf_csrf` cookie = `X-CSRF-Token` header, origin check), i.e. the existing investor client and rewrite. Staff credentials are refused.

## 2. Feature availability (flags)

Each flag is on only with the exact value `approved-v1`. Any other value counts as off. All of them default OFF.

| Flag | Gates | When off |
|---|---|---|
| `ADMIN_FINANCIAL_LEDGER_ENABLED` (existing A5) | trial balance, account balances | 503 `FEATURE_UNAVAILABLE`, `context.feature = "FINANCIAL_LEDGER"` |
| `ADMIN_PRODUCTS_INVESTMENTS_ENABLED` (existing A4) | obligations | 503 `{feature: "PRODUCTS_INVESTMENTS"}` |
| `ADMIN_NOTIFICATIONS_ENABLED` | all `/admin/notifications/*`, including the staff inbox | 503 `{feature: "NOTIFICATIONS"}` |
| `ADMIN_CAMPAIGNS_ENABLED` | all `/admin/campaigns/*` (requires notifications to be on) | 503 `{feature: "CAMPAIGNS"}` |
| `INVESTOR_INBOX_ENABLED` | `/me/notifications*` | the **generic unknown-route 404** (`Cannot GET …`), before authentication. Treat it as "feature not present", not as an error. |
| `NOTIFICATION_EVENTS_ENABLED`, `NOTIFICATION_DISPATCH_ENABLED`, `NOTIFICATION_EMAIL_ENABLED` | backend only (event capture, worker, e-mail) | no API change. `GET /notifications/channels` shows them under `features` / `dispatcher`. |
| `MARKETING_DELIVERY_ENABLED` | **nothing** while D-37 is unresolved | publish stays 422 even when this flag is on |

- `ADMIN_A4A5_READ_ONLY_ENABLED` belongs to David's V2 patch, which is **not merged**. Under it, the 3 A6 routes answer 503.
- Show a per-section "not available" state, and do not hide the navigation. Fixtures: `getNotificationChannels.503.json`, `listCampaigns.503.json`, `listInvestorNotifications.404.json`.

## 3. A6 — finance reads (read-only; `finance.read` / `maturities.read`)

| Screen | Operation | Fixtures |
|---|---|---|
| Trial balance | `GET /finance/trial-balance?currency=NGN&asOf=YYYY-MM-DD`, or `&dateFrom=…&dateTo=…` (at most 731 days; never both modes; no future dates) | `getTrialBalance.200.AS-OF.json`, `.200.RANGE.json`, `.400.json`, `.403.json` |
| Account balances | `GET /finance/account-balances/{accountId}[?currency=NGN]` | `getAccountBalances.200.CONSISTENT.json`, `.200.NO-ACTIVITY.json`, `.200.INCONSISTENT.json`, `.404.json` |
| Obligations | `GET /obligations?…` | `listObligations.200.json`, `.400.json` |

### 3.1 Render rules
- **Trial balance:**
  - Render `accounts[]` (code, name, class, normal balance, opening balance (RANGE only), debit, credit, closing debit, closing credit) and `totals`.
  - `totals.balanced` is computed by the server. Show it as-is; do not recompute it with floating point.
  - Always show `basis` ("Posted journals only") and `externalOpeningBalances: NOT_RECORDED` ("Balances before the platform ledger are not included").
  - `controlChecks[]`: `MATCH`, `MISMATCH`, or `NOT_APPLICABLE` when `includesAllPostedJournals` is false. NOT_APPLICABLE is not an error.
- **Account balances:** one row per currency.
  - `CONSISTENT`: show posted cash, reserved, available and posted principal, using the labels and definitions from `definitions`.
  - `NO_ACTIVITY`: every figure is `"0"`, so show zeros.
  - `INCONSISTENT`: **every figure is `null`**. Show "Balance cannot be stated — finance review needed" and the `mismatches[]` codes. **Never** show `evidence` numbers as the balance.
  - `available + reserved = postedCash`. Reserved money is still inside posted cash, so do not subtract it twice.
- **Obligations:**
  - `dueState` is derived by the server: UPCOMING, DUE, OVERDUE (with `daysOverdue`), SETTLED, REDEEMED, ROLLED_OVER or NOT_PAYABLE.
  - `countsByDueState` gives the tab counts; it ignores the `dueState` filter.
  - `amountMinor: null` with `amountStatus: UNAVAILABLE` means "Not available".
  - `amountBasis = SEE_INTEREST_SCHEDULE_ESTIMATE` means link to the 0.5.1 interest schedule.
  - `pendingRequests[]` links open approvals.
  - `gracePolicy` is `null` (no grace period is approved).

## 4. A7 — screens and operations

### 4.1 Channels and settings (`notifications.read`)
- `GET /notifications/channels` returns a channel table and three summaries.
  - **Channels:**
    - IN_APP: `AVAILABLE`, with `strongestState` READ;
    - EMAIL: `AVAILABLE`, `DISABLED`, `NOT_CONFIGURED` or `MISCONFIGURED`, with `strongestState` ACCEPTED;
    - SMS and PUSH: always `UNSUPPORTED`.
    - Show each `note` verbatim.
  - **`features`:** includes `marketingDelivery: "BLOCKED"` and `marketingBlocker: "D-37_CONSENT_STANDARD_UNRESOLVED"`.
  - **`dispatcher`:** a health summary.
- `GET /notifications/settings`:
  - The response has `versionNo`, with `isDefault` true when it is 0, and `etag = "\"<versionNo>\""`.
  - To change the settings, see §5: `NOTIFICATION_SETTINGS_CHANGE`, body `{ settings: <full NotificationSettings>, reason }`, with `If-Match` = the settings etag.
  - Defaults are in `x-starfetch-default-settings`.
  - `allowedLinkHosts` limits CTA links; a host outside it returns 400 with `context.allowedLinkHosts`.

### 4.2 Templates (`notifications.read`; `notifications.templates.manage` to draft)
- List and detail:
  - `GET /notifications/templates`;
  - `GET /notifications/templates/{templateId}`, which returns `versions[]` newest first, at most one DRAFT, and `activeVersion` (the APPROVED one).
- Create: `POST /notifications/templates` with `{ templateKey, name, category, content }` → **201**.
- New draft version: `POST /templates/{templateId}/versions` with `{ content }` → **201**.
- `content` is `{ channels, inAppTitle, inAppBody, variables, subject?, bodyText?, ctaUrl? }`. The limits are in `x-starfetch-limits`, and the allowed variables are in `x-starfetch-template-variables`.
- **Event templates** (`system: true`, `eventType` set) are produced by the system. A new version changes their wording only; the event's variables are kept.
- A second open draft returns 422 `TEMPLATE_VERSION_NOT_DRAFT`, and a retired template returns 422 `TEMPLATE_RETIRED`.
- Buttons: `availableActions.draftVersion` and `availableActions.requestApproval`.
- To approve a version: §5 `NOTIFICATION_TEMPLATE_APPROVE` at `POST /notifications/template-versions/{versionId}/approval-requests`, with `If-Match` = the **template** etag.

### 4.3 Manual notifications (`notifications.read`; `notifications.compose` to draft)
- List: `GET /notifications/requests?status=`.
- Create: `POST /notifications/requests` with `{ name, templateVersionId, purpose (8–500), audience, channels, variables?, scheduledFor? }` → **201** DRAFT.
- `templateVersionId` must be an APPROVED version of an investor **TRANSACTIONAL** template that is not an event template; otherwise the response is 422 `TEMPLATE_CATEGORY_MISMATCH`.
- Buttons: `availableActions.edit`, `.submit` and `.cancel` (campaigns also have `.publish`).
- **PATCH replaces the whole draft version.** Send every required field (`templateVersionId, purpose, audience, channels`), with `If-Match` = the request etag. A partial body returns 400. The response's version is the If-Match version + 1.
- `audience` is **one** of:
  - `{kind: ALL_INVESTORS}`;
  - `{kind: ACCOUNT_STATUS, statuses[1–4]}`;
  - `{kind: ACCOUNTS, accountIds[1–100]}`;
  - `{kind: INVESTORS, userIds[1–100]}`.
  - There are no address lists or free filters. The server canonicalises the rule.
- Audience preview: `GET /requests/{id}/audience-preview` → `{ eligibleCount, recipientCap, exceedsCap, description, asOf }`. It is a count only; **no recipient names or e-mails** are ever returned.
- **In a DRAFT**, the requested time is `currentVersion.scheduledFor`. The top-level `scheduledFor` and `approvedAt` stay `null` until approval.
- Send: §5 `NOTIFICATION_SEND`.
- Cancel: `POST /requests/{id}/cancel` with `{ reason }`, requiring `notifications.schedule`, step-up `notifications.request.cancel` and If-Match. It returns **200**. Cancel is `UNAVAILABLE` once the request is COMPLETED or CANCELLED.
- **Dispatch progress:** `dispatch` = `{ startedAt, completedAt, recipientCount, recipientLimit, hold }`.
  - `hold` is non-null when the worker paused safely. The values are `REQUEST_VERSION_MISSING`, `AUDIENCE_EXCEEDS_CAP` and `RECIPIENT_CAP_REDUCED` (`x-starfetch-dispatch-hold-reasons`).
  - Show "Paused: <reason>"; the request then needs a decision by staff.
  - Fixtures: `getNotificationRequest.200.DISPATCHING-HOLD.json`, `.200.COMPLETED.json`, `.200.CANCELLED-HOLD.json`.
- `deliveryCounts` gives a count per delivery status.

### 4.4 Deliveries (`notifications.read`)
- List and detail:
  - `GET /notifications/deliveries?status&channel&requestId`;
  - `GET /deliveries/{id}`, which includes `attempts[]`.
- **Always show `statusLabel` verbatim.** It comes from `x-starfetch-delivery-status-labels`. Most importantly:
  - EMAIL `ACCEPTED` = "Accepted by mail server (not a delivery confirmation)". **Never** say "delivered" for e-mail.
  - `UNCERTAIN` = "Outcome unknown (needs review; never retried automatically)".
- `SUPPRESSED` always comes with a `suppressionReason`: EMAIL_NOT_VERIFIED, MARKETING_CONSENT_MISSING, MARKETING_DELIVERY_BLOCKED, RECIPIENT_INELIGIBLE, REQUEST_CANCELLED, STAFF_EMAIL_UNSUPPORTED or TEMPLATE_CHANNEL_UNAVAILABLE.
- Retry: §5 `NOTIFICATION_RETRY`, with `If-Match` = the delivery `generation`. Drive the button from `availableActions.requestRetry`. For example, it is `UNAVAILABLE` with `DELIVERY_NOT_RETRYABLE` for a terminal success.
- **Recipient data is redacted.** `recipient` is only `{ kind: INVESTOR | STAFF, id }`. No name, e-mail address or message body appears in the delivery views. Resolve a person only through the existing permission-checked A3 / A2 screens.

### 4.5 Staff inbox (self-service; no permission)
- `GET /notifications/inbox?unreadOnly=`.
- `GET /notifications/inbox/unread-count` → `{ unread, asOf }`.
- `POST /notifications/inbox/{messageId}/read` takes CSRF only (no Idempotency-Key) and returns `{ id, read: true, readAt }`.
- Another staff member's message returns 404.

### 4.6 Campaigns (`campaigns.read`; `campaigns.draft` to draft)
- List: `GET /campaigns`.
- Create: `POST /campaigns` with `{ name, objective, templateVersionId (an APPROVED investor MARKETING template, else 422 TEMPLATE_CATEGORY_MISMATCH), purpose, audience, channels, variables?, scheduledFor?, productId? }` → **201**.
- `PATCH /campaigns/{id}` follows the full-version rules in §4.3, including the audience preview.
- Approve: §5 `CAMPAIGN_APPROVE`.
- Cancel: `POST /campaigns/{id}/cancel`, requiring `campaigns.publish` and step-up `campaigns.request.cancel`.
- **Publish is always blocked.** `POST /campaigns/{id}/publish` → 422 `ACTION_BLOCKED`, `blockers: ["MARKETING_DELIVERY_BLOCKED"]` (fixture `publishCampaign.422.json`). `availableActions.publish.state` is `BLOCKED` or `DENIED`, and **never AVAILABLE**. Show "Marketing delivery is blocked until the consent standard (D-37) is approved". Do not offer a workaround.

### 4.7 Investor inbox (investor app, NOT admin)
- `GET /me/notifications?unreadOnly=` (pageSize ≤ 50) returns `InboxItem` = `{ id, category, title, body, ctaUrl, createdAt, read, readAt }`.
- `GET /me/notifications/unread-count`.
- `POST /me/notifications/{messageId}/read`:
  - requires investor CSRF;
  - is limited to **120 per 60 s per user**; past that it returns 429 `RATE_LIMITED` with `context.retryAfterSeconds`;
  - returns 404 for another investor's message.
- Only users with the INVESTOR role are accepted; a staff session or token is refused.

## 5. Maker requests (202) and step-up (A2 flow, unchanged)

| Action | Route | Body | If-Match | Maker | Checker |
|---|---|---|---|---|---|
| NOTIFICATION_TEMPLATE_APPROVE | `POST /notifications/template-versions/{versionId}/approval-requests` | `{reason}` | template etag | notifications.templates.manage | notifications.approve |
| NOTIFICATION_SEND | `POST /notifications/requests/{id}/approval-requests` | `{reason}` | request etag | notifications.compose | notifications.approve |
| CAMPAIGN_APPROVE | `POST /campaigns/{id}/approval-requests` | `{reason}` | campaign etag | campaigns.draft | campaigns.approve |
| NOTIFICATION_RETRY | `POST /notifications/deliveries/{id}/retry-requests` | `{reason}` | delivery generation | notifications.retry.request | notifications.approve |
| NOTIFICATION_SETTINGS_CHANGE | `POST /notifications/settings/change-requests` | `{settings, reason}` | settings versionNo (0 = defaults) | notifications.settings.manage | settings.change.approve |

1. Build the body and **freeze the exact bytes**. `reason` must be 8–2000 characters and a full sentence.
2. `POST governance/step-up { operation: "governance.request.<ACTION>", targetType, targetId, targetVersion, payloadHash }`. Take the binding from the resource's `availableActions.<key>.stepUp`:
   - `submit` for a request or campaign;
   - `requestRetry` for a delivery;
   - `requestApproval` for a template;
   - `requestChange` for settings.

   When `stepUp` is `null`, the action is not available now. A step-up for a superseded version is refused immediately with 409 `RESOURCE_VERSION_STALE`.
3. `POST auth/step-up/verify` → the token.
4. Send the request with `X-SF-Step-Up`, `If-Match`, `Idempotency-Key` and `X-CSRF-Token`, using exactly the hashed bytes.
5. **202** returns the A2 `ApprovalRequest` with `status: PENDING`. Show "Submitted for approval", **never "sent" or "done"**.
   - A second request while one is pending returns 409 `APPROVAL_ALREADY_PENDING` with `context.approvalRequestId`; link to it.

**Approval Center:** use only the existing A2 screen.
- The A7 approval `details` is **only `{ action }`**. No template text, audience or settings are copied into the approval.
- Show the action label, `target.displayName` (request reference or template key) and a link to the A7 resource, so the checker reviews the content there.
- Checker ≠ maker; otherwise `viewer.blockedReason = SELF_APPROVAL`.

**Direct actions (no approval):** cancel a request or campaign, and publish (always blocked). They use step-up `notifications.request.cancel`, `campaigns.request.cancel` or `campaigns.publish` against the resource's own binding.

## 6. Errors

| Status | Codes | UI |
|---|---|---|
| 400 | `VALIDATION_FAILED` (`fields`) | inline field errors |
| 401 | `UNAUTHENTICATED` | the existing session-expired flow |
| 403 | `FORBIDDEN`, `CSRF_VALIDATION_FAILED`, `STEP_UP_REQUIRED` | "You do not have access" / restart step-up |
| 404 | `NOT_FOUND` | not found (also used for other users' inbox items) |
| 409 | `RESOURCE_VERSION_STALE` (`currentVersion`), `APPROVAL_ALREADY_PENDING` (`approvalRequestId`) | refetch and review again / link to the pending request |
| 422 | `ACTION_BLOCKED` (`blockers: A7Blocker[]`) | show a label for each blocker code; unknown codes get a safe fallback label |
| 428 | `PRECONDITION_REQUIRED` | a client bug: If-Match was missing |
| 429 | `RATE_LIMITED` (`retryAfterSeconds`) | investor mark-read only |
| 503 | `FEATURE_UNAVAILABLE` (`feature`) | the section is not available |

The A7 blocker codes are the 19 listed in `components.schemas.A7Blocker`.

## 7. Fixtures and synthetic testing

- **Every fixture was captured from a real HTTP response.** The runs used the backend restricted-role sandbox: a native disposable PostgreSQL, synthetic staff, synthetic investors and a synthetic ledger. Each response was validated strictly against the contract, and then checked semantically by `check-a6a7-fixtures.py`. The checks cover money equations, null-versus-zero, etag/version, label tables, the D-37 block and approval redaction; 19 malformed fixtures are rejected by its self-test.
- Each fixture is `{ operation, operationId, status, variant, description, request: { path, headers, body }, response, cacheControl }`. **Header values are placeholders** (`<csrf-token>`, `<step-up-token>`, `<idempotency-key>`). IDs, timestamps and hashes are real values from the synthetic run, so they are internally consistent.
- Coverage:
  - all 35 operations have a 2xx fixture, except `publishCampaign`, whose fixture is its 422;
  - there are also 403, 404, 409, 422, 428, 429 and 503 examples.
  - The per-operation list is in `ADMIN_A6_A7_FIXTURE_MATRIX.md`.
- **No real e-mail was sent.** SMTP was a synthetic fake transport, and no production systems or credentials were used.

## 8. Not supported, and policy blockers (do not build around them)

- **Marketing (D-37):** campaign publication and delivery are blocked, as are marketing consent capture and marketing e-mail.
- **SMS and PUSH:** unsupported. E-mail delivery and read receipts are **not available**: ACCEPTED is the strongest e-mail state.
- **Maturity reminders:** the lead time is not approved (`maturityReminderLeadDays: null`). `SUPPORT_REPLY`, `REPORT_READY` and `MATURITY_REMINDER` events are declared but not produced.
- **Grace period on obligations:** not approved (`gracePolicy: null`).
- **FX / multi-currency:** not supported; NGN only, one currency per response.
- **A6 under read-only inspection:** not exposed. That would be separate, reviewed work.
