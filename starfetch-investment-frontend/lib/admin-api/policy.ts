/**
 * RECOVERY-RESTRICTION, STEP-UP AND VERSION SEMANTICS — pure logic, no I/O.
 *
 * These are the three places where the A1 contract is easiest to get subtly wrong,
 * so they are separated from the routes and the components and tested directly:
 *
 *   1. **RECOVERY SECURITY REVIEW (D-20 / H-07).** A *valid* recovery code is not
 *      a sign-in. It restricts the account, revokes every session and clears every
 *      cookie. The backend reports it as **403 `RECOVERY_SECURITY_REVIEW_REQUIRED`
 *      with no session cookie**. The frontend must therefore treat 403 as a
 *      TERMINAL, EXPLANATORY state — not as a retryable failure and not as
 *      anything that could be walked past. The single most dangerous thing this
 *      file can do is classify that code as a generic failure, because the UI would
 *      then show "invalid code, try again" and a staff member would sit in a loop
 *      burning recovery codes until the account was locked.
 *
 *   2. **STEP-UP.** A step-up token is single-use, lives 5 minutes, and is bound to
 *      the operation, the target, the target's version and the payload hash. The
 *      frontend must spend it on exactly the request it was minted for. A 409
 *      `RESOURCE_VERSION_STALE` means the target moved — the correct response is to
 *      refresh the version and restart the step-up, never to retry with the old
 *      token.
 *
 *   3. **VERSION BINDING (H-10).** `accountVersion` comes from the session read for
 *      account-level operations, and `version` comes from `GET /auth/mfa/factors`
 *      for factor-level operations. They are read fresh, at the moment of the
 *      operation, not cached from when the page loaded.
 */

// ─────────────────────────────────────────────────────────── error vocabulary

/**
 * Every error code the A1 backend can return that changes what the UI does.
 * Anything not in this list is a generic failure and is shown as such.
 */
export const A1_ERRORS = {
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  MFA_INVALID_CODE: "MFA_INVALID_CODE",
  MFA_RECOVERY_CODE_INVALID: "MFA_RECOVERY_CODE_INVALID",
  MFA_CHALLENGE_INVALID: "MFA_CHALLENGE_INVALID",
  MFA_CHALLENGE_EXPIRED: "MFA_CHALLENGE_EXPIRED",
  MFA_CHALLENGE_LOCKED: "MFA_CHALLENGE_LOCKED",
  MFA_ENROLMENT_REQUIRED: "MFA_ENROLMENT_REQUIRED",
  MFA_METHOD_UNSUPPORTED: "MFA_METHOD_UNSUPPORTED",
  MFA_NOT_ENROLLED: "MFA_NOT_ENROLLED",
  ENROLMENT_PIN_INVALID: "ENROLMENT_PIN_INVALID",
  CSRF_REJECTED: "CSRF_REJECTED",
  FORBIDDEN: "FORBIDDEN",
  STEP_UP_REQUIRED: "STEP_UP_REQUIRED",
  STEP_UP_INVALID: "STEP_UP_INVALID",
  LAST_FACTOR: "LAST_FACTOR",
  RATE_LIMITED: "RATE_LIMITED",
  FEATURE_UNAVAILABLE: "FEATURE_UNAVAILABLE",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  PASSWORD_POLICY_VIOLATION: "PASSWORD_POLICY_VIOLATION",
  CONFLICT: "CONFLICT",
  RECOVERY_SECURITY_REVIEW_REQUIRED: "RECOVERY_SECURITY_REVIEW_REQUIRED",
  RESOURCE_VERSION_STALE: "RESOURCE_VERSION_STALE",
} as const;

/** The wording the brief requires, verbatim. Used in exactly one place so it cannot drift. */
export const RECOVERY_REVIEW_MESSAGE =
  "Recovery code accepted. A security review is required before you can sign in. Contact a Super Admin.";

/**
 * What the sign-in screen should do after a failed or unusual response.
 *
 * `recovery-restricted` is deliberately its own outcome and not a variant of
 * `retry`: it must not offer a "try again" button, must not return to the password
 * form as though nothing happened, and must not navigate anywhere.
 */
export type SignInOutcome =
  | { kind: "challenge"; step: "MFA_REQUIRED" | "MFA_ENROLMENT_REQUIRED" }
  | { kind: "recovery-restricted" }
  | { kind: "retry"; reason: string }
  | { kind: "terminal"; reason: string };

/**
 * Maps a sign-in-surface error to an outcome.
 *
 * The ordering matters. `RECOVERY_SECURITY_REVIEW_REQUIRED` is checked FIRST, and
 * by CODE rather than by status, because the backend returns it as a 403 and a
 * status-first rule would classify every 403 as "forbidden, try again".
 */
export function classifySignInError(status: number, code: string | null): SignInOutcome {
  if (code === A1_ERRORS.RECOVERY_SECURITY_REVIEW_REQUIRED) return { kind: "recovery-restricted" };

  switch (code) {
    case A1_ERRORS.INVALID_CREDENTIALS:
      // One generic message for wrong password, unknown email, suspended, locked.
      // The backend deliberately makes these indistinguishable; the UI must not
      // undo that by being more specific.
      return { kind: "retry", reason: "We could not sign you in with those details." };
    case A1_ERRORS.RATE_LIMITED:
      return { kind: "retry", reason: "Too many attempts. Please wait before trying again." };
    case A1_ERRORS.MFA_CHALLENGE_EXPIRED:
      return { kind: "terminal", reason: "Your verification window closed. Start again from the beginning." };
    case A1_ERRORS.MFA_CHALLENGE_LOCKED:
      return { kind: "terminal", reason: "This verification is locked after too many attempts. No session was issued." };
    case A1_ERRORS.FEATURE_UNAVAILABLE:
      return { kind: "retry", reason: "Staff authentication is not available. No session was issued." };
    default:
      break;
  }

  if (status === 403) return { kind: "retry", reason: "Sign-in was refused. No session was issued." };
  if (status === 401) return { kind: "retry", reason: "We could not sign you in with those details." };
  if (status === 423) return { kind: "terminal", reason: "This account is temporarily locked. No session was issued." };
  if (status === 429) return { kind: "retry", reason: "Too many attempts. Please wait before trying again." };
  if (status === 503) return { kind: "retry", reason: "Staff authentication is not available. No session was issued." };
  return { kind: "terminal", reason: "Sign-in could not be completed. No session was issued." };
}

/**
 * The recovery-restriction view state.
 *
 * There is no "retry" and no "continue" affordance. `canRetry` exists as an
 * explicit `false` so a component that renders a retry button from a shared state
 * shape cannot accidentally offer one here.
 */
export type RecoveryRestrictionView = {
  restricted: true;
  message: string;
  canRetry: false;
  canContinue: false;
  /** Cookies are cleared by the BFF; the browser holds nothing else. */
  sessionsRevoked: true;
};

export function recoveryRestrictionView(): RecoveryRestrictionView {
  return { restricted: true, message: RECOVERY_REVIEW_MESSAGE, canRetry: false, canContinue: false, sessionsRevoked: true };
}

// ─────────────────────────────────────────────────────────────────── step-up

/**
 * The three step-up-protected A1 operations, and exactly what each binds to.
 *
 * `targetType` and `versionSource` are what a caller must resolve before starting
 * the step-up. Getting the version source wrong is the failure mode that produces
 * a `RESOURCE_VERSION_STALE` on a target that never changed.
 */
export const STEP_UP_SPECS = {
  "recovery-codes-regenerate": {
    operation: "POST /auth/mfa/recovery-codes/regenerate",
    targetType: "staff_account",
    /** The protected request has an empty body: SHA-256 of "" — no payload to bind. */
    payloadKind: "empty",
    versionSource: "session",
    label: "Regenerate recovery codes",
  },
  "totp-rotate": {
    operation: "POST /auth/mfa/totp/rotate",
    targetType: "staff_account",
    payloadKind: "empty",
    versionSource: "session",
    label: "Replace authenticator",
  },
  "factor-revoke": {
    operation: "POST /auth/mfa/factors/{factorId}/revoke",
    targetType: "staff_mfa_factor",
    payloadKind: "empty",
    versionSource: "factors",
    label: "Remove second factor",
  },
} as const;

export type StepUpOperationKey = keyof typeof STEP_UP_SPECS;

/**
 * The payload hash a step-up binds to.
 *
 * For all three A1 operations the protected request has no body, so the binding is
 * `SHA-256("")`. This is computed by the signer at request time rather than being
 * hardcoded in the UI, and this constant documents why it is the empty digest.
 */
export const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Step-up token lifetime and budget, mirroring `ADMIN_POLICY`. */
export const STEP_UP_TTL_SECONDS = 300;
export const STEP_UP_PER_SESSION_PER_HOUR = 10;

export type StepUpBindings = {
  operation: string;
  targetType: "staff_account" | "staff_mfa_factor";
  targetId: string;
  targetVersion: number;
};

/**
 * Builds the `POST /auth/step-up` body for an operation.
 *
 * Returns null when the required version cannot be resolved, so the caller shows
 * "reload and try again" rather than starting a step-up bound to a guess.
 */
export function buildStepUpRequest(
  key: StepUpOperationKey,
  context: { staffId: string; accountVersion: number | null; factorId?: string; factorVersion?: number | null },
): StepUpBindings | null {
  const spec = STEP_UP_SPECS[key];
  if (spec.targetType === "staff_account") {
    if (context.accountVersion === null || !Number.isInteger(context.accountVersion) || context.accountVersion < 1) return null;
    return {
      operation: spec.operation,
      targetType: "staff_account",
      targetId: context.staffId,
      targetVersion: context.accountVersion,
    };
  }
  if (!context.factorId || context.factorVersion === null || context.factorVersion === undefined) return null;
  if (!Number.isInteger(context.factorVersion) || context.factorVersion < 1) return null;
  return {
    operation: spec.operation,
    targetType: "staff_mfa_factor",
    targetId: context.factorId,
    targetVersion: context.factorVersion,
  };
}

/**
 * What to do with a step-up-protected operation's response.
 *
 * The `RESOURCE_VERSION_STALE` rule is the important one: the step-up token is
 * single-use and now spent, so the ONLY correct recovery is to re-read the version
 * and restart the step-up. Retrying the same token would fail, and retrying the
 * same request without a token would fail with `STEP_UP_REQUIRED`.
 */
export type StepUpOutcome =
  | { kind: "ok" }
  | { kind: "restart-step-up"; reason: "version-stale"; message: string }
  | { kind: "step-up-required"; message: string }
  | { kind: "last-factor"; message: string }
  | { kind: "failed"; message: string };

export function classifyStepUpOutcome(status: number, code: string | null): StepUpOutcome {
  if (status >= 200 && status < 300) return { kind: "ok" };
  if (code === A1_ERRORS.RESOURCE_VERSION_STALE) {
    return {
      kind: "restart-step-up",
      reason: "version-stale",
      message: "This record changed while you were confirming. The page has been refreshed — please confirm again.",
    };
  }
  if (code === A1_ERRORS.STEP_UP_REQUIRED || code === A1_ERRORS.STEP_UP_INVALID) {
    return { kind: "step-up-required", message: "Please confirm it is you before continuing." };
  }
  if (code === A1_ERRORS.LAST_FACTOR) {
    // Never offered as a retry: removing the last factor would lock the account out
    // of its own MFA entirely.
    return { kind: "last-factor", message: "You cannot remove your only second factor. Add a replacement first." };
  }
  return { kind: "failed", message: "The operation did not complete. No changes were made." };
}

/** Whether the rotation panel must refuse to start, because one factor is all that is left. */
export function canRevokeFactor(factors: readonly { id: string; status: string }[], factorId: string): { allowed: boolean; reason: string } {
  const active = factors.filter((f) => f.status === "ACTIVE");
  if (active.length <= 1) {
    return { allowed: false, reason: "This is your only active second factor. Removing it would lock you out." };
  }
  if (!active.some((f) => f.id === factorId)) return { allowed: false, reason: "That factor is not one of your active factors." };
  return { allowed: true, reason: "" };
}

// ───────────────────────────────────────────────── recovery-code advisory

/**
 * The `LOW_RECOVERY_CODES` advisory.
 *
 * The backend flags `securityActionRequired: "LOW_RECOVERY_CODES"` at ≤ 2 remaining
 * codes. It is ADVISORY — it never blocks an action — so the UI shows a banner and
 * keeps working. `remaining` may be null when it has not been read yet; an unknown
 * count is not a low count and must not show a warning that is not known to be true.
 */
export function lowRecoveryCodesAdvisory(
  securityActionRequired: "LOW_RECOVERY_CODES" | null,
  remaining: number | null,
): { show: boolean; message: string; tone: "caution" | "neutral" } {
  if (securityActionRequired === "LOW_RECOVERY_CODES") {
    const count = remaining === null ? "" : ` You have ${remaining} left.`;
    return { show: true, message: `Your recovery codes are running low.${count} Generate a new set now.`, tone: "caution" };
  }
  if (remaining !== null && remaining <= 2 && remaining >= 0) {
    return { show: true, message: `Only ${remaining} recovery code${remaining === 1 ? "" : "s"} remain. Generate a new set.`, tone: "caution" };
  }
  return { show: false, message: "", tone: "neutral" };
}

// ─────────────────────────────────────────────────────── token hygiene (URLs)

/**
 * Reads an invitation or reset token from a URL FRAGMENT.
 *
 * Tokens in a query string leak into server logs, `Referer` headers, browser
 * history sync and analytics; a fragment does not. This is the only sanctioned
 * way to obtain a token on these screens, and it deliberately cannot read a query
 * parameter — a screen that accepted `?token=` would re-introduce the leak the
 * fragment exists to prevent.
 *
 * Returns null for anything that is not a 43-character base64url string, which is
 * what the backend's DTO accepts.
 */
export function readTokenFromFragment(hash: string, key: "invitation" | "reset"): string | null {
  if (typeof hash !== "string" || hash.length < 2) return null;
  // A QUERY STRING IS NOT A FRAGMENT. `new URLSearchParams("?a=b")` happily parses
  // a leading `?`, so without this check a caller that passed `location.search`
  // by mistake would accept a token from the query — which is exactly the leak the
  // fragment requirement exists to prevent. Refusing the query-shaped input turns
  // that caller error into a visible failure instead of a silent one.
  if (hash.startsWith("?")) return null;
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(body);
  } catch {
    return null;
  }
  const raw = params.get(key);
  if (!raw) return null;
  // Exactly 43 base64url characters: 32 bytes, no padding. The backend's
  // `@Matches(/^[A-Za-z0-9_-]{43}$/)` is the same rule.
  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
  return raw;
}

/**
 * Strips a token from the visible URL.
 *
 * Called once the token has been read into memory, so it does not sit in the
 * address bar (and therefore in history and in any screenshot or screen share) for
 * the rest of the session. `replaceState` rather than `pushState` so the
 * token-bearing URL is not left in the back/forward stack either.
 */
export function stripTokenFromUrl(key: "invitation" | "reset"): void {
  if (typeof window === "undefined") return;
  const body = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : window.location.hash;
  if (!body) return;
  const params = new URLSearchParams(body);
  if (!params.has(key)) return;
  params.delete(key);
  const next = params.toString();
  const url = window.location.pathname + window.location.search + (next ? `#${next}` : "");
  window.history.replaceState(null, "", url);
}

/**
 * Generic reset-request acknowledgement.
 *
 * The A1 email provider is DISABLED, so a reset request is accepted (202) and no
 * mail is sent. The message therefore must not promise an email, must not reveal
 * whether the address belongs to a staff account, and must not change between
 * those two cases. Stating that delivery is not yet enabled is honest; claiming
 * "we've sent you a link" would be false for every request.
 */
export const RESET_REQUEST_ACKNOWLEDGEMENT =
  "If that address belongs to a staff account, a reset has been recorded. Staff email delivery is not enabled yet, so a Super Admin must complete the reset with you.";

/** The same reasoning for invitations. */
export const INVITATION_EMAIL_NOTE =
  "Staff email delivery is not enabled yet. An invited staff member must be given their invitation link directly by a Super Admin.";
