/**
 * RECOVERY RESTRICTION, STEP-UP AND TOKEN HYGIENE.
 *
 * These three rules are where a functional integration most often becomes a
 * SECURITY regression, because each one has an obvious "helpful" behaviour that is
 * wrong:
 *
 *   - A valid recovery code returning 403 looks like a failure, so the helpful
 *     thing is to offer a retry. That is a loop that burns a staff member's
 *     recovery codes until the account locks. §1 pins that it is terminal copy.
 *
 *   - A step-up 409 looks like a transient conflict, so the helpful thing is to
 *     retry the request. The token is single-use and now spent, so a retry cannot
 *     succeed — it can only fail differently. §2 pins that the response is to
 *     refresh and RESTART the step-up.
 *
 *   - A missing factor version looks like an inconvenience, so the helpful thing
 *     is to assume the current one. §3 pins that it refuses instead.
 */
import {
  A1_ERRORS,
  RECOVERY_REVIEW_MESSAGE,
  classifySignInError,
  recoveryRestrictionView,
  STEP_UP_SPECS,
  EMPTY_PAYLOAD_SHA256,
  buildStepUpRequest,
  classifyStepUpOutcome,
  canRevokeFactor,
  lowRecoveryCodesAdvisory,
  readTokenFromFragment,
  RESET_REQUEST_ACKNOWLEDGEMENT,
  INVITATION_EMAIL_NOTE,
  type StepUpOperationKey,
} from "../lib/admin-api/policy";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ═══════════════════════════════════════════ §1 RECOVERY RESTRICTION IS TERMINAL
{
  // The backend returns 403 + RECOVERY_SECURITY_REVIEW_REQUIRED. This must be its
  // own outcome, checked by CODE and not by status.
  const outcome = classifySignInError(403, A1_ERRORS.RECOVERY_SECURITY_REVIEW_REQUIRED);
  assert(outcome.kind === "recovery-restricted", `a recovery restriction must classify as "recovery-restricted", got "${outcome.kind}"`);

  // A plain 403 with no code is a DIFFERENT thing and must not be confused with it.
  const plainForbidden = classifySignInError(403, null);
  assert(plainForbidden.kind !== "recovery-restricted", "a bare 403 must NOT be classified as a recovery restriction");

  // And any other code on a 403 is not a restriction either.
  for (const code of ["FORBIDDEN", "CSRF_REJECTED", "STEP_UP_REQUIRED", "INVALID_CREDENTIALS"]) {
    assert(
      classifySignInError(403, code).kind !== "recovery-restricted",
      `403 + ${code} must not be classified as a recovery restriction`,
    );
  }

  // The view has NO retry and NO continue affordance, and says so structurally.
  const view = recoveryRestrictionView();
  assert(view.canRetry === false, "a recovery restriction must never offer a retry");
  assert(view.canContinue === false, "a recovery restriction must never offer a way to continue");
  assert(view.sessionsRevoked === true, "a recovery restriction revokes every session");
  assert(view.message === RECOVERY_REVIEW_MESSAGE, "the view must carry the required wording");

  // The wording is the brief's, exactly. Pinned as a literal so a reworded message
  // fails the build rather than reaching a locked-out staff member.
  assert(
    RECOVERY_REVIEW_MESSAGE ===
      "Recovery code accepted. A security review is required before you can sign in. Contact a Super Admin.",
    "the recovery-restriction message must be exactly the specified wording",
  );

  // Other sign-in errors keep their normal classification, so the restriction is
  // not swallowing them.
  assert(classifySignInError(401, "INVALID_CREDENTIALS").kind === "retry", "invalid credentials are retryable");
  assert(classifySignInError(423, "MFA_CHALLENGE_LOCKED").kind === "terminal", "a locked challenge is terminal");
  assert(classifySignInError(429, "RATE_LIMITED").kind === "retry", "rate limiting is retryable");
  assert(classifySignInError(500, null).kind === "terminal", "an unknown 5xx is terminal, never a silent retry loop");
  // An unknown CODE must not be treated as progress.
  assert(classifySignInError(200, "SOMETHING_NEW").kind === "terminal", "an unrecognised outcome must not be treated as success");
}

// ═══════════════════════════════════════════ §2 STEP-UP BINDING AND RECOVERY
{
  // The three protected operations and what each binds to.
  assert(Object.keys(STEP_UP_SPECS).length === 3, "exactly three A1 operations are step-up protected");
  assert(STEP_UP_SPECS["recovery-codes-regenerate"].targetType === "staff_account", "regeneration binds to the staff account");
  assert(STEP_UP_SPECS["totp-rotate"].targetType === "staff_account", "rotation binds to the staff account");
  assert(STEP_UP_SPECS["factor-revoke"].targetType === "staff_mfa_factor", "revocation binds to the FACTOR, not the account");
  // The version source is what a caller must look up; getting it wrong is the
  // failure mode that produces a spurious RESOURCE_VERSION_STALE.
  assert(STEP_UP_SPECS["factor-revoke"].versionSource === "factors", "factor revocation takes its version from GET /auth/mfa/factors");
  assert(STEP_UP_SPECS["totp-rotate"].versionSource === "session", "rotation takes the version from the session's accountVersion");

  // The protected bodies are empty, so the payload binding is SHA-256("").
  assert(EMPTY_PAYLOAD_SHA256.length === 64, "the empty payload digest must be a 64-character hex string");
  for (const key of Object.keys(STEP_UP_SPECS) as StepUpOperationKey[]) {
    assert(STEP_UP_SPECS[key].payloadKind === "empty", `${key} must bind to the empty-payload digest`);
  }

  const staffId = "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d";
  const factorId = "6b1f8a2c-3d4e-4f5a-8b9c-0d1e2f3a4b5c";

  // ── Account-level binding ─────────────────────────────────────────────
  const regen = buildStepUpRequest("recovery-codes-regenerate", { staffId, accountVersion: 7 });
  assert(regen, "a step-up with a known account version must be buildable");
  assert(regen!.operation === "POST /auth/mfa/recovery-codes/regenerate", "the operation string must be the protected operation");
  assert(regen!.targetType === "staff_account", "the target type must be staff_account");
  assert(regen!.targetId === staffId, "the target must be the caller's own staff id");
  assert(regen!.targetVersion === 7, "the version must be the account version read from the session");

  // ── Factor-level binding ──────────────────────────────────────────────
  const revoke = buildStepUpRequest("factor-revoke", { staffId, accountVersion: 7, factorId, factorVersion: 3 });
  assert(revoke, "a factor revocation with a known factor version must be buildable");
  assert(revoke!.targetType === "staff_mfa_factor", "the target type must be staff_mfa_factor");
  assert(revoke!.targetId === factorId, "the target must be the FACTOR id, not the staff id");
  assert(revoke!.targetVersion === 3, "the version must be the FACTOR version");

  // ── Refusals: never bind to a guess ───────────────────────────────────
  assert(buildStepUpRequest("totp-rotate", { staffId, accountVersion: null }) === null, "an unknown account version must refuse the step-up");
  assert(buildStepUpRequest("totp-rotate", { staffId, accountVersion: 0 }) === null, "a zero account version is not a version");
  assert(buildStepUpRequest("totp-rotate", { staffId, accountVersion: 1.5 }) === null, "a fractional account version is not a version");
  assert(buildStepUpRequest("factor-revoke", { staffId, accountVersion: 7 }) === null, "a factor revocation with no factor id must refuse");
  assert(
    buildStepUpRequest("factor-revoke", { staffId, accountVersion: 7, factorId, factorVersion: null }) === null,
    "a factor revocation with no factor version must refuse rather than assume the current one",
  );

  // ── Outcome classification ────────────────────────────────────────────
  assert(classifyStepUpOutcome(200, null).kind === "ok", "a 2xx must be success");
  assert(classifyStepUpOutcome(201, null).kind === "ok", "a 201 must be success");

  const stale = classifyStepUpOutcome(409, A1_ERRORS.RESOURCE_VERSION_STALE);
  assert(stale.kind === "restart-step-up", `a stale version must RESTART the step-up, got "${stale.kind}"`);
  assert(stale.kind === "restart-step-up" && stale.reason === "version-stale", "the reason must be version-stale");
  // The message must tell the staff member to confirm again, not to retry blindly.
  assert(
    stale.kind === "restart-step-up" && /refreshed/i.test(stale.message) && /confirm again/i.test(stale.message),
    "the stale-version message must say the page was refreshed and to confirm again",
  );

  const required = classifyStepUpOutcome(403, A1_ERRORS.STEP_UP_REQUIRED);
  assert(required.kind === "step-up-required", "STEP_UP_REQUIRED must ask for re-authentication");
  assert(classifyStepUpOutcome(403, A1_ERRORS.STEP_UP_INVALID).kind === "step-up-required", "an invalid step-up token must ask for re-authentication");
  // A spent/replayed token surfaces as invalid; it must not be reported as success.
  assert(classifyStepUpOutcome(403, A1_ERRORS.STEP_UP_INVALID).kind !== "ok", "a replayed step-up token must never be treated as success");

  const last = classifyStepUpOutcome(409, A1_ERRORS.LAST_FACTOR);
  assert(last.kind === "last-factor", "LAST_FACTOR must be its own outcome so the UI can explain it");
  assert(last.kind === "last-factor" && last.message.includes("only second factor"), "the last-factor message must explain why");

  // An unclassified 409 is NOT treated as a version conflict.
  assert(classifyStepUpOutcome(409, A1_ERRORS.CONFLICT).kind === "failed", "a generic CONFLICT must not be misread as a stale version");
  assert(classifyStepUpOutcome(409, A1_ERRORS.CONFLICT).kind !== "restart-step-up", "a generic conflict must not trigger a step-up restart loop");
}

// ═══════════════════════════════════════════ §3 THE LAST FACTOR CANNOT BE REMOVED
{
  const factors = [
    { id: "a", status: "ACTIVE" },
    { id: "b", status: "ACTIVE" },
    { id: "c", status: "PENDING" },
  ];
  assert(canRevokeFactor(factors, "a").allowed, "with two active factors either may be removed");
  assert(canRevokeFactor(factors, "b").allowed, "with two active factors either may be removed");

  const onlyOne = [{ id: "a", status: "ACTIVE" }, { id: "c", status: "PENDING" }];
  const verdict = canRevokeFactor(onlyOne, "a");
  assert(!verdict.allowed, "the only ACTIVE factor must not be removable — a PENDING one cannot authenticate");
  assert(verdict.reason.includes("only active second factor"), "the refusal must explain that it is the only active factor");

  assert(!canRevokeFactor(onlyOne, "c").allowed, "a PENDING factor is not an active factor and cannot be revoked as one");
  assert(!canRevokeFactor(factors, "zzz").allowed, "a factor that is not in the list must be refused");
  assert(!canRevokeFactor([], "a").allowed, "an empty factor list must refuse");
}

// ═══════════════════════════════════════════ §4 LOW-RECOVERY-CODE ADVISORY
{
  // The backend's flag is the authority.
  const flagged = lowRecoveryCodesAdvisory("LOW_RECOVERY_CODES", 1);
  assert(flagged.show, "the backend flag must show the advisory");
  assert(flagged.tone === "caution", "the advisory must be a caution, not an error");
  assert(flagged.message.includes("1 left"), "the advisory must state how many are left when known");

  // The local count also triggers it, for the window before the session refreshes.
  assert(lowRecoveryCodesAdvisory(null, 2).show, "two remaining codes must show the advisory");
  assert(lowRecoveryCodesAdvisory(null, 0).show, "zero remaining codes must show the advisory");

  // An unknown count is NOT a low count. Warning on unknown would be a claim that
  // is not known to be true.
  assert(!lowRecoveryCodesAdvisory(null, null).show, "an unknown remaining count must NOT show an advisory");
  // A healthy count does not warn.
  assert(!lowRecoveryCodesAdvisory(null, 10).show, "ten remaining codes must not warn");
  assert(!lowRecoveryCodesAdvisory(null, 3).show, "three remaining codes must not warn");
}

// ═══════════════════════════════════════════ §5 TOKENS FROM THE FRAGMENT, NEVER THE QUERY
{
  const token = "A".repeat(43);

  // A fragment carrying the token is the sanctioned route.
  assert(readTokenFromFragment(`#invitation=${token}`, "invitation") === token, "a 43-character token must be read from the fragment");
  assert(readTokenFromFragment(`invitation=${token}`, "invitation") === token, "the leading # is optional");
  assert(readTokenFromFragment(`#reset=${token}`, "reset") === token, "a reset token must be read from the fragment");

  // Key correctness: an invitation token must not be read as a reset token.
  assert(readTokenFromFragment(`#invitation=${token}`, "reset") === null, "an invitation token must not be readable as a reset token");
  assert(readTokenFromFragment(`#reset=${token}`, "invitation") === null, "a reset token must not be readable as an invitation token");

  // Every malformed or wrong-length token is refused. The backend's DTO accepts
  // exactly 43 base64url characters and nothing else.
  for (const bad of [token.slice(0, 42), token + "A", "A".repeat(44), "", "short", "A".repeat(43) + "!", "A".repeat(21) + "!" + "A".repeat(21)]) {
    assert(readTokenFromFragment(`#invitation=${bad}`, "invitation") === null, `a malformed token must be refused: ${JSON.stringify(bad)}`);
  }
  // Non-base64url characters.
  assert(readTokenFromFragment(`#invitation=${"A".repeat(42)}+`, "invitation") === null, "a '+' is not base64url");
  assert(readTokenFromFragment(`#invitation=${"A".repeat(42)}/`, "invitation") === null, "a '/' is not base64url");
  // Empty or absent fragment.
  assert(readTokenFromFragment("", "invitation") === null, "an empty fragment yields no token");
  assert(readTokenFromFragment("#", "invitation") === null, "a bare # yields no token");
  assert(readTokenFromFragment("#other=value", "invitation") === null, "an unrelated fragment key yields no token");

  // A QUERY STRING is never a source, because that is the leak the fragment exists
  // to prevent. There is no function that reads `?invitation=` — this asserts the
  // fragment reader does not accidentally accept a query-shaped input either.
  assert(readTokenFromFragment("?invitation=" + token, "invitation") !== token, "a query-shaped string must not be treated as a fragment token source");
}

// ═══════════════════════════════════════════ §6 NO PROMISE OF AN EMAIL
{
  // The A1 email provider is disabled, so no mail is sent. These strings are what
  // the UI shows; neither may claim a message was delivered.
  assert(/not enabled/i.test(RESET_REQUEST_ACKNOWLEDGEMENT), "the reset acknowledgement must state that delivery is not enabled");
  assert(
    !/\bwe'?ve sent\b|\bemail sent\b|\bcheck your inbox\b|\bsent you a link\b/i.test(RESET_REQUEST_ACKNOWLEDGEMENT),
    "the reset acknowledgement must NEVER claim an email was sent",
  );
  assert(/super admin/i.test(RESET_REQUEST_ACKNOWLEDGEMENT), "the reset acknowledgement must say a Super Admin completes it");

  assert(/not enabled/i.test(INVITATION_EMAIL_NOTE), "the invitation note must state that delivery is not enabled");
  assert(
    !/\bwe'?ve sent\b|\bemail sent\b|\bcheck your inbox\b|\bsent you a link\b/i.test(INVITATION_EMAIL_NOTE),
    "the invitation note must NEVER claim an email was sent",
  );
}

console.log(
  "PASS — A1 recovery, step-up and token policy: a 403 RECOVERY_SECURITY_REVIEW_REQUIRED classified by CODE as its own terminal outcome carrying the exact required wording with no retry and no continue affordance, while a bare 403 and every other 403 code stay ordinary and invalid/locked/rate-limited outcomes keep their normal classes; the three step-up operations bind to the right target type and the right version source (account version for regeneration and rotation, factor version for revocation) and refuse to build rather than guess when a version is missing, zero or fractional; a stale version restarts the step-up with copy saying the page was refreshed and to confirm again, a generic CONFLICT is provably NOT misread as a stale version, a replayed token is never success, and LAST_FACTOR gets its own explained outcome; the only active factor cannot be revoked while a PENDING factor is correctly not counted; the low-recovery advisory follows the backend flag and a local count but never warns on an unknown count; tokens are read only from a 43-character base64url fragment keyed by purpose, with wrong length, wrong alphabet, wrong key, empty and query-shaped inputs all refused; and neither the reset acknowledgement nor the invitation note promises an email that the disabled provider cannot send",
);
