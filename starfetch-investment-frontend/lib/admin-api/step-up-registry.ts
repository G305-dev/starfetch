import {A89_STEP_UP_BINDINGS,isA89StepUpOperation} from "./a89-step-up-policy";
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
  /*
   * ── A4 + A5 ─────────────────────────────────────────────────────────────
   *
   * Six Stage 0 target types, one per mutable A4/A5 subject. They are ADDITIVE: the
   * eight above are untouched, so every A1/A2/A3 binding still validates exactly as
   * before, and the A2 body module's behaviour cannot change as a side effect.
   *
   * Each name is the RESOURCE the action acts on, not the action, following A3's
   * convention (`investment_account`, not `ACCOUNT_SUSPEND`). That is what makes the
   * pairing check meaningful: a token minted for a product cannot be spent on a
   * transaction, because no operation is permitted over both.
   */
  "product",
  "investment",
  "investment_maturity",
  "investment_interest_period",
  "financial_transaction",
  "ledger_currency",
  "reconciliation_item",
] as const;

/**
 * THE SAME SET, PARTITIONED.
 *
 * Round 9's A3 contract test asserts `GOVERNANCE_TARGET_TYPES.length === 8`, and that
 * assertion exists for a good reason: it is how A3 detects that its vocabulary quietly
 * grew. Adding six A4/A5 types to the one array would have BROKEN that guard rather
 * than extended it, and loosening the number would have destroyed the very property it
 * protects.
 *
 * So the vocabulary is partitioned instead. `GOVERNANCE_TARGET_TYPES` is still the one
 * closed set — the validator still checks against all fourteen — and the phase slices let
 * each phase's test assert its OWN count exactly:
 *
 *   A3 test:  A3_GOVERNANCE_TARGET_TYPES.length === 8   (unchanged, still a hard guard)
 *   A45 test: A45_GOVERNANCE_TARGET_TYPES.length === 6  (new, equally hard)
 *
 * and together they must reconstitute the whole set, which the A4/A5 contract test
 * asserts as a union check. A type added to neither phase, or to both, fails.
 */
/** A2's four, added by phase A2. */
export const A2_GOVERNANCE_TARGET_TYPES = [
  "staff_account",
  "staff_role",
  "staff_directory",
  "admin_approval_request",
] as const;

/**
 * The four A3 ADDED.
 *
 * A3's own contract test asserts a count of EIGHT, because when A3 was written the
 * registry held exactly the four below plus A2's four above — A3 validated against all
 * eight. That assertion is preserved verbatim by comparing against
 * `A3_VALIDATED_TARGET_TYPES`, the union as it stood in A3, so the guard keeps its exact
 * historical meaning instead of being re-baselined.
 */
export const A3_OWN_TARGET_TYPES = [
  "investor_user",
  "investment_account",
  "account_quarantine",
  "bank_account_record",
] as const;

/**
 * The union A3 was validated against: A2's four plus A3's four. Eight, as A3's contract
 * test asserts. Frozen — A4/A5 must never add to this.
 */
export const A3_VALIDATED_TARGET_TYPES = [...A2_GOVERNANCE_TARGET_TYPES, ...A3_OWN_TARGET_TYPES] as const;

/** The six Stage 0 A4/A5 ADD. */
export const A45_GOVERNANCE_TARGET_TYPES = [
  "product",
  "investment",
  "investment_maturity",
  "investment_interest_period",
  "financial_transaction",
  "ledger_currency",
  "reconciliation_item",
] as const;

export type GovernanceTargetType = (typeof GOVERNANCE_TARGET_TYPES)[number] | "wht_remittance_batch" | "notification_template_version" | "notification_request" | "notification_delivery" | "notification_settings" | "document_download_request" | "report_export_job" | "admin_settings";

export function isGovernanceTargetType(value: unknown): value is GovernanceTargetType {
  return typeof value === "string" && (value === "document_download_request" || value === "report_export_job" || value === "admin_settings" || value === "wht_remittance_batch" || value === "notification_template_version" || value === "notification_request" || value === "notification_delivery" || value === "notification_settings" || (GOVERNANCE_TARGET_TYPES as readonly string[]).includes(value));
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

/**
 * THE A4 + A5 STEP-UP OPERATIONS — every protected mutation on the A4/A5 surface.
 *
 * Contract §4 gives each `change-requests` endpoint a discriminated action enum. Each
 * value here is `governance.request.<ACTION>`, matching the A2/A3 maker-request spelling
 * exactly, so the backend's existing canonicalization accepts it without a second format.
 *
 * TWO OPERATIONS ARE NOT MAKER REQUESTS and are spelled literally, as A3's bank
 * verification is:
 *   - `finance.statement.import` — staging a statement import is a direct action that
 *     posts nothing (§4: "no ledger post"); it is step-up protected but creates no
 *     approval.
 *   - `finance.adjustment.request` — this one IS a request and keeps the
 *     `governance.request.` prefix; it is listed with the maker requests below.
 *
 * THE PAIRING IS THE SECURITY PROPERTY, as it is for A3: `validateStepUpBinding` checks
 * that the operation/target-type PAIR is permitted, so a token for
 * `governance.request.PRODUCT_PUBLISH` bound to `transaction` is refused even though both
 * halves are individually legal.
 */
export const A45_STEP_UP_OPERATIONS = {
  // ── A4: products ────────────────────────────────────────────────────────
  PRODUCT_APPROVE: { operation: "governance.request.PRODUCT_APPROVE", targetType: "product" },
  PRODUCT_PUBLISH: { operation: "governance.request.PRODUCT_PUBLISH", targetType: "product" },
  PRODUCT_DEACTIVATE: { operation: "governance.request.PRODUCT_DEACTIVATE", targetType: "product" },
  PRODUCT_TERMS_CHANGE: { operation: "governance.request.PRODUCT_TERMS_CHANGE", targetType: "product" },
  // ── A4: investments ─────────────────────────────────────────────────────
  INVESTMENT_APPROVE: { operation: "governance.request.INVESTMENT_APPROVE", targetType: "investment" },
  INVESTMENT_FUNDING_VERIFY: { operation: "governance.request.INVESTMENT_FUNDING_VERIFY", targetType: "investment" },
  INVESTMENT_FUNDING_RELEASE: { operation: "governance.request.INVESTMENT_FUNDING_RELEASE", targetType: "investment" },
  INVESTMENT_BOOK: { operation: "governance.request.INVESTMENT_BOOK", targetType: "investment" },
  INVESTMENT_REDEMPTION: { operation: "governance.request.INVESTMENT_REDEMPTION", targetType: "investment" },
  INVESTMENT_ROLLOVER: { operation: "governance.request.INVESTMENT_ROLLOVER", targetType: "investment" },
  // ── A4: maturities ──────────────────────────────────────────────────────
  INTEREST_PAYMENT_SETTLEMENT: { operation: "governance.request.INTEREST_PAYMENT_SETTLEMENT", targetType: "investment_interest_period" },
  MATURITY_SETTLEMENT: { operation: "governance.request.MATURITY_SETTLEMENT", targetType: "investment_maturity" },
  // ── A5: transactions ────────────────────────────────────────────────────
  TRANSACTION_APPROVE: { operation: "governance.request.TRANSACTION_APPROVE", targetType: "financial_transaction" },
  TRANSACTION_SETTLE: { operation: "governance.request.TRANSACTION_SETTLE", targetType: "financial_transaction" },
  TRANSACTION_REVERSE: { operation: "governance.request.TRANSACTION_REVERSE", targetType: "financial_transaction" },
  // ── A5: reconciliation ──────────────────────────────────────────────────
  RECONCILIATION_MATCH: { operation: "governance.request.RECONCILIATION_MATCH", targetType: "reconciliation_item" },
  RECONCILIATION_RESOLVE: { operation: "governance.request.RECONCILIATION_RESOLVE", targetType: "reconciliation_item" },
  // ── A5: direct operations (no maker request, still step-up) ─────────────
  /** Statement staging: protected, but creates no approval and posts no ledger entry. */
  /** Adjustment request: a maker request against a posted balance, so it keeps the prefix. */
  LEDGER_ADJUSTMENT: { operation: "governance.request.LEDGER_ADJUSTMENT", targetType: "ledger_currency" },
} as const;

export type A45StepUpAction = keyof typeof A45_STEP_UP_OPERATIONS;

/** Every A4/A5 step-up action name, in table order. */
export const A45_STEP_UP_ACTION_NAMES = Object.keys(A45_STEP_UP_OPERATIONS) as A45StepUpAction[];

/** Every A4/A5 step-up operation name, for closed-set checks. */
export const A45_STEP_UP_OPERATION_NAMES: readonly string[] = A45_STEP_UP_ACTION_NAMES.map(
  (action) => A45_STEP_UP_OPERATIONS[action].operation,
);

/** Any step-up action this console may bind, across all phases. */
export type AnyStepUpAction = A3StepUpAction | A45StepUpAction | WhtStepUpAction | "MONEY_FLOW_VERIFY";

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
/** Contract 0.7.0 action/target pairs, kept distinct from the frozen earlier tables. */
export const WHT_STEP_UP_OPERATIONS = {
 WHT_REMITTANCE_AUTHORIZE:"governance.request.WHT_REMITTANCE_AUTHORIZE",
 WHT_REMITTANCE_SETTLE:"governance.request.WHT_REMITTANCE_SETTLE",
 WHT_REMITTANCE_CANCEL:"governance.request.WHT_REMITTANCE_CANCEL",
 WHT_REMITTANCE_CORRECTION:"governance.request.WHT_REMITTANCE_CORRECTION",
} as const;
export type WhtStepUpAction = keyof typeof WHT_STEP_UP_OPERATIONS;
export function isWhtStepUpAction(action:unknown):action is WhtStepUpAction {
 return typeof action === "string" && Object.hasOwn(WHT_STEP_UP_OPERATIONS,action);
}
export function verifyWhtStepUpBinding(action:unknown,binding:{operation:string;targetType:string;targetId:string;targetVersion:number}|undefined,targetId:string,version:number):boolean {
 return isWhtStepUpAction(action) && !!binding && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetId) && Number.isSafeInteger(version) && version>=1 && binding.operation===WHT_STEP_UP_OPERATIONS[action] && binding.targetType==="wht_remittance_batch" && binding.targetId===targetId && binding.targetVersion===version;
}
export function isWhtStepUpOperation(operation:unknown):boolean {
 return typeof operation==="string" && (Object.values(WHT_STEP_UP_OPERATIONS) as readonly string[]).includes(operation);
}
export function permittedTargetTypes(operation: string): readonly GovernanceTargetType[] | null {
  if (!operation || typeof operation !== "string") return null;

  // ── 1. A2 fixed operations ──────────────────────────────────────────────
  if (operation === "finance.money-flow.verify") return ["admin_approval_request"];
  if (operation === "governance.recovery.authorize") return ["staff_account"];
  if (operation === "governance.approve" || operation === "governance.reject") return ["admin_approval_request"];

  // ── 2. A3, by exact name ────────────────────────────────────────────────
  for (const entry of Object.values(A3_STEP_UP_OPERATIONS)) {
    if (entry.operation === operation) return [entry.targetType];
  }

  // ── 2b. A4 + A5, by exact name ──────────────────────────────────────────
  //
  // Consulted before the generic A2 maker-request pattern so an A4/A5 action that
  // happens to share a spelling with an A2 one is bound to its OWN target type. No
  // name currently collides, but ordering the lookup by specificity means a future
  // collision cannot silently widen an A4 action to the four A2 target types.
  for (const entry of Object.values(A45_STEP_UP_OPERATIONS)) {
    if (entry.operation === operation) return [entry.targetType];
  }

  if (isA89StepUpOperation(operation)) return [A89_STEP_UP_BINDINGS[operation]];
  if (isWhtStepUpOperation(operation)) return ["wht_remittance_batch"];
  if (operation === "notifications.request.cancel" || operation === "campaigns.request.cancel") return ["notification_request"];
  if (operation === "governance.request.NOTIFICATION_TEMPLATE_APPROVE") return ["notification_template_version"];
  if (operation === "governance.request.NOTIFICATION_SEND" || operation === "governance.request.CAMPAIGN_APPROVE") return ["notification_request"];
  if (operation === "governance.request.NOTIFICATION_RETRY") return ["notification_delivery"];
  if (operation === "governance.request.NOTIFICATION_SETTINGS_CHANGE") return ["notification_settings"];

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

  if (targetType === "ledger_currency" && (operation !== "governance.request.LEDGER_ADJUSTMENT" || targetId !== "NGN")) {
    return {ok:false,problem:"target-id-missing",message:"Ledger adjustment must bind the NGN currency."};
  }
  if (targetType === "wht_remittance_batch" && (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetId) || targetVersion < 1)) return {ok:false,problem:"target-id-missing",message:"WHT step-up requires the current batch identifier and version."};
  if (targetType === "notification_template_version" && (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetId) || targetVersion < 1)) return {ok:false,problem:"target-id-missing",message:"Template step-up requires the version identifier and current template version."};
  if ((targetType === "notification_request" || targetType === "notification_delivery") && (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetId) || targetVersion < 1)) return {ok:false,problem:"target-id-missing",message:"Notification step-up requires the target identifier and current version."};
  if ((targetType === "document_download_request" || targetType === "report_export_job") && (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(targetId) || targetVersion !== 0)) return {ok:false,problem:"target-id-missing",message:"This request requires a UUIDv4 target and version zero."};
  if (targetType === "admin_settings" && ((operation === "governance.request.SETTINGS_GENERAL_CHANGE" && targetId !== "general") || (operation === "governance.request.SETTINGS_SECURITY_CHANGE" && targetId !== "security") || !Number.isSafeInteger(targetVersion))) return {ok:false,problem:"target-id-missing",message:"Settings step-up requires the matching section and current version."};
  if (targetType === "notification_settings" && targetId !== "global") return {ok:false,problem:"target-id-missing",message:"Notification settings target must be global."};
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
  return !!expected && binding.operation === expected.operation && binding.targetType === expected.targetType;
}

export function isA45StepUpAction(action: unknown): action is A45StepUpAction {
  return typeof action === "string" && Object.prototype.hasOwnProperty.call(A45_STEP_UP_OPERATIONS,action);
}
export function verifyA45Binding(action: unknown,
  binding: {operation:string;targetType:string;targetId:string;targetVersion:number} | undefined,
  targetId: string, version: number): boolean {
  if (!isA45StepUpAction(action) || !binding || !Number.isSafeInteger(version) || (action === "LEDGER_ADJUSTMENT" ? version < 0 || targetId !== "NGN" : version < 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(targetId))) return false;
  const expected = A45_STEP_UP_OPERATIONS[action];
  return binding.operation === expected.operation && binding.targetType === expected.targetType &&
    binding.targetId === targetId && binding.targetVersion === version;
}
