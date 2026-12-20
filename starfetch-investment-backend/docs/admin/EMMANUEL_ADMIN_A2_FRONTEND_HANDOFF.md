# Admin A2 → Frontend Handoff (Emmanuel): Staff Governance, Approval Center, Recovery

**Contract revision:** 1.2.0-a2-ops (18 December 2026; A4/A5 operational closeout — role-editor effective-version binding, see §6.4). Previous revision: 1.1.1-a2-ir (4 December 2026; documentation reconciliation against the independent recovery correction source).

> **1.2.0-a2-ops (role editor concurrency, additive + one deliberate tightening).** `GET roles/{roleKey}` adds
> `effectiveVersion`, `effectivePermissions` and `readAt`. `POST roles/{roleKey}/definition-changes` accepts
> `expectedEffectiveVersion`; it is **required** when the new list removes a currently effective permission or defines a
> role for the first time (otherwise `428`), and a stale value is `409 ROLE_EFFECTIVE_VERSION_STALE`. Pure additions
> without the field keep working. Details and the exact editor behaviour: §6.4.

**Backend status:** implemented and sandbox-tested; local Windows compatibility and restricted-role security verification remain pending. A1 production release gates are **off**; A2 is not deployed. Production activation is not approved.
> **A2-IR correction (independent recovery authorization).** One eligible Super Admin can now authorize the recovery of
> **another** recovery-restricted staff member directly, without a second approver and without the emergency path:
> `POST staff/{id}/recovery-authorization` (§6.2). Additive changes only: one new route, a new `availableActions` key
> `STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION`, `decisionMode` + `authorizer` on approval views, a `decisionMode` list
> filter, a `independentRecoveryAuthorization` capabilities block and two error codes. Every other flow is unchanged.

**Machine-readable contract:** `docs/admin/ADMIN_A2_GOVERNANCE_OPENAPI.yaml` (30 operations, regenerate with
`python3 docs/admin/tools/gen-a2-openapi.py <out>`). A1 contract (auth, MFA, sessions) is unchanged.

**Do not redesign.** Keep the existing admin design system and the **18 sidebar sections** in
`lib/admin/navigation.ts`, in this order: dashboard, approvals, users, kyc, documents, support, investments, portfolios,
products, maturities, transactions, finance, reports, campaigns, notifications, staff, audit-logs, settings (plus the
existing `security` page). A2 fills **approvals**, **staff**, organization-wide monitoring within **audit-logs** (Audit Logs & Security Monitoring), and the existing **invitation** flow. The existing personal **security** page remains separate and retains A1 personal security functionality. No extra sidebar item or redesign; every other section stays as it is.

## 1. Transport (unchanged from A1)

All calls go **browser → admin BFF (Next.js server) → backend**. The BFF signs every request (`SF-ADMIN-HMAC-V1`,
headers `x-sf-admin-*`, including `x-sf-admin-content-sha256` = SHA-256 of the exact body bytes it forwards). The browser
never sees the BFF keys. Responses: `{ data: … }` on success; `{ error: { code, message, context?, requestId } }` on
failure. Responses are `Cache-Control: no-store`. Never log bodies.

Headers the UI/BFF must forward on governance mutations:

| Header | Rule |
|---|---|
| `X-CSRF-Token` | the admin CSRF token (A1) on every POST |
| `Idempotency-Key` | 16–64 chars `[A-Za-z0-9_-]`, new per user intent; reuse it on network retry. Reuse with a different body → `422 IDEMPOTENCY_KEY_REUSED` |
| `If-Match` | `"<version>"` of the target (staff `version`, role definition version, or approval request `etag`). Missing or unparsable → `428 PRECONDITION_REQUIRED`; outdated → `409 RESOURCE_VERSION_STALE` (refetch, show "changed by someone else") |
| `X-SF-Step-Up` | step-up token bound to the operation, target, version and **body hash** (§3) |

## 2. Feature availability and capabilities

`GET /api/v1/admin/governance/capabilities` (always available to a signed-in staff member):
```json
{ "data": { "governance": "ENABLED|UNAVAILABLE", "emergencyRecovery": "ENABLED|DISABLED", "credentialDelivery": "OPERATOR_CLI",
  "independentRecoveryAuthorization": { "allowed": true, "reason": null, "decisionMode": "INDEPENDENT_AUTHORIZATION", "requiredRole": "SUPER_ADMIN",
    "requiredPermissions": ["staff.mfa.reset.request", "staff.mfa.reset.approve"], "stepUpOperation": "governance.recovery.authorize" },
  "permissions": ["staff.read", "approvals.read", …],
  "actions": { "STAFF_INVITE": { "request": true, "decide": false, "makerPermission": "staff.invite", "checkerPermission": "staff.permissions.approve" }, … } } }
```
- `governance: UNAVAILABLE` → show the section shell with an "Available after approval" empty state; every other A2 route
  returns `503 FEATURE_UNAVAILABLE {feature: "STAFF_GOVERNANCE"}`.
- Show/hide buttons from `actions[*].request` / `decide`; the backend re-checks everything (never trust the UI).
- `independentRecoveryAuthorization.allowed` = the viewer could authorize a recovery of someone else (`reason`
  `NOT_SUPER_ADMIN` / `MISSING_PERMISSION` otherwise). Per staff member, use `availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION` (§6.1).

## 3. Step-up flow (maker requests, approve/reject and independent authorization)

1. Build the exact JSON body you will send (e.g. `{"roleKey":"MARKETING","reason":"…"}`) and compute
   `payloadHash = sha256_hex(bodyBytes)`. Send **byte-identical** bytes later.
2. `POST /api/v1/admin/governance/step-up` `{ operation, targetType, targetId, targetVersion, payloadHash }` →
   `{ challengeId, challengeExpiresAt, methods: ["totp"] }`.
   - Requests: `operation = "governance.request.<ACTION>"`; `targetType` `staff_account` (id = staffId, version = staff
     version), `staff_directory`/`invite`/0 for invitations, `staff_role`/roleKey/latest version for definition changes.
   - Decisions: use `viewer.stepUp.approve|reject` from the approval view (`admin_approval_request`, id, version).
   - Independent recovery authorization (§6.2): `operation = "governance.recovery.authorize"`, `staff_account`, staffId,
     staff version — exactly `availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION.stepUp`. Only an eligible authorizer
     can start it (`403 FORBIDDEN` otherwise; own account → `400`).
3. Ask for the TOTP code → `POST /api/v1/admin/auth/step-up/verify` `{ challengeId, code }` → `{ stepUpToken, expiresAt }`.
4. Send the mutation with `X-SF-Step-Up: <stepUpToken>` + `Idempotency-Key` + `If-Match` (new invitations omit If-Match).

Exceptions: step-up initiation itself only requires CSRF and the binding body; cancellation requires CSRF and If-Match, not step-up or an idempotency key. The current cancellation service does not implement idempotent replay; refetch before retrying after an uncertain result.

Errors: own account → `400 VALIDATION_FAILED` at step-up; no maker permission → `403 FORBIDDEN`; not an eligible checker →
`403 FORBIDDEN`; missing/expired/mismatched token → `403 STEP_UP_REQUIRED` / `STEP_UP_INVALID` (restart the step-up; the
body must not change between steps).

## 4. Endpoints (prefix `/api/v1/admin`)

| Method / path | Permission | Body | Result |
|---|---|---|---|
| GET `staff` `?search&status&role&page&pageSize` | `staff.read` | — | paged list (`items`, `page`, `pageSize`, `total`) |
| GET `staff/{id}` | `staff.read` | — | `id, displayName, email, status, version, etag, bootstrapIdentity, createdAt, activatedAt, suspendedAt, offboardedAt, lastLoginAt, passwordChangedAt, temporarilyLocked, roles[], mfa{enrolled, factors[], unusedRecoveryCodes}, invitation{state, expiresAt, revokeReason, createdAt}\|null, credentialTicket{id, purpose, status, expiresAt, issuedAt}\|null, recovery{restricted:true, recoveryAuthorizationId, status, restrictedAt, approvedAt}\|{restricted:false}, liveSessions, pendingApprovals[{id, action, createdAt, expiresAt}], availableActions` (see §6.1). The **list** row uses the flat boolean `recoveryRestricted`; the **detail** uses `recovery.restricted` |
| GET `staff/{id}/sessions` | `staff.sessions.read` | — | sessions (no tokens) |
| GET `staff/{id}/history` | `staff.read` | — | audit-derived history |
| GET `staff/{id}/effective-permissions` | `staff.read` | — | resolved permissions |
| POST `staff/invitations` | `staff.invite` | `{email, displayName, roleKeys[1–3], reason}` | `202` approval request |
| POST `staff/{id}/invitation/reissue` · `/invitation/revoke` | `staff.invite` | `{reason}` | `202` |
| POST `staff/{id}/suspend` · `/reinstate` · `/offboard` | `staff.suspend.request` · `staff.reinstate.request` · `staff.offboard.request` | `{reason}` | `202` |
| POST `staff/{id}/sessions/revoke` | `staff.sessions.revoke.request` | `{reason}` | `202` |
| POST `staff/{id}/mfa-reset` | `staff.mfa.reset.request` | `{identityVerification:{method, reference}, reason}` | `202` |
| POST `staff/{id}/recovery-review` | `staff.mfa.reset.request` | `{recoveryAuthorizationId, identityVerification:{method, reference}, reason, emergency?}` | `202` (see §6) |
| POST `staff/{id}/recovery-authorization` | `staff.mfa.reset.approve` **and** `staff.mfa.reset.request`, role SUPER_ADMIN, ACTIVE, unrestricted, authenticator enrolled | `{recoveryAuthorizationId, identityVerification:{method, reference}, identityVerified: true, reason}` + `If-Match` staff etag | **`200`** approval view, executed, `decisionMode: "INDEPENDENT_AUTHORIZATION"`, `authorization: "INDEPENDENT"` (see §6.2) |
| POST `staff/{id}/roles/grant` · `/roles/revoke` | `staff.role.assign.request` | `{roleKey, reason}` | `202` |
| GET `roles` · `roles/{roleKey}` | `staff.read` | — | definitions + versions + status; `roles/{roleKey}` also `latestVersion`, `etag` (latest), `effectiveVersion`, `effectivePermissions[]`, `readAt` (1.2.0, §6.4) |
| POST `roles/{roleKey}/definition-changes` | `staff.role.assign.request` | `{permissions[], reason, expectedEffectiveVersion?}` (§6.4) | `202` |
| GET `permissions` | `staff.read` | — | catalogue (grantable flag) |
| GET `approvals` `?status&action&targetStaffId&mine=made|decided&decisionMode=MAKER_CHECKER|INDEPENDENT_AUTHORIZATION&page&pageSize` | `approvals.read` | — | paged approval views (independent authorizations have no checker: they appear under `mine=made` for the authorizer) |
| GET `approvals/{id}` | `approvals.read` | — | approval view |
| POST `approvals/{id}/approve` | route: `approvals.read`; then the checker permission of the request (`staff.permissions.approve`, or `staff.mfa.reset.approve` for MFA reset/recovery) | `{reason, identityVerified?}` (`identityVerified:true` required for MFA reset / recovery) | `200` view (executed) |
| POST `approvals/{id}/reject` | route: `approvals.read`; then the checker permission | `{reason}` | `200` |
| POST `approvals/{id}/cancel` | route: `approvals.read`; maker only | `{reason?}` (send `{}` if omitted) | `200` (no step-up or required idempotency key) |
| GET `security/events` `?category&outcome&staffId&from&to&page&pageSize` | `security.monitor.read` | — | events; categories FAILED_AUTH, MFA_RESETS, RECOVERY, SESSION_REVOCATIONS, PERMISSION_CHANGES, INVITATIONS, STATUS_CHANGES, MAKER_CHECKER (unknown category → 400); `from`/`to` ISO-8601 UTC with `Z`; `staffId` UUID |
| GET `security/summary` | `security.monitor.read` | — | counts per category |

`reason`: 8–2000 characters, required for maker requests, approve/reject and independent authorization; optional for cancellation. `identityVerification.method`: `VIDEO_CALL`, `IN_PERSON`,
`CALLBACK_REGISTERED_PHONE`, `LINE_MANAGER_ATTESTATION`; `reference`: 3–120 chars, a case/ticket reference, **not**
personal data. Role keys: `SUPER_ADMIN`, `OPERATIONS`, `COMPLIANCE`, `FINANCE`, `INVESTMENT_MANAGER`, `MARKETING`, `AUDITOR`.

## 5. Approval view (render exactly from these fields)

`id, action, status, version, etag, emergency, decisionMode, target{type,id,staffId,displayName,version}, maker{kind,staffId|authorityId,displayName},
checker, authorizer, requiredMakerPermission, requiredCheckerPermission, reason, decisionReason, staleReason, details (safe payload),
authorityNotBefore, createdAt, expiresAt, decidedAt, executedAt, executionResult,
viewer{canApprove, canReject, canCancel, blockedReason, stepUp{approve, reject}}`.

- `decisionMode`: `MAKER_CHECKER` (two people: maker + `checker`) or `INDEPENDENT_AUTHORIZATION` (one Super Admin:
  `authorizer{kind:"STAFF", staffId, displayName}`, `checker: null`, status `APPROVED`, `decidedAt = executedAt = createdAt`,
  never pending). Label it **"Independently authorized by <authorizer>"** — never "Approved by" and never as a second approver.
- Statuses: `PENDING`, `APPROVED`, `REJECTED`, `CANCELLED`, `EXPIRED`, `STALE` (target changed before execution:
  show `staleReason`, offer "create a new request").
- `blockedReason` → UI copy: `SELF_APPROVAL` "You made this request", `AFFECTED_PARTY` "This request concerns you",
  `MISSING_PERMISSION` "Needs <requiredCheckerPermission>", `NOT_PENDING`, `EMERGENCY_AUTHORITY_REQUIRED` "Approved by an
  independent recovery authority outside the portal", `ROLE_CO_BENEFICIARY` "You hold this role; another approver is needed".
- Pending TTL 72 h (emergency 7 days). Show `expiresAt` and, for emergency, `authorityNotBefore` (cool-off end).
- Never show approve/reject when `canApprove`/`canReject` is false; the backend would refuse (`403 SELF_APPROVAL_FORBIDDEN`,
  `403 AFFECTED_PARTY_FORBIDDEN`, `403 FORBIDDEN`) and audits the attempt.

## 6. Staff detail states and recovery

| State | Display | Actions |
|---|---|---|
| `ACTIVE` | normal | suspend, sessions revoke, MFA reset, role grant/revoke, offboard |
| `INVITED` / `PENDING_MFA` (statuses: INVITED, PENDING_MFA, ACTIVE, SUSPENDED, OFFBOARDED); `invitation.state` OPEN / ACCEPTED_PENDING_MFA / COMPLETED / EXPIRED / REVOKED | "Invitation approved – credentials are issued by the operator" (`credentialDelivery: OPERATOR_CLI`) | reissue, revoke |
| `SUSPENDED` / `OFFBOARDED` | badge | reinstate (if suspended) |
| `recovery.restricted: true` (list: `recoveryRestricted`) | red banner "Recovery review required – sign-in blocked"; after authorization (`recovery.status` APPROVED, `recovery.decisionMode`) "Recovery authorized – waiting for new password and authenticator" | **Authorize recovery** (§6.2) when that action is AVAILABLE, else **Request recovery** |
| pending request exists | "Pending approval" link to the request | cancel (maker) |

### 6.1 `availableActions` (drive every action button from this, never from the role name)

`availableActions` is an object keyed by staff action name. Each value is `{state, reason?, approvalRequestId?, requiredPermission, stepUp?}`:

| `state` | Meaning | UI |
|---|---|---|
| `AVAILABLE` | the viewer may request it now; `stepUp` = `{operation, targetType:"staff_account", targetId, targetVersion}` to send to `governance/step-up` (+ `payloadHash` of the exact body) | enabled button |
| `DENIED` | `reason` `OWN_ACCOUNT` or `MISSING_PERMISSION` | hide (or disabled with tooltip) |
| `PENDING_APPROVAL` | a request already exists: `approvalRequestId` | link "Pending approval" |
| `UNAVAILABLE` | precondition fails; `reason` is the backend error code (e.g. `INVALID_STATE`, `LAST_SUPER_ADMIN_PROTECTED`) | disabled with reason |
| `RECOVERY_RESTRICTED` | blocked while the account awaits recovery review | disabled; show the recovery banner |

Extra key `STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION` (A2-IR) — same shape plus `requiredPermissions[]` and
`decisionMode: "INDEPENDENT_AUTHORIZATION"`. `DENIED` reasons: `OWN_ACCOUNT`, `NOT_SUPER_ADMIN`, `MISSING_PERMISSION`;
`UNAVAILABLE` reasons: `NOT_UNDER_RECOVERY_REVIEW`, `RECOVERY_ALREADY_AUTHORIZED`, `TARGET_NOT_ACTIVE` (e.g. suspended:
use the two-person **Request recovery**); `PENDING_APPROVAL` = a two-person recovery request is pending (decide or cancel it first).

Request recovery (`recovery-review`, two-person):
- Standard: `emergency` omitted/false. If no other staff can approve → `409 NO_ELIGIBLE_CHECKER` with
  `context.emergencyRecovery: "AVAILABLE" | "DISABLED"` and `context.independentAuthorization: "AVAILABLE" | "UNAVAILABLE"`
  (+ `independentAuthorizers`). If `independentAuthorization` is AVAILABLE, offer **Authorize recovery** (§6.2) — that is the
  normal path when one Super Admin remains. Otherwise, if `emergencyRecovery` is AVAILABLE offer "Request emergency recovery";
  if DISABLED show "Contact the security lead (emergency recovery is not enabled)".
- Emergency: `emergency: true` → `202` with `viewer.canApprove: false`, `blockedReason: EMERGENCY_AUTHORITY_REQUIRED`,
  `authorityNotBefore`. If a staff checker exists → `422 INVALID_STATE` ("use the standard request"); if an independent
  authorizer exists → `422 INVALID_STATE {independentAuthorizers}` ("use Authorize recovery"). Disabled →
  `503 FEATURE_UNAVAILABLE {feature: "EMERGENCY_RECOVERY"}`.
- After approval the person returns to the invitation flow (new password + new authenticator); the banner clears only
  when that is complete.

### 6.2 Authorize recovery (independent, single Super Admin) — A2-IR

Use when `availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION.state === "AVAILABLE"` (e.g. SA-1 recovering SA-2).
1. Dialog: identity method + case reference (not personal data), reason (8–2000), a required checkbox **"I independently
   verified this person's identity"** (→ `identityVerified: true`), and a warning: "All of <name>'s passwords, authenticators,
   sessions and backup codes stop working now. Credentials are issued by the operator; <name> stays restricted until they
   set a new password and enrol a new authenticator."
2. Body `{"recoveryAuthorizationId": recovery.recoveryAuthorizationId, "identityVerification": {...}, "identityVerified": true, "reason": "…"}`;
   step-up with the action's `stepUp` + `payloadHash` of these exact bytes; send with `If-Match: <staff etag>`, `Idempotency-Key`, `X-SF-Step-Up`.
3. `200` → approval view with `decisionMode: "INDEPENDENT_AUTHORIZATION"`, `authorizer` = you, `checker: null`,
   `authorization: "INDEPENDENT"` (`idempotentReplay: true` on a retried key). Refetch the staff record; show "Recovery
   authorized – credentials are issued by the operator (`staff-credentials-issue`)". **No approver step follows.**

| Error | UI |
|---|---|
| `403 FORBIDDEN {reason: OWN_ACCOUNT}` | never offered on your own record (you cannot recover yourself) |
| `403 RECOVERY_AUTHORIZER_INELIGIBLE {reason}` (`NOT_SUPER_ADMIN`, `MISSING_PERMISSION`, `AUTHORIZER_NOT_ACTIVE`, `AUTHORIZER_NO_AUTHENTICATOR`) | "Your account cannot authorize recoveries" |
| `403 STEP_UP_REQUIRED` / `STEP_UP_INVALID` | restart the step-up (body must not change) |
| `409 RESOURCE_VERSION_STALE` | refetch the staff record; review and obtain fresh step-up |
| `409 RECOVERY_ALREADY_AUTHORIZED {approvalRequestId}` | "Already authorized" + link to the request |
| `409 APPROVAL_ALREADY_PENDING {approvalRequestId}` | a two-person request is pending: link to it (cancel or decide) |
| `422 INVALID_STATE` (`{alternative: "MAKER_CHECKER"}` when the person is suspended) | use **Request recovery** |
| `422 IDEMPOTENCY_KEY_REUSED` / `428 PRECONDITION_REQUIRED` | new key per intent / send If-Match |

Business-rule errors to map: `422 ROLE_CONFLICT {conflicts}` (SA+FINANCE, SA+COMPLIANCE, AUDITOR+any),
`409 LAST_SUPER_ADMIN_PROTECTED`, `409 APPROVAL_ALREADY_PENDING`, `409 APPROVAL_NOT_PENDING`, `409 APPROVAL_EXPIRED`,
`409 CONFLICT` (e.g. role already held), `400 VALIDATION_FAILED`, `404 NOT_FOUND`, `429 RATE_LIMITED` (Retry-After),
`401 UNAUTHENTICATED` (go to login).

### 6.3 Error status reconciliation and version handling

The current A2 backend returns **409** for `RESOURCE_VERSION_STALE`. There is no implemented A2 stale-version path returning HTTP 412. HTTP 410 is not used for `APPROVAL_EXPIRED`.

| Operation | Version source | Implemented response and handling |
|---|---|---|
| POST `governance/step-up` | `targetVersion` in the request body | 409 `RESOURCE_VERSION_STALE`, `context.currentVersion` if stale. Refresh before starting a new challenge. |
| Maker staff requests (except invitation creation) | Staff detail `etag` | 428 `PRECONDITION_REQUIRED` if If-Match is missing/unparsable; 409 `RESOURCE_VERSION_STALE` with `context.currentVersion` if stale. Refresh and reconfirm. |
| POST `roles/{roleKey}/definition-changes` | Latest role definition `etag` **and** (1.2.0) `expectedEffectiveVersion` = the read's `effectiveVersion` | Same 428 / 409 rules for If-Match; plus 428 (`context.field = expectedEffectiveVersion`) when the binding is required and missing, 409 `ROLE_EFFECTIVE_VERSION_STALE` when it is outdated, 422 `INVALID_STATE` (`EMPTY_INITIAL_DEFINITION`). See §6.4. |
| POST `staff/{staffId}/recovery-authorization` | Target staff detail `etag` | Same 428 / 409 rules; fresh step-up after refreshing. An exact idempotent replay may return the earlier 200 before the version check. |
| POST `approvals/{id}/approve` or `/reject` | Approval request `etag` | 428 if missing/unparsable, 409 `RESOURCE_VERSION_STALE` if the request version differs. An expired still-PENDING request is closed as EXPIRED and returns 409 `APPROVAL_EXPIRED`; an already closed request returns 409 `APPROVAL_NOT_PENDING` (except exact decision replay). |
| Approve when the original target changed, maker lost authority, or execution preconditions no longer hold | Target version recorded when the request was made | 409 `RESOURCE_VERSION_STALE` with `context.status: STALE` and `staleReason`; the request is committed as STALE. Create a new request, not another decision on the old one. |
| POST `approvals/{id}/cancel` | Approval request `etag` | 428 if missing/unparsable; 409 `RESOURCE_VERSION_STALE` if stale; 409 `APPROVAL_NOT_PENDING` if closed. Refetch. |
| Valid version but missing/invalid/mismatched step-up grant | Operation/target/version/body binding | 403 `STEP_UP_REQUIRED` or `STEP_UP_INVALID`; a changed body/version needs a newly bound step-up. |

Role conflicts at request creation are **422 `ROLE_CONFLICT`** with `context.conflicts` (invitation and role-grant prechecks). If the precondition becomes invalid while an approval is pending, approval closes as STALE (409), rather than returning the initial precheck error. Never automatically replace a version and retry a mutation; handle the specific error code, context and current state. A new distinct intent needs a new idempotency key; an exact network retry uses the original key/body where supported. An unexpected 412/410 from a proxy or different version is not an A2 contract response: fail safely, refresh and report the contract mismatch.

Security monitoring: `security/events` and `security/summary` are organization-wide views in **Audit Logs & Security Monitoring**, gated by `security.monitor.read`. Personal Security remains the A1 self-service MFA/recovery-code/session view. For security events, use the eight keys in §4; `APPROVALS` is not a valid category. Independent recovery events belong to `RECOVERY`; ordinary approval events belong to `MAKER_CHECKER`. The summary uses the same category keys.

### 6.4 Role editor: effective-version binding (1.2.0-a2-ops)

Why: `etag` is the **latest** definition version of any status, while a role confers the permissions of the **effective**
(newest approved, `effectiveAt <= now`) definition. An editor that saved a list derived from an older effective set could
silently drop a grant approved in the meantime. The backend now refuses that.

Editor behaviour (exact):
1. Load `GET roles/{roleKey}`; keep `etag`, `effectiveVersion`, `effectivePermissions`, `readAt`.
2. Start the checkbox state from **`effectivePermissions`** (not from the latest/pending definition, and never from the
   catalogue baseline or a draft default). If the role has a PENDING change, show it read-only from the approval.
3. On save send `{ permissions: <full sorted list>, reason, expectedEffectiveVersion: effectiveVersion }`
   (`null` when `effectiveVersion` is `null`) with `If-Match: etag` and a step-up bound to the exact body bytes. Always send
   the field from 1.2.0 on; it is only *required* for removals and initial definitions, but sending it always is the
   safe default.
4. Show a confirmation that lists the removed permissions explicitly before the step-up when the list removes anything.
5. Responses:

| Response | Meaning | UI |
|---|---|---|
| `202` | PENDING request; `data.details` has `added`, `removed`, `baseVersion`, `expectedEffectiveVersion`, `effectiveVersionBinding` (`BOUND` / `NOT_REQUIRED`) | show "awaiting independent approval" with the diff from `details` |
| `409 RESOURCE_VERSION_STALE` | `etag` outdated | reload, re-apply the edit on top of the new `effectivePermissions`, ask the user to confirm again |
| `409 ROLE_EFFECTIVE_VERSION_STALE` | effective permissions changed since the read (`context.currentEffectiveVersion`, `expectedEffectiveVersion`, `latestVersion`) | same as above; never auto-retry with the new number |
| `428 PRECONDITION_REQUIRED` with `context.field = "expectedEffectiveVersion"` | binding missing for a removal (`reasonCode REMOVES_EFFECTIVE_PERMISSIONS`) or initial definition (`INITIAL_DEFINITION`) | client bug: send the field (step 3) |
| `422 INVALID_STATE`, `context.reasonCode = "EMPTY_INITIAL_DEFINITION"` | an initial definition must list at least one reviewed permission | block save of an empty first definition |
| `409` on approve with `staleReason = EFFECTIVE_VERSION_CHANGED` | the effective definition changed while the request was pending; the request is closed as STALE | create a new request from a fresh read |

The approval view for `ROLE_DEFINITION_CHANGE` should render `details.added` / `details.removed` (recomputed by the
backend under lock from the effective definition) and `details.baseVersion`. A Super Admin can never approve a change that
widens SUPER_ADMIN (`viewer.blockedReason = ROLE_CO_BENEFICIARY`); an independent non-Super-Admin checker holding
`staff.permissions.approve` is required.

## 7. Invitation / credential delivery

- The API **never returns** invitation tokens or PINs. After approval, the operator issues them with the CLI and sends
  the **link** and the **PIN** by two channels.
- The link is `https://<admin host>/admin/invitation#invitation=<token>`. The existing
  `components/admin/login/AdminInvitationAccept.tsx` already reads the `#invitation=` fragment and strips it from the
  address bar: keep that behaviour, do not move the token into a query string, do not log it, do not send it to analytics.
- Flow: accept (`POST /admin/auth/invitations/accept {invitationToken, password}`) → login → enrol TOTP with the PIN →
  confirm → verify (A1 endpoints, unchanged).

## 8. Loading / empty / error states (all A2 screens)

| Condition | UI |
|---|---|
| loading | skeleton rows (existing table skeleton) |
| empty | "No pending approvals" / "No staff match the filters" |
| `503 FEATURE_UNAVAILABLE` | "This feature is not enabled yet" (no retry spam) |
| `403 FORBIDDEN` | "You do not have access" (hide the action next time from capabilities) |
| restricted account (`RECOVERY_REVIEW_PENDING` at login) | A1 login message, unchanged |
| network / 5xx | inline retry; keep the same `Idempotency-Key` and exact body for supported idempotent operations; refetch before retrying cancellation |

## 9. Feature flags (backend env, not frontend)

`ADMIN_STAFF_GOVERNANCE_ENABLED`, `ADMIN_EMERGENCY_RECOVERY_ENABLED` (+ keys and cool-off). The UI reads availability
only from `governance/capabilities`; do not add frontend env flags for these.

## 10. Test checklist for the UI

Self-approval hidden; affected party hidden; stale version refetch; double-click (same Idempotency-Key) → one request;
step-up cancelled → nothing sent; emergency banner and cool-off countdown; capabilities UNAVAILABLE empty state;
invitation fragment stripped; no secrets in console/network logs beyond the BFF.
A2-IR: **Authorize recovery** shown only when `STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION.state = AVAILABLE` (never on your own
record, never for a non-Super-Admin); the identity checkbox is required; success shows no "awaiting approval" step; approval
history labels it "Independently authorized by …" (`decisionMode`), never as a second approver; `decisionMode` filter in the Approval Center.
1.2.0: role editor starts from `effectivePermissions`; saves send `expectedEffectiveVersion = effectiveVersion`; 409
`ROLE_EFFECTIVE_VERSION_STALE` → reload and re-confirm (no silent retry); removals shown explicitly before step-up; an empty
initial definition cannot be saved; a stale (`EFFECTIVE_VERSION_CHANGED`) approval shows "create a new request".

## 11. Integration baseline and release status (4 December 2026)

- Approved shared frontend starting point for this A2 work: `6f35256eff384f4566d26dc44d17d290a86b90d5` (main at the verified A2 base). Preserve existing frontend work and reconcile subsequent changes, rather than reset it. A1 frontend PR #81 was merged at `352646dbea0b81e61fe744aa17247fcf9066fabe`; its final head was `bb48df0f869eb0c3e59d1dcc1d1841c9c9a40f66`.
- A2 backend local branch: `feat/admin-a2-staff-governance`. Original A2 checkpoint `c25b4bf` (short SHA from David's local terminal). The independent recovery correction has been applied and all 25 files matched, but it is not yet committed or pushed at this checkpoint. The full final backend SHA will be supplied after correction and verification.
- A1 implementation/security fixes are accepted as the development baseline, not final production sign-off. Both production release gates were redeployed disabled and new staff sign-in was confirmed blocked. Remaining restricted runtime cutover, trusted-IP verification, Windows compatibility, and database authorization review are release blockers. Preserve all A1 controls.
- Isolated integration backend configuration is pending. Use only synthetic contract fixtures in the interim, and distinguish mocked from real backend tests. David will provide a loopback backend URL, dedicated disposable PostgreSQL database, matching test-only HMAC key configuration, test staff accounts, local hostnames and test-only feature flags once the backend has been verified. Do not use production credentials, URLs or customer data for testing.

_Reconciled against the independent recovery correction controller, governance constants, security-monitor service, approval service, governance executor, step-up service and error helpers on 4 December 2026. This is a documentation-only correction; no backend code or migration has been changed and no runtime tests have been executed as part of this document edit._
