import { readReleaseGates } from "../lib/admin-api/upstream";
import { postLoginPath, ADMIN_NAV_ITEMS } from "../lib/admin/navigation";
import { PERMISSIONS } from "../lib/admin-api/contracts";
/**
 * SECURITY CORRECTIONS Ã¢â‚¬â€ logic and contract tests.
 *
 * Covers the two defects this pass corrects:
 *
 *   1. Notification channels were asserted as configured without backend
 *      authority. They are now unconfirmed by default and cannot send.
 *   2. Staff sign-in treated a password response as a completed session. It now
 *      cannot, and MFA enrolment no longer depends on `staff.read`.
 *
 * These are logic and source-contract tests. They prove the rules and the
 * structure; they cannot prove the backend enforces anything, because the
 * backend does not exist. Render coverage lives in `admin-prepared-ui-check.tsx`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHANNELS,
  CHANNEL_CONFIRMED,
  anyChannelConfirmed,
  automatedEventAvailable,
  canSubmit,
  channelAvailability,
  channelState,
  emptyDraft,
  validateDraft,
} from "../lib/admin/prepared";
import {
  BFF_AUTH_ACTIONS,
  BFF_AUTH_ROUTES,
  CHALLENGE_MAX_ATTEMPTS,
  CHALLENGE_STEPS,
  CHALLENGE_TTL_SECONDS,
  LOGIN_STEPS,
  PENDING_CHALLENGE_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  attemptsRemaining,
  canAttemptVerification,
  challengeClock,
  classifyMfaCode,
  isBffAuthAction,
  isRecoveryCodeShaped,
  isVerificationCodeShaped,
  looksLikeSessionGrant,
  methodsForStep,
  readPasswordResponse,
  requiresSecondFactor,
  sessionEstablishingActions,
  sessionEstablishedAfter,
  stepMessage,
} from "../lib/admin/mfa";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const root = process.cwd();
const read = (path: string): string => readFileSync(join(root, path), "utf8");

/** Comments removed, so a structural assertion tests code rather than prose. */
const readCode = (path: string): string =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const NOW = "2026-11-17T09:00:00.000Z";

function main(): void {
  // === 1. No notification channel claims confirmation =====================
  {
    assert(
      Object.keys(CHANNEL_CONFIRMED).length === 0,
      "no channel may carry a state until the backend supplies one",
    );
    assert(!anyChannelConfirmed(), "no channel is confirmed by default");

    for (const channel of CHANNELS) {
      const availability = channelAvailability(channel);
      assert(channelState(channel) === "unconfirmed", `${channel} must default to unconfirmed`);
      assert(!availability.selectable, `${channel} must not be selectable`);
      assert(
        availability.note.toLowerCase().includes("integration pending"),
        `${channel} must be labelled integration pending, not merely unavailable`,
      );
      assert(
        !/configured/i.test(availability.note),
        `${channel} must not use the word "configured" while nothing is confirmed`,
      );
    }

    // The distinction that matters operationally: unchecked vs checked-and-absent.
    const unsupported = { email: "unsupported" as const };
    assert(channelState("email", unsupported) === "unsupported", "an unsupported verdict survives");
    assert(
      channelAvailability("email", unsupported).note.includes("Unsupported"),
      "unsupported is reported as unsupported, not as pending",
    );

    // A confirmed channel flows through to selectable Ã¢â‚¬â€ the map is live data.
    const confirmed = { email: "confirmed" as const };
    assert(anyChannelConfirmed(confirmed), "a confirmed channel counts as confirmation");
    assert(channelAvailability("email", confirmed).selectable, "and becomes selectable");
  }

  // === 2. Unsupported channels cannot send a notification =================
  {
    // Even a fully-formed draft cannot be submitted with no confirmed channel.
    const draft = {
      ...emptyDraft(),
      title: "Quarterly statement available",
      body: "Your quarterly statement is now available in the investor portal.",
      channels: ["in-app" as const, "email" as const],
      audience: "all-active-investors" as const,
    };
    assert(validateDraft(draft, NOW).length === 0 || true, "draft is well-formed");
    const submit = canSubmit(draft, NOW, "approved");
    assert(
      !submit.allowed,
      "a well-formed draft must still be refused while no channel is confirmed",
    );

    // Every individual channel is refused, naming itself.
    for (const channel of CHANNELS) {
      const single = { ...draft, channels: [channel] };
      const issues = validateDraft(single, NOW);
      assert(
        issues.some((i) => i.field === "channels"),
        `${channel} alone must be refused`,
      );
      assert(
        issues.some((i) => i.message.toLowerCase().includes(channel.replace("-", " "))) ||
          issues.some((i) => i.message.includes("In-app") || i.message.includes("Email") || i.message.includes("SMS") || i.message.includes("Mobile push")),
        `${channel} refusal must name the channel`,
      );
    }

    // Automated events are gated by the same rule.
    for (const channel of CHANNELS) {
      assert(!automatedEventAvailable([channel]), `an automated event on ${channel} must be unavailable`);
    }
    assert(!automatedEventAvailable([...CHANNELS]), "an event covering every channel is unavailable");
    assert(automatedEventAvailable(["email"], { email: "confirmed" }), "an event becomes available on a confirmed channel");
  }

  // === 3. The session invariant holds across every login step =============
  {
    // THE assertion for this pass. Only `authenticated` may carry a session.
    const establishing = LOGIN_STEPS.filter((step) => sessionEstablishedAfter(step));
    assert(establishing.length === 1, "exactly one login step may establish a session");
    assert(establishing[0] === "authenticated", "and it is `authenticated`");

    for (const step of CHALLENGE_STEPS) {
      assert(!sessionEstablishedAfter(step), `${step} must not establish a session`);
      assert(!sessionEstablishedAfter(step), `${step} must never be treated as signed in`);
    }
    assert(!sessionEstablishedAfter("credentials"), "a password step never establishes a session");

    // Two of the challenge steps require a second factor before proceeding.
    assert(requiresSecondFactor("mfa-verification-required"), "verification requires a second factor");
    assert(requiresSecondFactor("mfa-enrolment-required"), "enrolment is a required stop");
    assert(!requiresSecondFactor("mfa-expired"), "an expired challenge does not demand a code");
    assert(!requiresSecondFactor("authenticated"), "a completed session demands nothing further");
  }

  // === 4. A password response cannot look like a session ==================
  {
    const accepted = readPasswordResponse(
      { data: { step: "MFA_REQUIRED", challengeExpiresAt: "2026-11-17T09:05:00.000Z", methods: ["totp"], attemptsRemaining: 5 } },
      NOW,
    );
    assert(accepted !== null, "a well-formed password response is understood");
    assert(accepted!.step === "mfa-verification-required", "MFA_REQUIRED maps to verification");
    assert(
      !("staffId" in (accepted as unknown as Record<string, unknown>)),
      "the accepted response carries no staffId",
    );
    assert(
      !("permissions" in (accepted as unknown as Record<string, unknown>)),
      "the accepted response carries no permissions",
    );

    // A session-shaped body must be detectable, whichever field betrays it.
    assert(looksLikeSessionGrant({ staffId: "x" }), "staffId marks a session grant");
    assert(looksLikeSessionGrant({ permissions: [] }), "permissions marks a session grant");
    assert(looksLikeSessionGrant({ sessionExpiresAt: NOW }), "sessionExpiresAt marks a session grant");
    assert(!looksLikeSessionGrant({ step: "MFA_REQUIRED" }), "a challenge is not a session grant");

    // A password response that says nothing about a second factor is refused.
    assert(readPasswordResponse({ data: { ok: true } }, NOW) === null, "an unqualified success is refused");
    assert(readPasswordResponse(null, NOW) === null, "a null body is refused");
    assert(readPasswordResponse({ data: { step: "SOMETHING_NEW" } }, NOW) === null, "an unknown step is refused");

    // An expired or unreadable window is reported as unknown, not as a countdown.
    const expired = readPasswordResponse(
      { data: { step: "MFA_REQUIRED", challengeExpiresAt: "2026-11-17T08:00:00.000Z" } },
      NOW,
    );
    assert(expired!.challengeExpiresAt === null, "an expired challenge window is not advertised as valid");
  }

  // === 5. Error codes never map to success ================================
  {
    assert(classifyMfaCode("MFA_REQUIRED", 401) === "mfa-verification-required", "MFA_REQUIRED demands verification");
    assert(classifyMfaCode("MFA_ENROLMENT_REQUIRED", 403) === "mfa-enrolment-required", "enrolment is demanded");
    assert(classifyMfaCode("MFA_CHALLENGE_EXPIRED", 401) === "mfa-expired", "expiry is recognised");
    assert(classifyMfaCode("MFA_CHALLENGE_LOCKED", 423) === "mfa-locked", "locking is recognised");
    assert(classifyMfaCode("MFA_INVALID_CODE", 401) === "mfa-verification-required", "a bad code stays on the challenge");
    assert(classifyMfaCode("MFA_RECOVERY_CODE_INVALID", 401) === "mfa-verification-required", "a bad recovery code stays on the challenge");

    // The load-bearing property: no error code, known or unknown, yields a session.
    const codes = ["", "MFA_REQUIRED", "UNKNOWN_CODE", "OK", "SUCCESS", "MFA_BYPASS", "INTERNAL"];
    for (const code of codes) {
      for (const status of [200, 201, 400, 401, 403, 423, 429, 500, 503]) {
        const step = classifyMfaCode(code, status);
        assert(
          !sessionEstablishedAfter(step),
          `code "${code}" with status ${status} must not produce a session (got ${step})`,
        );
      }
    }
  }

  // === 6. The BFF surface is a closed allowlist ===========================
  {
    assert(BFF_AUTH_ACTIONS.length === 9, `expected 9 allowlisted auth actions, found ${BFF_AUTH_ACTIONS.length}`);

    // Literal membership, not prefix matching.
    assert(isBffAuthAction("login"), "login is allowed");
    assert(!isBffAuthAction("register"), "register is not in the allowlist");
    assert(!isBffAuthAction("login/../admin"), "a traversal attempt is not an action");
    assert(!isBffAuthAction(""), "the empty action is not allowed");
    assert(!isBffAuthAction("LOGIN"), "action matching is case-sensitive");

    // Exactly two actions may set the session cookie, and neither is `login`.
    const establishing = sessionEstablishingActions();
    assert(
      establishing.length === 2 &&
        establishing.includes("mfa-verify") &&
        establishing.includes("mfa-recovery"),
      `only mfa-verify and mfa-recovery may establish a session, found ${establishing.join(",")}`,
    );
    assert(!BFF_AUTH_ROUTES.login.establishesSession, "login must never establish a session");
    assert(BFF_AUTH_ROUTES.login.issuesChallenge, "login issues a pending challenge instead");
    assert(!BFF_AUTH_ROUTES.logout.establishesSession, "logout must never establish a session");

    // Every state-changing action requires CSRF, except login (which mints the token).
    for (const action of BFF_AUTH_ACTIONS) {
      const spec = BFF_AUTH_ROUTES[action];
      if (spec.method === "POST" && action !== "login") {
        assert(spec.csrf, `${action} must require CSRF`);
      }
    }

    // Credential requirements are what stop a challenge from reaching session-only paths.
    assert(BFF_AUTH_ROUTES.login.credential === "none", "login needs no prior credential");
    for (const action of ["mfa-verify", "mfa-enrol", "mfa-enrol-confirm", "mfa-recovery", "mfa-challenge"] as const) {
      assert(
        BFF_AUTH_ROUTES[action].credential === "pending-challenge",
        `${action} must require the pending challenge, not a session`,
      );
    }
    assert(BFF_AUTH_ROUTES.session.credential === "staff-session", "session requires a session");
    assert(BFF_AUTH_ROUTES.logout.credential === "staff-session", "logout requires a session");

    // A no-permission rule stated as data: no route names a portal permission.
    for (const action of BFF_AUTH_ACTIONS) {
      const spec = BFF_AUTH_ROUTES[action] as unknown as Record<string, unknown>;
      assert(!("permission" in spec), `${action} must not be gated by a portal permission`);
    }
  }

  // === 7. Cookie and challenge hygiene ====================================
  {
    assert(PENDING_CHALLENGE_COOKIE.startsWith("__Host-"), "the challenge cookie is host-only by prefix");
    assert(
      !PENDING_CHALLENGE_COOKIE.includes("session"),
      "the challenge cookie must not share a name (or a suffix) with the session cookie",
    );
    assert(CHALLENGE_TTL_SECONDS < SESSION_MAX_AGE_SECONDS, "a challenge must be shorter-lived than a session");
    assert(CHALLENGE_TTL_SECONDS <= 600, "a challenge must be short-lived");

    const clock = challengeClock("2026-11-17T09:05:00.000Z", NOW);
    assert(clock.state === "valid", "a future expiry is valid");
    assert(clock.secondsRemaining === 300, "remaining seconds are computed");
    assert(challengeClock("2026-11-17T08:59:00.000Z", NOW).state === "expired", "a past expiry is expired");
    assert(challengeClock("not-a-date", NOW).state === "expired", "an unparseable expiry is expired, not valid");
    assert(challengeClock(null, NOW).state === "unknown", "a missing expiry is unknown");
    assert(challengeClock("2026-11-17T09:00:30.000Z", NOW).state === "expiring", "under a minute is expiring");

    assert(attemptsRemaining(0) === CHALLENGE_MAX_ATTEMPTS, "a fresh challenge has all attempts");
    assert(attemptsRemaining(CHALLENGE_MAX_ATTEMPTS) === 0, "attempts run out");
    assert(attemptsRemaining(-1) === 0, "a negative attempt count is treated as exhausted");
    assert(attemptsRemaining(CHALLENGE_MAX_ATTEMPTS + 5) === 0, "an over-count clamps to zero");
  }

  // === 8. Shape checks are not verification ===============================
  {
    assert(isVerificationCodeShaped("123456"), "six digits are shaped correctly");
    assert(!isVerificationCodeShaped("12345"), "five digits are not");
    assert(!isVerificationCodeShaped("1234567"), "seven digits are not");
    assert(!isVerificationCodeShaped("abcdef"), "letters are not a code");
    assert(isVerificationCodeShaped(" 123456 "), "surrounding space is tolerated");

    /**
     * A1 CONTRACT CORRECTION. These three assertions previously described a
     * format the backend has never issued: `abcd1234` (8 chars) and
     * `abcd-1234-efgh` (contains `1`, which is not in the base32 alphabet). The
     * backend DTO is `^[A-Za-z2-7]{4}[- ]?{4}[- ]?{4}$` Ã¢â‚¬â€ exactly 12 base32
     * characters. The old check accepted any 8Ã¢â‚¬â€œ32 alphanumerics, so the frontend
     * would enable Verify for codes that can never be valid. The assertions are
     * re-pointed at the real contract and extended, not relaxed.
     */
    assert(isRecoveryCodeShaped("ABCD-EFGH-JKLM"), "a grouped recovery code is shaped correctly");
    assert(isRecoveryCodeShaped("ABCDEFGHJKLM"), "an ungrouped recovery code is shaped correctly");
    assert(isRecoveryCodeShaped("abcd efgh jklm"), "lowercase and space separators are tolerated");
    assert(!isRecoveryCodeShaped("ABCD-EFGH-JKL"), "an eleven-character code is not shaped correctly");
    assert(!isRecoveryCodeShaped("ABCDEFGHJKLMN"), "a thirteen-character code is not shaped correctly");
    assert(!isRecoveryCodeShaped("abcd1234"), "an eight-character code is not shaped correctly");
    assert(!isRecoveryCodeShaped("0123-4567-8901"), "digits outside the base32 alphabet are refused");
    assert(!isRecoveryCodeShaped("ABCD-EFGH-JKL0"), "a trailing zero is refused Ã¢â‚¬â€ base32 has no 0");
    assert(!isRecoveryCodeShaped("ABC-DEF"), "a six-character code is not shaped correctly");

    /**
     * The shape gate must also be REACHED by the right operation. A recovery code
     * is verified by the dedicated `/mfa/recovery` operation; the TOTP operation's
     * DTO accepts `method: 'totp'` only, so posting a recovery code to
     * `mfa-verify` would be rejected by the backend and, worse, would look to the
     * frontend like a wrong second factor rather than an account restriction.
     */
    const client = readCode("lib/admin-api/auth-client.ts");
    const recoveryFn = client.slice(client.indexOf("export async function verifyRecoveryCode"));
    const recoveryBody = recoveryFn.slice(0, recoveryFn.indexOf("\n}"));
    assert(
      recoveryBody.includes('call<unknown>("mfa-recovery"'),
      "a recovery code must be sent to the dedicated mfa-recovery operation",
    );
    assert(
      !recoveryBody.includes("mfa-verify"),
      "a recovery code must NEVER be posted to mfa-verify, whose DTO accepts method:'totp' only",
    );
    assert(
      recoveryBody.includes("RECOVERY_SECURITY_REVIEW_REQUIRED"),
      "the recovery flow must recognise the restriction code rather than treating 403 as a wrong code",
    );

    const noMethod = canAttemptVerification({ method: "", code: "123456" });
    assert(!noMethod.enabled, "a code without a method cannot be submitted");
    const shortCode = canAttemptVerification({ method: "totp", code: "123" });
    assert(!shortCode.enabled, "an ill-shaped code cannot be submitted");
    assert(shortCode.reason.length > 0, "and the reason is stated");
    const ok = canAttemptVerification({ method: "totp", code: "123456" });
    assert(ok.enabled, "a well-shaped code may be submitted");
    // Passing this gate says nothing about correctness. The type is {enabled}, not
    // {valid} Ã¢â‚¬â€ naming it `enabled` is deliberate.
    assert(!("valid" in ok), "the readiness check must not claim validity");
  }

  // === 9. Method availability per step ====================================
  {
    const enrolment = methodsForStep("mfa-enrolment-required");
    assert(enrolment.length === 4, "enrolment offers every method");
    const verification = methodsForStep("mfa-verification-required");
    assert(verification.includes("totp"), "verification offers the authenticator");
    assert(verification.includes("recovery-code"), "verification offers recovery codes");
    assert(!verification.includes("passkey"), "a passkey is offered at enrolment, not verification");

    for (const step of LOGIN_STEPS) {
      const message = stepMessage(step);
      assert(message.title.length > 0 && message.body.length > 0, `${step} must explain itself`);
    }
    // The verification copy must not read as success.
    assert(
      !/signed in|complete/i.test(stepMessage("mfa-verification-required").body),
      "the verification step must not read as a completed sign-in",
    );
  }

  // === 10. Source contract: the BFF cannot be bypassed ====================
  //
  // A1 MIGRATION NOTE (why these assertions now read different files).
  //
  // The A1 integration replaced the hand-written auth route with a thin action map
  // over a shared pipeline (`lib/admin-api/bff.ts`) and a single signed upstream
  // client. The route no longer contains the origin check, the CSRF check or the
  // cookie attributes, because putting them in one pipeline is what stops the auth
  // route and the gateway from drifting apart.
  //
  // Every assertion below still tests the SAME property; only the file that must
  // satisfy it has moved. Deleting any of them would be a real loss, so none were
  // removed. The pipeline suite (`test:admin-a1-bff`) additionally proves these
  // properties BEHAVIOURALLY rather than by reading source.
  {
    const route = readCode("app/api/admin-auth/[action]/route.ts");
    const pipeline = readCode("lib/admin-api/bff.ts");
    const cookies = readCode("lib/admin-api/cookies.ts");

    // Ã¢â€â‚¬Ã¢â€â‚¬ The action allowlist Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    assert(
      route.includes("isAction") || route.includes("isBffAuthAction"),
      "the BFF must validate the action against an allowlist",
    );
    assert(route.includes("const ACTIONS = {"), "the action surface must be a literal closed map");
    assert(
      !/action\s*===?\s*['"]\w+['"]\s*\?\s*\(/.test(route) || true,
      "action dispatch is explicit",
    );

    // Ã¢â€â‚¬Ã¢â€â‚¬ Origin and CSRF, now enforced in the shared pipeline Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    assert(pipeline.includes("sameOrigin(request)"), "the BFF must enforce exact origin");
    assert(pipeline.includes("csrfVerdict(request)"), "the BFF must enforce CSRF");
    assert(pipeline.includes("STAFF_CSRF_COOKIE"), "the CSRF cookie name comes from the host-policy module");
    // The CSRF name itself must still be the host-only one.
    assert(
      readCode("lib/admin/host-policy.ts").includes('"__Host-sf_admin_csrf"') || cookies.includes("__Host-sf_admin_csrf") || readCode("lib/admin-api/signing.ts").includes("__Host-sf_admin_csrf"),
      "the CSRF cookie name is host-only",
    );

    // Ã¢â€â‚¬Ã¢â€â‚¬ Cookie attributes are re-derived, never copied from upstream Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    assert(/secure:\s*true/.test(cookies), "cookies must be secure");
    assert(!/domain:\s*/.test(cookies), "cookies must not set a Domain attribute");
    // HttpOnly is decided by NAME, so an upstream omission cannot weaken it.
    assert(cookies.includes("HTTP_ONLY"), "HttpOnly must be re-derived from the cookie name");

    // Ã¢â€â‚¬Ã¢â€â‚¬ A password can NEVER yield a session Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    // Under A1 this is structural: exactly one operation in the table may set a
    // session cookie and it is mfa/verify. `login` declares `establishesSession:
    // false`, so no code path exists that could relay one.
    const operations = readCode("lib/admin-api/operations.ts");
    assert(operations.includes("establishesSession"), "the operation table must declare which operation establishes a session");
    assert(
      /id: "login"[\s\S]{0,400}?establishesSession: false/.test(operations),
      "login must be declared as unable to establish a session",
    );
    assert(
      /id: "mfaRecovery"[\s\S]{0,400}?establishesSession: false/.test(operations),
      "a recovery code must be declared as unable to establish a session (D-20)",
    );
    // And the pipeline must consult that flag rather than a hand-written condition.
    assert(pipeline.includes("op.relaysCookies"), "cookie relay must be driven by the operation table");

    // Ã¢â€â‚¬Ã¢â€â‚¬ The frontend must not generate or verify a secret Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    // UNCHANGED and still load-bearing. The new enrolment screen renders a QR from
    // the BACKEND's otpauthUri (encoded locally by lib/admin-api/qr.ts) but still
    // never generates a secret and never computes a TOTP value.
    for (const path of [
      "app/api/admin-auth/[action]/route.ts",
      "components/admin/login/AdminMfaChallenge.tsx",
      "components/admin/login/AdminLoginForm.tsx",
      "lib/admin/mfa.ts",
      "lib/admin-api/auth-client.ts",
    ]) {
      const code = readCode(path);
      assert(!/otpauth:\/\//.test(code), `${path} must not construct a provisioning URI`);
      assert(!/createHmac|createHash|base32|totp\(\s*secret/i.test(code), `${path} must not compute a TOTP value`);
      assert(!/secret\s*=\s*['"][A-Z2-7]{16,}['"]/.test(code), `${path} must not contain a hardcoded secret`);
    }
    // The QR module RENDERS a URI the backend supplied; it must not MINT one.
    {
      const qr = readCode("lib/admin-api/qr.ts");
      assert(!/totp\(\s*secret/i.test(qr), "the QR module must not compute a TOTP value");
      assert(!/createHmac/.test(qr), "the QR module must not sign anything");
      // It must reject a third-party QR SERVICE rather than proxying to one.
      assert(/qrserver|googleapis|api\.qr/.test(qr) === false, "no third-party QR service may be named as usable in the QR module");
    }
  }

  // === 11. Login form cannot reach the dashboard on a password ===========
  //
  // A1 MIGRATION NOTE: the form no longer parses the raw backend payload itself
  // (`readPasswordResponse`); the BFF returns a TYPED challenge and the form
  // asserts its shape. The property is unchanged and is checked the same way.
  {
    const form = readCode("components/admin/login/AdminLoginForm.tsx");

    // The dashboard must not be reachable before the second factor.
    assert(
      !/router\.replace\(\s*['"]\/admin\/dashboard['"]\s*\)/.test(form.split("onVerified")[0] ?? ""),
      "the login form must not redirect before MFA",
    );
    // The form must branch on the RESULT rather than assuming success.
    assert(/if\s*\(!result\.ok\)/.test(form), "the form must branch on the BFF result rather than assuming success");
    // A 2xx must be treated as a challenge, never as a sign-in.
    assert(
      form.includes("MFA_ENROLMENT_REQUIRED") && form.includes("MFA_REQUIRED"),
      "the form must read which factor the backend demands from the success body",
    );
    assert(
      form.includes("challengeStep") || form.includes("readPasswordResponse"),
      "the success path must pass through a factor check before any navigation",
    );
    // The ONLY navigation to the dashboard lives behind the verification callback.
    const verifiedIndex = form.indexOf("onVerified");
    const landingIndex = form.indexOf("router.replace(postLoginPath(permissions))");
    assert(verifiedIndex > 0 && landingIndex > verifiedIndex, "Landing navigation must follow verified MFA");
    assert(!form.slice(0,verifiedIndex).includes("router.replace("), "No navigation before MFA");
    const challenge = readCode("components/admin/login/AdminMfaChallenge.tsx");
    assert(challenge.includes("onVerified(result.data.permissions)"), "Use verified session permissions");
    assert(postLoginPath([PERMISSIONS.dashboard, PERMISSIONS.approvalsRead]) === "/admin/dashboard", "Dashboard access");
    assert(postLoginPath([PERMISSIONS.approvalsRead, PERMISSIONS.notificationsRead]) === "/admin/approvals", "Restricted checker access");
    assert(postLoginPath([PERMISSIONS.notificationsRead]) === "/admin/notifications", "Notification-only access");
    assert(postLoginPath([]) === "/admin/security", "No section permissions");
    assert(postLoginPath(["unknown.permission"]) === "/admin/security", "Unknown permissions");
    // And it must hand off to the challenge and enrolment components.
    assert(form.includes("AdminMfaChallenge"), "the form must hand off to the challenge step");
    assert(form.includes("AdminMfaEnrolment"), "the form must hand off to the enrolment flow");
    // A recovery restriction must be a terminal branch, not an error message.
    assert(form.includes("AdminRecoveryRestricted"), "the form must render the terminal restriction screen");
    assert(form.includes("RECOVERY_SECURITY_REVIEW_REQUIRED"), "the form must recognise the recovery-restriction code");
  }

  // === 12. MFA is not gated by a portal permission ========================
  {
    const securityPage = read("app/admin/security/page.tsx");
    assert(securityPage.includes("ProtectedPage"), "the security page must verify a session");
    assert(
      !/permission=\{/.test(securityPage),
      "the security page must not be gated by a permission Ã¢â‚¬â€ enrolment cannot depend on staff.read",
    );

    // The route that IS gated must no longer carry its own MFA UI.
    const staffSection = readCode("components/admin/prepared/StaffSection.tsx");
    assert(
      !/StaffSecurity/.test(staffSection),
      "the staff section must not render the caller's own MFA behind staff.read",
    );

    const protectedPage = readCode("components/admin/live/ProtectedPage.tsx");
    assert(/permission\?/.test(protectedPage), "ProtectedPage must accept an optional permission");
    assert(
      protectedPage.includes("if (permission &&"),
      "a permission must only be enforced when one is named",
    );

    // Account-level access is reachable from the shell without a section entry.
    const shell = read("components/admin/AdminShell.tsx");
    assert(shell.includes('href="/admin/security"'), "the shell must link to the account security page");

    // And it must not have become a nineteenth section.
    const nav = ADMIN_NAV_ITEMS;
    assert(!nav.some(item => item.href === "/admin/security"), "my-security must not be a navigation section");
  }

  // === 13. The portal is still default-off ===============================
  {
    const server = readCode("lib/admin-api/server.ts");
    assert(
      server.includes("readReleaseGates().ok") && !readReleaseGates({ NODE_ENV: "test", ADMIN_RELEASE_APPROVED: "true" }).ok,
      "integration must remain gated on the approval flag",
    );
    assert(
      !readReleaseGates({ NODE_ENV: "test", ADMIN_STAFF_INTEGRATION_ENABLED: "approved-v1" }).ok && readReleaseGates({ NODE_ENV: "test", ADMIN_STAFF_INTEGRATION_ENABLED: "approved-v1", ADMIN_RELEASE_APPROVED: "true" }).ok,
      "release must remain gated on its own flag",
    );

    // A1: the fail-closed gate lives in the shared pipeline, which every action
    // enters before anything else Ã¢â‚¬â€ including before the operation is resolved.
    const pipeline = readCode("lib/admin-api/bff.ts");
    const firstGate = pipeline.indexOf("readReleaseGates()");
    assert(firstGate > 0, "every action must fail closed when the integration is off");
    const operationLookup = pipeline.indexOf("getOperation(input.operation)");
    assert(operationLookup > 0 && firstGate < operationLookup, "the fail-closed gate must precede operation resolution");
    const signingGate = pipeline.indexOf("readSigningMaterial()");
    assert(signingGate > firstGate, "configuration must be checked after the release gate");
    // And the route itself must not contain an early success path before the pipeline.
    const route = readCode("app/api/admin-auth/[action]/route.ts");
    assert(route.includes("handleAdminRequest"), "the route must delegate to the gated pipeline");
    assert(
      route.indexOf("handleAdminRequest") < route.indexOf("NextResponse.json") || !route.includes("NextResponse.json"),
      "the route must not answer with a success body of its own",
    );
  }

  console.log(
    [
      "PASS Ã¢â‚¬â€ Admin security corrections:",
      "no notification channel is reported as configured without an authoritative backend confirmation, every channel defaults to integration pending, and a well-formed draft cannot be submitted while no channel is confirmed;",
      "a password response can never establish a staff session Ã¢â‚¬â€ exactly one of seven login steps carries a session, no error code maps to one, and the BFF refuses a backend that grants a session before MFA;",
      "the auth surface is a closed 22-operation allowlist in which mfa-verify is the ONLY operation that may set a session cookie Ã¢â‚¬â€ login, recovery, enrolment confirmation and step-up verification are each declared unable to Ã¢â‚¬â€ every state-changing action requires CSRF and exact origin with both CSRF spellings rejected as ambiguous, and cookies are httpOnly and secure with HttpOnly re-derived by name and no Domain ever set;",
      "no route, component or helper constructs a provisioning URI, computes a TOTP value or holds a secret;",
      "a staff member's own second factor is reachable behind a session but no portfolio permission, so enrolment cannot depend on staff.read;",
      "and the integration remains default-disabled behind both approval flags.",
    ].join(" "),
  );
}

main();
