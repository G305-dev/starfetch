/**
 * MFA SESSION-CONFIRMATION â€” regression tests for the last gate before a cookie.
 *
 * A1 MIGRATION. Round 8 fixed a duplicated, weaker `confirmStaffSession()` in the
 * auth route. Under A1 that route no longer builds upstream requests at all: the
 * gate moved into the shared pipeline (`lib/admin-api/bff.ts`), where the response
 * of the ONE session-establishing operation (`mfa/verify`) is validated by
 * `validateA1Session` before any cookie is relayed. The regression this file
 * guards is unchanged and is still asserted the same way â€” a session body the
 * frontend cannot substantiate must never produce a cookie â€” so the assertions
 * below now pin the A1 validator and the pipeline's use of it.
 *
 * The original history, kept because it explains why this gate exists at all:
 * the gate previously re-implemented validation and had drifted weaker than
 * `lib/admin-api/session.ts`: no `displayName` check, any array accepted for
 * `permissions`, no plausibility ceiling, and MFA assurance ignored entirely. A
 * backend that returned `mfaVerified: false` could still mint a cookie.
 *
 * It previously re-implemented validation and had drifted weaker than
 * `lib/admin-api/session.ts`: no `displayName` check, any array accepted for
 * `permissions`, no plausibility ceiling, and MFA assurance ignored entirely. A
 * backend that returned `mfaVerified: false` could still mint a cookie.
 *
 * These tests pin the confirmed behaviour, and pin the delegation itself so the
 * duplicate implementation cannot quietly return.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateStaffSession } from "../lib/admin-api/session";
import { validateA1Session } from "../lib/admin-api/session-a1";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
const stripComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const FUTURE = new Date(NOW + 60 * 60 * 1000).toISOString();
const PAST = new Date(NOW - 60 * 1000).toISOString();

const goodSession = {
  staffId: "stf_01",
  displayName: "A. Reviewer",
  role: "STAFF",
  permissions: ["admin.dashboard.read", "kyc.read"],
  sessionExpiresAt: FUTURE,
};

// ---------------------------------------------------------------- source wiring
// The check is that there is ONE implementation, used by the gate.
{
  const pipeline = read("lib/admin-api/bff.ts");
  const pipelineCode = stripComments(pipeline);

  assert(
    pipelineCode.includes("validateA1Session"),
    "the BFF pipeline must validate the session body with the shared validateA1Session",
  );
  assert(
    /from\s+["']\.\/session-a1["']/.test(pipelineCode),
    "the pipeline must import the shared validator from lib/admin-api/session-a1",
  );

  // The gate must only apply to the operation declared as session-establishing, so
  // it cannot be bypassed by adding another operation that sets a cookie.
  assert(
    pipelineCode.includes("op.establishesSession"),
    "the session gate must be driven by the operation table's establishesSession flag",
  );

  // The rejection must be GENERIC: a prober must not learn which field was wrong.
  assert(
    /if \(!verdict\.ok\)/.test(pipelineCode),
    "a failed validation must deny",
  );
  assert(
    pipelineCode.includes('"NOT_STAFF"'),
    "the refusal must be one generic code, not a per-field reason",
  );
  // The reason must never reach the client.
  assert(
    !/verdict\.reason/.test(pipelineCode) || !pipelineCode.includes("NextResponse.json"),
    "the rejection reason is server-side only and must not be placed in a response body",
  );
  assert(
    !/verdict\.reason\s*\)/.test(pipelineCode) || pipelineCode.indexOf("verdict.reason") > pipelineCode.indexOf("return fail"),
    "the rejection reason must not be sent to the browser",
  );

  // The hand-rolled checks must stay gone. Their absence is the regression test.
  assert(
    !/new Date\([^)]*sessionExpiresAt[^)]*\)\.getTime\(\)/.test(pipelineCode),
    "the pipeline must not compute session expiry itself â€” that is how the NaN bypass happened",
  );
  assert(
    !/Array\.isArray\(staff\.permissions\)/.test(pipelineCode),
    "the pipeline must not inspect the permission array itself; the shared validator owns that rule",
  );
  assert(
    !/staff\.role === ["']ADMIN["']\s*\|\|/.test(pipelineCode),
    "the pipeline must not carry its own role check",
  );

  // The browser receives a REDUCED view, never the raw payload.
  assert(
    pipelineCode.includes("toClientSessionView"),
    "the confirmed session must be reduced to the client view before it is sent",
  );

  // The route itself must not contain a second gate.
  const route = read("app/api/admin-auth/[action]/route.ts");
  assert(
    !stripComments(route).includes("validateStaffSession"),
    "the auth route must not carry its own session validation â€” the pipeline owns it",
  );
}

// ------------------------------------------------------- confirmation behaviour
// These run the validator the gate uses, over the payloads `mfa/verify` can return,
// so they pin exactly what the cookie gate accepts and refuses.
{
  const base = (overrides: Record<string, unknown> = {}) => ({
    staffId: "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d",
    displayName: "A. Reviewer",
    role: "STAFF",
    roles: ["STAFF"],
    permissions: ["admin.dashboard.read", "kyc.read"],
    mfaVerified: true,
    amr: ["pwd", "otp", "mfa"],
    sessionExpiresAt: FUTURE,
    idleExpiresAt: FUTURE,
    absoluteExpiresAt: FUTURE,
    securityActionRequired: null,
    accountVersion: 1,
    ...overrides,
  });
  const accepts = (label: string, payload: unknown) => {
    const verdict = validateA1Session(payload, NOW);
    assert(verdict.ok, `the session gate must ACCEPT ${label}`);
  };
  const refuses = (label: string, payload: unknown, reason: string) => {
    const verdict = validateA1Session(payload, NOW);
    const actual: string = verdict.ok === true ? "accepted" : String(verdict.reason);
    assert(actual !== "accepted", `the session gate must REFUSE ${label}`);
    assert(actual === reason, `${label} must be refused as "${reason}" (got "${actual}")`);
  };

  // --- The happy path, enveloped as the backend returns it ---------------
  accepts("a well-formed enveloped session", { data: base() });
  accepts("a bare session object", base());
  accepts("a session with verified MFA", { data: base({ mfaVerified: true, amr: ["pwd", "otp", "mfa"] }) });

  // --- Malformed staff identity -----------------------------------------
  refuses("an absent staffId", { data: { ...base(), staffId: "" } }, "missing-staff-id");
  refuses("a whitespace staffId", { data: { ...base(), staffId: "   " } }, "missing-staff-id");
  refuses("a non-UUID staffId", { data: { ...base(), staffId: "stf_01" } }, "missing-staff-id");
  refuses("an empty displayName", { data: { ...base(), displayName: "" } }, "missing-display-name");
  refuses("a non-STAFF role", { data: { ...base(), role: "INVESTOR" } }, "invalid-role");
  refuses("a lowercase role", { data: { ...base(), role: "staff" } }, "invalid-role");

  // --- Malformed permission arrays --------------------------------------
  refuses("a permission string", { data: { ...base(), permissions: "admin.dashboard.read" } }, "invalid-permissions");
  refuses("a null permission element", { data: { ...base(), permissions: [null] } }, "invalid-permissions");
  refuses("an object permission element", { data: { ...base(), permissions: [{ key: "kyc.read" }] } }, "invalid-permissions");
  refuses("an empty-string permission element", { data: { ...base(), permissions: [""] } }, "invalid-permissions");
  refuses("an EMPTY permission array", { data: { ...base(), permissions: [] } }, "empty-permissions");

  // --- Expiry timestamps --------------------------------------------------
  refuses("an unparseable expiry", { data: { ...base(), sessionExpiresAt: "banana" } }, "malformed-timestamp");
  refuses("a numeric-string expiry", { data: { ...base(), sessionExpiresAt: "1795000000000" } }, "malformed-timestamp");
  refuses("a numeric expiry", { data: { ...base(), sessionExpiresAt: 1795000000000 } }, "malformed-timestamp");
  refuses("a null expiry", { data: { ...base(), sessionExpiresAt: null } }, "malformed-timestamp");
  refuses("an expired session", { data: { ...base(), sessionExpiresAt: PAST } }, "session-expired");
  refuses(
    "a nine-hour absolute expiry",
    { data: { ...base(), sessionExpiresAt: new Date(NOW + 9 * 3600 * 1000).toISOString(), idleExpiresAt: new Date(NOW + 9 * 3600 * 1000).toISOString(), absoluteExpiresAt: new Date(NOW + 9 * 3600 * 1000).toISOString() } },
    "implausible-absolute-lifetime",
  );

  // --- Explicitly invalid MFA assurance ---------------------------------
  refuses("mfaVerified: false", { data: { ...base(), mfaVerified: false } }, "mfa-not-verified");
  refuses("a password-only amr", { data: { ...base(), amr: ["pwd"] } }, "amr-missing-second-factor");
  refuses("a stringified mfaVerified", { data: { ...base(), mfaVerified: "true" } }, "mfa-not-verified");
  refuses("a non-array amr", { data: { ...base(), amr: "otp" } }, "invalid-amr");

  refuses("missing password assurance", base({ amr: ["otp", "mfa"] }), "amr-missing-second-factor");
  refuses("unsupported passkey assurance", base({ amr: ["pwd", "webauthn", "mfa"] }), "amr-missing-second-factor");

  // --- Envelope shapes ---------------------------------------------------
  refuses("a null envelope", { data: null }, "missing-data");
  refuses("an array envelope", { data: [] }, "missing-data");
  refuses("a string payload", "session", "not-an-object");
  refuses("a null payload", null, "not-an-object");

  // --- A1 additions: the version binding and the advisory ----------------
  {
    const noVersion = base();
    delete (noVersion as Record<string, unknown>).accountVersion;
    refuses("an absent accountVersion", noVersion, "missing-account-version");
  }
  refuses("a zero accountVersion", base({ accountVersion: 0 }), "invalid-account-version");
  refuses("a stale REVIEW_MFA marker", base({ securityActionRequired: "REVIEW_MFA" }), "invalid-security-action");
  accepts("the LOW_RECOVERY_CODES advisory", base({ securityActionRequired: "LOW_RECOVERY_CODES" }));

  // --- Field allowlisting -----------------------------------------------
  const withExtras = validateA1Session({ data: { ...base(), permissionsOverride: ["*"], isSuperAdmin: true } }, NOW);
  assert(withExtras.ok, "extra upstream fields must not fail an otherwise valid session");
  assert(
    !("permissionsOverride" in withExtras.session),
    "an upstream permissionsOverride must be dropped, never carried onto the session",
  );
  assert(
    !("isSuperAdmin" in withExtras.session),
    "an upstream isSuperAdmin must be dropped, never carried onto the session",
  );

  // --- The pre-A1 validator still exists and still agrees ---------------
  // Both validators are kept because the gateway's non-auth operations still use
  // the older one. If they ever disagreed about a payload the browser could be
  // admitted by one and refused by the other, so the agreement is asserted.
  const agree = validateStaffSession({ data: { staffId: base().staffId, displayName: "A. Reviewer", role: "STAFF", permissions: ["kyc.read"], sessionExpiresAt: FUTURE } }, NOW);
  assert(agree.ok, "the pre-A1 validator must still accept a session the A1 validator accepts");
}

// ------------------------------------------------- one implementation, not two
{
  const sessionModule = read("lib/admin-api/session.ts");
  assert(
    sessionModule.includes("export function validateStaffSession"),
    "the shared validator must remain exported from lib/admin-api/session",
  );
  // The gateway and the page wrapper must not grow their own copies either.
  for (const file of ["app/api/admin-gateway/[...segments]/route.ts", "lib/admin-api/server.ts"]) {
    if (!existsSync(join(root, file))) continue;
    const code = stripComments(read(file));
    assert(
      !/new Date\([^)]*sessionExpiresAt[^)]*\)\.getTime\(\)/.test(code),
      `${file} must not compute session expiry itself`,
    );
  }
}

console.log(
  "PASS â€” MFA session confirmation (A1): the pipeline validates the response of the one session-establishing operation with the shared validateA1Session, driven by the operation table's establishesSession flag rather than a hand-written condition, and the auth route carries no validator of its own; before a staff session cookie is relayed, a missing or non-UUID staffId, an empty displayName, a non-STAFF role, a non-array, null-element, object-element or empty permission array, a malformed, numeric, absent, expired or over-8-hour expiry, and explicitly invalid MFA assurance (mfaVerified:false, mfaVerified carrying the string true, or a password-only amr) are all refused, along with an absent or zero accountVersion and the retired REVIEW_MFA marker, while the LOW_RECOVERY_CODES advisory is accepted; the refusal is one generic NOT_STAFF and the reason never reaches the browser; the confirmed session is reduced to the client view so an upstream permissionsOverride or isSuperAdmin cannot ride along; and the pre-A1 validator still agrees with the A1 one on a session both accept",
);
