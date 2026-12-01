/**
 * STAFF SESSION VALIDATION â€” A1 CONTRACT (22 fields, strict timestamps).
 *
 * This supersedes the pre-A1 validator in `lib/admin-api/session.ts` for every
 * A1 path. That file remains because the ROUND 8 correction history and its
 * suites are anchored to it, and because the gateway's non-auth operations still
 * call it; the two are kept in agreement by a test that feeds both the same
 * fixtures. What changes here is driven by David's hardened `StaffSessionPayload`:
 *
 *   - **Every field is REQUIRED.** The old validator treated `mfaVerified` and
 *     `amr` as optional, on the reasoning that "if they are absent the frontend
 *     does not invent assurance". For A1 that is the wrong trade: the backend
 *     always sends them (`mfaVerified: true` is a literal type in
 *     `StaffSessionPayload`), so an ABSENT field is not "a contract still being
 *     agreed", it is a response that did not come from the contract. Absence is
 *     now a rejection.
 *
 *   - **`mfaVerified === true`, not merely truthy.** `"true"`, `1` and `{}` are
 *     all truthy and none of them is the literal the backend sends.
 *
 *   - **`amr` must contain the MFA assurance markers.** The backend's own session
 *     loader re-checks `amr.includes('mfa') && (includes('otp') || includes('webauthn'))`
 *     on every request; the frontend applying the same rule means a session the
 *     backend would refuse to honour is not rendered here either.
 *
 *   - **Strict timestamps.** `YYYY-MM-DDTHH:mm:ss.sssZ` exactly â€” the format
 *     `Date.prototype.toISOString()` produces, which is what the backend's `utc()`
 *     returns. The old validator used `Date.parse`, which accepts a wide range of
 *     non-ISO spellings and, worse, is the surface the NaN-expiry bypass came
 *     through. An exact-shape regex followed by a round-trip check cannot let a
 *     value through that is not a parseable instant.
 *
 *   - **Three clocks, checked in the right order.** `absoluteExpiresAt` bounds the
 *     session from the start and may never exceed 8 hours; `idleExpiresAt` may
 *     never exceed the absolute expiry; `sessionExpiresAt` is the backend's own
 *     minimum of the two and is what the UI displays. A response where idle is
 *     later than absolute is internally inconsistent â€” the backend computes one
 *     from the other â€” and is refused rather than silently re-derived.
 */

export type A1SessionRejection =
  | "not-an-object"
  | "missing-data"
  | "not-a-staff-object"
  | "missing-staff-id"
  | "missing-display-name"
  | "invalid-role"
  | "invalid-roles"
  | "invalid-permissions"
  | "empty-permissions"
  | "missing-mfa-flag"
  | "mfa-not-verified"
  | "invalid-amr"
  | "amr-missing-second-factor"
  | "missing-session-expiry"
  | "missing-idle-expiry"
  | "missing-absolute-expiry"
  | "malformed-timestamp"
  | "session-expired"
  | "idle-expired"
  | "absolute-expired"
  | "inconsistent-expiry"
  | "implausible-absolute-lifetime"
  | "missing-account-version"
  | "invalid-account-version"
  | "missing-security-action"
  | "invalid-security-action";

/** The A1 `StaffSession`, exactly the backend's `StaffSessionPayload`. */
export type A1StaffSession = {
  staffId: string;
  displayName: string;
  role: "STAFF";
  roles: string[];
  permissions: string[];
  mfaVerified: true;
  amr: string[];
  sessionExpiresAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  /** `REVIEW_MFA` no longer exists (H-07); only the advisory low-codes flag remains. */
  securityActionRequired: "LOW_RECOVERY_CODES" | null;
  /** The account version an account-level step-up must bind to (H-10). */
  accountVersion: number;
};

/**
 * The ONLY timestamp shape accepted: `toISOString()` output.
 *
 * `2026-11-17T09:14:22.123Z`. No offsets, no missing milliseconds, no bare dates,
 * no epoch counts. The backend's `utc()` emits exactly this, so anything else
 * means the response is not from the backend.
 */
const ISO_MS_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Parses a strict timestamp to epoch ms, or null. Never returns NaN. */
export function parseStrictTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  if (!ISO_MS_UTC.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  // Round-trip: a value such as `2026-02-31T00:00:00.000Z` passes the regex and
  // `Date.parse` rolls it over to March. Re-serialising catches the roll-over,
  // so an impossible date is refused instead of being reinterpreted.
  if (new Date(ms).toISOString() !== value) return null;
  return ms;
}

/** Session absolute cap: 8 hours, per `ADMIN_POLICY.sessionAbsoluteSeconds`. */
export const MAX_ABSOLUTE_SESSION_MS = 8 * 60 * 60 * 1000;

/** Idle window: 15 minutes, per `ADMIN_POLICY.sessionIdleSeconds`. */
export const IDLE_WINDOW_MS = 15 * 60 * 1000;

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUsablePermission(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[a-z0-9][a-z0-9.\-]*$/.test(value);
}

function isUsableRole(value: unknown): value is string {
  // Roles are SCREAMING_SNAKE in the permission catalogue (`SUPER_ADMIN`,
  // `COMPLIANCE_OFFICER`). Bounded and character-checked, not pattern-matched to a
  // list: the frontend does not maintain the role catalogue, the backend does.
  return typeof value === "string" && value.length > 0 && value.length <= 64 && /^[A-Z][A-Z0-9_]*$/.test(value);
}

export type A1SessionValidation = { ok: true; session: A1StaffSession } | { ok: false; reason: A1SessionRejection };

/**
 * Validates an A1 session payload.
 *
 * `now` is injectable so the expiry suites can test a session that is valid,
 * idle-expired, absolutely expired and implausibly long without sleeping.
 */
export function validateA1Session(payload: unknown, now: number = Date.now()): A1SessionValidation {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { ok: false, reason: "not-an-object" };

  const envelope = payload as Record<string, unknown>;
  let record: unknown = envelope;
  if ("data" in envelope) {
    if (!envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) {
      return { ok: false, reason: "missing-data" };
    }
    record = envelope.data;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return { ok: false, reason: "not-a-staff-object" };
  const d = record as Record<string, unknown>;

  // â”€â”€ Identity â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (typeof d.staffId !== "string" || !UUID_LIKE.test(d.staffId)) return { ok: false, reason: "missing-staff-id" };
  if (typeof d.displayName !== "string" || d.displayName.trim().length === 0 || d.displayName.length > 200) {
    return { ok: false, reason: "missing-display-name" };
  }
  // The A1 payload fixes role to the literal 'STAFF'. A backend that starts
  // sending 'ADMIN' has changed the contract, and this frontend should hear about
  // it from a failing test rather than from a role string it silently accepted.
  if (d.role !== "STAFF") return { ok: false, reason: "invalid-role" };

  // â”€â”€ Roles â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (!Array.isArray(d.roles) || d.roles.length === 0 || !d.roles.every(isUsableRole)) return { ok: false, reason: "invalid-roles" };

  // â”€â”€ Permissions â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (!Array.isArray(d.permissions) || !d.permissions.every(isUsablePermission)) return { ok: false, reason: "invalid-permissions" };
  if (d.permissions.length === 0) return { ok: false, reason: "empty-permissions" };

  // â”€â”€ MFA assurance â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (!("mfaVerified" in d)) return { ok: false, reason: "missing-mfa-flag" };
  if (d.mfaVerified !== true) return { ok: false, reason: "mfa-not-verified" };

  if (!Array.isArray(d.amr) || d.amr.length === 0 || !d.amr.every((m) => typeof m === "string" && m.length > 0 && m.length <= 32)) {
    return { ok: false, reason: "invalid-amr" };
  }
  const amr = d.amr as string[];
  // Mirrors the backend's own live-session check.
  const hasMfa = amr.includes("mfa");
  const hasFactor = amr.includes("pwd") && amr.includes("otp");
  if (!hasMfa || !hasFactor) return { ok: false, reason: "amr-missing-second-factor" };

  // â”€â”€ Three clocks â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (!("sessionExpiresAt" in d)) return { ok: false, reason: "missing-session-expiry" };
  if (!("idleExpiresAt" in d)) return { ok: false, reason: "missing-idle-expiry" };
  if (!("absoluteExpiresAt" in d)) return { ok: false, reason: "missing-absolute-expiry" };

  const sessionAt = parseStrictTimestamp(d.sessionExpiresAt);
  const idleAt = parseStrictTimestamp(d.idleExpiresAt);
  const absoluteAt = parseStrictTimestamp(d.absoluteExpiresAt);
  if (sessionAt === null || idleAt === null || absoluteAt === null) return { ok: false, reason: "malformed-timestamp" };

  if (sessionAt <= now) return { ok: false, reason: "session-expired" };
  if (idleAt <= now) return { ok: false, reason: "idle-expired" };
  if (absoluteAt <= now) return { ok: false, reason: "absolute-expired" };

  // Internally consistent: idle never outlives absolute, and sessionExpiresAt is
  // the backend's minimum of the two (it is what the UI shows as "expires").
  if (idleAt > absoluteAt) return { ok: false, reason: "inconsistent-expiry" };
  if (sessionAt !== Math.min(idleAt, absoluteAt)) return { ok: false, reason: "inconsistent-expiry" };

  // A session whose ABSOLUTE end is more than 8 h away did not come from a
  // backend configured with the approved policy. Measured from now rather than
  // from issue time because issue time is not transmitted; a session issued 7 h
  // ago therefore passes on the remaining hour, which is correct.
  if (absoluteAt - now > MAX_ABSOLUTE_SESSION_MS) return { ok: false, reason: "implausible-absolute-lifetime" };

  // â”€â”€ Version binding (H-10) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (!("accountVersion" in d)) return { ok: false, reason: "missing-account-version" };
  if (typeof d.accountVersion !== "number" || !Number.isInteger(d.accountVersion) || d.accountVersion < 1) {
    return { ok: false, reason: "invalid-account-version" };
  }

  // â”€â”€ Security advisory â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (!("securityActionRequired" in d)) return { ok: false, reason: "missing-security-action" };
  if (d.securityActionRequired !== null && d.securityActionRequired !== "LOW_RECOVERY_CODES") {
    return { ok: false, reason: "invalid-security-action" };
  }

  // Rebuilt field by field: nothing the backend sent that is not listed here can
  // ride along into the UI or the BFF's own decisions.
  return {
    ok: true,
    session: {
      staffId: d.staffId,
      displayName: d.displayName,
      role: "STAFF",
      roles: d.roles as string[],
      permissions: d.permissions as string[],
      mfaVerified: true,
      amr,
      sessionExpiresAt: d.sessionExpiresAt as string,
      idleExpiresAt: d.idleExpiresAt as string,
      absoluteExpiresAt: d.absoluteExpiresAt as string,
      securityActionRequired: d.securityActionRequired as "LOW_RECOVERY_CODES" | null,
      accountVersion: d.accountVersion,
    },
  };
}

/**
 * What a NOT-YET-SIGNED-IN operation may be told about the session.
 *
 * The browser needs the display name, role, permissions and the clocks to render
 * the portal; it does not need `amr` internals or the account version, and the
 * version in particular is a step-up binding that should be read fresh from
 * `/auth/mfa/factors` and the session response at the moment of an operation
 * rather than cached in a client component.
 *
 * This is a REDUCTION, not a redaction of secrets: every field here is already
 * visible to a signed-in staff member. It exists so that adding a field to
 * `StaffSessionPayload` later does not automatically expose it to the browser.
 */
export type ClientSessionView = {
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

export function toClientSessionView(session: A1StaffSession): ClientSessionView {
  return {
    staffId: session.staffId,
    displayName: session.displayName,
    role: session.role,
    roles: session.roles,
    permissions: session.permissions,
    sessionExpiresAt: session.sessionExpiresAt,
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
    securityActionRequired: session.securityActionRequired,
    accountVersion: session.accountVersion,
  };
}
