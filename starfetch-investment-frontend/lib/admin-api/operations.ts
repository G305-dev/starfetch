/**
 * THE ADMIN A1 OPERATION TABLE — all 22 operations, and nothing else.
 *
 * Transcribed from backend PR #80 `docs/admin/ADMIN_A1_OPENAPI.yaml` at commit
 * 4001b79. This is the frontend's ONLY declaration of what the admin surface can
 * call. The BFF builds its routing from this table and the tests assert its
 * contents against the OpenAPI document, so an operation added to the backend
 * without being added here is unreachable, and an operation invented here without
 * existing on the backend fails the compatibility test instead of shipping.
 *
 * Three columns carry the security weight:
 *
 *   - `credential` — what the caller must already hold. `none` for the
 *     pre-session operations (sign in, invitation, reset), `challenge` for
 *     everything between password and second factor, `session` for everything
 *     after. A `none` operation forwards NO cookie at all: not an empty one, not
 *     "whatever was lying around".
 *
 *   - `csrf` — whether the backend's `AdminCsrfGuard` demands `X-CSRF-Token`.
 *     Note that this is per-OPERATION and not per-method: `POST /auth/login` and
 *     `POST /auth/invitations/preview` are POSTs that the backend does NOT
 *     CSRF-protect (there is no session to protect yet), while
 *     `POST /auth/mfa/challenge` is. Deriving this from the HTTP method would
 *     send a token the backend does not expect on three operations and omit one
 *     it does expect on zero — the safe direction is to read the column.
 *
 *   - `stepUp` — whether the operation ALSO requires `X-SF-Step-Up`. Two
 *     operations require a step-up token to be spent: regenerating recovery codes
 *     and rotating the authenticator. Factor revocation requires one too.
 *
 * `activity` is `interactive` for anything that changes state, `navigation` for a
 * session read triggered by moving between pages, and `passive` for a background
 * poll. Only `navigation` and `interactive` extend the idle window; `passive`
 * never does, which is what stops a background poller from keeping an abandoned
 * session alive forever.
 */

import type { AdminActivity } from "./signing";

export type AdminOperationId =
  | "login"
  | "mfaStatus"
  | "mfaChallenge"
  | "mfaVerify"
  | "mfaRecovery"
  | "mfaEnrol"
  | "mfaEnrolConfirm"
  | "session"
  | "logout"
  | "sessions"
  | "stepUp"
  | "stepUpVerify"
  | "mfaFactors"
  | "recoveryCodesRemaining"
  | "recoveryCodesRegenerate"
  | "totpRotate"
  | "totpRotateConfirm"
  | "factorRevoke"
  | "invitationPreview"
  | "invitationAccept"
  | "passwordResetRequest"
  | "passwordResetComplete";

export type AdminCredential = "none" | "challenge" | "session";

export type AdminOperation = {
  id: AdminOperationId;
  method: "GET" | "POST";
  /** Path relative to `/api/v1/admin`. */
  path: string;
  credential: AdminCredential;
  /** The backend's AdminCsrfGuard demands `X-CSRF-Token`. */
  csrf: boolean;
  /** The backend demands `X-SF-Step-Up`. */
  stepUp: boolean;
  activity: AdminActivity;
  /**
   * True only for the operations that may set the staff session cookie. Exactly
   * one operation has this: `mfa/verify`. Enrolment confirmation deliberately
   * does not — it activates a factor and returns the recovery codes, and the
   * staff member still has to sign in with the NEXT code.
   */
  establishesSession: boolean;
  /** May the BFF relay `Set-Cookie` from this response? */
  relaysCookies: boolean;
};

/**
 * The table. Ordered as the backend controller orders it, so a reviewer can
 * diff the two files side by side.
 */
export const ADMIN_OPERATIONS: readonly AdminOperation[] = [
  // ── Pre-session ──────────────────────────────────────────────────────────
  {
    id: "login",
    method: "POST",
    path: "/auth/login",
    credential: "none",
    csrf: false,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    // Issues the pending-challenge cookie and the CSRF cookie. Never a session.
    relaysCookies: true,
  },
  {
    id: "mfaStatus",
    method: "GET",
    path: "/auth/mfa/status",
    credential: "challenge",
    csrf: false,
    stepUp: false,
    activity: "passive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "mfaChallenge",
    method: "POST",
    path: "/auth/mfa/challenge",
    credential: "challenge",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    // Rotates the challenge token and the CSRF token.
    relaysCookies: true,
  },
  {
    id: "mfaVerify",
    method: "POST",
    path: "/auth/mfa/verify",
    credential: "challenge",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    // THE ONLY OPERATION THAT MAY ESTABLISH A SESSION.
    establishesSession: true,
    // Sets the session cookie, clears the challenge cookie, rotates CSRF.
    relaysCookies: true,
  },
  {
    id: "mfaRecovery",
    method: "POST",
    path: "/auth/mfa/recovery",
    credential: "challenge",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    // D-20 / H-07: a valid recovery code NEVER yields a session. The account is
    // restricted and every session revoked instead. `establishesSession` stays
    // false so that even a backend bug cannot get a cookie relayed here.
    establishesSession: false,
    // Must relay the cookie DELETIONS that clear all three cookies.
    relaysCookies: true,
  },
  {
    id: "mfaEnrol",
    method: "POST",
    path: "/auth/mfa/enrol",
    credential: "challenge",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "mfaEnrolConfirm",
    method: "POST",
    path: "/auth/mfa/enrol/confirm",
    credential: "challenge",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    // Activates the factor and returns recovery codes ONCE. Still no session:
    // the challenge must be completed with the next code at /auth/mfa/verify.
    establishesSession: false,
    relaysCookies: false,
  },

  // ── Invitation and reset (unauthenticated, pre-session) ───────────────────
  {
    id: "invitationPreview",
    method: "POST",
    path: "/auth/invitations/preview",
    credential: "none",
    csrf: false,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "invitationAccept",
    method: "POST",
    path: "/auth/invitations/accept",
    credential: "none",
    csrf: false,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "passwordResetRequest",
    method: "POST",
    path: "/auth/password/reset/request",
    credential: "none",
    csrf: false,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "passwordResetComplete",
    method: "POST",
    path: "/auth/password/reset/complete",
    credential: "none",
    csrf: false,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },

  // ── Session (self-service) ────────────────────────────────────────────────
  {
    id: "session",
    method: "GET",
    path: "/auth/session",
    credential: "session",
    csrf: false,
    stepUp: false,
    // A signed page navigation. This is the ONLY session read that extends idle.
    activity: "navigation",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "logout",
    method: "POST",
    path: "/auth/logout",
    credential: "session",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    // Relays the session and CSRF cookie deletions.
    relaysCookies: true,
  },
  {
    id: "sessions",
    method: "GET",
    path: "/auth/sessions",
    credential: "session",
    csrf: false,
    stepUp: false,
    activity: "passive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "stepUp",
    method: "POST",
    path: "/auth/step-up",
    credential: "session",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "stepUpVerify",
    method: "POST",
    path: "/auth/step-up/verify",
    credential: "session",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "mfaFactors",
    method: "GET",
    path: "/auth/mfa/factors",
    credential: "session",
    csrf: false,
    stepUp: false,
    activity: "passive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "recoveryCodesRemaining",
    method: "GET",
    path: "/auth/mfa/recovery-codes/remaining",
    credential: "session",
    csrf: false,
    stepUp: false,
    activity: "passive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "recoveryCodesRegenerate",
    method: "POST",
    path: "/auth/mfa/recovery-codes/regenerate",
    credential: "session",
    csrf: true,
    stepUp: true,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "totpRotate",
    method: "POST",
    path: "/auth/mfa/totp/rotate",
    credential: "session",
    csrf: true,
    stepUp: true,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "totpRotateConfirm",
    method: "POST",
    path: "/auth/mfa/totp/rotate/confirm",
    credential: "session",
    csrf: true,
    stepUp: false,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
  {
    id: "factorRevoke",
    method: "POST",
    // `{factorId}` is substituted at call time and must be a UUID.
    path: "/auth/mfa/factors/{factorId}/revoke",
    credential: "session",
    csrf: true,
    stepUp: true,
    activity: "interactive",
    establishesSession: false,
    relaysCookies: false,
  },
] as const;

const BY_ID = new Map<AdminOperationId, AdminOperation>(ADMIN_OPERATIONS.map((op) => [op.id, op]));

export function getOperation(id: AdminOperationId): AdminOperation {
  const op = BY_ID.get(id);
  // Unreachable while the id type and the table agree. Throwing rather than
  // returning undefined keeps a future edit from silently producing a request
  // with no credential requirement attached.
  if (!op) throw new Error(`Unknown admin operation: ${id}`);
  return op;
}

/** The operations that may mint a session cookie. The test suite asserts this is exactly one, `mfaVerify`. */
export const SESSION_ESTABLISHING_OPERATIONS = ADMIN_OPERATIONS.filter((op) => op.establishesSession);

/** Operations that may relay `Set-Cookie` upstream -> browser. */
export const COOKIE_RELAYING_OPERATIONS = ADMIN_OPERATIONS.filter((op) => op.relaysCookies);

/** Operations that demand `X-SF-Step-Up`, and therefore need a step-up token spent first. */
export const STEP_UP_REQUIRED_OPERATIONS = ADMIN_OPERATIONS.filter((op) => op.stepUp);

/**
 * Resolves an operation's concrete path, substituting `{factorId}`.
 *
 * A factor id must be a UUID. Accepting anything else would let a caller put a
 * path segment of their choosing into a signed request. The backend parses the
 * parameter with `ParseUUIDPipe`, so a non-UUID is a 400 there and a wasted
 * signature here - but the bigger reason is that a signed request should never
 * carry an unvalidated path component at all.
 */
export function operationPath(op: AdminOperation, params?: { factorId?: string }): string | null {
  if (!op.path.includes("{factorId}")) return op.path;
  const factorId = params?.factorId;
  if (!factorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(factorId)) {
    return null;
  }
  return op.path.replace("{factorId}", factorId);
}
