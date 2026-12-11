/**
 * Phase A3 — Investor & Account Management constants.
 *
 * The A3 lifecycle actions run through the SAME A2 approval engine (admin_approval_requests, Approval Center, step-up,
 * idempotency, If-Match, maker-checker, audit, verifier evidence). No new permission keys: every key below already
 * exists in the A1 catalogue and the role baselines (OPERATIONS makes requests, COMPLIANCE approves).
 */

export const A3_APPROVAL_ACTIONS = {
  INVESTOR_DEACTIVATE: { maker: 'investors.deactivate.request', checker: 'investors.deactivate.approve', targetType: 'investor_user' },
  ACCOUNT_ACTIVATE: { maker: 'accounts.activate.request', checker: 'accounts.activate.approve', targetType: 'investment_account' },
  ACCOUNT_AMEND: { maker: 'accounts.update.request', checker: 'accounts.change.approve', targetType: 'investment_account' },
  ACCOUNT_SUSPEND: { maker: 'accounts.suspend.request', checker: 'accounts.change.approve', targetType: 'investment_account' },
  ACCOUNT_CLOSE: { maker: 'accounts.close.request', checker: 'accounts.change.approve', targetType: 'investment_account' },
  BANK_DETAILS_CHANGE: { maker: 'bank-details.change.request', checker: 'bank-details.change.approve', targetType: 'investment_account' },
  ACCOUNT_QUARANTINE_RESOLVE: { maker: 'accounts.update.request', checker: 'accounts.change.approve', targetType: 'account_quarantine' },
} as const;

export type A3ApprovalAction = keyof typeof A3_APPROVAL_ACTIONS;
export const A3_APPROVAL_ACTION_NAMES = Object.keys(A3_APPROVAL_ACTIONS) as A3ApprovalAction[];
export type A3TargetType = (typeof A3_APPROVAL_ACTIONS)[A3ApprovalAction]['targetType'];

export function isA3Action(a: string): a is A3ApprovalAction {
  return Object.prototype.hasOwnProperty.call(A3_APPROVAL_ACTIONS, a);
}

/** Direct (non maker-checker) bank-detail verification: its own step-up operation, bound to the record and version. */
export const BANK_VERIFY_STEP_UP = { operation: 'accounts.bank-details.verify', targetType: 'bank_account_record' } as const;

/** Transaction-scoped advisory lock shared by backfill/reconciliation runs and CREATE_ACCOUNT quarantine resolutions. */
export const BACKFILL_LOCK_KEY = 'starfetch:a3:investment-account-backfill';

/** Account-of-record owner kinds. */
export const INVESTOR_TYPES = ['INDIVIDUAL', 'JOINT', 'CORPORATE'] as const;
export type InvestorType = (typeof INVESTOR_TYPES)[number];
/**
 * Investor IDENTITY types (the investor list `accountType` value and filter): the person's own registration type.
 * UNCLASSIFIED = no account type selected (legacy users); it is NOT an eligible account owner. Joint membership is a
 * separate fact (list filter `jointMember`, item `jointMemberships`): a person is never displayed as "JOINT".
 */
export const INVESTOR_IDENTITY_TYPES = ['INDIVIDUAL', 'CORPORATE', 'UNCLASSIFIED'] as const;
export type InvestorIdentityType = (typeof INVESTOR_IDENTITY_TYPES)[number];

export const ACCOUNT_STATUSES = ['PENDING_ACTIVATION', 'ACTIVE', 'RESTRICTED', 'SUSPENDED', 'CLOSED'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
/**
 * Investor list `accountStatus` values: the stored status of the investor's primary account, or a derived state when
 * there is none — QUARANTINED (an OPEN quarantine record covers the investor or their portfolio), NO_ACCOUNT (an
 * eligible owner still waiting for provisioning: the reconciliation backlog) or NOT_ELIGIBLE (no eligible owner, e.g.
 * UNCLASSIFIED, or a corporate applicant whose corporate account does not exist yet).
 */
export const ACCOUNT_STATUS_FILTERS = [...ACCOUNT_STATUSES, 'NO_ACCOUNT', 'QUARANTINED', 'NOT_ELIGIBLE'] as const;
export type InvestorAccountStatus = (typeof ACCOUNT_STATUS_FILTERS)[number];

export const KYC_STATUSES = ['NOT_STARTED', 'DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'INFO_REQUIRED', 'APPROVED', 'REJECTED'] as const;
export type KycStatus = (typeof KYC_STATUSES)[number];

export const DEACTIVATION_REASON_CODES = ['INVESTOR_REQUEST', 'DECEASED', 'REGULATORY_INSTRUCTION', 'FRAUD_RISK', 'DUPLICATE_PROFILE', 'OTHER'] as const;
export const SUSPENSION_REASON_CODES = ['COMPLIANCE_REVIEW', 'REGULATORY_INSTRUCTION', 'FRAUD_RISK', 'INVESTOR_REQUEST', 'OTHER'] as const;
export const CLOSURE_REASON_CODES = ['INVESTOR_REQUEST', 'DECEASED', 'REGULATORY_INSTRUCTION', 'DUPLICATE_ACCOUNT', 'OTHER'] as const;
export const BANK_VERIFICATION_METHODS = ['MANUAL_BANK_STATEMENT', 'MANUAL_BANK_LETTER', 'MANUAL_CANCELLED_CHEQUE', 'MANUAL_OTHER_DOCUMENT'] as const;
export const BANK_VERIFICATION_DECISIONS = ['VERIFIED', 'REJECTED'] as const;
export const QUARANTINE_RESOLUTIONS = ['LINK_EXISTING_ACCOUNT', 'CREATE_ACCOUNT', 'NO_ACCOUNT'] as const;

/**
 * Explicit blockers. A request is refused (422 ACCOUNT_ACTION_BLOCKED, context.blockers) when any applies, both when
 * it is made and again when it is approved (an approval that meets a blocker closes the request as STALE with the
 * first blocker as staleReason). Nothing is simulated.
 */
export const BLOCKERS = {
  ACCOUNT_NOT_PENDING_OR_SUSPENDED: 'ACCOUNT_NOT_PENDING_OR_SUSPENDED',
  ACCOUNT_CLOSED: 'ACCOUNT_CLOSED',
  ACCOUNT_NOT_ACTIVE: 'ACCOUNT_NOT_ACTIVE',
  OWNERSHIP_INVALID: 'OWNERSHIP_INVALID',
  OWNERSHIP_QUARANTINED: 'OWNERSHIP_QUARANTINED',
  KYC_NOT_APPROVED: 'KYC_NOT_APPROVED',
  JOINT_MEMBER_KYC_NOT_APPROVED: 'JOINT_MEMBER_KYC_NOT_APPROVED',
  BANK_DETAILS_MISSING: 'BANK_DETAILS_MISSING',
  BANK_DETAILS_NOT_VERIFIED: 'BANK_DETAILS_NOT_VERIFIED',
  BANK_SOURCE_CHANGED: 'BANK_SOURCE_CHANGED',
  BANK_SOURCE_UNAVAILABLE: 'BANK_SOURCE_UNAVAILABLE',
  BANK_SOURCE_NOT_APPROVED: 'BANK_SOURCE_NOT_APPROVED',
  BANK_SOURCE_INCOMPLETE: 'BANK_SOURCE_INCOMPLETE',
  JOINT_BANK_SOURCE_NOT_SUPPORTED: 'JOINT_BANK_SOURCE_NOT_SUPPORTED',
  BANK_DETAILS_UNCHANGED: 'BANK_DETAILS_UNCHANGED',
  ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE: 'ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE',
  OWNER_DEACTIVATED: 'OWNER_DEACTIVATED',
  INVESTOR_ALREADY_DEACTIVATED: 'INVESTOR_ALREADY_DEACTIVATED',
  INVESTOR_HAS_ACTIVE_ACCOUNT: 'INVESTOR_HAS_ACTIVE_ACCOUNT',
  INVESTOR_IN_ACTIVE_JOINT_ACCOUNT: 'INVESTOR_IN_ACTIVE_JOINT_ACCOUNT',
  NOT_AN_INVESTOR: 'NOT_AN_INVESTOR',
  NO_CHANGE: 'NO_CHANGE',
  QUARANTINE_NOT_OPEN: 'QUARANTINE_NOT_OPEN',
  QUARANTINE_TARGET_INVALID: 'QUARANTINE_TARGET_INVALID',
  PORTFOLIO_ALREADY_LINKED: 'PORTFOLIO_ALREADY_LINKED',
  ACCOUNT_ALREADY_HAS_PORTFOLIO: 'ACCOUNT_ALREADY_HAS_PORTFOLIO',
  OWNER_ALREADY_HAS_ACCOUNT: 'OWNER_ALREADY_HAS_ACCOUNT',
  VERIFIER_NOT_INDEPENDENT: 'VERIFIER_NOT_INDEPENDENT',
  BANK_RECORD_NOT_PENDING: 'BANK_RECORD_NOT_PENDING',
  PORTFOLIO_HAS_HOLDINGS: 'PORTFOLIO_HAS_HOLDINGS',
} as const;
export type Blocker = (typeof BLOCKERS)[keyof typeof BLOCKERS];

/**
 * Deterministic English labels for the blocker codes (the API returns the CODE STRING only; this map is the reference
 * copy the frontend renders — it is also published as `x-starfetch-blocker-labels` in the OpenAPI document). A code a
 * client does not know (added later) is rendered with BLOCKER_FALLBACK_LABEL, never hidden and never treated as
 * "available".
 */
export const BLOCKER_LABELS: Readonly<Record<Blocker, string>> = {
  ACCOUNT_NOT_PENDING_OR_SUSPENDED: 'Only a pending or suspended account can be activated.',
  ACCOUNT_CLOSED: 'The account is closed.',
  ACCOUNT_NOT_ACTIVE: 'Only an active account can be suspended.',
  OWNERSHIP_INVALID: 'The account owner is not a valid owner for this account type.',
  OWNERSHIP_QUARANTINED: 'The owner has an open reconciliation (quarantine) finding.',
  KYC_NOT_APPROVED: 'KYC has not been approved.',
  JOINT_MEMBER_KYC_NOT_APPROVED: 'KYC has not been approved for every joint member.',
  BANK_DETAILS_MISSING: 'No bank details are on record.',
  BANK_DETAILS_NOT_VERIFIED: 'The bank details have not been verified yet.',
  BANK_SOURCE_CHANGED: "The investor's bank details source changed after it was adopted; adopt and verify it again.",
  BANK_SOURCE_UNAVAILABLE: "The investor's bank details source cannot be read right now.",
  BANK_SOURCE_NOT_APPROVED: "The investor's bank details source is not approved yet (KYC or corporate application).",
  BANK_SOURCE_INCOMPLETE: "The investor's bank details source is incomplete.",
  JOINT_BANK_SOURCE_NOT_SUPPORTED: 'Bank details for joint accounts are not supported in this release.',
  BANK_DETAILS_UNCHANGED: 'The bank details already match the current source.',
  ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE: 'Suspend the account (approved suspension) before replacing its bank details.',
  OWNER_DEACTIVATED: 'An owner of this account is deactivated.',
  INVESTOR_ALREADY_DEACTIVATED: 'The investor is already deactivated.',
  INVESTOR_HAS_ACTIVE_ACCOUNT: 'The investor owns an active account; suspend or close it first.',
  INVESTOR_IN_ACTIVE_JOINT_ACCOUNT: 'The investor is a member of an active joint account; suspend or close it first.',
  NOT_AN_INVESTOR: 'The user is not an investor.',
  NO_CHANGE: 'Nothing would change.',
  QUARANTINE_NOT_OPEN: 'The quarantine finding is already resolved.',
  QUARANTINE_TARGET_INVALID: 'This resolution does not fit the quarantine finding.',
  PORTFOLIO_ALREADY_LINKED: 'The portfolio is already linked to an account.',
  ACCOUNT_ALREADY_HAS_PORTFOLIO: 'The account already has a portfolio.',
  OWNER_ALREADY_HAS_ACCOUNT: 'The owner already has an account.',
  VERIFIER_NOT_INDEPENDENT: 'You requested or approved this change, so you cannot verify it.',
  BANK_RECORD_NOT_PENDING: 'These bank details are not awaiting verification.',
  PORTFOLIO_HAS_HOLDINGS: 'The linked portfolio still has holdings.',
};
export const BLOCKER_FALLBACK_LABEL = 'This action is not available right now.';

/** Label for a blocker code; unknown codes get the generic fallback (never an empty string). */
export function blockerLabel(code: string): string {
  return Object.prototype.hasOwnProperty.call(BLOCKER_LABELS, code) ? BLOCKER_LABELS[code as Blocker] : BLOCKER_FALLBACK_LABEL;
}

/** A3 error codes (in addition to the A2 ADMIN_ERROR codes). */
export const A3_ERROR = {
  ACCOUNT_ACTION_BLOCKED: 'ACCOUNT_ACTION_BLOCKED',
} as const;

export const A3_POLICY = {
  pageSizeDefault: 25,
  pageSizeMax: 100,
  searchMin: 2,
  searchMax: 80,
  noteMax: 500,
} as const;
