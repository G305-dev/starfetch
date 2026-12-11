/**
 * A3 REQUEST BODIES — the exact bytes, shared by the browser and the BFF.
 *
 * THE RULE THAT SHAPES THIS MODULE
 * --------------------------------
 * Every A3 maker request is step-up protected, and the step-up is bound to the
 * **SHA-256 of the exact body bytes**. Three places must therefore agree character
 * for character:
 *
 *   1. the browser, which hashes the body it will send;
 *   2. the BFF, which forwards those bytes UNCHANGED (never re-serialised);
 *   3. the backend, which recomputes the digest and refuses a mismatch with
 *      403 `STEP_UP_INVALID`.
 *
 * So the field ORDER lives here, once, and `serializeA3Body` is the only
 * serialiser. `A3_BODY_FIELDS` is per-operation and mirrors the OpenAPI schemas
 * exactly. An undeclared key is REJECTED rather than stripped: a stripped key
 * would change the bytes and invalidate a step-up the operator had already given.
 *
 * FIELD ORDER IS THE CONTRACT'S ORDER, NOT ALPHABETICAL
 * -----------------------------------------------------
 * `DeactivationBody` lists `reasonCode` before `reason`; `AccountChangeBody` lists
 * `change` first. The serialiser emits them in that order because that is what a
 * reviewer diffing our request against the document will expect — and because a
 * stable order is required for the hash to be reproducible at all.
 *
 * NOTHING HERE CONSTRUCTS A BANK ACCOUNT NUMBER, BVN, NIN OR TIN
 * --------------------------------------------------------------
 * There is no field for one and no operation to send one to. `bankDetailsChange`
 * accepts `reason` and NOTHING ELSE — the backend refuses any other key with
 * `VALIDATION_FAILED` ("Bank details come from the investor's verified source"), and
 * this module enforces the same rule before a request is ever signed. That is
 * decision A3-D3: staff never type bank details.
 */

import type { A3OperationId } from "./operations-a3";
import {
  BANK_VERIFICATION_DECISIONS,
  BANK_VERIFICATION_METHODS,
  CLOSURE_REASON_CODES,
  DEACTIVATION_REASON_CODES,
  QUARANTINE_RESOLUTIONS,
  SUSPENSION_REASON_CODES,
} from "./a3-enums";
import { A3_POLICY } from "./a3-contracts";

/**
 * The body fields each operation accepts. `null` for a read.
 *
 * `bankDetailsChange` is `["reason"]` — one field, deliberately.
 */
export const A3_BODY_FIELDS: Record<A3OperationId, readonly string[] | null> = {
  // Reads.
  investors: null,
  investor: null,
  account: null,
  bankDetails: null,
  quarantine: null,
  portfolios: null,
  portfolio: null,

  // Maker requests.
  investorDeactivate: ["reasonCode", "reason"],
  accountActivate: ["reason"],
  accountChange: ["change", "displayName", "reasonCode", "reason"],
  bankDetailsChange: ["reason"],
  quarantineResolve: ["resolution", "reason", "accountId"],

  // The one direct action.
  bankDetailsVerify: ["decision", "method", "reference", "note"],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Trim-and-length check for `reason`, stated once. */
export function validReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < A3_POLICY.reasonMin || trimmed.length > A3_POLICY.reasonMax) return null;
  return trimmed;
}

/**
 * A verification reference: the document or case reference the operator checked.
 *
 * The contract says 3–120 characters and the task says "no personal information or
 * account number". A backend cannot enforce that, so the frontend makes the common
 * mistakes impossible in the same way A2 does for identity references: printable
 * ASCII without spaces or `@` (an email address has an `@`), and a reference that
 * is nothing but digits is refused, because a bare digit string is a phone number,
 * a NIN or an account number and none of those belong in an audit record.
 */
const REFERENCE_RE = /^[A-Za-z0-9][A-Za-z0-9._/#-]{2,119}$/;
const DIGITS_ONLY_RE = /^\d{6,}$/;

export function validVerificationReference(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < A3_POLICY.referenceMin || trimmed.length > A3_POLICY.referenceMax) return null;
  if (!REFERENCE_RE.test(trimmed)) return null;
  if (DIGITS_ONLY_RE.test(trimmed)) return null;
  return trimmed;
}

/** A display name: 2–120 characters after trimming, or `null` to clear it. */
export function validDisplayName(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length < A3_POLICY.displayNameMin || trimmed.length > A3_POLICY.displayNameMax) return undefined;
  return trimmed;
}

/**
 * Serialises a body for hashing and sending.
 *
 * Key order is the allow-list order — that is what `payloadHash` covers. `undefined`
 * is dropped (an absent field is not the same as a null one), but `null` is KEPT,
 * because `displayName: null` is a meaningful instruction ("clear the custom name")
 * while an absent `displayName` is a different request that the backend refuses.
 */
export function serializeA3Body(operation: A3OperationId, fields: Record<string, unknown>): string {
  const allowed = A3_BODY_FIELDS[operation];
  if (allowed === null) throw new Error(`Operation ${operation} accepts no body`);
  const ordered: Record<string, unknown> = {};
  for (const key of allowed) if (fields[key] !== undefined) ordered[key] = fields[key];
  return JSON.stringify(ordered);
}

/**
 * Per-operation field rules. Returns an error message, or `null`.
 *
 * A switch rather than a schema object, for the same reason as A2's: `accountChange`
 * carries three different shapes behind one operation, and the rule depends on the
 * `change` value.
 */
export function validateA3Fields(operation: A3OperationId, body: Record<string, unknown>): string | null {
  const unexpected = Object.keys(body).filter(
    (key) => !(A3_BODY_FIELDS[operation] ?? []).includes(key),
  );
  if (unexpected.length > 0) return `Unexpected field: ${unexpected[0]}`;

  switch (operation) {
    case "investorDeactivate": {
      if (typeof body.reasonCode !== "string" || !(DEACTIVATION_REASON_CODES as readonly string[]).includes(body.reasonCode)) {
        return "Choose a deactivation reason code";
      }
      return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;
    }

    case "accountActivate":
      return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;

    case "accountChange": {
      if (body.change === "UPDATE") {
        // UPDATE carries displayName and MUST NOT carry a reasonCode: the backend
        // rejects an unexpected field, so offering one would be offering a bug.
        if (body.reasonCode !== undefined) return "An account rename does not take a reason code";
        const name = validDisplayName(body.displayName);
        if (name === undefined) {
          return `displayName must be ${A3_POLICY.displayNameMin}–${A3_POLICY.displayNameMax} characters, or empty to clear it`;
        }
        return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;
      }
      if (body.change === "SUSPEND") {
        if (typeof body.reasonCode !== "string" || !(SUSPENSION_REASON_CODES as readonly string[]).includes(body.reasonCode)) {
          return "Choose a suspension reason code";
        }
        if (body.displayName !== undefined) return "A suspension does not take a display name";
        return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;
      }
      if (body.change === "CLOSE") {
        if (typeof body.reasonCode !== "string" || !(CLOSURE_REASON_CODES as readonly string[]).includes(body.reasonCode)) {
          return "Choose a closure reason code";
        }
        if (body.displayName !== undefined) return "A closure does not take a display name";
        return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;
      }
      return "change must be UPDATE, SUSPEND or CLOSE";
    }

    case "bankDetailsChange": {
      // THE A3-D3 RULE, ENFORCED IN THE BROWSER AS WELL AS THE BACKEND.
      if (Object.keys(body).some((key) => key !== "reason")) {
        return "Bank details come from the investor's own verified source. Staff never supply or edit an account number.";
      }
      return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;
    }

    case "quarantineResolve": {
      if (typeof body.resolution !== "string" || !(QUARANTINE_RESOLUTIONS as readonly string[]).includes(body.resolution)) {
        return "Choose a resolution";
      }
      if (body.resolution === "LINK_EXISTING_ACCOUNT") {
        if (typeof body.accountId !== "string" || !UUID_RE.test(body.accountId)) {
          return "Choose an existing account to link (an actual account identifier is required)";
        }
      } else if (body.accountId !== undefined) {
        // The backend refuses it; so does the UI, with a clearer sentence.
        return "An account identifier is only used when linking an existing account";
      }
      return validReason(body.reason) ? null : `reason must be ${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`;
    }

    case "bankDetailsVerify": {
      if (typeof body.decision !== "string" || !(BANK_VERIFICATION_DECISIONS as readonly string[]).includes(body.decision)) {
        return "Choose a verification decision";
      }
      if (typeof body.method !== "string" || !(BANK_VERIFICATION_METHODS as readonly string[]).includes(body.method)) {
        return "Choose the document you checked";
      }
      if (!validVerificationReference(body.reference)) {
        return `reference must be ${A3_POLICY.referenceMin}–${A3_POLICY.referenceMax} characters and must not be a bare number`;
      }
      if (body.note !== undefined && body.note !== null) {
        if (typeof body.note !== "string") return "note must be text";
        if (body.note.trim().length > A3_POLICY.noteMax) return `note must be at most ${A3_POLICY.noteMax} characters`;
      }
      return null;
    }

    // Reads accept no body; reaching here means the caller passed one.
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Body builders — the ONLY way a UI assembles one
// ---------------------------------------------------------------------------

/**
 * Deactivation: `{ reasonCode, reason }`.
 *
 * The provisional dialog posted `{ reason }` alone and received 400
 * `VALIDATION_FAILED` (missing `reasonCode`) — or 403 `STEP_UP_REQUIRED` with a
 * code but no step-up. This builder cannot produce that request: the reason code is
 * a required argument, and submission always goes through the step-up path.
 */
export function deactivationBody(input: { reasonCode: string; reason: string }): Record<string, unknown> {
  return { reasonCode: input.reasonCode, reason: input.reason.trim() };
}

/** Activation: `{ reason }`. */
export function activationBody(input: { reason: string }): Record<string, unknown> {
  return { reason: input.reason.trim() };
}

/** Rename: `{ change: 'UPDATE', displayName: string | null, reason }`. */
export function amendBody(input: { displayName: string | null; reason: string }): Record<string, unknown> {
  return { change: "UPDATE", displayName: input.displayName === null ? null : input.displayName.trim(), reason: input.reason.trim() };
}

/** Suspend or close: `{ change, reasonCode, reason }`. */
export function suspendBody(input: { reasonCode: string; reason: string }): Record<string, unknown> {
  return { change: "SUSPEND", reasonCode: input.reasonCode, reason: input.reason.trim() };
}

export function closeBody(input: { reasonCode: string; reason: string }): Record<string, unknown> {
  return { change: "CLOSE", reasonCode: input.reasonCode, reason: input.reason.trim() };
}

/**
 * Bank-details change: `{ reason }` and NOTHING ELSE.
 *
 * There is no parameter for a bank name or an account number, so the type system
 * — not a runtime check — is what prevents one from being sent.
 */
export function bankChangeBody(input: { reason: string }): Record<string, unknown> {
  return { reason: input.reason.trim() };
}

/**
 * Quarantine resolution: `{ resolution, reason, accountId? }`.
 *
 * `accountId` is included ONLY for `LINK_EXISTING_ACCOUNT`, and only when it is a
 * real UUID the operator selected from the account picker. The UI never guesses an
 * ownership target: without a selection the request is not built at all.
 */
export function quarantineResolutionBody(input: { resolution: string; reason: string; accountId?: string }): Record<string, unknown> {
  const body: Record<string, unknown> = { resolution: input.resolution, reason: input.reason.trim() };
  if (input.resolution === "LINK_EXISTING_ACCOUNT" && input.accountId) body.accountId = input.accountId;
  return body;
}

/** Bank verification: `{ decision, method, reference, note? }`. */
export function bankVerificationBody(input: {
  decision: string;
  method: string;
  reference: string;
  note?: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    decision: input.decision,
    method: input.method,
    reference: input.reference.trim(),
  };
  // Omitted rather than sent as "" — the backend treats an absent note and a blank
  // note differently in the stored record.
  if (input.note !== undefined && input.note.trim() !== "") body.note = input.note.trim();
  return body;
}
