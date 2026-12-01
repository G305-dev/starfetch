/**
 * Phase A1 — admin staff-security constants.
 *
 * Every numeric policy here is the value fixed by the A1 brief (2026-11-27).
 * Changing one is a security decision (D-44) and must be reflected in
 * ADMIN_A1_DECISION_REGISTER_UPDATED.md and the OpenAPI document.
 */

export const ADMIN_ROUTE_PREFIX = 'admin';

export const ADMIN_COOKIES = {
  session: '__Host-sf_admin_session',
  challenge: '__Host-sf_admin_mfa',
  csrf: '__Host-sf_admin_csrf',
} as const;

/** Cookies the BFF may forward. Anything else (e.g. investor `sf_refresh`) is a 404. */
export const ADMIN_FORWARDABLE_COOKIES: ReadonlySet<string> = new Set([
  ADMIN_COOKIES.session,
  ADMIN_COOKIES.challenge,
]);

export const ADMIN_HEADERS = {
  client: 'x-sf-admin-client',
  keyId: 'x-sf-admin-key-id',
  timestamp: 'x-sf-admin-timestamp',
  nonce: 'x-sf-admin-nonce',
  clientIp: 'x-sf-admin-client-ip',
  activity: 'x-sf-admin-activity',
  contentSha256: 'x-sf-admin-content-sha256',
  signature: 'x-sf-admin-signature',
  requestId: 'x-request-id',
  csrf: 'x-csrf-token',
  legacyCsrf: 'x-sf-csrf',
  stepUp: 'x-sf-step-up',
  ifMatch: 'if-match',
  idempotencyKey: 'idempotency-key',
} as const;

export const ADMIN_CLIENT_ID = 'bff-v1';
export const ADMIN_SIGNATURE_VERSION = 'SF-ADMIN-HMAC-V1';

export const ADMIN_POLICY = {
  /** ± seconds accepted between the BFF timestamp and the backend clock. */
  hmacWindowSeconds: 60,
  /** Nonces are retained for the full ±window plus this margin. */
  nonceRetentionMarginSeconds: 300,

  loginPerEmail: { limit: 10, windowSeconds: 15 * 60 },
  loginPerIp: { limit: 30, windowSeconds: 15 * 60 },

  challengeTtlSeconds: 300,
  challengeMaxFailures: 5,
  lockedChallengesBeforeAccountLock: { limit: 3, windowSeconds: 60 * 60 },
  accountLockSeconds: 30 * 60,

  invitationTtlSeconds: 72 * 60 * 60,
  invitationPerIp: { limit: 20, windowSeconds: 60 * 60 },
  enrolmentPinDigits: 8,
  enrolmentPinMaxFailures: 5,

  passwordResetTtlSeconds: 30 * 60,
  passwordResetPerEmail: { limit: 3, windowSeconds: 60 * 60 },
  passwordResetCompletePerIp: { limit: 20, windowSeconds: 60 * 60 },
  passwordResetMaxFailures: 5,

  recoveryCodeCount: 10,
  /** Hardening: `securityActionRequired = LOW_RECOVERY_CODES` at or below this many unused codes. */
  lowRecoveryCodesThreshold: 2,

  stepUpGrantTtlSeconds: 5 * 60,
  stepUpPerSession: { limit: 10, windowSeconds: 60 * 60 },

  sessionIdleSeconds: 15 * 60,
  sessionAbsoluteSeconds: 8 * 60 * 60,
  /** GET /auth/sessions returns the current session plus this many ended ones. */
  sessionHistory: 10,

  passwordMinLength: 12,
  passwordMaxLength: 256,
  maxBodyBytes: 64 * 1024,
} as const;

export const TOTP_PARAMS = {
  digits: 6,
  periodSeconds: 30,
  algorithm: 'SHA1',
  /** Accepted drift, in steps, either side of the current step. */
  window: 1,
  secretBytes: 20,
  issuer: 'Starfetch Admin',
} as const;

export const STRICT_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
