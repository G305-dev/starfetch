/**
 * Phase A2 — staff governance constants (decision register A2-01 … A2-12).
 *
 * Every maker-checker action names the permission the MAKER needs to create the request and the permission the
 * CHECKER needs to approve OR reject it. `approvals.approve` / `approvals.reject` stay non-grantable: there is no
 * global approver (A0 maker-checker §1). No action here touches investments, finance or KYC decisions.
 */
import { STAFF_ROLE_KEYS, StaffRoleKey } from '../rbac/permission-catalogue';

export const APPROVAL_ACTIONS = {
  STAFF_INVITE: { maker: 'staff.invite', checker: 'staff.permissions.approve', target: 'new_staff' },
  STAFF_INVITATION_REISSUE: { maker: 'staff.invite', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_INVITATION_REVOKE: { maker: 'staff.invite', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_SUSPEND: { maker: 'staff.suspend.request', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_REINSTATE: { maker: 'staff.reinstate.request', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_OFFBOARD: { maker: 'staff.offboard.request', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_SESSIONS_REVOKE: { maker: 'staff.sessions.revoke.request', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_MFA_RESET: { maker: 'staff.mfa.reset.request', checker: 'staff.mfa.reset.approve', target: 'staff' },
  STAFF_RECOVERY_COMPLETE: { maker: 'staff.mfa.reset.request', checker: 'staff.mfa.reset.approve', target: 'staff' },
  STAFF_ROLE_GRANT: { maker: 'staff.role.assign.request', checker: 'staff.permissions.approve', target: 'staff' },
  STAFF_ROLE_REVOKE: { maker: 'staff.role.assign.request', checker: 'staff.permissions.approve', target: 'staff' },
  ROLE_DEFINITION_CHANGE: { maker: 'staff.role.assign.request', checker: 'staff.permissions.approve', target: 'role' },
} as const;

export type ApprovalAction = keyof typeof APPROVAL_ACTIONS;
export const APPROVAL_ACTION_NAMES = Object.keys(APPROVAL_ACTIONS) as ApprovalAction[];

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'EXPIRED' | 'STALE';
export const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'STALE'];

/** Step-up operation names (A2-11). The maker binds to the target, the checker to the request. */
export const GOVERNANCE_STEP_UP = {
  request: (action: ApprovalAction) => `governance.request.${action}`,
  approve: 'governance.approve',
  reject: 'governance.reject',
  /** A2-IR: independent recovery authorization, bound to the restricted staff account (target version, body digest). */
  recoveryAuthorize: 'governance.recovery.authorize',
} as const;

/**
 * A2-IR (owner policy change, 2026-12): an ACTIVE, unrestricted Super Admin who holds BOTH recovery permissions may
 * independently authorize the recovery of ANOTHER recovery-restricted staff account. This is the only governance
 * action without a second person; it is recorded as decisionMode INDEPENDENT_AUTHORIZATION (checkerKind
 * SINGLE_AUTHORIZER, no checker) and never as a two-person approval. The database re-verifies every condition.
 * No new permission key: the existing keys are required together, so no role gains anything.
 */
export const INDEPENDENT_RECOVERY = {
  action: 'STAFF_RECOVERY_COMPLETE',
  role: 'SUPER_ADMIN',
  permissions: ['staff.mfa.reset.request', 'staff.mfa.reset.approve'],
  checkerKind: 'SINGLE_AUTHORIZER',
  decisionMode: 'INDEPENDENT_AUTHORIZATION',
} as const;

export type DecisionMode = 'MAKER_CHECKER' | 'INDEPENDENT_AUTHORIZATION' | 'SUPER_ADMIN_SINGLE_ACTOR';
export const DECISION_MODES: readonly DecisionMode[] = ['MAKER_CHECKER', 'INDEPENDENT_AUTHORIZATION', 'SUPER_ADMIN_SINGLE_ACTOR'];

export const GOVERNANCE_POLICY = {
  /** A pending request expires after 72 h (DB cap: 7 days). */
  requestTtlSeconds: 72 * 60 * 60,
  /** Emergency recovery requests live for 7 days (cool-off + authority availability). */
  emergencyRequestTtlSeconds: 7 * 24 * 60 * 60,
  /** An approved credential ticket must be issued by the operator within 14 days (DB cap). */
  provisioningTicketTtlSeconds: 14 * 24 * 60 * 60,
  reasonMin: 8,
  reasonMax: 2000,
  pageSizeDefault: 25,
  pageSizeMax: 100,
  /** A role-definition change can stage at most this many permissions. */
  maxRolePermissions: 102,
  /** Invitations may name at most this many roles. */
  maxInviteRoles: 3,
} as const;

/** Advisory lock taken by every governance decision (A2-07: before the request row and staff rows). */
export const GOVERNANCE_ADVISORY_LOCK = 'starfetch.admin.governance';

/**
 * A2-08 separation of duties. Technical administration stays separate from finance and compliance, and the
 * auditor role is exclusive. Enforced on invitation, role grant and at execution.
 */
export const INCOMPATIBLE_ROLE_PAIRS: ReadonlyArray<readonly [StaffRoleKey, StaffRoleKey]> = [
  ['SUPER_ADMIN', 'FINANCE'],
  ['SUPER_ADMIN', 'COMPLIANCE'],
  ...STAFF_ROLE_KEYS.filter((r) => r !== 'AUDITOR').map((r) => ['AUDITOR', r] as const),
];

export function roleConflicts(roles: readonly string[]): Array<[string, string]> {
  const set = new Set(roles);
  return INCOMPATIBLE_ROLE_PAIRS.filter(([a, b]) => set.has(a) && set.has(b)).map(([a, b]) => [a, b]);
}

/** Identity-verification methods accepted for MFA resets and recovery (documented in the recovery runbook). */
export const IDENTITY_VERIFICATION_METHODS = ['VIDEO_CALL', 'IN_PERSON', 'CALLBACK_REGISTERED_PHONE', 'LINE_MANAGER_ATTESTATION'] as const;

/** Security-monitoring categories → audit actions (A2 §6). */
export const SECURITY_EVENT_CATEGORIES: Record<string, readonly string[]> = {
  FAILED_AUTH: ['STAFF_LOGIN_FAILED', 'STAFF_MFA_CODE_REJECTED', 'STAFF_ENROLMENT_PIN_REJECTED', 'STAFF_ACCOUNT_TEMPORARILY_LOCKED'],
  MFA_RESETS: ['STAFF_MFA_RESET_APPROVED', 'STAFF_TOTP_ROTATED', 'STAFF_MFA_FACTOR_REVOKED', 'STAFF_MFA_ENROLLED_AND_ACTIVATED', 'STAFF_RECOVERY_CODES_REGENERATED'],
  RECOVERY: [
    'STAFF_RECOVERY_CODE_LOGIN_RESTRICTED',
    'STAFF_RECOVERY_APPROVED',
    'STAFF_RECOVERY_COMPLETED',
    'STAFF_RECOVERY_EMERGENCY_REQUESTED',
    'STAFF_RECOVERY_AUTHORITY_APPROVED',
    'STAFF_RECOVERY_AUTHORITY_DENIED',
    'STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED',
    'STAFF_RECOVERY_AUTHORIZATION_DENIED',
  ],
  SESSION_REVOCATIONS: ['STAFF_SESSIONS_REVOKED_BY_APPROVAL', 'STAFF_SESSION_REVOKED', 'STAFF_LOGOUT'],
  PERMISSION_CHANGES: ['STAFF_ROLE_GRANTED', 'STAFF_ROLE_REVOKED', 'STAFF_ROLE_DEFINITION_APPROVED', 'STAFF_ROLE_DEFINITION_BOOTSTRAP_APPROVED'],
  INVITATIONS: [
    'STAFF_INVITED',
    'STAFF_INVITATION_ACCEPTED',
    'STAFF_INVITATION_REISSUE_APPROVED',
    'STAFF_INVITATION_REVOKED',
    'STAFF_CREDENTIALS_ISSUED',
    'STAFF_CREDENTIALS_REISSUED',
    'STAFF_CREDENTIALS_ISSUE_FAILED',
    'STAFF_CREDENTIALS_TICKET_EXPIRED',
    'STAFF_BOOTSTRAP_INVITATION_ISSUED',
    'STAFF_BOOTSTRAP_INVITATION_REISSUED',
  ],
  STATUS_CHANGES: ['STAFF_SUSPENDED', 'STAFF_REINSTATED', 'STAFF_OFFBOARDED', 'STAFF_EMERGENCY_SUSPENDED'],
  MAKER_CHECKER: [
    'STAFF_APPROVAL_REQUESTED',
    'STAFF_APPROVAL_APPROVED',
    'STAFF_APPROVAL_REJECTED',
    'STAFF_APPROVAL_CANCELLED',
    'STAFF_APPROVAL_EXPIRED',
    'STAFF_APPROVAL_STALE',
    'STAFF_APPROVAL_DECISION_DENIED',
    'STAFF_APPROVAL_REQUEST_DENIED',
  ],
};

/**
 * Audit detail fields that may be returned by the monitoring API. Everything else (and every hash column,
 * ipClassHash, prevHash/eventHash) is withheld. Values are already redacted at write time.
 */
export const SAFE_AUDIT_DETAIL_FIELDS = new Set([
  'action',
  'approvalId',
  'approvalRequestId',
  'role',
  'roles',
  'roleVersion',
  'version',
  'targetVersion',
  'operation',
  'sessionsRevoked',
  'factorsRevoked',
  'backupCredentialsInvalidated',
  'backupCredentialsIssued',
  'ticketId',
  'purpose',
  'emergency',
  'checkerKind',
  'makerKind',
  'reasonCategory',
  'status',
  'previousStatus',
  'newStatus',
  'permissionCount',
  'added',
  'removed',
  'sessionIssued',
  'mfaVerified',
  'baselineVersion',
  'staleReason',
  'identityMethod',
  'completion',
  'recoveryRecord',
  'operator',
  'approvalReference',
  'authorityId',
  'authorityFingerprint',
  'reissueCount',
  'deliveryMode',
  'decisionMode',
]);
