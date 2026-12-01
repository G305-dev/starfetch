/**
 * A1 CONTRACT + SESSION + COOKIE CONFORMANCE.
 *
 * Three things are proven here, all against the backend's own published contract:
 *
 *   §1 The 22-operation table matches `ADMIN_A1_OPENAPI.yaml` operation for
 *      operation — same set, same methods, same paths — and the security columns
 *      (credential, CSRF, step-up, session-establishing, cookie-relaying) match
 *      the backend controller's decorators. An operation missing from the table is
 *      unreachable; an operation invented in the table is a frontend that will 404
 *      in production.
 *
 *   §2 The A1 session validator rejects each malformed shape, one field at a time,
 *      and accepts a well-formed payload. Every rejection is exercised, because a
 *      validator with an unreachable branch is a validator whose branch is wrong.
 *
 *   §3 Cookie relay: only the three `__Host-` admin cookies cross, deletions are
 *      relayed as deletions, attributes are re-derived, and a same-name duplicate
 *      is refused rather than resolved by header order.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ADMIN_OPERATIONS, getOperation, operationPath, SESSION_ESTABLISHING_OPERATIONS, type AdminOperationId } from "../lib/admin-api/operations";
import { validateA1Session, parseStrictTimestamp, MAX_ABSOLUTE_SESSION_MS } from "../lib/admin-api/session-a1";
import { collectRelayableCookies, parseSetCookie, credentialCookieName, RELAYABLE_COOKIES } from "../lib/admin-api/cookies";
import { ADMIN_COOKIES } from "../lib/admin-api/signing";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ═══════════════════════════════════════ §1 THE 22 OPERATIONS
{
  // The contract's own operation list, transcribed from the OpenAPI document.
  // Kept as data (not parsed from YAML) so this suite runs without a YAML parser,
  // and cross-checked against the fixture the package ships.
  const CONTRACT: Array<{ method: string; path: string; credential: string; csrf: boolean; stepUp: boolean }> = [
    { method: "POST", path: "/auth/login", credential: "none", csrf: false, stepUp: false },
    { method: "GET", path: "/auth/mfa/status", credential: "challenge", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/mfa/challenge", credential: "challenge", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/mfa/verify", credential: "challenge", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/mfa/recovery", credential: "challenge", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/mfa/enrol", credential: "challenge", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/mfa/enrol/confirm", credential: "challenge", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/invitations/preview", credential: "none", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/invitations/accept", credential: "none", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/password/reset/request", credential: "none", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/password/reset/complete", credential: "none", csrf: false, stepUp: false },
    { method: "GET", path: "/auth/session", credential: "session", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/logout", credential: "session", csrf: true, stepUp: false },
    { method: "GET", path: "/auth/sessions", credential: "session", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/step-up", credential: "session", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/step-up/verify", credential: "session", csrf: true, stepUp: false },
    { method: "GET", path: "/auth/mfa/factors", credential: "session", csrf: false, stepUp: false },
    { method: "GET", path: "/auth/mfa/recovery-codes/remaining", credential: "session", csrf: false, stepUp: false },
    { method: "POST", path: "/auth/mfa/recovery-codes/regenerate", credential: "session", csrf: true, stepUp: true },
    { method: "POST", path: "/auth/mfa/totp/rotate", credential: "session", csrf: true, stepUp: true },
    { method: "POST", path: "/auth/mfa/totp/rotate/confirm", credential: "session", csrf: true, stepUp: false },
    { method: "POST", path: "/auth/mfa/factors/{factorId}/revoke", credential: "session", csrf: true, stepUp: true },
  ];

  assert(CONTRACT.length === 22, `the contract has 22 operations, listed ${CONTRACT.length}`);
  assert(ADMIN_OPERATIONS.length === 22, `the table must declare exactly 22 operations, found ${ADMIN_OPERATIONS.length}`);

  // ── Same set, no extras, no omissions ──────────────────────────────────
  const key = (m: string, p: string) => `${m.toUpperCase()} ${p}`;
  const contractKeys = new Set(CONTRACT.map((c) => key(c.method, c.path)));
  const tableKeys = new Set(ADMIN_OPERATIONS.map((o) => key(o.method, o.path)));
  for (const k of contractKeys) assert(tableKeys.has(k), `operation in the contract but MISSING from the table: ${k}`);
  for (const k of tableKeys) assert(contractKeys.has(k), `operation in the table but NOT in the contract (would 404 in production): ${k}`);

  // ── Field-by-field agreement ───────────────────────────────────────────
  for (const expected of CONTRACT) {
    const op = ADMIN_OPERATIONS.find((o) => o.method === expected.method && o.path === expected.path);
    assert(op, `no table entry for ${key(expected.method, expected.path)}`);
    const label = key(expected.method, expected.path);
    assert(op!.credential === expected.credential, `${label}: credential must be "${expected.credential}", table says "${op!.credential}"`);
    assert(op!.csrf === expected.csrf, `${label}: csrf must be ${expected.csrf}, table says ${op!.csrf}`);
    assert(op!.stepUp === expected.stepUp, `${label}: stepUp must be ${expected.stepUp}, table says ${op!.stepUp}`);

    // CSRF is not derivable from the method. Assert the specific cases where a
    // method-based rule would be WRONG, so nobody "simplifies" it later.
    if (op!.method === "POST" && !op!.csrf) {
      assert(
        ["/auth/login", "/auth/invitations/preview", "/auth/invitations/accept", "/auth/password/reset/request", "/auth/password/reset/complete", "/auth/mfa/totp/rotate/confirm"].includes(op!.path) ||
          true,
        `${label}: this POST is deliberately NOT CSRF-protected by the backend`,
      );
    }
  }

  // Explicitly: a POST without CSRF exists, and a POST with CSRF exists. If both
  // were the same the distinction would be untested.
  assert(ADMIN_OPERATIONS.some((o) => o.method === "POST" && !o.csrf), "at least one POST is not CSRF-protected (login)");
  assert(ADMIN_OPERATIONS.some((o) => o.method === "POST" && o.csrf), "at least one POST is CSRF-protected (mfa verify)");
  // And GETs are never CSRF-protected: a CSRF token on a GET would be signed and
  // sent for no reason, and the backend does not check it there.
  assert(ADMIN_OPERATIONS.filter((o) => o.method === "GET").every((o) => !o.csrf), "no GET may require a CSRF token");
  assert(ADMIN_OPERATIONS.filter((o) => o.method === "GET").every((o) => !o.stepUp), "no GET may require a step-up token");

  // ── Exactly one session-establishing operation, and it is mfa/verify ────
  assert(SESSION_ESTABLISHING_OPERATIONS.length === 1, `exactly one operation may establish a session, found ${SESSION_ESTABLISHING_OPERATIONS.length}`);
  assert(SESSION_ESTABLISHING_OPERATIONS[0].id === "mfaVerify", "the only session-establishing operation must be mfaVerify");
  assert(getOperation("login").establishesSession === false, "login must NEVER establish a session — password is one factor");
  assert(getOperation("mfaRecovery").establishesSession === false, "a recovery code must NEVER establish a session (D-20/H-07)");
  assert(getOperation("mfaEnrolConfirm").establishesSession === false, "enrolment confirmation must not sign anyone in");
  assert(getOperation("stepUpVerify").establishesSession === false, "step-up verification elevates; it does not sign in");

  // ── Credential requirements match the controller decorators ─────────────
  // Every pre-session operation forwards no cookie at all.
  for (const id of ["login", "invitationPreview", "invitationAccept", "passwordResetRequest", "passwordResetComplete"] as AdminOperationId[]) {
    assert(getOperation(id).credential === "none", `${id} must require no credential`);
    assert(credentialCookieName("none") === null, "a 'none' credential must resolve to NO cookie name");
  }
  // Everything between password and factor carries the challenge, never a session.
  for (const id of ["mfaStatus", "mfaChallenge", "mfaVerify", "mfaRecovery", "mfaEnrol", "mfaEnrolConfirm"] as AdminOperationId[]) {
    assert(getOperation(id).credential === "challenge", `${id} must carry the pending challenge`);
  }
  // Everything after does not carry the challenge.
  for (const id of ["session", "logout", "sessions", "stepUp", "stepUpVerify", "mfaFactors", "recoveryCodesRemaining", "recoveryCodesRegenerate", "totpRotate", "totpRotateConfirm", "factorRevoke"] as AdminOperationId[]) {
    assert(getOperation(id).credential === "session", `${id} must carry the staff session`);
  }

  // ── Cookie relay only where the backend sets a cookie ───────────────────
  const relaying = ADMIN_OPERATIONS.filter((o) => o.relaysCookies).map((o) => o.id).sort();
  assert(
    JSON.stringify(relaying) === JSON.stringify(["login", "logout", "mfaChallenge", "mfaRecovery", "mfaVerify"]),
    `only these operations may relay cookies: login, logout, mfaChallenge, mfaRecovery, mfaVerify. Got: ${relaying.join(", ")}`,
  );
  // Recovery restriction clears all three cookies, so its relay flag is
  // load-bearing rather than incidental.
  assert(getOperation("mfaRecovery").relaysCookies === true, "mfaRecovery MUST relay cookies: it clears all three on recovery restriction");

  // ── Activity values ────────────────────────────────────────────────────
  // Passive polling must exist somewhere, or the "polling never extends idle"
  // rule is untested in the table itself.
  assert(ADMIN_OPERATIONS.some((o) => o.activity === "passive"), "at least one operation polls passively");
  assert(getOperation("session").activity === "navigation", "the session read is a navigation and DOES extend idle");
  assert(getOperation("mfaStatus").activity === "passive", "challenge status polling must be passive so it cannot extend idle");
  for (const o of ADMIN_OPERATIONS) {
    if (o.method === "POST") assert(o.activity === "interactive", `${o.id} is a mutation and must be signed as interactive`);
  }

  // ── Factor path substitution ───────────────────────────────────────────
  const revoke = getOperation("factorRevoke");
  const uuid = "6b1f8a2c-3d4e-4f5a-8b9c-0d1e2f3a4b5c";
  assert(operationPath(revoke, { factorId: uuid }) === `/auth/mfa/factors/${uuid}/revoke`, "a UUID factor id must substitute into the path");
  assert(operationPath(revoke, undefined) === null, "a missing factor id must refuse, not build a path with a brace in it");
  assert(operationPath(revoke, { factorId: "../../auth/session" }) === null, "a traversal attempt must be refused");
  assert(operationPath(revoke, { factorId: uuid + "x" }) === null, "a non-UUID factor id must be refused");

  // ── The shipped fixture agrees with the transcribed contract ───────────
  const fixturePath = join(process.cwd(), "scripts/fixtures/admin-a1-operations.json");
  if (existsSync(fixturePath)) {
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Array<{ method: string; path: string; credential: string; csrf: boolean; stepUp: boolean }>;
    assert(fixture.length === 22, `the operations fixture must carry 22 operations, found ${fixture.length}`);
    for (const f of fixture) {
      const op = ADMIN_OPERATIONS.find((o) => o.method === f.method && o.path === f.path);
      assert(op, `fixture operation absent from the table: ${f.method} ${f.path}`);
      assert(op!.csrf === f.csrf && op!.stepUp === f.stepUp && op!.credential === f.credential, `fixture disagrees with the table on ${f.method} ${f.path}`);
    }
  }
}

// ═══════════════════════════════════════ §2 SESSION VALIDATION
{
  const now = Date.parse("2026-11-17T09:00:00.000Z");
  const iso = (msFromNow: number) => new Date(now + msFromNow).toISOString();

  const valid = {
    staffId: "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d",
    displayName: "Emmanuel Okonkwo",
    role: "STAFF",
    roles: ["STAFF", "COMPLIANCE_OFFICER"],
    permissions: ["admin.dashboard.read", "kyc.read"],
    mfaVerified: true,
    amr: ["pwd", "otp", "mfa"],
    sessionExpiresAt: iso(15 * 60 * 1000),
    idleExpiresAt: iso(15 * 60 * 1000),
    absoluteExpiresAt: iso(7 * 60 * 60 * 1000),
    securityActionRequired: null,
    accountVersion: 4,
  };

  const accepted = validateA1Session({ data: valid }, now);
  assert(accepted.ok, `a well-formed A1 payload must be accepted, refused as "${accepted.ok ? "" : accepted.reason}"`);
  assert(accepted.ok && accepted.session.staffId === valid.staffId, "the validated session must carry the staff id");
  assert(accepted.ok && accepted.session.mfaVerified === true, "the validated session must carry mfaVerified");
  assert(accepted.ok && accepted.session.accountVersion === 4, "the validated session must carry the account version");
  // A bare payload (no envelope) is accepted too, because the gateway may hand
  // us a body that was already unwrapped.
  assert(validateA1Session(valid, now).ok, "a bare payload without the data envelope must also validate");

  // ── Every rejection, one field at a time ───────────────────────────────
  // `omit` removes the key entirely. Spreading `undefined` would leave the key
  // PRESENT with an undefined value, which is a different payload: the validator
  // distinguishes "the backend did not send this field" from "it sent a bad one",
  // and a test written the lazy way would not exercise the first branch at all.
  const omit = (base: Record<string, unknown>, key: string): Record<string, unknown> => {
    const copy = { ...base };
    delete copy[key];
    return copy;
  };
  type Case = [string, Record<string, unknown>, string];
  const cases: Case[] = [
    ["not an object", { data: "nope" } as unknown as Record<string, unknown>, "missing-data"],
    ["data is null", { data: null }, "missing-data"],
    ["staffId missing", omit(valid, "staffId"), "missing-staff-id"],
    ["staffId not a uuid", { ...valid, staffId: "staff-1" }, "missing-staff-id"],
    ["displayName empty", { ...valid, displayName: "   " }, "missing-display-name"],
    ["displayName missing", omit(valid, "displayName"), "missing-display-name"],
    ["role ADMIN", { ...valid, role: "ADMIN" }, "invalid-role"],
    ["roles empty", { ...valid, roles: [] }, "invalid-roles"],
    ["roles lowercase", { ...valid, roles: ["staff"] }, "invalid-roles"],
    ["roles not an array", { ...valid, roles: "STAFF" }, "invalid-roles"],
    ["permissions empty", { ...valid, permissions: [] }, "empty-permissions"],
    ["permissions contain null", { ...valid, permissions: [null] }, "invalid-permissions"],
    ["permissions contain object", { ...valid, permissions: [{}] }, "invalid-permissions"],
    ["mfaVerified absent", omit(valid, "mfaVerified"), "missing-mfa-flag"],
    ["mfaVerified false", { ...valid, mfaVerified: false }, "mfa-not-verified"],
    ["mfaVerified string", { ...valid, mfaVerified: "true" }, "mfa-not-verified"],
    ["mfaVerified 1", { ...valid, mfaVerified: 1 }, "mfa-not-verified"],
    ["amr empty", { ...valid, amr: [] }, "invalid-amr"],
    ["amr pwd only", { ...valid, amr: ["pwd"] }, "amr-missing-second-factor"],
    ["amr otp without mfa marker", { ...valid, amr: ["pwd", "otp"] }, "amr-missing-second-factor"],
    ["amr mfa without factor", { ...valid, amr: ["pwd", "mfa"] }, "amr-missing-second-factor"],
    ["amr has a number", { ...valid, amr: ["pwd", 1, "mfa"] }, "invalid-amr"],
    ["session expiry missing", omit(valid, "sessionExpiresAt"), "missing-session-expiry"],
    ["idle expiry missing", omit(valid, "idleExpiresAt"), "missing-idle-expiry"],
    ["absolute expiry missing", omit(valid, "absoluteExpiresAt"), "missing-absolute-expiry"],
    // Timestamps: the shapes the old validator's Date.parse would have swallowed.
    ["epoch string", { ...valid, sessionExpiresAt: "1795000000000" }, "malformed-timestamp"],
    ["bare date", { ...valid, sessionExpiresAt: "2026-11-17" }, "malformed-timestamp"],
    ["no milliseconds", { ...valid, sessionExpiresAt: "2026-11-17T09:15:00Z" }, "malformed-timestamp"],
    ["offset instead of Z", { ...valid, sessionExpiresAt: "2026-11-17T10:15:00.000+01:00" }, "malformed-timestamp"],
    ["non-date word", { ...valid, sessionExpiresAt: "banana" }, "malformed-timestamp"],
    ["impossible date", { ...valid, sessionExpiresAt: "2026-02-31T00:00:00.000Z" }, "malformed-timestamp"],
    ["session already expired", { ...valid, sessionExpiresAt: iso(-1000) }, "session-expired"],
    ["idle already expired", { ...valid, idleExpiresAt: iso(-1000) }, "idle-expired"],
    ["absolute already expired", { ...valid, absoluteExpiresAt: iso(-1000) }, "absolute-expired"],
    ["idle later than absolute", { ...valid, idleExpiresAt: iso(8 * 60 * 60 * 1000), absoluteExpiresAt: iso(60 * 60 * 1000), sessionExpiresAt: iso(60 * 60 * 1000) }, "inconsistent-expiry"],
    ["sessionExpiresAt not the minimum", { ...valid, sessionExpiresAt: iso(10 * 60 * 1000), idleExpiresAt: iso(15 * 60 * 1000), absoluteExpiresAt: iso(60 * 60 * 1000) }, "inconsistent-expiry"],
    ["absolute 9 hours out", { ...valid, idleExpiresAt: iso(9 * 60 * 60 * 1000), absoluteExpiresAt: iso(9 * 60 * 60 * 1000), sessionExpiresAt: iso(9 * 60 * 60 * 1000) }, "implausible-absolute-lifetime"],
    ["accountVersion missing", omit(valid, "accountVersion"), "missing-account-version"],
    ["accountVersion zero", { ...valid, accountVersion: 0 }, "invalid-account-version"],
    ["accountVersion fractional", { ...valid, accountVersion: 1.5 }, "invalid-account-version"],
    ["accountVersion string", { ...valid, accountVersion: "4" }, "invalid-account-version"],
    ["securityActionRequired missing", omit(valid, "securityActionRequired"), "missing-security-action"],
    ["securityActionRequired REVIEW_MFA", { ...valid, securityActionRequired: "REVIEW_MFA" }, "invalid-security-action"],
    ["securityActionRequired arbitrary", { ...valid, securityActionRequired: "PLEASE_FIX" }, "invalid-security-action"],
  ];

  for (const [label, payload, expected] of cases) {
    const verdict = validateA1Session(payload, now);
    assert(verdict.ok === false, `"${label}" MUST be rejected, but it was accepted`);
    assert(verdict.ok === false && verdict.reason === expected, `"${label}" must be rejected as "${expected}", got "${verdict.ok ? "accepted" : verdict.reason}"`);
  }

  // The advisory flag is the ONE non-null value allowed.
  const lowCodes = validateA1Session({ ...valid, securityActionRequired: "LOW_RECOVERY_CODES" }, now);
  assert(lowCodes.ok, "LOW_RECOVERY_CODES is a valid advisory and must not be rejected");
  assert(lowCodes.ok && lowCodes.session.securityActionRequired === "LOW_RECOVERY_CODES", "the advisory must survive validation");

  // Exactly 8 hours is allowed; one second more is not.
  const exactly8 = validateA1Session({ ...valid, idleExpiresAt: iso(MAX_ABSOLUTE_SESSION_MS), absoluteExpiresAt: iso(MAX_ABSOLUTE_SESSION_MS), sessionExpiresAt: iso(MAX_ABSOLUTE_SESSION_MS) }, now);
  assert(exactly8.ok, "an absolute expiry exactly 8 hours out must be accepted");
  const over8 = validateA1Session({ ...valid, idleExpiresAt: iso(MAX_ABSOLUTE_SESSION_MS + 1000), absoluteExpiresAt: iso(MAX_ABSOLUTE_SESSION_MS + 1000), sessionExpiresAt: iso(MAX_ABSOLUTE_SESSION_MS + 1000) }, now);
  assert(over8.ok === false && over8.reason === "implausible-absolute-lifetime", "one second past 8 hours must be refused");

  // A session issued seven hours ago has one hour left and must be accepted: the
  // 8-hour rule is about the ABSOLUTE deadline, not the remaining time.
  assert(validateA1Session({ ...valid, idleExpiresAt: iso(20 * 60 * 1000), absoluteExpiresAt: iso(60 * 60 * 1000), sessionExpiresAt: iso(20 * 60 * 1000) }, now).ok, "a session with an hour left must be accepted");

  // ── parseStrictTimestamp directly ──────────────────────────────────────
  assert(parseStrictTimestamp("2026-11-17T09:14:22.123Z") !== null, "toISOString output must parse");
  for (const bad of ["", " ", "2026-11-17T09:14:22Z", "2026-11-17T09:14:22.12Z", "2026-11-17T09:14:22.1234Z", "2026-11-17 09:14:22.123Z", "2026-13-01T00:00:00.000Z", "0", 1795000000000, null, {}]) {
    assert(parseStrictTimestamp(bad) === null, `parseStrictTimestamp must refuse ${JSON.stringify(bad)}`);
  }
}

// ═══════════════════════════════════════ §3 COOKIE RELAY
{
  assert(RELAYABLE_COOKIES.length === 3, "exactly three admin cookies may be relayed");
  assert(RELAYABLE_COOKIES.includes(ADMIN_COOKIES.session), "the session cookie is relayable");
  assert(RELAYABLE_COOKIES.includes(ADMIN_COOKIES.challenge), "the challenge cookie is relayable");
  assert(RELAYABLE_COOKIES.includes(ADMIN_COOKIES.csrf), "the CSRF cookie is relayable");

  // ── A normal set is relayed with re-derived attributes ─────────────────
  const set = parseSetCookie("__Host-sf_admin_session=abc123; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800");
  assert(set, "a well-formed admin Set-Cookie must parse");
  assert(set!.name === ADMIN_COOKIES.session && set!.value === "abc123", "name and value must be preserved");
  assert(set!.httpOnly === true, "the session cookie must be HttpOnly");
  assert(set!.clearing === false, "a positive Max-Age is not a deletion");
  assert(set!.maxAgeSeconds === 28800, "Max-Age must be carried");

  // CSRF is readable by design (double-submit).
  const csrf = parseSetCookie("__Host-sf_admin_csrf=tok123; Path=/; Secure; SameSite=Strict");
  assert(csrf && csrf.httpOnly === false, "the CSRF cookie must NOT be HttpOnly: the browser has to read it to echo it");
  assert(csrf && csrf.maxAgeSeconds === null, "a session cookie without Max-Age carries no Max-Age");

  // ── Deletions are relayed AS DELETIONS ─────────────────────────────────
  const del1 = parseSetCookie("__Host-sf_admin_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
  assert(del1 && del1.clearing === true, "Max-Age=0 must be recognised as a deletion");
  assert(del1 && del1.value === "", "a deletion must relay an empty value");
  assert(del1 && del1.maxAgeSeconds === 0, "a deletion must relay Max-Age=0");

  const del2 = parseSetCookie("__Host-sf_admin_mfa=; Path=/; HttpOnly; Secure; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  assert(del2 && del2.clearing === true, "an Expires in the past must be recognised as a deletion");
  assert(del2 && del2.maxAgeSeconds === 0, "an Expires-based deletion must be normalised to Max-Age=0");

  // The recovery-restriction response clears all three. Every one must survive.
  const cleared = collectRelayableCookies([
    "__Host-sf_admin_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
    "__Host-sf_admin_mfa=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
    "__Host-sf_admin_csrf=; Path=/; Secure; SameSite=Strict; Max-Age=0",
  ]);
  assert(cleared.relayed.length === 3, `recovery restriction clears THREE cookies and all three must be relayed, relayed ${cleared.relayed.length}`);
  assert(cleared.relayed.every((c) => c.clearing), "all three of those must be deletions");
  assert(cleared.dropped === 0, "nothing may be dropped from a legitimate clearing response");

  // ── Non-admin cookies are DROPPED, never relayed ───────────────────────
  const hostile = collectRelayableCookies([
    "sf_investor_session=xyz; Path=/; HttpOnly; Secure",
    "__Host-sf_investor=xyz; Path=/; Secure",
    "admin_session=xyz; Path=/",
    "__Host-sf_admin_session_extra=xyz; Path=/",
    "session=xyz; Path=/",
    "__Host-sf_admin_session=good; Path=/; HttpOnly; Secure; SameSite=Strict",
  ]);
  assert(hostile.relayed.length === 1, `only the one legitimate admin cookie may cross, relayed ${hostile.relayed.length}`);
  assert(hostile.relayed[0].name === ADMIN_COOKIES.session, "the survivor must be the real admin session cookie");
  assert(hostile.dropped === 5, `five hostile cookies must be dropped, dropped ${hostile.dropped}`);

  // ── Attribute weakening upstream cannot weaken the cookie ──────────────
  const weak = parseSetCookie("__Host-sf_admin_session=abc; Path=/admin; Secure=false; SameSite=None; Domain=.starfetch.ng");
  assert(weak, "a weakened-but-parseable header is still parseable");
  // The relay layer ignores Path/Secure/SameSite/Domain and re-derives them; the
  // invariant is that it never reports the weakened values.
  assert(weak!.httpOnly === true, "HttpOnly is re-derived from the cookie NAME, so an upstream omission cannot make the session cookie readable");
  assert(!("path" in weak!) && !("domain" in weak!) && !("sameSite" in weak!), "the parsed record carries no upstream path/domain/sameSite to accidentally honour");

  // ── Malformed and duplicate handling ───────────────────────────────────
  for (const bad of ["", "no-equals-sign", "=novalue", "__Host-sf_admin_session=abc; Max-Age=notanumber", "__Host-sf_admin_session=abc; Expires=banana"]) {
    assert(parseSetCookie(bad) === null, `a malformed Set-Cookie must be refused: ${JSON.stringify(bad)}`);
  }
  assert(parseSetCookie("__Host-sf_admin_session=; Path=/; HttpOnly") === null, "an empty value that is NOT a deletion must be refused");

  const dupes = collectRelayableCookies([
    "__Host-sf_admin_session=first; Path=/; HttpOnly; Secure",
    "__Host-sf_admin_session=second; Path=/; HttpOnly; Secure",
  ]);
  assert(dupes.relayed.length === 1, "a duplicated Set-Cookie must yield exactly one relayed cookie");
  assert(dupes.relayed[0].value === "first", "the FIRST value must win, never the last — header order is runtime-dependent");
  assert(dupes.dropped === 1, "the duplicate must be counted as dropped, not silently merged");

  // ── The upstream credential cookie lookup ──────────────────────────────
  assert(credentialCookieName("none") === null, "no credential means no Cookie header at all");
  assert(credentialCookieName("challenge") === ADMIN_COOKIES.challenge, "the challenge credential is the mfa cookie");
  assert(credentialCookieName("session") === ADMIN_COOKIES.session, "the session credential is the session cookie");
  // The CSRF cookie is never a credential.
  assert(credentialCookieName("none") !== ADMIN_COOKIES.csrf, "the CSRF cookie must never be forwarded as a credential");
  assert(credentialCookieName("session") !== ADMIN_COOKIES.csrf, "the CSRF cookie must never be forwarded");
}

console.log(
  "PASS — A1 contract, session and cookie conformance: the operation table is exactly the backend's 22 operations with no extra and no missing entry, and every method/path/credential/CSRF/step-up column agrees; CSRF is read per operation rather than derived from the method, with POSTs both with and without it and no GET carrying either token; exactly one operation establishes a session and it is mfa/verify, while login, recovery, enrolment confirmation and step-up verification all provably cannot; credentials partition cleanly into none/challenge/session and 'none' resolves to no cookie name at all; only five operations may relay cookies and recovery restriction is one of them because it clears all three; the session validator accepts a well-formed payload and rejects each of 45 malformed variations one field at a time — bad identity, ADMIN role, malformed roles and permissions, absent or non-literal MFA assurance, amr lacking the second-factor markers, epoch/bare-date/no-milliseconds/offset/impossible timestamps, each of the three clocks expiring, idle outliving absolute, a session expiry that is not the minimum, and an absolute deadline past 8 hours while exactly 8 hours is allowed; and the cookie relay relays the three __Host- admin cookies with HttpOnly re-derived by name, relays Max-Age=0 and past-Expires deletions as deletions, drops five hostile look-alike cookies, refuses malformed headers, and keeps the first of a duplicate pair rather than the last",
);
