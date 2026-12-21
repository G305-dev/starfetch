# Emmanuel: Admin A8/A9 frontend / BFF handoff (contract frozen 21 December 2026)

**Contract:** `ADMIN_A8_A9_OPENAPI.json`, version `0.8.1-a8a9` (approval review revision). It contains 27 paths and 28 documented operations: 27 A8/A9 controller operations plus the existing shared A2 GET. The YAML copy inside the backend zip is the same document.
**Fixtures:** `ADMIN_A8_A9_FIXTURES.json` has 33 synthetic payloads (24 prior + nine review fixtures). Each one is validated against the contract.
**Earlier corrections (20 Dec, in 0.8.0-a8a9):**
- In the `INVESTMENT_ACCOUNT_REGISTER` report, the column `openedAt` is now `activatedAt`, because the source table has no opening date.
- `ApprovalRequest.action` (the 202 maker response) now lists the five A8/A9 actions. The first copy wrongly carried the A7 action list.
- **A6/A7 note (backend implementation, 20 Dec late):** support replies notify investors through A7, so the A7 notification event-type enum (`ADMIN_A6_A7_OPENAPI.json`) gained the value `SUPPORT_REPLY`. No other A6/A7 shape changed. If your A7 screens validate that enum strictly, accept the new value. Until an A7 `SUPPORT_REPLY` template is approved (readiness item A8-SUP-TEMPLATE), replies return `notification: "TEMPLATE_NOT_APPROVED"`.
- Blocked actions (closed ticket, exhausted retrievals, expired export) come back as `422 ACTION_BLOCKED` with the code in `context.blockers`, as listed in §1. Only grant redemption uses `409 CONFLICT`.
- Please use the files with the new checksums.

**Status:**
- The contract is frozen and published before the implementation is finished.
- The backend is being built against this exact file. A parity test fails if any controller drifts from it.
- Nothing is deployed. Every gate defaults to OFF.
- Do not call production for any of this.

> Scope reminder:
> - No changes to your existing screens are required for this to be safe. With all flags off, every route returns 503 `FEATURE_UNAVAILABLE`.
> - Build behind your own `PROPOSED_ROUTES_ENABLED=false` switch, exactly as with A2–A7.
> - The Next BFF ↔ Nest joint test is still pending on our side. Only a harness and plan exist; see §8.

## 1. Conventions (unchanged from A2–A7)

- **Paths and BFF:** paths are under `/api/v1/admin`. Every call is BFF-signed (SF-ADMIN-HMAC-V1) and carries `X-Request-ID`, the staff session cookie, and the CSRF echo on writes.
- **Envelopes:** success is `{data, meta}`; errors are `{error:{code,message,requestId,context?}}`. Responses use `Cache-Control: no-store`.
- **Timestamps:** UTC; display them in WAT.
- **Pagination:** `page` / `pageSize` (1–100, default 25).
  - **PII lists** (documents, access history, support tickets) return `hasMore` and **no `total`** (A0 §8).
  - Other lists return `total`.
- **Query parameters:** unknown or repeated parameters return `400 VALIDATION_FAILED`.
- **Buttons:** drive every button from `availableActions.*.state`: `AVAILABLE | DENIED | BLOCKED | PENDING_APPROVAL | UNAVAILABLE`. Never use role names.
- **Errors you must handle on every new screen:**

  | Status | Code | When |
  |---|---|---|
  | 503 | `FEATURE_UNAVAILABLE` | Gate off, or a prerequisite is missing (`context.feature`, `context.blockers`). Show "not available yet", never an error page. |
  | 404 | `RESOURCE_NOT_FOUND` | Also returned for documents, tickets and exports you are not entitled to. Existence is never revealed. |
  | 403 | `FORBIDDEN` | `context.requiredPermission` says which key is missing. |
  | 409 | `RESOURCE_VERSION_STALE` | Refetch and show the new version. |
  | 409 | `APPROVAL_ALREADY_PENDING` | Link to `context.approvalRequestId`. |
  | 409 | `CONFLICT` | Grant already redeemed or expired. |
  | 422 | `ACTION_BLOCKED` | Show each code in `context.blockers` (see the `A8A9Blocker` enum). |
  | 428 | `PRECONDITION_REQUIRED` | `If-Match` header missing. |

## 2. Maker-checker requests

There are five new A2 Approval Center actions:

| Action | Route | Maker key | Checker key |
|---|---|---|---|
| `DOCUMENT_DOWNLOAD` | `POST /documents/{documentId}/download-requests` | `documents.download.request` | `documents.download.approve` (Compliance) |
| `REPORT_EXPORT` | `POST /reports/exports` | `reports.export.request` + the report's `sourcePermission` | `reports.export.approve` (Compliance) |
| `AUDIT_EXPORT` | `POST /audit-logs/exports` | `audit.export.request` | `audit.export.approve` (Compliance) |
| `SETTINGS_GENERAL_CHANGE` | `POST /settings/change-requests` with `section: "general"` | `settings.general.manage` | `settings.change.approve` + a **different active Super Admin** |
| `SETTINGS_SECURITY_CHANGE` | `POST /settings/change-requests` with `section: "security"` | `settings.security.manage` | same as above |

**Flow (identical to the A3–A7 maker requests):**

1. For downloads and exports, **generate a UUID v4 in the client**: `requestId` / `exportId`. It is the target id, and its version is **0**.
   - For settings, the target id is the section name and the version is the section's `versionNo`.
2. Get a step-up from `POST /admin/governance/step-up` with:
   - `operation: governance.request.<ACTION>`;
   - `targetType` from the table in the contract (`document_download_request`, `report_export_job` or `admin_settings`);
   - `targetId`, `targetVersion`;
   - `payloadHash` = SHA-256 of the exact body bytes you will send.
3. POST the request with these headers: `Idempotency-Key`, `If-Match: "0"` (or the section etag), `X-SF-Step-Up`, and CSRF.
4. **202** returns the A2 `ApprovalRequest` view. Nothing happens until an independent checker approves it on the existing Approvals screen. **The existing Approval Center must render the authoritative review panel before enabling approval.**
5. If you retry with the same key and body, you get the same 202. If you reuse the key with a different body, you get `422 IDEMPOTENCY_KEY_REUSED`.

### Checker review — revision 0.8.1-a8a9 (candidate; not deployed)

Use the existing signed **GET `/api/v1/admin/approvals/{id}`**; `id` is the approval-request UUID, NOT the document/download request/export id. Requires the A2 governance gate, staff session and `approvals.read`. Lists and maker/decision responses are deliberately action-only. On the single GET, inspect `data.details.action` and the typed optional `data.details.review`. If missing, unavailable, malformed, or the action does not match the approval, never show/enable Approve. Do NOT infer review inputs from a client draft, target.displayName, list entry, generic GET or approval reason.

| action | review |
|---|---|
| DOCUMENT_DOWNLOAD | requestId, document (safe current metadata including opaque id/type/family/availability, subject reference), metadataBasis = CURRENT_ENTITLED_METADATA. No file bytes, storage keys, hashes or signed URLs. Both documents.read and current source entitlement are mandatory. The maker's entitlement is rechecked on approval as before. |
| REPORT_EXPORT | exportId, reportKey, parameters (empty = unfiltered, from inclusive/to exclusive). Catalogue describes the fixed column set; job does not exist until approved. |
| AUDIT_EXPORT | exportId, parameters (required from/to, optional action and actorStaffId). No audit rows or CSV content. |
| SETTINGS_GENERAL_CHANGE | section, baseVersionNo/baseSettings bound to the maker's version, currentVersionNo/currentSettings, proposedSettings, versionMatches, checkerEligibility. |
| SETTINGS_SECURITY_CHANGE | same fields with the typed security subsection. |

For settings, require `review.checkerEligibility.hasActiveSuperAdminAssignment === true` AND `hasRequiredApprovalPermission === true`, `versionMatches === true`, `viewer.canApprove === true`, status PENDING, independently re-fetched detail and correct checker/MFA/If-Match/Idempotency-Key. The booleans are computed server-side for the authenticated viewer, not the maker. A role name in browser state, staff display name or permission alone is not proof. The decision transaction rechecks an ACTIVE staff account, active assignment, effective permission, separation of duties, step-up and target version. Non-Super-Admin with permission may reject per existing A2 policy but cannot approve. Document review unavailable: 403 INDEPENDENT_ACTOR_REQUIRED (context.blockers APPROVAL_REVIEW_UNAVAILABLE). Settings non-SA approval: 403 INDEPENDENT_ACTOR_REQUIRED (context.blockers SUPER_ADMIN_CHECKER_REQUIRED). No privileges granted by this revision.

Display base vs proposed and actual current settings; if versionMatches is false disable approval and refetch (the decision engine closes moved versions STALE). On individual doc GET, show metadata as current, NOT a historical file snapshot. The approval’s immutable document identity is bound to the request. Use the standard A2 approve/reject endpoints and version/step-up binding; never send a second reviewer-supplied payload or make an approval based on missing details.

The nine `ApprovalDetail.*` synthetic fixtures in the updated fixture document are GET response **data** (wrap in the standard envelope in mocked transport). These fixtures include all five action types and denied/not-eligible/stale specimens. Speculative UI wiring is permitted in the isolated frontend only; await local restricted-role integration results before declaring completion.

## 3. Documents (`ADMIN_DOCUMENTS_ENABLED`, `ADMIN_DOCUMENT_DOWNLOADS_ENABLED`)

**Production expectation: the list is EMPTY and every detail returns 404.**
- The source KYC entitlement (the individual, verification and corporate review authorizers) is still **DenyAll**. We did not replace it.
- Staff can see a document only when the source entitlement grants it, *and* they hold the admin key.
- Please design the empty state: "No documents available — staff document access is not yet enabled."

**Screens:**
- **Register:** `GET /documents` with filters `family`, `availability`, `subjectId`.
  - The id is opaque: `ind_…`, `ver_…` or `corp_…`.
  - No file names, storage keys or hashes are ever returned.
- **Detail:** `GET /documents/{id}`.
  - Shows `availableActions.view` and `availableActions.requestDownload`.
  - Lists `myDownloadGrants`: your own approved grants that are waiting to be redeemed.
- **View:** `POST /documents/{id}/view` returns `{url, expiresAt, expiresInSeconds ≤ 60, disposition: "inline"}`.
  - Open the URL **immediately** in a new tab or an iframe.
  - **Never store, log, cache or forward the URL**, including in analytics or error reports.
- **Download:** request it (§2). After approval, a grant appears in `myDownloadGrants`.
  - Redeem it with `POST /documents/{id}/download-grants/{grantId}/redeem`. This returns an attachment URL valid for 60 s or less.
  - A grant is **redeemable once**, by the maker only, within `settings.general.downloadWindowMinutes` (15 or less; the database enforces this).
  - A second attempt or an expired grant returns `409 CONFLICT` with blockers `GRANT_ALREADY_REDEEMED` / `GRANT_EXPIRED`.
- **Access history:** `GET /documents/{id}/access-history`.
  - `URL_ISSUED` means a URL was handed out. It is **not** proof the file was downloaded. Label it exactly like that.
- **Do not promise:** watermarking (D-34 not approved; `watermark: "NOT_APPLIED"`) or retention (D-45; `retention: "NOT_CONFIGURED"`).

## 4. Support (`ADMIN_SUPPORT_ENABLED`)

- **No intake channel is approved (D-35).** `POST /support/manual-intake` always returns 503 with `D35_INTAKE_NOT_APPROVED`. Do not build a "create ticket" form. Production will have no tickets.
- **Categories and SLA are unknown (D-45).** `category` is always `null`; show it as "Uncategorised". `slaStatus` is always `"UNKNOWN"`. Do not show timers.
- **List:** `GET /support/tickets?status=&assignee=me|unassigned|<staffId>`.
- **Detail:** `GET /support/tickets/{id}` returns the investor-visible `messages` plus `events`.
  - **Internal notes are never in this payload.**
  - They have their own panel: `GET /support/tickets/{id}/internal-notes`, which needs `support.internal-notes.read`.
- **Reply:** `POST /support/tickets/{id}/responses` with headers `If-Match` (ticket etag) and `Idempotency-Key`, and body `{body, status?: AWAITING_INVESTOR | RESOLVED}`. Returns 201.
  - The response's `notification` field says whether the investor notification was `QUEUED` or `NOT_PRODUCED`, or `TEMPLATE_NOT_APPROVED` (an A7 template is needed first).
- **Assign:** `/assign` with body `{assigneeStaffId | null, reason}`.
- **Escalate:** `/escalate` with body `{level: TIER_2 | COMPLIANCE, reason}`. Both need `If-Match` and `Idempotency-Key`.
- **Add note:** `POST …/internal-notes` needs the **new** key `support.internal-notes.write`.
  - The key is catalogued but is in **no** role. Until someone grants it through an approved role-definition change, everyone sees `availableActions.addInternalNote.state = "DENIED"`.
- **No refunds, payments or money actions** exist in support.

## 5. Reports and audit exports (`ADMIN_REPORTS_ENABLED`, `ADMIN_AUDIT_LOGS_ENABLED`)

- **Catalogue:** `GET /reports/catalogue` returns 4 allow-listed reports:
  - `STAFF_DIRECTORY`, `APPROVAL_REQUESTS`, `INVESTMENT_ACCOUNT_REGISTER`, `NOTIFICATION_DELIVERY_SUMMARY`.
  - Each has fixed columns and `available`, which tells you whether you hold its source permission.
  - There are **no financial reports**; A6 keeps trial balance, balances and obligations.
- **Request:** §2 flow. Body `{exportId, reportKey, parameters: {from?, to?}, reason}`, with a window of 31 days or less.
  - Audit exports require `from` and `to` (bounded by `auditExportMaxRangeDays`) and may add an `action` / `actorStaffId` filter.
- **Status:** `GET /reports/exports/{id}` or `GET /audit-logs/exports/{id}`.
  - The record exists only **after approval**, starting as `QUEUED`. Before that, show the approval request.
  - States: `QUEUED → RUNNING → READY | FAILED`, and `READY → EXPIRED` after the retention period.
  - Exports are produced by an **operator-run worker**. There is no scheduler, so `QUEUED` can last until an operator runs it. Say so in the UI.
- **Retrieve:** `POST …/exports/{id}/retrievals` (CSRF) streams `text/csv` as an attachment.
  - Requester only, at most 3 times, before `expiresAt`.
  - Headers: `X-SF-Content-SHA256`, `X-SF-Retrievals-Remaining`.
  - **The BFF must stream the body straight through** without buffering it to disk or logging it.
- **Audit log viewer:** `GET /audit-logs` with filters, and `GET /audit-logs/verify` for chain status (`INTACT | BROKEN`).
- **CSV cells** beginning with `= + - @`, TAB or CR are prefixed with `'` (formula-injection protection). Do not strip it.

## 6. Dashboard (`ADMIN_DASHBOARD_ENABLED`)

`GET /dashboard/summary` always returns all 8 tiles.
- **Rendering by `status`:**
  - `AVAILABLE`: `value` is an exact count string, and `"0"` is a verified zero.
  - `UNAVAILABLE` (`FEATURE_OFF | PERMISSION_REQUIRED | NOT_RELEASED`) or `UNKNOWN` (`QUERY_TIMEOUT | SOURCE_ERROR`): `value` is `null`.
  - **Render "—" or "Not available", never 0.**
- **`financialPositions`** is always `UNAVAILABLE / NOT_RELEASED`. There are no monetary tiles, no A6, WHT or opening-balance figures, and `currency` is always null.

## 7. Settings (`ADMIN_SETTINGS_ENABLED`)

- `GET /settings` returns `general` and `security` sections. Each has `versionNo`, `etag`, `settings` and `pendingApprovalRequestId`, plus the read-only `floors`.
  - Version 0 means the code defaults.
- **Only enforced settings exist:**
  - General: `downloadWindowMinutes` 1–15, `exportRetentionHours` 1–72, `auditExportMaxRangeDays` 1–31.
  - Security: `idleTimeoutMinutes` 5–15, `absoluteTimeoutHours` 1–8.
  - Security settings can only **tighten** the floors. They apply at the next sign-in or idle slide, within a cache of 30 s or less.
  - MFA required and one session are fixed and shown read-only.
  - There are no secrets, flags, endpoints or free key/value pairs.
- **Changing a section:** §2 flow. Send the **complete** section (`SettingsChangeBody`) with `If-Match` = the section etag.
  - An identical body returns 422 `SETTINGS_UNCHANGED`.
  - The approver must be a **different active Super Admin**; otherwise the approve button shows `SUPER_ADMIN_CHECKER_REQUIRED`.
- `GET /settings/integration-status` returns coarse enums only:
  - Values: `CONFIGURED | NOT_CONFIGURED | DISABLED | MISCONFIGURED | NOT_INTEGRATED`.
  - Integrations: `documentStorage`, `exportStorage`, `exportWorker`, `email`, `kycStaffEntitlement`, `supportIntake`.
  - The key is `settings.integration.read`, matching your `proposed-routes.ts`.

## 8. BFF / Nest integration (pending, not a blocker for building)

- The backend has a real signed-HTTP test against Nest. A joint Next BFF ↔ Nest run has **not** been done.
- The backend zip includes a harness and plan (`docs/admin/A8A9_BFF_NEST_JOINT_TEST_PLAN.md`) for when you are ready.
- **Two BFF specifics:**
  1. The CSV retrieval endpoints return `text/csv`, not JSON. Pass the body through as-is.
  2. Signed document URLs must never pass through BFF logs.

## 9. Route → permission quick table

| Method | Path | Permission |
|---|---|---|
| GET | `/documents` | `documents.read` |
| GET | `/documents/{id}` | `documents.read` |
| POST | `/documents/{id}/view` | `documents.view` |
| GET | `/documents/{id}/access-history` | `documents.access-history.read` |
| POST | `/documents/{id}/download-requests` | `documents.read` (engine: `documents.download.request`) |
| POST | `/documents/{id}/download-grants/{grantId}/redeem` | `documents.download.request` |
| GET | `/support/tickets`, `/support/tickets/{id}` | `support.read` |
| POST | `/support/tickets/{id}/responses` | `support.respond` |
| POST | `/support/tickets/{id}/assign` | `support.assign` |
| POST | `/support/tickets/{id}/escalate` | `support.escalate` |
| GET | `/support/tickets/{id}/internal-notes` | `support.internal-notes.read` |
| POST | `/support/tickets/{id}/internal-notes` | `support.internal-notes.write` (new, ungranted) |
| POST | `/support/manual-intake` | `support.respond` (always 503: D-35) |
| GET | `/reports/catalogue` | `reports.read` |
| POST | `/reports/exports` | `reports.read` (engine: `reports.export.request`) |
| GET | `/reports/exports/{id}` | `reports.read` |
| POST | `/reports/exports/{id}/retrievals` | `reports.export.request` |
| GET | `/audit-logs`, `/audit-logs/verify` | `audit.read` |
| POST | `/audit-logs/exports` | `audit.read` (engine: `audit.export.request`) |
| GET | `/audit-logs/exports/{id}` | `audit.read` |
| POST | `/audit-logs/exports/{id}/retrievals` | `audit.export.request` |
| GET | `/dashboard/summary` | `admin.dashboard.read` (+ each tile's source key) |
| GET | `/settings` | `settings.read` |
| GET | `/settings/integration-status` | `settings.integration.read` |
| POST | `/settings/change-requests` | `settings.read` (engine: `settings.general.manage` / `settings.security.manage`) |

**Not in this contract:**
- `GET /security/monitor` from your proposed routes. Keep using the existing `GET /security/summary` and `GET /security/events`, both with `security.monitor.read`.
- No A8 path joins the A4/A5 15-route read-only allowlist.
