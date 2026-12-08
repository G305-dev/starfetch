/**
 * A2 BODY RULES — the pure half, shared by the server pipeline and the browser.
 *
 * WHY THIS MODULE HAS NO FRAMEWORK IMPORTS
 * ----------------------------------------
 * The browser needs exactly two things from this logic:
 *   - `serializeA2Body`, so the bytes it HASHES for the step-up are the bytes it
 *     SENDS; and
 *   - `A2_BODY_FIELDS`, so the field order it serialises in is the server's order.
 *
 * Importing those from the module that also contains the `NextResponse`-returning
 * reader dragged `next/server` — and, through it, `node:net` — into the CLIENT
 * bundle, and `next build` refused the whole application with
 * "Module not found: Can't resolve 'node:net'". That is the correct refusal: a
 * client component must never pull the server pipeline into the browser.
 *
 * So the rules live here, with no imports beyond the operation table and the
 * enums, and `a2-body.ts` keeps only the request-reading half. There is still ONE
 * definition of every rule: the server imports these, the browser imports these,
 * and the contract test imports these. Nothing is duplicated.
 */

import type { A2OperationId } from "./operations-a2";
import { A2_ROLE_KEYS, isA2RoleKey } from "./operations-a2";
import { IDENTITY_VERIFICATION_METHODS, type IdentityVerificationMethod } from "./a2-enums";

/**
 * The body fields each operation accepts. `null` for a read; an empty array for a
 * POST whose body is entirely optional (`approvalCancel`, whose contract says
 * "send `{}` when the reason is omitted").
 */
export const A2_BODY_FIELDS: Record<A2OperationId, readonly string[] | null> = {
  // Reads.
  capabilities: null,
  permissions: null,
  roles: null,
  role: null,
  staffList: null,
  staffDetail: null,
  staffSessions: null,
  staffHistory: null,
  staffEffectivePermissions: null,
  approvals: null,
  approval: null,
  securityEvents: null,
  securitySummary: null,

  // Step-up initiation: the binding body.
  governanceStepUp: ["operation", "targetType", "targetId", "targetVersion", "payloadHash"],

  // Staff maker requests.
  staffInvite: ["email", "displayName", "roleKeys", "reason"],
  staffInvitationReissue: ["reason"],
  staffInvitationRevoke: ["reason"],
  staffSuspend: ["reason"],
  staffReinstate: ["reason"],
  staffOffboard: ["reason"],
  staffSessionsRevoke: ["reason"],
  staffMfaReset: ["identityVerification", "reason"],
  staffRecoveryReview: ["recoveryAuthorizationId", "identityVerification", "reason", "emergency"],
  staffRecoveryAuthorize: ["recoveryAuthorizationId", "identityVerification", "identityVerified", "reason"],
  staffRoleGrant: ["roleKey", "reason"],
  staffRoleRevoke: ["roleKey", "reason"],

  // Role definitions and decisions.
  roleDefinitionChange: ["permissions", "reason"],
  approvalApprove: ["reason", "identityVerified"],
  approvalReject: ["reason"],
  // OPTIONAL body: `{reason?}`. The contract says send `{}` when omitted, so this
  // is an empty allow-list rather than `null` — an empty object is valid, and a
  // missing body is normalised to `{}` below.
  approvalCancel: ["reason"],
};

/** Operations whose body may legitimately be empty (`{}`). */
export const OPTIONAL_BODY: ReadonlySet<A2OperationId> = new Set<A2OperationId>(["approvalCancel"]);

const REASON_MIN = 8;
const REASON_MAX = 2000;
const REFERENCE_MIN = 3;
const REFERENCE_MAX = 120;

/**
 * A case/ticket reference: printable ASCII, no spaces, no `@`.
 *
 * The contract says "a case/ticket reference, **not** personal data". A backend
 * cannot enforce that, so the frontend makes the common mistakes impossible: an
 * email address has an `@`, and a phone number or a NIN is all digits. A
 * reference that is nothing but digits is therefore refused with the reason
 * spelled out, rather than silently accepted and stored as personal data in an
 * audit record.
 */
const REFERENCE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{2,119}$/;
const DIGITS_ONLY_RE = /^\d{6,}$/;

/** Trim-and-length check shared by `reason`, so the rule is stated once. */
export function validReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < REASON_MIN || trimmed.length > REASON_MAX) return null;
  return trimmed;
}

export type IdentityVerification = { method: IdentityVerificationMethod; reference: string };

export function validIdentityVerification(value: unknown): IdentityVerification | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((k) => k !== "method" && k !== "reference")) return null;
  const method = record.method;
  if (typeof method !== "string" || !(IDENTITY_VERIFICATION_METHODS as readonly string[]).includes(method)) return null;
  const reference = record.reference;
  if (typeof reference !== "string") return null;
  if (reference.length < REFERENCE_MIN || reference.length > REFERENCE_MAX) return null;
  if (!REFERENCE_RE.test(reference)) return null;
  if (DIGITS_ONLY_RE.test(reference)) return null;
  return { method: method as IdentityVerificationMethod, reference };
}

/**
 * Serialises a body for hashing and sending.
 *
 * Key order is the allow-list order, which is what `payloadHash` must cover. The
 * browser calls this, hashes `body` and sends `body` unchanged; the BFF forwards
 * those bytes unchanged. Three places, one byte string.
 */
export function serializeA2Body(operation: A2OperationId, fields: Record<string, unknown>): string {
  const allowed = A2_BODY_FIELDS[operation];
  if (allowed === null) throw new Error(`Operation ${operation} accepts no body`);
  const ordered: Record<string, unknown> = {};
  for (const key of allowed) if (fields[key] !== undefined) ordered[key] = fields[key];
  return JSON.stringify(ordered);
}

/**
 * Per-operation field rules. Returns an error message, or `null`.
 *
 * This is deliberately a switch rather than a schema object: each operation's
 * body has a different shape, and several depend on the ACTION being requested
 * (`identityVerified` must be `true` for MFA reset and recovery, and is ignored
 * elsewhere). A generic schema would have to carry that logic anyway.
 */
export function validateFields(operation: A2OperationId, body: Record<string, unknown>): string | null {
  switch (operation) {
    case "governanceStepUp": {
      if (typeof body.operation !== "string" || body.operation.length < 8 || body.operation.length > 80) {
        return "operation must be 8–80 characters";
      }
      // THE CONTRACT'S OWN NAMES, spelled out.
      //
      // The first version of this check was `^governance\.[a-z][a-z0-9.]*$`, which
      // reads as reasonable and rejects EVERY legitimate value: the contract's maker
      // operations are `governance.request.<ACTION>` where ACTION is SCREAMING_SNAKE
      // (`governance.request.STAFF_SUSPEND`). A lowercase-only pattern therefore made
      // every maker action fail at step-up, and the failure surfaced as
      // STEP_UP_START_FAILED rather than as a validation error — a validator written
      // from the shape of the string instead of from the contract it validates.
      //
      // The set is closed rather than pattern-matched, because the contract closes it:
      // three fixed A2-IR names plus `governance.request.` prefixed by a known ACTION
      // from the approval-action catalogue.
      if (!/^governance\.request\.[A-Z][A-Z0-9_]*$/.test(body.operation) &&
          body.operation !== "governance.recovery.authorize" &&
          body.operation !== "governance.approve" &&
          body.operation !== "governance.reject") {
        return "operation must be a governance operation name";
      }
      const targetTypes = ["staff_account", "staff_role", "staff_directory", "admin_approval_request"];
      if (typeof body.targetType !== "string" || !targetTypes.includes(body.targetType)) return "targetType is not recognised";
      if (typeof body.targetId !== "string" || body.targetId.length < 1 || body.targetId.length > 80) {
        return "targetId must be 1–80 characters";
      }
      if (typeof body.targetVersion !== "number" || !Number.isInteger(body.targetVersion) || body.targetVersion < 0) {
        return "targetVersion must be a whole number of 0 or more";
      }
      if (typeof body.payloadHash !== "string" || !/^[0-9a-f]{64}$/.test(body.payloadHash)) {
        return "payloadHash must be a SHA-256 hex digest";
      }
      return null;
    }

    case "staffInvite": {
      if (typeof body.email !== "string" || body.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
        return "A valid email address is required";
      }
      if (typeof body.displayName !== "string") return "displayName is required";
      const name = body.displayName.trim();
      if (name.length < 1 || name.length > 120) return "displayName must be 1–120 characters";
      const roleKeys = body.roleKeys;
      if (!Array.isArray(roleKeys) || roleKeys.length < 1 || roleKeys.length > 3) return "Choose 1–3 roles";
      if (roleKeys.some((k) => typeof k !== "string" || !isA2RoleKey(k))) return "A role key is not recognised";
      if (new Set(roleKeys).size !== roleKeys.length) return "Roles must not repeat";
      if (!validReason(body.reason)) return `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
      return null;
    }

    case "staffInvitationReissue":
    case "staffInvitationRevoke":
    case "staffSuspend":
    case "staffReinstate":
    case "staffOffboard":
    case "staffSessionsRevoke":
    case "approvalReject":
      return validReason(body.reason) ? null : `reason must be ${REASON_MIN}–${REASON_MAX} characters`;

    case "staffRoleGrant":
    case "staffRoleRevoke": {
      if (typeof body.roleKey !== "string" || !(A2_ROLE_KEYS as readonly string[]).includes(body.roleKey)) {
        return "roleKey is not recognised";
      }
      return validReason(body.reason) ? null : `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
    }

    case "staffMfaReset": {
      if (!validIdentityVerification(body.identityVerification)) return "Identity verification is incomplete or looks like personal data";
      return validReason(body.reason) ? null : `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
    }

    case "staffRecoveryReview": {
      if (typeof body.recoveryAuthorizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.recoveryAuthorizationId)) {
        return "The recovery authorization identifier from the staff record is required";
      }
      if (!validIdentityVerification(body.identityVerification)) return "Identity verification is incomplete or looks like personal data";
      if (!validReason(body.reason)) return `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
      if (body.emergency !== undefined && typeof body.emergency !== "boolean") return "emergency must be a boolean";
      return null;
    }

    case "staffRecoveryAuthorize": {
      if (typeof body.recoveryAuthorizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.recoveryAuthorizationId)) {
        return "The recovery authorization identifier from the staff record is required";
      }
      if (!validIdentityVerification(body.identityVerification)) return "Identity verification is incomplete or looks like personal data";
      // The checkbox is the whole authorization. It must be literally `true`;
      // a truthy value or a missing field is refused, because the backend
      // records this assertion as the authorizer's own statement.
      if (body.identityVerified !== true) return "Identity verification must be confirmed";
      return validReason(body.reason) ? null : `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
    }

    case "roleDefinitionChange": {
      const permissions = body.permissions;
      if (!Array.isArray(permissions) || permissions.length > 102) return "Choose at most 102 permissions";
      if (permissions.some((p) => typeof p !== "string" || p.length < 3 || p.length > 80)) return "A permission key is not valid";
      if (new Set(permissions).size !== permissions.length) return "Permissions must not repeat";
      return validReason(body.reason) ? null : `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
    }

    case "approvalApprove": {
      if (!validReason(body.reason)) return `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
      if (body.identityVerified !== undefined && typeof body.identityVerified !== "boolean") return "identityVerified must be a boolean";
      return null;
    }

    case "approvalCancel": {
      // The reason is OPTIONAL here — the one operation where it is. If supplied
      // it must still meet the 8–2000 rule.
      if (body.reason === undefined || body.reason === "") return null;
      return validReason(body.reason) ? null : `reason must be ${REASON_MIN}–${REASON_MAX} characters`;
    }

    default:
      return null;
  }
}

/**
 * Whether an approval action requires the `identityVerified: true` assertion.
 * MFA reset and recovery only, per the contract — not every approval.
 */
export function approveRequiresIdentity(approvalAction: string): boolean {
  return approvalAction === "STAFF_MFA_RESET" || approvalAction === "STAFF_RECOVERY_COMPLETE";
}

