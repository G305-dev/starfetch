/**
 * THE GOVERNANCE STEP-UP REGISTRY — the ONE closed set of operations and target
 * types a staff member may spend a re-authentication token on.
 *
 * WHY THIS MODULE EXISTS (A3 Round 2, defect 2)
 * --------------------------------------------
 * Round 1 shipped the A3 work against the shared validator in
 * `a2-body-shared.ts`, which closed `targetType` to the four A2 values
 * (`staff_account`, `staff_role`, `staff_directory`, `admin_approval_request`)
 * and closed `operation` to `governance.request.<A2_ACTION>` plus three fixed
 * A2-IR names.
 *
 * The consequence was total: **every one of the eight A3 protected operations was
 * rejected before it reached the backend.** `investor_user`,
 * `investment_account`, `account_quarantine` and `bank_account_record` were not in
 * the A2 list, and `accounts.bank-details.verify` did not match
 * `^governance\.request\.[A-Z]` at all. The A3 dialog only compiled because it
 * coerced the value with `as never`, which is exactly how the defect survived type
 * checking.
 *
 * THE FIX, AND WHY IT IS SHAPED THIS WAY
 * -------------------------------------
 * The A2 module was right to be closed and wrong to own the whole set. This module
 * is the set. Both A2 and A3 validate against it, so:
 *
 *   - there is still exactly ONE place the operation and target vocabularies are
 *     declared (the brief's "never introduce unrestricted operation or target
 *     strings");
 *   - A1 and A2 behaviour is preserved byte for byte, because their entries below
 *     are transcribed unchanged;
 *   - a new phase adds rows, not a second validator that could drift;
 *   - `as never` disappears, because the binding types now genuinely accept the A3
 *     values.
 *
 * THE PAIRING IS THE SECURITY PROPERTY
 * ------------------------------------
 * Knowing a valid operation name and a valid target type is not enough: the
 * COMBINATION must be one the registry permits. `accounts.bank-details.verify`
 * bound to `investment_account` is a token for the wrong object, and it is
 * refused. `validateStepUpBinding` checks the pair, not the two halves.
 */

// ---------------------------------------------------------------------------
// Target types
// ---------------------------------------------------------------------------

/**
 * Every governance target type, A1+A2+A3.
 *
 * The first four are A2's and are unchanged. The last four are A3's and are taken
 * verbatim from the backend constants (`A3_APPROVAL_ACTIONS` in
 * `investor-accounts.constants.ts`) and the bank-verification binding.
 */
export const GOVERNANCE_TARGET_TYPES = [
  // ── A2 ──────────────────────────────────────────────────────────────────
  "staff_account",
  "staff_role",
  "staff_directory",
  "admin_approval_request",
  // ── A3 ──────────────────────────────────────────────────────────────────
  "investor_user",
  "investment_account",
  "account_quarantine",
  "bank_account_record",
] as const;

export type GovernanceTargetType = (typeof GOVERNANCE_TARGET_TYPES)[number];

export function isGovernanceTargetType(value: unknown): value is GovernanceTargetType {
  return typeof value === "string" && (GOVERNANCE_TARGET_TYPES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// The operation → permitted target types table
// ---------------------------------------------------------------------------

/**
 * Fixed A2-IR and decision operation names. These are NOT `governance.request.*`:
 * they are the three operations the A2 document spells out in full.
 */
export const GOVERNANCE_FIXED_OPERATIONS = [
  "governance.recovery.authorize",
  "governance.approve",
  "governance.reject",
] as const;

/**
 * THE A3 STEP-UP OPERATIONS — the eight protected operations, exactly as the
 * backend names them.
 *
 * Seven are maker requests spelled `governance.request.<ACTION>`; one is the
 * direct bank verification, which is NOT a maker request and therefore not
 * `governance.request.anything`.
 *
 * This table is the contract. `operations-a3.ts` derives the A3 side from it, and
 * the A3 contract test asserts the two agree, so the UI cannot assemble an
 * operation name the backend will not honour.
 */
export const A3_STEP_UP_OPERATIONS = {
  /** Investor deactivation — maker request. Target: the INVESTOR. */
  INVESTOR_DEACTIVATE: { operation: "governance.request.INVESTOR_DEACTIVATE", targetType: "investor_user" },
  /** Account activation — maker request. Target: the ACCOUNT. */
  ACCOUNT_ACTIVATE: { operation: "governance.request.ACCOUNT_ACTIVATE", targetType: "investment_account" },
  /** Account amendment (display name) — maker request. Target: the ACCOUNT. */
  ACCOUNT_AMEND: { operation: "governance.request.ACCOUNT_AMEND", targetType: "investment_account" },
  /** Account suspension — maker request. Target: the ACCOUNT. */
  ACCOUNT_SUSPEND: { operation: "governance.request.ACCOUNT_SUSPEND", targetType: "investment_account" },
  /** Account closure — maker request. Target: the ACCOUNT. */
  ACCOUNT_CLOSE: { operation: "governance.request.ACCOUNT_CLOSE", targetType: "investment_account" },
  /** Bank-details change request — maker request. Target: the ACCOUNT. */
  BANK_DETAILS_CHANGE: { operation: "governance.request.BANK_DETAILS_CHANGE", targetType: "investment_account" },
  /** Quarantine resolution request — maker request. Target: the QUARANTINE RECORD. */
  ACCOUNT_QUARANTINE_RESOLVE: { operation: "governance.request.ACCOUNT_QUARANTINE_RESOLVE", targetType: "account_quarantine" },
  /**
   * THE ONE DIRECT ACTION. Bank verification executes (200) rather than queueing
   * an approval, and its target is the BANK RECORD, not the account — which is
   * why it is bound to `bank_account_record` and why binding it to
   * `investment_account` must fail.
   */
  BANK_DETAILS_VERIFY: { operation: "accounts.bank-details.verify", targetType: "bank_account_record" },
} as const;

export type A3StepUpAction = keyof typeof A3_STEP_UP_OPERATIONS;

/** Every A3 step-up action name, in table order, as a typed list. */
export const A3_STEP_UP_ACTION_NAMES = Object.keys(A3_STEP_UP_OPERATIONS) as A3StepUpAction[];

/** Every A3 step-up operation name, for closed-set checks. */
export const A3_STEP_UP_OPERATION_NAMES: readonly string[] = A3_STEP_UP_ACTION_NAMES.map(
  (action) => A3_STEP_UP_OPERATIONS[action].operation,
);

/**
 * THE A2 MAKER ACTIONS — and an honest note about what the A2 contract does NOT say.
 *
 * `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` enumerates the four A2 target types on the
 * step-up request (lines 2018-2026) but never states which action may use which.
 * The document therefore constrains the two halves and says nothing about the pair.
 *
 * Two ways to "fix" that, and only one is honest:
 *
 *   - Invent a pairing table and enforce it. It would look stricter, and it would
 *     silently break any A2 flow whose real binding differs from my guess. It would
 *     also be a rule the backend does not implement, so the UI would refuse requests
 *     the server would have accepted — a regression dressed as a hardening.
 *   - Preserve the behaviour A2 shipped with, which is what this does: the twelve
 *     actions may pair with any of the four A2 target types, exactly as before.
 *
 * The pairing gap is recorded in `docs/admin/A3_CONTRACT_DELTA.md` as a backend
 * question, not papered over. A3 is different: its bindings ARE specified, so A3 is
 * paired strictly below.
 */
const A2_MAKER_ACTIONS = new Set([
  "STAFF_INVITE",
  "STAFF_INVITATION_REISSUE",
  "STAFF_INVITATION_REVOKE",
  "STAFF_SUSPEND",
  "STAFF_REINSTATE",
  "STAFF_OFFBOARD",
  "STAFF_SESSIONS_REVOKE",
  "STAFF_MFA_RESET",
  "STAFF_RECOVERY_COMPLETE",
  "STAFF_ROLE_GRANT",
  "STAFF_ROLE_REVOKE",
  "ROLE_DEFINITION_CHANGE",
]);

/** The four A2 target types, in the document's order. */
const A2_TARGET_TYPES: readonly GovernanceTargetType[] = [
  "staff_account",
  "staff_role",
  "staff_directory",
  "admin_approval_request",
];

/**
 * A target type that is legal for an operation.
 *
 * Order of resolution matters and is deliberate:
 *   1. the three fixed A2-IR/decision operations,
 *   2. the eight A3 operations (exact names, including the non-`governance.request.`
 *      direct verification),
 *   3. `governance.request.<A2_ACTION>` over the closed A2 action list.
 *
 * Anything else returns `null` — which the validators turn into a refusal. There
 * is no permissive fallback and no pattern that would admit a future name
 * automatically: a new operation must be added here before it can reach a backend.
 */
export function permittedTargetTypes(operation: string): readonly GovernanceTargetType[] | null {
  if (!operation || typeof operation !== "string") return null;

  // ── 1. A2 fixed operations ──────────────────────────────────────────────
  if (operation === "governance.recovery.authorize") return ["staff_account"];
  if (operation === "governance.approve" || operation === "governance.reject") return ["admin_approval_request"];

  // ── 2. A3, by exact name ────────────────────────────────────────────────
  for (const entry of Object.values(A3_STEP_UP_OPERATIONS)) {
    if (entry.operation === operation) return [entry.targetType];
  }

  // ── 3. A2 maker requests ────────────────────────────────────────────────
  //
  // Closed to the twelve A2 actions; over the four A2 target types, which is the
  // behaviour A2 shipped with (see the note above: the contract states the
  // vocabulary, not the pairing).
  const maker = /^governance\.request\.([A-Z][A-Z0-9_]*)$/.exec(operation);
  if (maker && A2_MAKER_ACTIONS.has(maker[1])) return A2_TARGET_TYPES;

  return null;
}

/** Whether the exact operation name is one this frontend may bind. */
export function isKnownStepUpOperation(operation: string): boolean {
  return permittedTargetTypes(operation) !== null;
}

// ---------------------------------------------------------------------------
// The one validator both phases call
// ---------------------------------------------------------------------------

export type StepUpBindingShape = {
  operation: string;
  targetType: string;
  targetId: string;
  targetVersion: number;
  payloadHash: string;
};

export type StepUpBindingProblem =
  | "operation-missing"
  | "operation-unknown"
  | "target-type-unknown"
  | "target-type-not-permitted"
  | "target-id-missing"
  | "target-version-invalid"
  | "payload-hash-invalid";

export type StepUpBindingVerdict = { ok: true } | { ok: false; problem: StepUpBindingProblem; message: string };

/** The identifiers are opaque backend strings; the same bounds A2 already used. */
const TARGET_ID_MIN = 1;
const TARGET_ID_MAX = 80;

/**
 * Validate one binding.
 *
 * Returns a discriminated verdict rather than a string|null so a caller cannot
 * accidentally treat `"operation-unknown"` as truthy success. The A2 body module
 * adapts it to its existing string|null convention.
 */
export function validateStepUpBinding(body: Record<string, unknown>): StepUpBindingVerdict {
  const { operation, targetType, targetId, targetVersion, payloadHash } = body;

  if (typeof operation !== "string" || operation.length === 0) {
    return { ok: false, problem: "operation-missing", message: "operation is required" };
  }
  if (operation.length > 80) {
    return { ok: false, problem: "operation-unknown", message: "operation must be 8–80 characters" };
  }

  const permitted = permittedTargetTypes(operation);
  if (permitted === null) {
    /*
     * THE DEFECT THIS REPLACES. Round 1's validator rejected every A3 name here
     * and the UI only compiled because of an `as never`. The message names the
     * operation so a future phase's omission is visible rather than mysterious.
     */
    return {
      ok: false,
      problem: "operation-unknown",
      message: `operation ${JSON.stringify(operation)} is not a governance operation this console may authorise`,
    };
  }

  if (!isGovernanceTargetType(targetType)) {
    return { ok: false, problem: "target-type-unknown", message: "targetType is not recognised" };
  }

  /*
   * THE PAIRING. A legal operation and a legal target type are individually not
   * enough; the pair must be permitted. This is what stops a token minted for an
   * account being spent on a bank record.
   */
  if (!permitted.includes(targetType)) {
    return {
      ok: false,
      problem: "target-type-not-permitted",
      message: `operation ${operation} may only act on ${permitted.join(", ")}, not ${targetType}`,
    };
  }

  if (typeof targetId !== "string" || targetId.length < TARGET_ID_MIN || targetId.length > TARGET_ID_MAX) {
    return { ok: false, problem: "target-id-missing", message: `targetId must be ${TARGET_ID_MIN}–${TARGET_ID_MAX} characters` };
  }

  if (typeof targetVersion !== "number" || !Number.isInteger(targetVersion) || targetVersion < 0) {
    return { ok: false, problem: "target-version-invalid", message: "targetVersion must be a whole number of 0 or more" };
  }

  if (typeof payloadHash !== "string" || !/^[0-9a-f]{64}$/.test(payloadHash)) {
    return { ok: false, problem: "payload-hash-invalid", message: "payloadHash must be a SHA-256 hex digest" };
  }

  return { ok: true };
}

/**
 * The binding the backend must have supplied for a given A3 action.
 *
 * The UI takes `stepUp.<KEY>` from the DETAIL RESPONSE and never assembles it, so
 * this is used for ASSERTION rather than construction: if the record supplies an
 * operation or target type that disagrees with the contract for that key, the
 * dialog refuses to open rather than submitting something the backend would
 * reject (or, worse, something it would honour that the operator did not intend).
 */
export function verifyA3BindingMatchesContract(
  action: A3StepUpAction,
  binding: { operation: string; targetType: string },
): boolean {
  const expected = A3_STEP_UP_OPERATIONS[action];
  return binding.operation === expected.operation && binding.targetType === expected.targetType;
}
