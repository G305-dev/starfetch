/**
 * A2 ENUMERATIONS — transcribed from `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` v1.1.1-a2-ir.
 *
 * These are the contract's own values, kept in one place so the UI, the query
 * validator and the contract test cannot each invent a slightly different list.
 * Nothing here is a display label: labels live in the components, because a
 * backend value must never be renamed on the wire to make it read nicely.
 *
 * THE `APPROVALS` CORRECTION
 * --------------------------
 * `APPROVALS` was a security-event category in an earlier draft and is **not
 * valid in A2**. The backend now uses eight keys, with independent recovery
 * events under `RECOVERY` and ordinary approval events under `MAKER_CHECKER`.
 * Sending `category=APPROVALS` is a `400`. The eight values below are the whole
 * list, and `SECURITY_CATEGORIES` is the same list the summary's
 * `categories` object is keyed by, so a category tab with no counter and a
 * counter with no tab are both impossible.
 */

export const STAFF_STATUSES = ["INVITED", "PENDING_MFA", "ACTIVE", "SUSPENDED", "OFFBOARDED"] as const;
export type StaffStatus = (typeof STAFF_STATUSES)[number];

export const APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "EXPIRED", "STALE"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/**
 * The twelve A2 approval actions. Note what is NOT here: there is no
 * `STAFF_RECOVERY_REVIEW` and no `..._AUTHORIZE` action. An independent recovery
 * authorization is reported as `STAFF_RECOVERY_COMPLETE` with
 * `decisionMode: INDEPENDENT_AUTHORIZATION`, not as a separate action.
 *
 * ROUND 2: this list is A2's ONLY and must stay that way — it is asserted at exactly
 * twelve by `test:admin-a2`. The queue's action FILTER is no longer built from it,
 * because A3 adds seven more actions to the same shared queue; the filter uses
 * `ALL_APPROVAL_ACTIONS` in `a3-enums.ts`, which is these twelve followed by A3's
 * seven. Validation deliberately does NOT close `action` to either list: the backend
 * is the authority on which actions exist, and a closed list here would make a future
 * action render as a validation failure instead of a readable row.
 */
export const APPROVAL_ACTIONS = [
  "STAFF_INVITE",
  "STAFF_INVITATION_REISSUE",
  "STAFF_INVITATION_REVOKE",
  "STAFF_SUSPEND",
  "STAFF_REINSTATE",
  "STAFF_OFFBOARD",
  "STAFF_SESSIONS_REVOKE",
  "STAFF_MFA_RESET",
  "STAFF_RECOVERY_COMPLETE",
  "STAFF_ROLE_GRANT",
  "STAFF_ROLE_REVOKE",
  "ROLE_DEFINITION_CHANGE",
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const DECISION_MODES = ["MAKER_CHECKER", "INDEPENDENT_AUTHORIZATION", "SUPER_ADMIN_SINGLE_ACTOR"] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

/** The eight security-event categories. `APPROVALS` is deliberately absent. */
export const SECURITY_CATEGORIES = [
  "FAILED_AUTH",
  "MFA_RESETS",
  "RECOVERY",
  "SESSION_REVOCATIONS",
  "PERMISSION_CHANGES",
  "INVITATIONS",
  "STATUS_CHANGES",
  "MAKER_CHECKER",
] as const;
export type SecurityCategory = (typeof SECURITY_CATEGORIES)[number];

export const SECURITY_OUTCOMES = ["SUCCESS", "DENIED", "FAILED"] as const;
export type SecurityOutcome = (typeof SECURITY_OUTCOMES)[number];

export const IDENTITY_VERIFICATION_METHODS = [
  "VIDEO_CALL",
  "IN_PERSON",
  "CALLBACK_REGISTERED_PHONE",
  "LINE_MANAGER_ATTESTATION",
] as const;
export type IdentityVerificationMethod = (typeof IDENTITY_VERIFICATION_METHODS)[number];

/** `availableActions[key].state` — the five states, plus the A2-IR restricted spelling. */
export const ACTION_STATES = ["AVAILABLE", "DENIED", "PENDING_APPROVAL", "UNAVAILABLE", "RECOVERY_RESTRICTED"] as const;
export type ActionState = (typeof ACTION_STATES)[number];

/** `blockedReason` — why the viewer cannot approve or reject. */
export const BLOCKED_REASONS = [
  "SELF_APPROVAL",
  "SUPER_ADMIN_SINGLE_ACTOR_REQUIRED",
  "AFFECTED_PARTY",
  "MISSING_PERMISSION",
  "NOT_PENDING",
  "EMERGENCY_AUTHORITY_REQUIRED",
  "ROLE_CO_BENEFICIARY",
  "INDEPENDENT_ACTOR_REQUIRED",
] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

/**
 * The error codes the A2 document names, plus the ones the handoff's error tables
 * add. This is NOT used to filter responses (an unknown code is still displayed
 * faithfully); it exists so the UI's copy map can be checked for completeness and
 * so a test can prove every code in the document has copy.
 */
export const A2_ERROR_CODES = [
  // Authentication / authorization
  "UNAUTHENTICATED", "FORBIDDEN", "SELF_APPROVAL_FORBIDDEN", "AFFECTED_PARTY_FORBIDDEN",
  "STEP_UP_REQUIRED", "STEP_UP_INVALID", "RECOVERY_AUTHORIZER_INELIGIBLE",
  // Preconditions and versions
  "PRECONDITION_REQUIRED", "RESOURCE_VERSION_STALE", "ROLE_EFFECTIVE_VERSION_STALE", "APPROVAL_NOT_PENDING", "APPROVAL_EXPIRED",
  "APPROVAL_ALREADY_PENDING", "RECOVERY_ALREADY_AUTHORIZED", "IDEMPOTENCY_KEY_REUSED",
  // Validation and business rules
  "VALIDATION_FAILED", "INVALID_STATE", "ROLE_CONFLICT", "CONFLICT", "NO_ELIGIBLE_CHECKER",
  "LAST_SUPER_ADMIN_PROTECTED", "NOT_FOUND", "RATE_LIMITED",
  // Feature state
  "FEATURE_UNAVAILABLE",
] as const;
export type A2ErrorCode = (typeof A2_ERROR_CODES)[number];
