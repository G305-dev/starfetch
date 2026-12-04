# Admin A2: Decisions Needed (explicit, item by item; nothing here is pre-approved)

The A2 prompt is **not** treated as blanket approval. Every item below needs a recorded decision (approve / change /
reject) by the named owner before the related production step. "Recommendation" is the engineering view only.

## 1. T1–T12 (A1 hardening list)

**Provenance:** David's original T1–T12 prompt text is not stored in the workspace. The list below is the one
**reconstructed** in `starfetch-admin-a1-hardened/ADMIN_A1_HARDENING_PROGRESS.md` (lines 54–65) and must be confirmed by
David. Note: the A0 threat model (`starfetch-admin-a0/ADMIN_SECURITY_THREAT_MODEL.md`) also numbers threats T1–T14; that
is a **different** list (threats, not tasks), cross-referenced in the last column.

| # | Item (reconstructed) | Implementation status | Decision needed from David | Recommendation | A0 threat ref |
|---|---|---|---|---|---|
| T1 | Service-channel transport-header policy (single `Sec-Fetch-Mode: cors` tolerated; other browser headers/duplicates → 404) + native-fetch suite | Done (A1-H), unchanged in A2 | Accept tolerating exactly one `Sec-Fetch-Mode: cors` (undici always sends it) as the only browser header on the BFF→backend channel | Approve | T3 |
| T2 | Recovery-code login → atomic restriction; revoke sessions/grants/challenges/resets; restricted login 403 | Done; A2 adds the only release path (approved recovery + new password + new MFA) | Approve that a recovery code **never** creates a session, and that release requires A2 recovery (standard or emergency) | Approve | T7, T11 |
| T3 | Concurrency: lock order, counters across reissue, CLI multi-staff lock, advisory locks, 409 `CONFLICT` | Done; A2 governance uses the same lock order (advisory lock → request → staff) | Accept `409 CONFLICT` / `RESOURCE_VERSION_STALE` as the user-visible outcome of races (no silent retries) | Approve | T14 |
| T4 | Audit chain under READ COMMITTED only (trigger refuses other levels) | Done | Accept that any future code needing SERIALIZABLE cannot write audit rows in the same transaction | Approve | — |
| T5 | Legacy investor STAFF/ADMIN tokens gain no admin authority; `verification-documents` 200-empty finding documented | Done (finding open) | Decide the fix owner/timeline for the legacy `verification-documents` 200-empty behaviour (investor API) | Fix in a separate investor PR, not A2 | T1, T2 |
| T6 | RBAC: approved effective definitions only; deny-list; one-time CLI SA approval; step-up discovery | Done; A2 adds role-definition changes via maker-checker | Approve the 27-key non-grantable deny-list and that only APPROVED definitions are effective | Approve | T14 |
| T7 | MFA key rotation CLI | Done | Approve the rotation cadence (e.g. annually + on incident) and who runs it | Annual + incident; operator with approval ref | T5-like |
| T8 | `X-Request-ID` mandatory UUID, signed, echoed | Done | Confirm the BFF always generates a UUID v4 | Approve | T4 |
| T9 | DB privilege model | **Superseded by A2-15** (all 67 tables, 3 roles) | Approve the A2 grant matrix and creating the three roles **with SQL** on Neon (not the Console) | Approve | — |
| T10 | Timing study + deferred reset issuance | Done | Accept the measured residual timing difference as documented | Approve | T6 |
| T11 | Production-mode boot verification | Done | Approve running the same boot check against staging before production | Approve | — |
| T12 | Hardening rollback SQL + harness; full gates; package | Done; A2 adds `ADMIN_A2_ROLLBACK.sql` (only before A2 state exists) | Approve "forward-fix only once any A2 request exists" as the rollback policy | Approve | — |

## 2. Emergency recovery (A2-06): see `ADMIN_A2_EMERGENCY_RECOVERY_RUNBOOK.md` §1

| ID | Decision | Owner |
|---|---|---|
| ER-1 | Named authority holders (2–3, independent) | David |
| ER-2 | Production cool-off (3600–432000 s; recommended 86400) | David |
| ER-3 | Key custody and rotation | David + holders |
| ER-4 | Enable per event vs permanently | David |

### 2a. Independent recovery authorization (A2-IR correction)

| ID | Decision | Status / recommendation |
|---|---|---|
| IR-1 | One ACTIVE, unrestricted, MFA-enrolled Super Admin holding `staff.mfa.reset.request` **and** `staff.mfa.reset.approve` may authorize the recovery of **another** recovery-restricted, ACTIVE staff member alone (step-up, identity attestation, reason), recorded as `decisionMode: INDEPENDENT_AUTHORIZATION` with no checker. The person stays restricted until a new password and a new authenticator are set | Implemented as the correction; production flag `ADMIN_STAFF_GOVERNANCE_ENABLED` still gates it |
| IR-2 | Scope: recovery completion only. Every other governance action (incl. MFA reset, role changes, suspension) keeps maker + independent checker; enforced in the database | Keep |
| IR-3 | Emergency recovery (ER-1…ER-4) is no longer needed for the production case (SA-1 recovers SA-2). It stays implemented and DISABLED for E1-without-IR and E2 total lockout | Decide whether to keep ER-1…ER-4 on the roadmap or defer them |

## 3. Staff provisioning (executive + assistant): proposal, not yet approved

Constraints applied: separate accounts; least privilege; approved role definitions only; no assumption that management
needs Super Admin, Finance or Compliance; two-person approval unchanged. **No new role is introduced in A2.**

| ID | Person | Proposed role | What it gives | Caveat needing David's decision |
|---|---|---|---|---|
| SP-1 | Executive (management) | **AUDITOR** (25 permissions, read-only, exclusive) | Dashboards, investors, KYC, investments, transactions, portfolios, finance, reports, approvals (read), staff (read), security monitor, audit log | AUDITOR includes `bank-details.read`, `finance.read`, `investors.read`, `audit.read` and `audit.export.request`. If the executive should not see bank details or export audits, approve a **narrower read-only role** via a role-definition change (maker-checker) instead |
| SP-2 | Executive's assistant | **MARKETING** (11) if duties are communications; otherwise **OPERATIONS** (45) | MARKETING: campaigns, notifications, products/reports read. OPERATIONS: day-to-day operations incl. KYC review and the staff request permissions `staff.role.assign.request`, `staff.suspend.request` | OPERATIONS can *request* staff changes (never approve). Choose MARKETING unless operational duties are confirmed |
| SP-3 | Both | Separate accounts, separate TOTP, never shared credentials; invitation via maker-checker; credentials via the operator CLI (two channels) | — | Confirm the approver (Super Admin with `staff.permissions.approve`, not the requester) |
| SP-4 | Role definitions | AUDITOR / MARKETING / OPERATIONS must be **APPROVED** definitions before invitation (unapproved baseline roles are not effective) | — | Approve those definitions through `roles/{key}/definition-changes` (maker + second Super Admin) |

## 4. Other decisions recorded in A2

| ID | Decision | Status / recommendation |
|---|---|---|
| D-COOL | The cool-off guard compares `authorityNotBefore` against DB `now()` (transaction start). `now()` ≤ wall-clock time, so the check can only be stricter, never earlier; it is the same clock as the audit `occurredAt` | Keep `now()` (approve) |
| D-CI | CI gate `backend-security.yml`: production audit with a dated allowlist (GHSA-36xv-jgw5-4q75 SSE moderate, review by 2027-03-31), typecheck, file-type, security contract tests, Node 24. Adds checks; changes no existing build/deploy step | Approve; make it a required check on `main` |
| D-DEP | Keep the 7 overrides; no `audit fix --force`; NestJS 11 upgrade planned as a separate project before 2027-03-31 | Approve; schedule NestJS 11 |
| D-F-DEP-01 | Malformed JSON → 400 `MALFORMED_REQUEST_BODY`; oversize → 413 `PAYLOAD_TOO_LARGE`; too many params → 413 `TOO_MANY_PARAMETERS` | Approved in the A2 prompt |
| D-LINK | Credential link file contains the complete invitation URL (`ADMIN_INVITATION_URL_BASE#invitation=`); `--token-file` is the explicitly named token-only alternative | Approve |
| D-FLAGS | `ADMIN_STAFF_GOVERNANCE_ENABLED`, `ADMIN_EMERGENCY_RECOVERY_ENABLED` stay off at deploy; enabling each is a separate approval | Approve |
| D-DUP | Duplicate/old workspace files: nothing deleted; see `DUPLICATE_FILE_INVENTORY.md` | Decide which items may be archived |
| CK-1…CK-5 | Corporate KYC review in the admin portal (A3) | `CORPORATE_KYC_A2_HANDOFF.md` §5 |
