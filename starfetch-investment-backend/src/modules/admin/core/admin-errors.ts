import { HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { Request } from 'express';

/**
 * The admin error vocabulary. MFA_* codes are exactly the codes the merged
 * frontend understands (lib/admin/mfa.ts `MfaErrorCode`); INVALID_CREDENTIALS,
 * CSRF_REJECTED, STEP_UP_*, LAST_FACTOR, RATE_LIMITED and FEATURE_UNAVAILABLE
 * follow the A0 contract. Envelope: the existing AllExceptionsFilter shape.
 */
export const ADMIN_ERROR = {
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  MFA_INVALID_CODE: 'MFA_INVALID_CODE',
  MFA_RECOVERY_CODE_INVALID: 'MFA_RECOVERY_CODE_INVALID',
  MFA_CHALLENGE_INVALID: 'MFA_CHALLENGE_INVALID',
  MFA_CHALLENGE_EXPIRED: 'MFA_CHALLENGE_EXPIRED',
  MFA_CHALLENGE_LOCKED: 'MFA_CHALLENGE_LOCKED',
  MFA_ENROLMENT_REQUIRED: 'MFA_ENROLMENT_REQUIRED',
  MFA_METHOD_UNSUPPORTED: 'MFA_METHOD_UNSUPPORTED',
  MFA_NOT_ENROLLED: 'MFA_NOT_ENROLLED',
  ENROLMENT_PIN_INVALID: 'ENROLMENT_PIN_INVALID',
  CSRF_REJECTED: 'CSRF_REJECTED',
  FORBIDDEN: 'FORBIDDEN',
  STEP_UP_REQUIRED: 'STEP_UP_REQUIRED',
  STEP_UP_INVALID: 'STEP_UP_INVALID',
  LAST_FACTOR: 'LAST_FACTOR',
  RATE_LIMITED: 'RATE_LIMITED',
  FEATURE_UNAVAILABLE: 'FEATURE_UNAVAILABLE',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  PASSWORD_POLICY: 'PASSWORD_POLICY_VIOLATION',
  CONFLICT: 'CONFLICT',
  /** Hardening H-07: a valid recovery code, or any later login of the restricted account. */
  RECOVERY_SECURITY_REVIEW_REQUIRED: 'RECOVERY_SECURITY_REVIEW_REQUIRED',
  /** Hardening H-10: the step-up / If-Match target version is no longer current. */
  RESOURCE_VERSION_STALE: 'RESOURCE_VERSION_STALE',
  // ── Phase A2 (staff governance / maker-checker) ──
  /** A0 maker-checker §4.7: the maker (or the affected staff member) tried to decide the request. */
  SELF_APPROVAL_FORBIDDEN: 'SELF_APPROVAL_FORBIDDEN',
  AFFECTED_PARTY_FORBIDDEN: 'AFFECTED_PARTY_FORBIDDEN',
  /** The request is not PENDING any more (approved, rejected, cancelled, expired or stale). */
  APPROVAL_NOT_PENDING: 'APPROVAL_NOT_PENDING',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  /** A pending request for the same action and target already exists (context.approvalRequestId). */
  APPROVAL_ALREADY_PENDING: 'APPROVAL_ALREADY_PENDING',
  /** Idempotency-Key reused with a different body. */
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  PRECONDITION_REQUIRED: 'PRECONDITION_REQUIRED',
  /**
   * A4/A5 operational closeout (role-editor concurrency): the role-definition change was prepared from an effective
   * definition that is no longer the effective one (context.currentEffectiveVersion). Reload the role and re-apply the edit.
   */
  ROLE_EFFECTIVE_VERSION_STALE: 'ROLE_EFFECTIVE_VERSION_STALE',
  /** The action is not valid for the target's current state (wrong stage, 422). */
  INVALID_STATE: 'INVALID_STATE',
  LAST_SUPER_ADMIN_PROTECTED: 'LAST_SUPER_ADMIN_PROTECTED',
  ROLE_CONFLICT: 'ROLE_CONFLICT',
  NOT_FOUND: 'NOT_FOUND',
  /** No eligible independent checker exists (context.emergencyRecovery: AVAILABLE | DISABLED). */
  NO_ELIGIBLE_CHECKER: 'NO_ELIGIBLE_CHECKER',
  /** A2-IR: the caller is not an eligible independent recovery authorizer (role, permissions, status). */
  RECOVERY_AUTHORIZER_INELIGIBLE: 'RECOVERY_AUTHORIZER_INELIGIBLE',
  /** A2-IR: the recovery record was already authorized (re-enrolment pending); nothing was changed. */
  RECOVERY_ALREADY_AUTHORIZED: 'RECOVERY_ALREADY_AUTHORIZED',
} as const;

/** 423 Locked is not in this Nest version's HttpStatus enum. */
export const HTTP_LOCKED = 423;

export function adminError(status: HttpStatus | number, code: string, message: string, context?: Record<string, unknown>) {
  return new HttpException({ code, message, ...(context ? { context } : {}) }, status);
}

/** Byte-identical to Nest's unknown-route 404 (RoutesResolver not-found handler). */
export function routeNotFound(req: Request): NotFoundException {
  return new NotFoundException(`Cannot ${req.method} ${req.originalUrl ?? req.url}`);
}

export const invalidCredentials = () =>
  adminError(HttpStatus.UNAUTHORIZED, ADMIN_ERROR.INVALID_CREDENTIALS, 'We could not sign you in with those details.');

export const unauthenticated = () =>
  adminError(HttpStatus.UNAUTHORIZED, ADMIN_ERROR.UNAUTHENTICATED, 'Staff authentication required.');

export const csrfRejected = () => adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.CSRF_REJECTED, 'Security token rejected.');

export const featureUnavailable = () =>
  adminError(
    HttpStatus.SERVICE_UNAVAILABLE,
    ADMIN_ERROR.FEATURE_UNAVAILABLE,
    'Staff authentication is temporarily unavailable.',
  );

export const challengeInvalid = () =>
  adminError(HttpStatus.UNAUTHORIZED, ADMIN_ERROR.MFA_CHALLENGE_INVALID, 'Start sign-in again.');

export const challengeExpired = () =>
  adminError(HttpStatus.UNAUTHORIZED, ADMIN_ERROR.MFA_CHALLENGE_EXPIRED, 'The verification step expired. Sign in again.');

export const challengeLocked = () =>
  adminError(HTTP_LOCKED, ADMIN_ERROR.MFA_CHALLENGE_LOCKED, 'Too many incorrect codes. Sign in again later.');

export const invalidCode = (attemptsRemaining: number) =>
  adminError(HttpStatus.UNAUTHORIZED, ADMIN_ERROR.MFA_INVALID_CODE, 'That code is not valid. Use a new code.', {
    attemptsRemaining,
  });

export const stepUpRequired = () =>
  adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.STEP_UP_REQUIRED, 'Re-authentication is required for this action.');

export const stepUpInvalid = () =>
  adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.STEP_UP_INVALID, 'The re-authentication is not valid for this action.');

export const validationFailed = (message = 'One or more fields require attention.') =>
  adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.VALIDATION_FAILED, message);

export class RateLimitedException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super({ code: ADMIN_ERROR.RATE_LIMITED, message: 'Too many attempts. Try again later.' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** Hardening H-02: a concurrent change won the race (no automatic retry). */
export const conflict = () =>
  adminError(HttpStatus.CONFLICT, ADMIN_ERROR.CONFLICT, 'Another change to this account happened at the same time. Try again.');

/** Hardening H-07. `context` never contains secrets. */
export const recoveryReviewRequired = (context: Record<string, unknown>) =>
  adminError(
    HttpStatus.FORBIDDEN,
    ADMIN_ERROR.RECOVERY_SECURITY_REVIEW_REQUIRED,
    'Recovery code accepted. A security review is required before you can sign in.',
    { restriction: 'RECOVERY_REVIEW_PENDING', sessionIssued: false, ...context },
  );

/** Hardening H-10. */
export const resourceVersionStale = (currentVersion: number) =>
  adminError(HttpStatus.CONFLICT, ADMIN_ERROR.RESOURCE_VERSION_STALE, 'This item changed. Reload and try again.', { currentVersion });

// ── Phase A2 helpers ──────────────────────────────────────────────────────────

/** A2-12: the governance feature flag is off (distinct from "denied" and from the generic disabled-API 404). */
export const governanceUnavailable = (feature = 'STAFF_GOVERNANCE') =>
  adminError(HttpStatus.SERVICE_UNAVAILABLE, ADMIN_ERROR.FEATURE_UNAVAILABLE, 'This feature is not available yet.', { feature });

export const forbidden = (message = 'You do not have permission for this action.', context?: Record<string, unknown>) =>
  adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.FORBIDDEN, message, context);

export const notFound = (what = 'The item') => adminError(HttpStatus.NOT_FOUND, ADMIN_ERROR.NOT_FOUND, `${what} was not found.`);

export const invalidState = (message: string, context?: Record<string, unknown>) =>
  adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.INVALID_STATE, message, context);
