"use client";

/**
 * THE BROWSER-SIDE CLIENT for the admin auth BFF.
 *
 * This module knows NOTHING about signing, keys, the backend URL or the canonical
 * string. It calls same-origin `/api/admin-auth/*` endpoints, which is the only
 * surface the browser can reach: the host policy refuses `/api/v1/admin/*` on both
 * the admin and the public hostname, so a browser cannot bypass this module even
 * if it tried.
 *
 * Two rules are structural here rather than stylistic:
 *
 *  1. **A 2xx from `login` is never a sign-in.** `login()` returns a challenge, and
 *     the type it returns has no path to a session. Callers that want a session
 *     must call `verifyMfa()`, and even that only reports what the BFF said.
 *
 *  2. **A recovery restriction is not an error to retry.** `verifyRecovery()`
 *     resolves with a discriminated result whose restricted branch carries the
 *     required copy and no retry affordance. The component cannot flatten it into
 *     a generic failure without the type system objecting.
 */

import { ADMIN_COOKIES } from "./cookie-names";

/** Error codes this client acts on. Anything else is surfaced generically. */
export type AuthErrorCode =
  | "INVALID_CREDENTIALS"
  | "UNAUTHENTICATED"
  | "MFA_INVALID_CODE"
  | "MFA_RECOVERY_CODE_INVALID"
  | "MFA_CHALLENGE_INVALID"
  | "MFA_CHALLENGE_EXPIRED"
  | "MFA_CHALLENGE_LOCKED"
  | "MFA_ENROLMENT_REQUIRED"
  | "MFA_METHOD_UNSUPPORTED"
  | "MFA_NOT_ENROLLED"
  | "ENROLMENT_PIN_INVALID"
  | "CSRF_REJECTED"
  | "FORBIDDEN"
  | "STEP_UP_REQUIRED"
  | "STEP_UP_INVALID"
  | "LAST_FACTOR"
  | "RATE_LIMITED"
  | "FEATURE_UNAVAILABLE"
  | "VALIDATION_FAILED"
  | "PASSWORD_POLICY_VIOLATION"
  | "CONFLICT"
  | "RECOVERY_SECURITY_REVIEW_REQUIRED"
  | "RESOURCE_VERSION_STALE"
  | "CHALLENGE_REQUIRED"
  | "ADMIN_REQUEST_FAILED"
  | "NETWORK_ERROR"
  | "HTTP_5XX";

export type AuthFailure = { ok: false; status: number; code: string; message: string };
export type AuthSuccess<T> = { ok: true; data: T };
export type AuthResult<T> = AuthSuccess<T> | AuthFailure;

/**
 * Reads the CSRF token from the readable cookie.
 *
 * The cookie is the source of truth and the header is a copy of it. The value is
 * decoded because the server URL-encodes it when setting it, and an un-decoded
 * value would fail the double-submit comparison for any token containing an
 * escape â€” a failure that looks like a security rejection but is really an
 * encoding bug.
 */
export function readCsrfToken(): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${ADMIN_COOKIES.csrf}=([^;]*)`));
  if (!match) return null;
  const raw = match[1];
  try {
    return decodeURIComponent(raw);
  } catch {
    // A malformed value is not a token. Returning it raw would send a header the
    // server cannot match; returning null makes the miss explicit.
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Extracts `{ code, message }` from an error body without trusting its shape. */
function readError(status: number, payload: unknown): AuthFailure {
  if (isRecord(payload) && isRecord(payload.error)) {
    const code = typeof payload.error.code === "string" ? payload.error.code : `HTTP_${status}`;
    const message = typeof payload.error.message === "string" ? payload.error.message : "";
    return { ok: false, status, code, message: message || defaultMessage(status) };
  }
  return { ok: false, status, code: `HTTP_${status}`, message: defaultMessage(status) };
}

function defaultMessage(status: number): string {
  switch (status) {
    case 401:
      return "We could not sign you in with those details.";
    case 403:
      return "That action was refused. No changes were made.";
    case 409:
      return "This item changed. Reload and try again.";
    case 422:
      return "Please check the details you entered.";
    case 423:
      return "This is temporarily locked. No session was issued.";
    case 429:
      return "Too many attempts. Please wait before trying again.";
    case 503:
      return "The admin service is not available right now. No changes were made.";
    default:
      return "The request could not be completed. No changes were made.";
  }
}

/**
 * One BFF call.
 *
 * `activity` is sent as a header for the session read so the BFF can sign a
 * `passive` poll (which must NOT extend the idle window) differently from a
 * `navigation`. It is only read for the session operation; every other operation
 * uses its own declared activity.
 */
async function call<T>(
  action: string,
  options: {
    method?: "GET" | "POST";
    body?: unknown;
    activity?: "navigation" | "passive" | "interactive";
    stepUpToken?: string | null;
    factorId?: string;
    signal?: AbortSignal;
  } = {},
): Promise<AuthResult<T>> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { Accept: "application/json" };

  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    // Every mutation carries the double-submit token. If the cookie is absent the
    // header is omitted rather than sent empty, so the server's "missing" branch
    // is what fires â€” an empty string is indistinguishable from a wrong one and
    // would be reported as a mismatch.
    const csrf = readCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  if (options.activity) headers["X-SF-Activity"] = options.activity;
  if (options.stepUpToken) headers["X-SF-Step-Up"] = options.stepUpToken;
  if (options.factorId) headers["X-SF-Factor-Id"] = options.factorId;

  let response: Response;
  try {
    response = await fetch(`/api/admin-auth/${action}`, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      signal: options.signal,
      ...(method === "POST" ? { body: JSON.stringify(options.body ?? {}) } : {}),
    });
  } catch (error) {
    if ((error as Error)?.name === "AbortError") throw error;
    return { ok: false, status: 0, code: "NETWORK_ERROR", message: "The admin service is unreachable. No changes were made." };
  }

  const payload: unknown = await response.json().catch(() => null);

  if (!response.ok) return readError(response.status, payload);

  // Unwrap `{ data }` when present; otherwise pass the body through. The BFF
  // always wraps, but tolerating both keeps this client usable against the
  // backend's own shape in a direct test.
  const data = isRecord(payload) && "data" in payload ? payload.data : payload;
  return { ok: true, data: data as T };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ sign-in

export type ChallengeView = {
  step: "MFA_REQUIRED" | "MFA_ENROLMENT_REQUIRED";
  challengeExpiresAt: string;
  methods: Array<"totp" | "recovery-code">;
  attemptsRemaining: number;
};

/**
 * Step one. Returns a CHALLENGE, never a session.
 *
 * The return type cannot express success-as-signed-in, because the backend cannot
 * produce one from a password.
 */
export function login(email: string, password: string): Promise<AuthResult<ChallengeView>> {
  return call<ChallengeView>("login", { method: "POST", body: { email, password } });
}

export function mfaStatus(signal?: AbortSignal): Promise<AuthResult<ChallengeView>> {
  return call<ChallengeView>("mfa-status", { activity: "passive", signal });
}

export function reissueChallenge(): Promise<AuthResult<ChallengeView>> {
  return call<ChallengeView>("mfa-challenge", { method: "POST", body: {} });
}

/** Step two, with a TOTP code. The ONLY call that can produce a session. */
export function verifyMfa(code: string): Promise<AuthResult<ClientSession>> {
  return call<ClientSession>("mfa-verify", { method: "POST", body: { method: "totp", code } });
}

/**
 * Step two, with a recovery code.
 *
 * The success type is deliberately NOT a session: the backend restricts the
 * account and clears the cookies, reporting 403 RECOVERY_SECURITY_REVIEW_REQUIRED.
 * A 2xx here would be a contract violation, and this client reports it as one
 * rather than pretending the caller is signed in.
 */
export type RecoveryResult =
  | { kind: "restricted"; message: string }
  | { kind: "failed"; message: string; retryable: boolean };

export async function verifyRecoveryCode(code: string): Promise<RecoveryResult> {
  const result = await call<unknown>("mfa-recovery", { method: "POST", body: { code } });
  if (result.ok) {
    // A 2xx from recovery is a contract violation: recovery NEVER yields a session.
    // Treating it as success is precisely the bug D-20 exists to prevent.
    return {
      kind: "failed",
      message: "The recovery attempt did not follow the expected security flow. Please contact a Super Admin.",
      retryable: false,
    };
  }
  if (result.code === "RECOVERY_SECURITY_REVIEW_REQUIRED") {
    return { kind: "restricted", message: result.message };
  }
  // An invalid code IS retryable â€” it means the code was wrong, not that the
  // account is restricted.
  const retryable = result.code === "MFA_RECOVERY_CODE_INVALID" || result.code === "MFA_CHALLENGE_INVALID";
  return { kind: "failed", message: result.message, retryable };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ enrolment

export type EnrolmentView = {
  enrolmentId: string;
  otpauthUri: string;
  issuer: string;
  accountLabel: string;
  digits: number;
  period: number;
  algorithm: string;
};

export function beginEnrolment(enrolmentPin: string): Promise<AuthResult<EnrolmentView>> {
  return call<EnrolmentView>("mfa-enrol", { method: "POST", body: { method: "totp", enrolmentPin } });
}

/**
 * Confirms enrolment and returns the recovery codes ONCE.
 *
 * The codes are returned to the caller and are never persisted by this module:
 * there is no localStorage write, no cookie and no cache. Once the component stops
 * rendering them they are gone, which is the correct behaviour for a one-time
 * display.
 */
export type EnrolmentConfirmed = { recoveryCodes: string[] };

export function confirmEnrolment(enrolmentId: string, code: string): Promise<AuthResult<EnrolmentConfirmed>> {
  return call<EnrolmentConfirmed>("mfa-enrol-confirm", { method: "POST", body: { enrolmentId, code } });
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ session

export type ClientSession = {
  staffId: string;
  displayName: string;
  role: "STAFF";
  roles: string[];
  permissions: string[];
  sessionExpiresAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  securityActionRequired: "LOW_RECOVERY_CODES" | null;
  accountVersion: number;
};

/**
 * The session read.
 *
 * `activity` distinguishes a page navigation (which extends the idle window) from
 * a background poll (which must not). Getting this wrong is not cosmetic: a
 * `passive` poll signed as `navigation` would let an abandoned browser tab keep a
 * staff session alive indefinitely.
 */
export function readSession(
  activity: "navigation" | "passive" = "passive",
  signal?: AbortSignal,
): Promise<AuthResult<ClientSession>> {
  return call<ClientSession>("session", { activity, signal });
}

export function logout(): Promise<AuthResult<{ loggedOut: boolean }>> {
  return call<{ loggedOut: boolean }>("logout", { method: "POST", body: {} });
}

export type SessionHistoryEntry = {
  current: boolean;
  createdAt: string;
  endedAt: string | null;
  endReason: string | null;
  ipClass: string;
  userAgentFamily: string;
};

export function readSessions(): Promise<AuthResult<{ sessions: SessionHistoryEntry[] }>> {
  return call<{ sessions: SessionHistoryEntry[] }>("sessions", { activity: "passive" });
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ step-up

export type StepUpStart = { challengeId: string; challengeExpiresAt: string };

export function startStepUp(bindings: {
  operation: string;
  targetType: "staff_account" | "staff_mfa_factor";
  targetId: string;
  targetVersion: number;
}): Promise<AuthResult<StepUpStart>> {
  return call<StepUpStart>("step-up", {
    method: "POST",
    body: { ...bindings, payloadHash: EMPTY_PAYLOAD_HASH },
  });
}

/**
 * SHA-256 of the empty string.
 *
 * All three A1 step-up-protected requests have no body, so this is the payload
 * binding for each. It is stated as a literal because it is a property of the
 * protected REQUEST, not a value computed from anything the browser holds.
 */
export const EMPTY_PAYLOAD_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function verifyStepUp(challengeId: string, code: string): Promise<AuthResult<unknown>> {
  return call("step-up-verify", { method: "POST", body: { challengeId, code } });
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ factor management

export type FactorView = {
  id: string;
  type: "totp";
  status: "ACTIVE" | "PENDING";
  version: number;
  createdAt: string;
  confirmedAt: string | null;
  isCurrent: boolean;
};

export function readFactors(): Promise<AuthResult<{ factors: FactorView[] }>> {
  return call<{ factors: FactorView[] }>("mfa-factors", { activity: "passive" });
}

export function readRemainingRecoveryCodes(): Promise<AuthResult<{ remaining: number }>> {
  return call<{ remaining: number }>("recovery-codes-remaining", { activity: "passive" });
}

/**
 * Regenerates recovery codes. Requires a step-up token, which is single-use.
 *
 * The new codes are returned once and never stored here.
 */
export function regenerateRecoveryCodes(stepUpToken: string): Promise<AuthResult<{ recoveryCodes: string[] }>> {
  return call<{ recoveryCodes: string[] }>("recovery-codes-regenerate", { method: "POST", body: {}, stepUpToken });
}

export function rotateTotp(stepUpToken: string): Promise<AuthResult<EnrolmentView>> {
  return call<EnrolmentView>("totp-rotate", { method: "POST", body: {}, stepUpToken });
}

export function confirmTotpRotation(enrolmentId: string, code: string): Promise<AuthResult<{ ok: boolean }>> {
  return call<{ ok: boolean }>("totp-rotate-confirm", { method: "POST", body: { enrolmentId, code } });
}

export function revokeFactor(factorId: string, stepUpToken: string): Promise<AuthResult<{ ok: boolean }>> {
  return call<{ ok: boolean }>("factor-revoke", { method: "POST", body: {}, stepUpToken, factorId });
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ invitation and reset (public)

/**
 * INVITATION PREVIEW â€” the backend's ACTUAL response.
 *
 * `staff-account-flows.service.ts:106` returns exactly
 * `{ maskedEmail, displayName, expiresAt }`. An earlier draft of this type
 * declared `emailMasked`, `role` and `invitedByName`, none of which the backend
 * sends: it was a guess shaped like the endpoint's NAME rather than its body.
 * A guessed response field is not a harmless placeholder â€” it renders as
 * `undefined` in the UI and reads like real data, so the three real fields are
 * the only ones declared and the panel shows only these.
 *
 * Note there is deliberately no role: an invitation does not tell the invitee
 * what permissions it carries, and the portal must not imply it does.
 */
export type InvitationPreview = {
  maskedEmail: string;
  displayName: string;
  expiresAt: string;
};

export function previewInvitation(invitationToken: string): Promise<AuthResult<InvitationPreview>> {
  return call<InvitationPreview>("invitation-preview", { method: "POST", body: { invitationToken } });
}

export function acceptInvitation(invitationToken: string, password: string): Promise<AuthResult<{ step: string }>> {
  return call<{ step: string }>("invitation-accept", { method: "POST", body: { invitationToken, password } });
}

export function requestPasswordReset(email: string): Promise<AuthResult<{ accepted: boolean }>> {
  return call<{ accepted: boolean }>("password-reset-request", { method: "POST", body: { email } });
}

export function completePasswordReset(
  resetToken: string,
  newPassword: string,
  code: string,
): Promise<AuthResult<{ ok: boolean }>> {
  return call<{ ok: boolean }>("password-reset-complete", { method: "POST", body: { resetToken, newPassword, code } });
}
