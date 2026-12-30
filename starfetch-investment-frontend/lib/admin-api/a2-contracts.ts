/**
 * A2 DTOs — transcribed from `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` v1.1.1-a2-ir.
 *
 * These describe what the BACKEND returns. Nothing here is invented: a field appears
 * only because the document or the handoff's §4/§5 field list names it. Where the
 * document leaves a shape open (`additionalProperties: true`) the type says so
 * rather than pretending to a precision the contract does not have — a
 * confident-looking type over a loosely-typed payload is how a frontend starts
 * rendering `undefined`.
 *
 * THE TWO RECOVERY SPELLINGS, WHICH ARE NOT A TYPO
 * ------------------------------------------------
 * The LIST row carries a flat boolean `recoveryRestricted`; the DETAIL record
 * carries a nested `recovery: { restricted: true, ... } | { restricted: false }`.
 * The handoff calls this out explicitly, and a frontend that "tidies" the two into
 * one shape renders `undefined` for the banner on exactly one of the two screens.
 * Both are modelled, and a test asserts the detail view never reads the list field.
 */

import type {
  ActionState,
  ApprovalAction,
  ApprovalStatus,
  BlockedReason,
  DecisionMode,
  IdentityVerificationMethod,
  SecurityCategory,
  SecurityOutcome,
  StaffStatus,
} from "./a2-enums";
import type { A2RoleKey } from "./operations-a2";
import type { GovernanceTargetType } from "./step-up-registry";

/** The envelope every A2 response uses. */
export type A2Envelope<T> = {
  data: T;
  meta: {
    requestId: string;
    /** Present on paged responses. */
    page?: number;
    pageSize?: number;
    total?: number;
  };
};

/** ── availableActions ──────────────────────────────────────────────────── */

/**
 * One action's step-up binding.
 *
 * `targetType` is now the REGISTRY's union rather than the four A2 literals. The
 * narrowing that matters is not this type but `validateStepUpBinding`, which checks
 * the operation/target-type PAIR — a legal type on the wrong operation is refused.
 * Widening the type without the pairing check would have been the unsafe fix.
 */
export type ActionStepUp = {
  operation: string;
  targetType: GovernanceTargetType;
  targetId: string;
  targetVersion: number;
};

/**
 * One action's availability. EVERY field after `state` is conditional, and the
 * combinations are meaningful:
 *   - `DENIED`     → `reason` ∈ OWN_ACCOUNT | NOT_SUPER_ADMIN | MISSING_PERMISSION
 *   - `PENDING_APPROVAL` → `approvalRequestId`
 *   - `UNAVAILABLE` → `reason` is a backend error code (INVALID_STATE, ...)
 *   - `AVAILABLE`   → `stepUp` (and `requiredPermission`) so the UI knows how to bind it
 */
export type AvailableAction = {
  state: ActionState;
  reason?: string;
  approvalRequestId?: string;
  requiredPermission?: string;
  /** A2-IR only: more than one permission may be required. */
  requiredPermissions?: string[];
  decisionMode?: DecisionMode;
  stepUp?: ActionStepUp;
};

/**
 * The action keys the UI reads. `STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION` is the
 * A2-IR addition; the rest mirror the maker-request endpoints.
 */
export type AvailableActionKey =
  | "STAFF_INVITE"
  | "STAFF_INVITATION_REISSUE"
  | "STAFF_INVITATION_REVOKE"
  | "STAFF_SUSPEND"
  | "STAFF_REINSTATE"
  | "STAFF_OFFBOARD"
  | "STAFF_SESSIONS_REVOKE"
  | "STAFF_MFA_RESET"
  | "STAFF_RECOVERY_COMPLETE"
  | "STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION"
  | "STAFF_ROLE_GRANT"
  | "STAFF_ROLE_REVOKE";

export type AvailableActions = Partial<Record<AvailableActionKey, AvailableAction>>;

/** ── Staff ─────────────────────────────────────────────────────────────── */

export type StaffRoleRef = { roleKey: A2RoleKey | string; grantedAt?: string; [k: string]: unknown };

export type StaffMfaSummary = {
  enrolled: boolean;
  factors: Array<{ id?: string; type?: string; status?: string; createdAt?: string; confirmedAt?: string; lastUsedAt?: string;[k: string]: unknown }>;
  unusedRecoveryCodes: number;
};

export type StaffInvitation = {
  state: "OPEN" | "ACCEPTED_PENDING_MFA" | "COMPLETED" | "EXPIRED" | "REVOKED";
  expiresAt: string | null;
  revokeReason: string | null;
  createdAt: string | null;
};

export type CredentialTicket = {
  id: string;
  purpose: string;
  status: string;
  expiresAt: string;
  issuedAt: string;
};

/**
 * The nested recovery block on a DETAIL record. A discriminated union, because
 * `recoveryAuthorizationId` and `status` only exist when restricted — making them
 * optional on one shape would let the "Authorize recovery" dialog read an
 * identifier that is not there.
 */
export type StaffRecovery =
  | { restricted: false }
  | {
      restricted: true;
      recoveryAuthorizationId: string;
      status: string;
      restrictedAt?: string;
      /** Present after authorization. */
      approvedAt?: string;
      decisionMode?: DecisionMode;
    };

/** A LIST row: flat `recoveryRestricted`, deliberately not the detail shape. */
export type StaffListRow = {
  id: string;
  displayName: string;
  email: string;
  status: StaffStatus;
  version: number;
  etag: string;
  roles?: Array<A2RoleKey | string>;
  recoveryRestricted: boolean;
  lastLoginAt?: string | null;
  pendingApprovals?: Array<{ id: string; action: ApprovalAction; createdAt: string; expiresAt: string }>;
  availableActions?: AvailableActions;
  [k: string]: unknown;
};

export type StaffRecord = {
  id: string;
  displayName: string;
  email: string;
  status: StaffStatus;
  version: number;
  /** THE value for `If-Match`. Forwarded verbatim. */
  etag: string;
  bootstrapIdentity: string | null;
  createdAt: string;
  activatedAt: string | null;
  suspendedAt: string | null;
  offboardedAt: string | null;
  lastLoginAt: string | null;
  passwordChangedAt: string | null;
  temporarilyLocked: boolean;
  roles: StaffRoleRef[];
  mfa: StaffMfaSummary;
  invitation: StaffInvitation | null;
  credentialTicket: CredentialTicket | null;
  /** THE DETAIL SPELLING: `recovery.restricted`, not `recoveryRestricted`. */
  recovery: StaffRecovery;
  liveSessions: number;
  pendingApprovals: Array<{ id: string; action: ApprovalAction; createdAt: string; expiresAt: string }>;
  availableActions: AvailableActions;
  [k: string]: unknown;
};

export type StaffPage = { items: StaffListRow[]; page: number; pageSize: number; total: number };

export type StaffSessionRow = {
  current?: boolean;
  createdAt?: string;
  endedAt?: string | null;
  endReason?: string | null;
  ipClass?: string;
  userAgentFamily?: string;
  [k: string]: unknown;
};

export type StaffSessions = { items?: StaffSessionRow[]; sessions?: StaffSessionRow[]; [k: string]: unknown };

export type StaffHistoryEntry = {
  occurredAt?: string;
  action?: string;
  actorDisplayName?: string | null;
  outcome?: string;
  detail?: string | null;
  [k: string]: unknown;
};

export type EffectivePermissions = { roles: Array<A2RoleKey | string>; permissions: string[] } & Record<string, unknown>;

/** ── Roles and permissions ─────────────────────────────────────────────── */

export type RoleSummary = {
  roleKey: A2RoleKey | string;
  displayName?: string;
  status?: string;
  version?: number;
  etag?: string;
  permissionCount?: number;
  [k: string]: unknown;
};

/** Versioned definitions returned by GET /roles/{roleKey}. The latest version
 * binds a change; the effective version supplies current permissions. */
export type RoleDetail = {
  roleKey: A2RoleKey | string;
  latestVersion: number;
  effectiveVersion: number | null;
  effectivePermissions: string[];
  readAt: string;
  etag: string;
  definitions: Array<{version: number; status: string; effective: boolean; permissions: string[]} & Record<string, unknown>>;
  [k: string]: unknown;
};

export type PermissionEntry = {
  key: string;
  label?: string;
  description?: string;
  /** Whether this permission may be placed in a role definition. */
  grantable?: boolean;
  category?: string;
  [k: string]: unknown;
};

export type PermissionList = { items?: PermissionEntry[]; permissions?: PermissionEntry[]; [k: string]: unknown };

/** ── Approvals ─────────────────────────────────────────────────────────── */

export type ApprovalTarget = {
  type: string;
  id: string;
  staffId?: string;
  displayName?: string;
  version?: number;
};

export type ApprovalMaker = {
  kind: string;
  staffId?: string;
  authorityId?: string;
  displayName: string;
};

export type ApprovalChecker = { staffId?: string; displayName: string; [k: string]: unknown };

/**
 * THE SINGLE AUTHORIZER OF AN INDEPENDENT_AUTHORIZATION (A2-IR).
 *
 * `kind` has exactly one legal value in the contract — `STAFF` — so it is typed as the
 * literal, not as `string`. Round 3 typed this field as
 * `ApprovalChecker | { kind: "STAFF" … } | null`; because `ApprovalChecker` carries an
 * index signature (`[k: string]: unknown`), `kind` widened back to `unknown` and the
 * compiler accepted any string whatsoever. The validator was then the only thing
 * holding the line, and it was holding it at the wrong value
 * (`INDEPENDENT_AUTHORIZER`). Both are corrected: this type admits `STAFF` only, and
 * the runtime validator enforces the same value on the wire.
 *
 * `staffId` is required here (it is what makes the authorisation attributable) and
 * `displayName` follows the spec, which permits null.
 */
export type ApprovalAuthorizer = {
  kind: "STAFF";
  staffId: string;
  displayName: string | null;
};

/**
 * An approval request. Every field the handoff's §5 lists, and nothing else.
 *
 * `emergency` and `authorityNotBefore` are the cool-off pair: an emergency
 * recovery request cannot be decided before `authorityNotBefore`, and the UI shows
 * a countdown rather than a disabled button with no explanation.
 */
export type ApprovalView = {
  id: string;
  action: ApprovalAction;
  status: ApprovalStatus;
  version: number;
  etag: string;
  emergency?: boolean;
  decisionMode: DecisionMode;
  authorizationMode?: "STANDARD_MAKER_CHECKER_V1" | "SUPER_ADMIN_SINGLE_ACTOR_V1";
  authorizationPolicy?: "SA-FULL-AUTHORITY-V1" | null;
  target: ApprovalTarget;
  maker: ApprovalMaker;
  /** `null` for INDEPENDENT_AUTHORIZATION — that is the whole point. */
  checker: ApprovalChecker | null;
  /**
   * Present for INDEPENDENT_AUTHORIZATION, null otherwise. Never a checker.
   * Typed to the contract's single permitted `kind` — see `ApprovalAuthorizer`.
   */
  authorizer?: ApprovalAuthorizer | null;
  requiredMakerPermission?: string;
  requiredCheckerPermission?: string;
  reason?: string;
  decisionReason?: string | null;
  staleReason?: string | null;
  details?: Record<string, unknown> | null;
  authorityNotBefore?: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string | null;
  executedAt?: string | null;
  executionResult?: unknown;
  viewer: {
    canApprove: boolean;
    canReject: boolean;
    canCancel: boolean;
    blockedReason?: BlockedReason | null;
    stepUp?: { approve?: ActionStepUp; reject?: ActionStepUp };
  };
  /** `true` when this response was replayed for a repeated idempotency key. */
  idempotentReplay?: boolean;
  [k: string]: unknown;
};

export type ApprovalPage = { items: ApprovalView[]; page: number; pageSize: number; total: number };

/** ── Security monitoring ───────────────────────────────────────────────── */

export type SecurityEvent = {
  occurredAt?: string;
  category?: SecurityCategory;
  outcome?: SecurityOutcome;
  staffId?: string | null;
  staffDisplayName?: string | null;
  action?: string;
  detail?: string | null;
  [k: string]: unknown;
};

export type SecuritySummary = {
  generatedAt: string;
  /** Keyed by the EIGHT categories. */
  categories: Partial<Record<SecurityCategory, { last24h: number; last7d: number }>>;
  recoveryRestrictedStaff: number;
  pendingApprovals: number;
  pendingEmergencyRecoveries: number;
  openCredentialTickets: number;
  auditChain: "INTACT" | "BROKEN";
};

/** ── Governance capabilities ───────────────────────────────────────────── */

/**
 * Read from `governance/capabilities`, never from a frontend env flag.
 *
 * A `UNAVAILABLE` capability is an empty state, not an error: the handoff's test
 * checklist requires the screen to say so plainly rather than retrying.
 */
/**
 * GOVERNANCE CAPABILITIES — `GET /governance/capabilities`, schema `Capabilities`.
 *
 * This type used to model `governance` as an object with a `state` field and omitted
 * the `actions` map entirely. Both were wrong against 1.1.1-a2-ir, where `governance`
 * and `emergencyRecovery` are plain STRINGS and `actions` is the per-approval-action
 * capability map that the whole enforcement model reads from. Because the type was
 * wrong, the component compiled happily while never consulting a single capability:
 * the Invite button was offered to anyone whose staff record merely existed.
 *
 * The lesson is recorded here because it is the same lesson as
 * `STAFF_RECOVERY_REVIEW` vs `STAFF_RECOVERY_COMPLETE`: a type written from memory and
 * a fixture written to match that type will agree with each other and disagree with
 * the contract, and no amount of type-checking will notice.
 */
export type GovernanceActionCapability = {
  /** May this caller REQUEST this action (create the maker request)? */
  request: boolean;
  /** May this caller DECIDE it (approve / reject)? */
  decide: boolean;
  makerPermission?: string;
  checkerPermission?: string;
  [k: string]: unknown;
};

export type GovernanceCapabilities = {
  governance?: "ENABLED" | "UNAVAILABLE";
  emergencyRecovery?: "ENABLED" | "DISABLED";
  credentialDelivery?: "OPERATOR_CLI";
  /** Present only on A2-IR backends; absence means the section is not drawn. */
  independentRecoveryAuthorization?: {
    allowed: boolean;
    reason?: "NOT_SUPER_ADMIN" | "MISSING_PERMISSION" | null;
    decisionMode?: "INDEPENDENT_AUTHORIZATION";
    requiredRole?: "SUPER_ADMIN";
    requiredPermissions?: string[];
    stepUpOperation?: "governance.recovery.authorize";
  };
  permissions?: string[];
  /** Keyed by approval-action name, e.g. `STAFF_INVITE`. */
  actions?: Record<string, GovernanceActionCapability>;
  viewer?: {
    staffId?: string;
    role?: string;
    roles?: string[];
    permissions?: string[];
    canAuthorizeRecovery?: boolean;
    [k: string]: unknown;
  };
  [k: string]: unknown;
};

/** ── Request bodies (typed at the call site) ───────────────────────────── */

export type IdentityVerificationBody = { method: IdentityVerificationMethod; reference: string };

export type GovernanceStepUpRequest = {
  operation: string;
  targetType: ActionStepUp["targetType"];
  targetId: string;
  targetVersion: number;
  payloadHash: string;
};
