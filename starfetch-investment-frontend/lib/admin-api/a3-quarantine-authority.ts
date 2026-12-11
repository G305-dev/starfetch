/**
 * QUARANTINE RESOLUTION AUTHORITY — driven by the contract's own capability object.
 *
 * ===========================================================================
 * THE DEFECT THIS REPLACES (Round 3)
 * ===========================================================================
 * Round 3 asserted that `quarantineView()` supplied no governance capabilities, and
 * built an authority function around that assumption: it enabled resolution whenever
 * the record was OPEN and carried a `stepUp.RESOLVE` binding, then disclosed that it
 * was working "from the step-up binding alone".
 *
 * THAT ASSUMPTION WAS FALSE. `QuarantineRecord` in 1.1.0-a3c supplies:
 *
 *     availableActions.RESOLVE   — the same AvailableAction object every other A3
 *                                  surface reads: state, requiredPermission,
 *                                  checkerPermission, approvalRequestId, blockers[]
 *     pendingApprovalRequestId   — the OPEN RESOLVE request for this finding, if any
 *     stepUp.RESOLVE             — the binding, which is a PAYLOAD DESCRIPTOR
 *
 * The consequence was a real authorization bug, not a cosmetic one. A step-up binding
 * describes how a request would be signed; it says NOTHING about whether this operator
 * may make it. So the old helper returned `canRequest: true` for an OPEN record whose
 * `availableActions.RESOLVE.state` was DENIED, BLOCKED, PENDING_APPROVAL or
 * UNAVAILABLE — i.e. exactly the four states in which the backend had already said no.
 *
 * `status === "OPEN"` is a fact about the RECORD. A binding is a fact about the
 * PAYLOAD. Neither is a fact about the OPERATOR. Only `availableActions` is.
 *
 * ===========================================================================
 * THE RULE NOW
 * ===========================================================================
 * Resolution is enabled if, and only if, EVERY one of these holds:
 *
 *   1. `status` is OPEN and no resolution outcome is recorded — a closed finding has
 *      nothing to resolve.
 *   2. No `pendingApprovalRequestId` exists. A second request for a finding that
 *      already has one open would be refused by the backend (and would be a duplicate
 *      maker request if it were not).
 *   3. `availableActions.RESOLVE` is present AND well-formed AND its `state` is
 *      AVAILABLE. Every other state disables, each with its own explanation.
 *   4. `requiredPermission`, WHEN PRESENT, is a non-empty string. The contract marks it
 *      OPTIONAL, and Round 4 read that as a reason to fail closed — which was wrong in
 *      a way that broke legitimate operators.
 *
 *      THE ROUND 4 DEFECT: an AVAILABLE action whose `requiredPermission` was omitted
 *      was refused with a message telling the operator to report a backend fault. But
 *      the field is optional by schema, so the backend omitting it is CORRECT, not
 *      faulty. The result was that a fully entitled operator saw a disabled control and
 *      an instruction to file a bug against a backend that had done nothing wrong.
 *
 *      The backend has already decided entitlement: `state: AVAILABLE` IS the grant.
 *      `requiredPermission` is an explanatory label, not a second gate. It is used only
 *      to make a DENIED message more specific — never to enable or disable. What DOES
 *      fail closed is a PRESENT-but-malformed value (a number, an empty string, an
 *      object), because that is a response the page cannot describe truthfully.
 *   5. `stepUp.RESOLVE` is a valid binding whose `targetType` is `account_quarantine`
 *      and whose `targetId` is THIS record. A binding for another object would sign a
 *      request the backend would reject, and a binding pointing elsewhere is exactly
 *      the "authorise one thing, submit another" fault.
 *
 * A binding ALONE is never authority. It is the fifth condition, not the first.
 *
 * ===========================================================================
 * TWO FIELDS THAT MUST NOT BE CONFUSED
 * ===========================================================================
 *   `pendingApprovalRequestId`   — the OPEN request awaiting a decision. It is what
 *                                  makes a second request a DUPLICATE. It disables.
 *   `resolutionApprovalRequestId` — the approval that RESOLVED (or is resolving) the
 *                                  finding, recorded on the record. It is NOT the
 *                                  duplicate gate, and treating it as one would
 *                                  disable resolution on a record that has none open.
 *
 * Round 3 read the second where the first belonged. They are separately modelled here
 * and there is a test that feeds each one alone to prove they are not conflated.
 */

import type { ActionState, AvailableAction, StepUpBinding } from "./a3-contracts";
import { normalizeBlockers, type NormalizedBlocker } from "./a3-enums";
import { A3_STEP_UP_OPERATIONS } from "./step-up-registry";

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * The fields of a quarantine record this module reasons about.
 *
 * The capability fields are typed `unknown` on the way in ON PURPOSE. A response is
 * untrusted input: `availableActions` may be absent, may be a string, may be an array,
 * or may carry a `state` outside the enum. Validating here means every caller gets a
 * decision that is fail-closed by construction rather than by remembering to check.
 */
export type QuarantineAuthorityInput = {
  status: string;
  resolution: string | null;
  /** The OPEN request for this finding, if any. THE DUPLICATE GATE. */
  pendingApprovalRequestId?: unknown;
  /** The approval that resolved it. NOT the duplicate gate. */
  resolutionApprovalRequestId?: unknown;
  /** `record.availableActions` — unvalidated. */
  availableActions?: unknown;
  /** `record.stepUp` — unvalidated. */
  stepUp?: unknown;
  /** The record's own id, so a binding for a different target is rejected. */
  quarantineId: string;
  /**
   * `record.version` — the record's CURRENT version, unvalidated.
   *
   * ── ROUND 7, ITEM 1 ────────────────────────────────────────────────────────
   *
   * This is the field the binding must agree with. It is `unknown` on the way in for the
   * same reason every capability field is: a response is untrusted input, and a version
   * that is absent, negative or fractional cannot anchor a binding. There is deliberately
   * NO default. Until Round 7 the submit path read `record.version ?? 0`, which invented
   * a version the record never claimed — and an invented `0` is the version a
   * first-revision record would carry, so the fabricated value was indistinguishable from
   * a real one. See `versionBindingAgrees` below.
   */
  version?: unknown;
};

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * Where the verdict came from.
 *
 * `availableActions` is the only truthful value for a record the backend describes.
 * `none` means the record supplied no usable capability object at all — which is a
 * FAIL-CLOSED state, not a licence to infer one from `status`.
 */
export type CapabilitySource = "availableActions" | "none";

export type QuarantineAuthority = {
  /** May the operator open the resolution form? */
  readonly canRequest: boolean;
  /** Why not, in words an operator can act on. Empty when `canRequest` is true. */
  readonly reason: string;
  readonly capabilitySource: CapabilitySource;
  /** The backend's own state value, or null when none was supplied/usable. */
  readonly state: ActionState | null;
  /** The permission the record says is required, when supplied. */
  readonly requiredPermission: string | null;
  /** True when a request for this finding is already awaiting a decision. */
  readonly pendingRequestId: string | null;
  /** The open request's id, when the capability object names one. */
  readonly approvalRequestId: string | null;
  /** The backend's blocker codes, normalised. Non-empty for BLOCKED. */
  readonly blockers: readonly NormalizedBlocker[];
  /** True when the record may not be resolved but a request is already open. */
  readonly duplicatePrevented: boolean;
  /**
   * True when the record's own `version` was a usable record version.
   *
   * FALSE means the response did not state a version this page can bind to, and the
   * action is refused for that reason alone — unless a higher-priority refusal (a closed
   * finding, a pending request) already explained the state.
   */
  readonly recordVersionReadable: boolean;
  /** The record version the binding was checked against, or null when unreadable. */
  readonly recordVersion: number | null;
  /** The version the RESOLVE binding named, or null when it supplied none usable. */
  readonly boundVersion: number | null;
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const ACTION_STATES: readonly string[] = ["AVAILABLE", "DENIED", "BLOCKED", "PENDING_APPROVAL", "UNAVAILABLE"];

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The RESOLVE action, or null.
 *
 * A present-but-malformed object returns null, which `quarantineAuthority` treats as
 * `capabilitySource: "none"` and fails closed. Silently coercing `{}` into AVAILABLE
 * would reintroduce the Round 3 defect in a different spelling.
 */
function readResolveAction(value: unknown): { action: AvailableAction; malformedPermission: boolean } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const action = (value as { RESOLVE?: unknown }).RESOLVE;
  if (!action || typeof action !== "object" || Array.isArray(action)) return null;
  const candidate = action as Record<string, unknown>;
  const state = nonEmptyString(candidate.state);
  if (!state || !ACTION_STATES.includes(state)) return null;
  if (!Array.isArray(candidate.blockers)) {
    // `blockers` is required by the contract's AvailableAction. Without it we cannot
    // render the reason for a BLOCKED state, so the object is not usable.
    return null;
  }
  /*
   * `requiredPermission` IS OPTIONAL. Absent and null are both legitimate and are NOT
   * malformed. Only a value that is PRESENT and cannot be read as a permission name is
   * refused — see condition (4) in `quarantineAuthority`.
   */
  const rawPermission = candidate.requiredPermission;
  const malformedPermission =
    rawPermission !== undefined && rawPermission !== null && nonEmptyString(rawPermission) === null;

  return { action: candidate as AvailableAction, malformedPermission };
}

/**
 * The ONE operation a quarantine resolution binding may name, and the one target type.
 *
 * Both are READ FROM `step-up-registry.ts` rather than restated. That table is the
 * contract; a literal here would be a second copy that can drift from the one
 * `operations-a3.ts` uses to build the request, and a binding check against a drifted copy
 * is worse than no check — it would pass for the wrong operation.
 */
const QUARANTINE_RESOLVE_OPERATION = A3_STEP_UP_OPERATIONS.ACCOUNT_QUARANTINE_RESOLVE.operation;
const QUARANTINE_TARGET_TYPE = A3_STEP_UP_OPERATIONS.ACCOUNT_QUARANTINE_RESOLVE.targetType;

/**
 * A record version, as `targetVersion` must be: a non-negative integer.
 *
 * `1.5` and `-1` are both excluded. The contract types the field as `integer`, and a
 * version that cannot exist is a binding that cannot authorise anything.
 */
function isRecordVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** The RESOLVE binding, or null when it is absent or does not match this record. */
function readResolveBinding(value: unknown, quarantineId: string): StepUpBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const binding = (value as { RESOLVE?: unknown }).RESOLVE;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) return null;
  const b = binding as Record<string, unknown>;
  /*
   * ── THE BINDING MUST NAME THIS OPERATION, THIS RECORD, THIS VERSION ───────
   * (Round 6, item 3)
   *
   * Round 5 checked that `operation` was *some* non-empty string. That is not a check: a
   * binding for `accounts.suspend` on a quarantine record satisfies it, and a step-up
   * token minted for a suspension would then be presented as authority to resolve a
   * quarantine finding. The comparison is now EXACT, against the closed operation list.
   *
   * The three checks answer three different questions and all three matter:
   *
   *   operation     — is this the right KIND of action? (was: any string)
   *   targetType    — is it bound to a quarantine record at all?
   *   targetId      — is it bound to THIS finding, not the one above it in the list?
   *   targetVersion — is it bound to the version the operator is looking at? A binding
   *                   minted against version 2 cannot authorise a write to version 3, so
   *                   the version must be a NON-NEGATIVE INTEGER. `Number.isFinite` alone
   *                   accepted 1.5 and -1, neither of which can be a record version, and a
   *                   fractional value would sail through an If-Match comparison.
   *
   * A mismatch returns null, and the caller treats a null binding exactly like an absent
   * one: the action is not offered, rather than offered with weaker authority.
   */
  if (b.operation !== QUARANTINE_RESOLVE_OPERATION) return null;
  if (b.targetType !== QUARANTINE_TARGET_TYPE) return null;
  if (b.targetId !== quarantineId) return null;
  if (!isRecordVersion(b.targetVersion)) return null;
  return b as StepUpBinding;
}

/**
 * ── THE BINDING MUST NAME THE VERSION THE OPERATOR IS LOOKING AT (Round 7, item 1) ──
 *
 * ===========================================================================
 * THE DEFECT
 * ===========================================================================
 * Round 6 checked that `stepUp.RESOLVE.targetVersion` was a non-negative integer and
 * stopped there. It never compared it to `record.version`. So a binding minted against
 * version 4 authorised a write to version 5: the operator re-authenticates against the
 * record as they first saw it, someone else's approval moves the record on, and the
 * resolution is then submitted against a version nobody consented to. The backend's
 * If-Match would usually refuse it — but "usually" is the wrong guarantee, and a page
 * that offers the action is asserting the two versions agree.
 *
 * The submit path made it worse. It read `targetVersion: record.version ?? 0`, inventing
 * a `0` when the response carried no version at all. Zero is exactly the version a
 * first-revision record carries, so a fabricated value was indistinguishable from a real
 * one, and the intent ledger would fingerprint an intent against a version the record
 * never had.
 *
 * ===========================================================================
 * THE RULE
 * ===========================================================================
 * Both sides must be present, both must be VALID record versions (a non-negative
 * integer — `1.5`, `-1`, `"5"` and `NaN` are all refused), and they must be EQUAL.
 * If either is missing the binding does not agree: there is nothing to compare, and an
 * unverifiable binding is not authority. Fail closed.
 *
 * The comparison is on NUMBERS, not on strings. `"5" !== 5` is the intended outcome:
 * a stringified version is a serialisation fault, and normalising it here would hide the
 * fault from the one place that is supposed to notice.
 */
function versionBindingAgrees(bindingVersion: unknown, recordVersion: unknown): boolean {
  if (!isRecordVersion(bindingVersion)) return false;
  if (!isRecordVersion(recordVersion)) return false;
  return bindingVersion === recordVersion;
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

/** Copy for each non-AVAILABLE state, in the operator's words. */
const STATE_REASONS: Record<string, string> = {
  DENIED: "You do not hold the permission this action requires, so you cannot request a resolution.",
  BLOCKED:
    "The backend has blocked this resolution. The reason it gave is shown below; it must be resolved before a request can be made.",
  PENDING_APPROVAL:
    "A resolution request for this finding is already awaiting a decision. It must be approved, rejected or expire before another can be made.",
  UNAVAILABLE:
    "This finding cannot be resolved right now — the backend reports the action is unavailable. Reload the record; if it persists, the backend does not consider it resolvable.",
};

export function quarantineAuthority(input: QuarantineAuthorityInput): QuarantineAuthority {
  const quarantineId = nonEmptyString(input.quarantineId) ?? "";

  const pendingRequestId = nonEmptyString(input.pendingApprovalRequestId);
  const read = readResolveAction(input.availableActions);
  const resolveAction = read ? read.action : null;
  const malformedPermission = read ? read.malformedPermission : false;
  const binding = readResolveBinding(input.stepUp, quarantineId);

  const blockers = resolveAction ? normalizeBlockers(resolveAction.blockers) : [];
  const requiredPermission = resolveAction ? nonEmptyString(resolveAction.requiredPermission) : null;
  const approvalRequestId =
    (resolveAction ? nonEmptyString(resolveAction.approvalRequestId) : null) ?? pendingRequestId;

  const state = resolveAction ? (resolveAction.state as ActionState) : null;
  const capabilitySource: CapabilitySource = resolveAction ? "availableActions" : "none";

  /*
   * THE VERSION BINDING, READ ONCE (Round 7, item 1).
   *
   * `recordVersion` is what the RECORD says; `boundVersion` is what the BINDING says. They
   * are reported separately so the reconciliation panel can state both numbers rather than
   * telling the operator only that "something" did not match — they need to know which one
   * moved to know whether to reload or to report.
   */
  const recordVersion = isRecordVersion(input.version) ? input.version : null;
  const boundVersion =
    binding && isRecordVersion((binding as { targetVersion?: unknown }).targetVersion)
      ? ((binding as { targetVersion: number }).targetVersion)
      : null;

  const base = {
    state,
    requiredPermission,
    pendingRequestId,
    approvalRequestId,
    blockers,
    recordVersionReadable: recordVersion !== null,
    recordVersion,
    boundVersion,
  };

  /*
   * ORDER MATTERS, and this order is the answer to "which refusal does the operator
   * see". The DUPLICATE gate comes before the state test because when a request is
   * already open the state is almost always PENDING_APPROVAL, and "one is already
   * awaiting a decision" is the actionable sentence — not a generic state message.
   * Both are correct; only one tells them what to do next.
   */
  if (pendingRequestId) {
    return {
      ...base,
      canRequest: false,
      reason:
        STATE_REASONS.PENDING_APPROVAL +
        (approvalRequestId ? ` Request ${approvalRequestId.slice(0, 8)}… is the one to follow.` : ""),
      capabilitySource,
      duplicatePrevented: true,
    };
  }

  // (1) A closed finding has nothing to resolve.
  if (input.status !== "OPEN") {
    const label = String(input.status || "unknown").toLowerCase().replace(/_/g, " ");
    const outcome = input.resolution ? ` It was recorded as ${input.resolution.toLowerCase().replace(/_/g, " ")}.` : "";
    return {
      ...base,
      canRequest: false,
      reason: `This finding is ${label}, so no further resolution can be requested.${outcome}`,
      capabilitySource,
      duplicatePrevented: false,
    };
  }

  if (input.resolution) {
    return {
      ...base,
      canRequest: false,
      reason: `This finding already carries a recorded outcome (${String(input.resolution)
        .toLowerCase()
        .replace(/_/g, " ")}), so no further resolution can be requested.`,
      capabilitySource,
      duplicatePrevented: false,
    };
  }

  /*
   * (3) THE CAPABILITY OBJECT IS THE AUTHORITY.
   *
   * Absent or malformed → `capabilitySource: "none"` and a refusal. This is the
   * fail-closed branch the brief requires, and it is where Round 3 went wrong: it read
   * a missing object as an invitation to infer from `status` + binding instead.
   */
  if (!resolveAction) {
    return {
      ...base,
      canRequest: false,
      reason:
        "This finding did not supply usable authorization capabilities, so a resolution cannot be requested. Reload the record; if it persists, the backend did not describe this action for you.",
      capabilitySource: "none",
      duplicatePrevented: false,
    };
  }

  // (3) Every state other than AVAILABLE disables, each with its own reason.
  if (resolveAction.state !== "AVAILABLE") {
    const extra =
      resolveAction.state === "DENIED" && requiredPermission
        ? ` It requires the ${requiredPermission} permission.`
        : "";
    return {
      ...base,
      canRequest: false,
      reason: (STATE_REASONS[resolveAction.state] ?? "This resolution is not available right now.") + extra,
      capabilitySource,
      duplicatePrevented: false,
    };
  }

  /*
   * (4) `requiredPermission` IS OPTIONAL AND DOES NOT GATE.
   *
   * Round 4 refused an AVAILABLE action when this field was absent, on the reasoning
   * that an entitlement we cannot name is an entitlement we cannot check. That inverted
   * the authority: the backend's `state: AVAILABLE` is the entitlement decision, and it
   * has already been made. Treating an OPTIONAL field as mandatory turned a correct
   * response into a disabled control plus an instruction to report a bug.
   *
   * The only fail-closed case left here is a PRESENT-BUT-MALFORMED value, which
   * `readResolveAction` detects: a number, an empty string, a boolean or an object
   * cannot be rendered as a permission name, and a record that cannot be described
   * truthfully is not one to act on. Absent is fine; nonsense is not.
   */
  if (malformedPermission) {
    return {
      ...base,
      canRequest: false,
      reason:
        "The backend reported this resolution as available but described the permission it requires in a form this page cannot read. Reload the record; if it persists, report it. The action is left disabled because an unreadable capability description is not something to act on.",
      capabilitySource,
      duplicatePrevented: false,
    };
  }

  /*
   * (5) THE BINDING, LAST. A binding is necessary for the request to be signable and
   * it authorises NOTHING. It is checked after the capability object, so no record can
   * reach an enabled control on the strength of a binding alone.
   */
  if (!binding) {
    return {
      ...base,
      canRequest: false,
      reason:
        "The record did not supply a valid re-authentication binding for this action, so a resolution cannot be signed from this console. Reload the record; if it persists, the backend does not consider this record resolvable.",
      capabilitySource,
      duplicatePrevented: false,
    };
  }

  /*
   * (6) THE VERSION THE BINDING NAMES MUST BE THE VERSION THE RECORD IS AT.
   *
   * ── Round 7, item 1 ────────────────────────────────────────────────────────
   *
   * Checked LAST, after the capability object and the binding's own shape, because those
   * refusals are about the operator's entitlement and this one is about staleness. An
   * operator who is not allowed to act should be told that, not told to reload a record
   * they were never going to be permitted to change.
   *
   * TWO SEPARATE FAILURES ARE DISTINGUISHED, because the operator's next step differs:
   *
   *   record version unreadable — the RESPONSE is at fault; reloading cannot fix a record
   *                               that never stated its version. Report it.
   *   versions disagree         — the PAGE is stale; someone else moved the record on.
   *                               Reload, and act on the version now shown.
   *
   * Both fail closed. There is no fallback to zero, and there is no coercion of `"5"` or
   * `5.0` into `5`: an unreadable or stringified version is not a version this page may
   * sign a write against.
   */
  if (recordVersion === null) {
    return {
      ...base,
      canRequest: false,
      reason:
        "This finding did not state a record version, so a resolution cannot be bound to it and none can be requested. Reload the record; if it persists, the backend did not describe the record's version and the page will not guess one.",
      capabilitySource,
      duplicatePrevented: false,
    };
  }

  if (!versionBindingAgrees(boundVersion, recordVersion)) {
    return {
      ...base,
      canRequest: false,
      duplicatePrevented: false,
      capabilitySource,
      reason:
        `This finding is at version ${recordVersion}, but the re-authentication offer was issued for version ${
          boundVersion === null ? "unknown" : String(boundVersion)
        }. The record has moved on since this page loaded, so a resolution signed now could not be bound to what you are looking at. Reload the finding and act on the version shown.`,
    };
  }

  return {
    ...base,
    canRequest: true,
    reason: "",
    capabilitySource,
    duplicatePrevented: false,
  };
}

/**
 * The body-level re-check used by the submit path.
 *
 * The dialog can be open for minutes. Between opening it and submitting, the record can
 * gain a pending request, lose its capability, or MOVE TO A NEW VERSION. Re-running the
 * authority from the FRESHEST record immediately before sending is what stops a stale open
 * form from creating a duplicate or signing a resolution against a revision the operator
 * never saw — the same "re-check, do not trust the rendered button" rule the bank
 * verification path already applies.
 *
 * Round 7 item 1 added the version to that re-check: `ok` is only true when the binding's
 * `targetVersion` equals the record's current `version`, and `recordVersion` hands the
 * caller the number that comparison used.
 */
export function maySubmitResolution(input: QuarantineAuthorityInput): {
  ok: boolean;
  reason: string;
  /**
   * The record version the verdict was reached against, or null when it was unusable.
   *
   * ── Round 7, item 1 ────────────────────────────────────────────────────────
   *
   * Returned so the submit path can fingerprint the intent with the version that was
   * ACTUALLY COMPARED against the binding, rather than re-reading `record.version` and
   * hoping it is the same number. When `ok` is true this is always a validated
   * non-negative integer — there is no `?? 0` anywhere, because inventing a version is how
   * a write gets bound to a revision nobody consented to.
   */
  recordVersion: number | null;
} {
  const verdict = quarantineAuthority(input);
  return { ok: verdict.canRequest, reason: verdict.reason, recordVersion: verdict.recordVersion };
}

// ---------------------------------------------------------------------------
// The three resolutions
// ---------------------------------------------------------------------------

/**
 * The three resolutions the contract defines, and what each requires.
 *
 * `LINK_EXISTING_ACCOUNT` takes an EXPLICIT account UUID. The brief is specific that
 * the UI must not "invent eligibility": it does not check that the account belongs to
 * the investor, is active, or is otherwise suitable. It checks the VALUE IS AN
 * IDENTIFIER, and the backend decides whether that identifier is acceptable —
 * answering `422` with blockers when it is not.
 *
 * `CREATE_ACCOUNT` and `NO_ACCOUNT` take no identifier at all, and the body validator
 * REFUSES one rather than dropping it (see A3_CONTRACT_DELTA D12).
 */
export const QUARANTINE_RESOLUTION_REQUIREMENTS: Readonly<
  Record<string, { label: string; requiresAccountId: boolean; note: string }>
> = {
  LINK_EXISTING_ACCOUNT: {
    label: "Link to an existing investment account",
    requiresAccountId: true,
    note: "Enter the account's identifier. The backend decides whether this account may be linked; this page does not assess that.",
  },
  CREATE_ACCOUNT: {
    label: "Create a new investment account",
    requiresAccountId: false,
    note: "No identifier is sent. The backend creates the account when a different staff member approves the resolution.",
  },
  NO_ACCOUNT: {
    label: "Record that no account applies",
    requiresAccountId: false,
    note: "No identifier is sent. The holdings are not linked to any account.",
  },
};

/** Whether a resolution value is one of the three the contract defines. */
export function isQuarantineResolution(value: string): boolean {
  return Object.prototype.hasOwnProperty.call(QUARANTINE_RESOLUTION_REQUIREMENTS, value);
}
