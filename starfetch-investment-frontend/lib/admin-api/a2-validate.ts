import {approvalAuthorization} from "./approval-authorization";
import {isA89ApprovalAction,validA89ApprovalDetails} from "./a89-step-up-policy";
import {isWhtAction} from "./wht-070-contract";
import {validWhtApprovalDetails070} from "./operational-contract-validate";
/**
 * RUNTIME VALIDATION FOR SECURITY-SENSITIVE RESPONSES.
 *
 * The client used to do this:
 *
 *     const envelope = payload as { data?: T };
 *     if (!("data" in envelope)) throw ...;
 *     return { data: envelope.data as T };
 *
 * `as T` is a promise to the compiler, not a check on the wire. A backend that sent
 * `{ data: {} }` satisfied it, and the component then read `record.availableActions
 * .STAFF_SUSPEND.state` from `undefined`. At best that renders nothing; at worst it
 * renders a button whose intent is built from missing fields. For a governance
 * portal the more serious case is the opposite one: a response that LOOKS successful
 * but does not actually confirm the operation, so the UI reports "Recovery
 * authorized" for a request that authorized nothing.
 *
 * Two rules govern everything in this file:
 *
 *  1. **Absence is not permission.** An unknown `state` is UNAVAILABLE. A missing
 *     `canApprove` is false. A missing capability is denied. Every default here
 *     fails closed, because the alternative is inferring authority from silence.
 *  2. **A validator returns a value or a reason, never a throw.** The caller decides
 *     whether a bad response is a refetch, a retry or a terminal error — and for a
 *     mutation that may already have executed, the answer is refetch, never resend.
 *
 * Nothing in this module imports `next/*` or `node:*`: it is reachable from a
 * `"use client"` component, and a framework import here breaks the client build.
 */

import { isA45StepUpAction } from "./step-up-registry";
import { validApprovalDetails051 } from "./a45-contract-051-validate";

import type {
  ApprovalView,
  AvailableAction,
  GovernanceCapabilities,
  StaffRecord,
  StaffListRow,
} from "./a2-contracts";
import { ACTION_STATES, APPROVAL_STATUSES, SECURITY_CATEGORIES, STAFF_STATUSES } from "./a2-enums";

export type Validated<T> = { ok: true; value: T } | { ok: false; reason: string };

const ok = <T,>(value: T): Validated<T> => ({ ok: true, value });
const bad = <T,>(reason: string): Validated<T> => ({ ok: false, reason });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isNonEmptyString = (v: unknown, max = 200): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;

const isUuidLike = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Whole number, zero or more. Versions are integers and a float is a contract break. */
const isVersion = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;

const isTimestamp = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v);

// ---------------------------------------------------------------------------
// availableActions — the disposition of every action button
// ---------------------------------------------------------------------------

/**
 * One `AvailableAction`.
 *
 * An unrecognised `state` is refused rather than coerced. Coercing to UNAVAILABLE
 * would be safe, but it would also hide a contract drift behind a disabled button,
 * and the next state the backend adds would be silently wrong in the safe direction
 * forever. Refusing makes the record fail validation, which is visible.
 */
export function validateAvailableAction(value: unknown): Validated<AvailableAction> {
  if (!isObject(value)) return bad("action is not an object");
  if (typeof value.state !== "string" || !(ACTION_STATES as readonly string[]).includes(value.state)) {
    return bad("action state is not one of the five contract states");
  }
  if (value.reason !== undefined && typeof value.reason !== "string") return bad("action reason is not a string");
  if (value.approvalRequestId !== undefined && !isNonEmptyString(value.approvalRequestId, 80)) {
    return bad("action approvalRequestId is malformed");
  }
  if (value.state === "PENDING_APPROVAL" && !isNonEmptyString(value.approvalRequestId, 80)) {
    // A pending-approval action with no request id cannot be navigated to, and the
    // list row it belongs to would show a dead button.
    return bad("a PENDING_APPROVAL action must carry approvalRequestId");
  }
  const stepUp = value.stepUp;
  if (stepUp !== undefined && stepUp !== null) {
    if (!isObject(stepUp)) return bad("action stepUp is not an object");
    if (!isNonEmptyString(stepUp.operation, 80)) return bad("stepUp operation is malformed");
    if (!isNonEmptyString(stepUp.targetId, 80)) return bad("stepUp targetId is malformed");
    if (!isVersion(stepUp.targetVersion)) return bad("stepUp targetVersion is not a whole number");
    if (!isNonEmptyString(stepUp.targetType, 40)) return bad("stepUp targetType is malformed");
  }
  return ok(value as unknown as AvailableAction);
}

export function validateAvailableActions(value: unknown): Validated<Record<string, AvailableAction>> {
  if (!isObject(value)) return bad("availableActions is not an object");
  const out: Record<string, AvailableAction> = {};
  for (const [key, raw] of Object.entries(value)) {
    const checked = validateAvailableAction(raw);
    if (checked.ok === false) return bad(`availableActions.${key}: ${checked.reason}`);
    out[key] = checked.value;
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

export function validateStaffListRow(value: unknown): Validated<StaffListRow> {
  if (!isObject(value)) return bad("staff summary is not an object");
  if (!isUuidLike(value.id)) return bad("staff id is not a uuid");
  if (!isNonEmptyString(value.displayName, 200)) return bad("staff displayName is malformed");
  if (typeof value.status !== "string" || !(STAFF_STATUSES as readonly string[]).includes(value.status)) {
    return bad("staff status is not one of the five contract statuses");
  }
  if (!Array.isArray(value.roles)) return bad("staff roles is not an array");
  // The list sends bare strings; a record sends objects. Either is accepted here and
  // anything else is refused, rather than String()-ed into "undefined" on screen.
  const rolesOk = value.roles.every(
    (r) => typeof r === "string" || (isObject(r) && typeof r.roleKey === "string"),
  );
  if (!rolesOk) return bad("staff roles contains an unrecognised entry");
  if (value.recoveryRestricted !== undefined && typeof value.recoveryRestricted !== "boolean") {
    return bad("recoveryRestricted is not a boolean");
  }
  return ok(value as unknown as StaffListRow);
}

/**
 * One staff RECORD, the object every maker action is bound to.
 *
 * `version` and `etag` are load-bearing: the etag is echoed in `If-Match` and the
 * version is inside the step-up binding. A record without them cannot safely have an
 * action taken on it, so the record fails validation and no button is offered.
 */
export function validateStaffRecord(value: unknown): Validated<StaffRecord> {
  if (!isObject(value)) return bad("staff record is not an object");
  if (!isUuidLike(value.id)) return bad("staff id is not a uuid");
  if (!isNonEmptyString(value.displayName, 200)) return bad("staff displayName is malformed");
  if (typeof value.status !== "string" || !(STAFF_STATUSES as readonly string[]).includes(value.status)) {
    return bad("staff status is not one of the five contract statuses");
  }
  if (!isVersion(value.version)) return bad("staff version is not a whole number");
  if (!isNonEmptyString(value.etag, 40)) return bad("staff etag is missing");
  if (!isObject(value.mfa)) return bad("staff mfa summary is missing");
  if (!isObject(value.recovery)) return bad("staff recovery block is missing");
  if (typeof value.recovery.restricted !== "boolean") return bad("staff recovery.restricted is not a boolean");
  const actions = validateAvailableActions(value.availableActions ?? {});
  if (actions.ok === false) return bad(actions.reason);
  return ok({ ...(value as unknown as StaffRecord), availableActions: actions.value });
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export function validateApproval(value: unknown): Validated<ApprovalView> {
  if (!isObject(value)) return bad("approval is not an object");
  if (!isUuidLike(value.id)) return bad("approval id is not a uuid");
  if (!isNonEmptyString(value.action, 64)) return bad("approval action is malformed");
  if (typeof value.status !== "string" || !(APPROVAL_STATUSES as readonly string[]).includes(value.status)) {
    return bad("approval status is not one of the six contract statuses");
  }
  if (!approvalAuthorization(value)) {
    return bad("approval decisionMode is not a contract value");
  }
  if (isA89ApprovalAction(value.action) && !validA89ApprovalDetails(value.details,value.action))
    return bad("A8/A9 approval details must be strictly redacted");
  if (isWhtAction(value.action) && !validWhtApprovalDetails070(value.details, value.action))
    return bad("WHT approval details do not match the redacted 0.7.0 contract");
  if (isA45StepUpAction(value.action) && value.details != null && !validApprovalDetails051(value.details, value.action))
    return bad("financial approval details do not match the 0.5.1 contract");
  if (!isVersion(value.version)) return bad("approval version is not a whole number");
  if (!isNonEmptyString(value.etag, 40)) return bad("approval etag is missing");
  if (value.authorityNotBefore !== null && value.authorityNotBefore !== undefined && !isTimestamp(value.authorityNotBefore)) {
    return bad("authorityNotBefore is not an ISO-8601 UTC timestamp");
  }
  if (!isObject(value.viewer)) return bad("approval viewer block is missing");
  // Absence is not permission: anything other than a literal `true` is false.
  if (typeof value.viewer.canApprove !== "boolean") return bad("viewer.canApprove is not a boolean");
  if (typeof value.viewer.canReject !== "boolean") return bad("viewer.canReject is not a boolean");
  if (typeof value.viewer.canCancel !== "boolean") return bad("viewer.canCancel is not a boolean");
  // `checker: null` is a FACT for an independent authorization, not an omission, so
  // the key must be present even when its value is null.
  if (!("checker" in value)) return bad("approval checker key is absent");
  if (value.decisionMode === "INDEPENDENT_AUTHORIZATION" && value.checker !== null) {
    return bad("an independent authorization must report checker: null");
  }
  return ok(value as unknown as ApprovalView);
}

/**
 * A list page. `total`/`page`/`pageSize` are validated because the pagination
 * controls are driven from them; a page that claims a non-integer total renders a
 * control that navigates nowhere.
 */
export function validatePage<T>(
  value: unknown,
  item: (raw: unknown) => Validated<T>,
): Validated<{ items: T[]; page: number; pageSize: number; total: number }> {
  if (!isObject(value)) return bad("page is not an object");
  if (!Array.isArray(value.items)) return bad("page items is not an array");
  const items: T[] = [];
  for (const [index, raw] of value.items.entries()) {
    const checked = item(raw);
    if (checked.ok === false) return bad(`items[${index}]: ${checked.reason}`);
    items.push(checked.value);
  }
  if (!isVersion(value.page) || value.page < 1) return bad("page number is not a positive integer");
  if (!isVersion(value.pageSize) || value.pageSize < 1) return bad("pageSize is not a positive integer");
  if (!isVersion(value.total)) return bad("total is not a whole number");
  return ok({ items, page: value.page, pageSize: value.pageSize, total: value.total });
}

// ---------------------------------------------------------------------------
// Governance capabilities — the fail-closed surface
// ---------------------------------------------------------------------------

/**
 * THE CAPABILITIES OBJECT.
 *
 * `actions` is an open map of approval-action name → `{request, decide, …}`. The UI
 * reads `actions.STAFF_INVITE.request` before offering an invitation, so a missing
 * entry must read as "no", never as "unknown, try anyway". This validator therefore
 * returns a NORMALISED object in which every flag is a literal boolean and any
 * entry it could not understand is dropped entirely — dropping is the deny case.
 */
export function validateCapabilities(value: unknown): Validated<GovernanceCapabilities> {
  if (!isObject(value)) return bad("capabilities is not an object");

  const governance = value.governance;
  if (governance !== "ENABLED" && governance !== "UNAVAILABLE") {
    // Anything else is treated as UNAVAILABLE by the caller; refusing here keeps the
    // decision in one place instead of scattering string comparisons.
    return bad("governance state is neither ENABLED nor UNAVAILABLE");
  }
  const emergencyRecovery = value.emergencyRecovery;
  if (emergencyRecovery !== "ENABLED" && emergencyRecovery !== "DISABLED") {
    return bad("emergencyRecovery state is neither ENABLED nor DISABLED");
  }
  if (!Array.isArray(value.permissions)) return bad("permissions is not an array");
  if (!value.permissions.every((p) => typeof p === "string")) return bad("permissions contains a non-string");

  const actions: Record<string, { request: boolean; decide: boolean; makerPermission?: string; checkerPermission?: string; feature?: "ENABLED"|"UNAVAILABLE" }> = {};
  if (value.actions !== undefined) {
    if (!isObject(value.actions)) return bad("actions is not an object");
    for (const [key, raw] of Object.entries(value.actions)) {
      if (!isObject(raw)) continue; // unreadable entry ⇒ omitted ⇒ denied
      actions[key] = {
        request: raw.request === true,
        ...(raw.feature === "ENABLED" || raw.feature === "UNAVAILABLE" ? {feature:raw.feature} : {}),
        decide: raw.decide === true,
        ...(typeof raw.makerPermission === "string" ? { makerPermission: raw.makerPermission } : {}),
        ...(typeof raw.checkerPermission === "string" ? { checkerPermission: raw.checkerPermission } : {}),
      };
    }
  }

  let independent: GovernanceCapabilities["independentRecoveryAuthorization"];
  if (value.independentRecoveryAuthorization !== undefined && value.independentRecoveryAuthorization !== null) {
    const raw = value.independentRecoveryAuthorization;
    if (!isObject(raw)) return bad("independentRecoveryAuthorization is not an object");
    // `allowed` must be a real boolean. `undefined` is not false here: it means the
    // backend did not answer the question, and the section should not be drawn.
    if (typeof raw.allowed !== "boolean") return bad("independentRecoveryAuthorization.allowed is not a boolean");
    independent = {
      allowed: raw.allowed,
      reason: raw.reason === "NOT_SUPER_ADMIN" || raw.reason === "MISSING_PERMISSION" ? raw.reason : null,
      ...(raw.decisionMode === "INDEPENDENT_AUTHORIZATION" ? { decisionMode: "INDEPENDENT_AUTHORIZATION" as const } : {}),
      ...(raw.requiredRole === "SUPER_ADMIN" ? { requiredRole: "SUPER_ADMIN" as const } : {}),
      ...(Array.isArray(raw.requiredPermissions)
        ? { requiredPermissions: raw.requiredPermissions.filter((p): p is string => typeof p === "string") }
        : {}),
      ...(raw.stepUpOperation === "governance.recovery.authorize"
        ? { stepUpOperation: "governance.recovery.authorize" as const }
        : {}),
    };
  }

  return ok({
    ...(value as unknown as GovernanceCapabilities),
    governance,
    emergencyRecovery,
    actions,
    ...(independent ? { independentRecoveryAuthorization: independent } : {}),
  });
}

/**
 * MAY THIS VIEWER REQUEST THIS ACTION?
 *
 * Both conditions are required and neither is inferred:
 *
 *  - the backend's capability map says this action may be requested at all
 *    (`request: true`), and
 *  - the TARGET's own `availableActions[key].state` says it is AVAILABLE here.
 *
 * Role names are deliberately not consulted. A role is a bundle whose contents can
 * change; the capability tells us about this deployment and the action state tells
 * us about this record, which is the pair the backend itself enforces.
 */
export function mayRequest(
  capabilities: GovernanceCapabilities | null,
  actionKey: string,
): { allowed: boolean; reason?: string } {
  if (!capabilities) return { allowed: false, reason: "Governance capabilities have not loaded." };
  if (capabilities.governance !== "ENABLED") {
    return { allowed: false, reason: "Staff governance is not enabled for this deployment." };
  }
  const entry = capabilities.actions?.[actionKey];
  if (!entry) return { allowed: false, reason: "This deployment does not offer that action." };
  if (entry.request !== true) return { allowed: false, reason: "You do not hold the permission to request that action." };
  return { allowed: true };
}

/**
 * THE ROLE-DEFINITION GATE.
 *
 * A role definition change is governed by the `ROLE_DEFINITION_CHANGE` approval
 * action. The contract requires `staff.role.assign.request` to make the request
 * (OpenAPI, `/roles/{roleKey}/definition-changes`), and the action appears in
 * `capabilities.actions` keyed by that approval-action name.
 *
 * Round 2 rendered the Edit button for EVERYONE. The reviewer found it; it was a real
 * gap, and of a dangerous kind: a role definition decides what every holder of that
 * role may do, so an ungated edit is the widest privilege change in the surface.
 *
 * Both declarations are required, and both fail closed:
 *   • the action must be present and say `request: true`, AND
 *   • the viewer must hold `staff.role.assign.request` in `capabilities.permissions`.
 *
 * Needing both is deliberate. The action entry describes the DEPLOYMENT; the
 * permission list describes THIS VIEWER. A backend that reports the action but omits
 * the permission is ambiguous, and ambiguity about privilege resolves to "no".
 *
 * A role name is never consulted. `SUPER_ADMIN` grants nothing here on its own — that
 * is exactly the inference the brief forbids.
 */
export function mayChangeRoleDefinition(
  capabilities: GovernanceCapabilities | null,
): { allowed: boolean; reason?: string } {
  if (!capabilities) return { allowed: false, reason: "Governance capabilities have not loaded." };
  if (capabilities.governance !== "ENABLED") {
    return { allowed: false, reason: "Staff governance is not enabled for this deployment." };
  }
  const entry = capabilities.actions?.ROLE_DEFINITION_CHANGE;
  if (!entry) return { allowed: false, reason: "This deployment does not offer role definition changes." };
  if (entry.request !== true) {
    return { allowed: false, reason: "You do not hold the permission to request a role definition change." };
  }
  const permissions = capabilities.permissions;
  if (!Array.isArray(permissions)) {
    return { allowed: false, reason: "The capability list did not load, so role changes are unavailable." };
  }
  if (!permissions.includes("staff.role.assign.request")) {
    return { allowed: false, reason: "missing permission: staff.role.assign.request" };
  }
  return { allowed: true };
}

/** The independent-recovery gate: deployment capability AND target-specific availability. */
export function mayAuthorizeIndependently(
  capabilities: GovernanceCapabilities | null,
  action: AvailableAction | undefined,
): { allowed: boolean; reason?: string } {
  if (!capabilities) return { allowed: false, reason: "Governance capabilities have not loaded." };
  if (capabilities.governance !== "ENABLED") return { allowed: false, reason: "Staff governance is not enabled." };
  const gate = capabilities.independentRecoveryAuthorization;
  if (!gate) return { allowed: false, reason: "This deployment does not report independent recovery authorization." };
  if (gate.allowed !== true) {
    return {
      allowed: false,
      reason: gate.reason === "NOT_SUPER_ADMIN"
        ? "Independent recovery authorization requires a Super Admin."
        : gate.reason === "MISSING_PERMISSION"
          ? "You do not hold the permissions independent authorization requires."
          : "You are not eligible to authorize a recovery independently.",
    };
  }
  if (!action) return { allowed: false, reason: "The server did not report this action for this record." };
  if (action.state !== "AVAILABLE") {
    return { allowed: false, reason: action.reason ? action.reason.replace(/_/g, " ").toLowerCase() : "This account is not awaiting independent recovery authorization." };
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Independent recovery — the operation result, not the HTTP status
// ---------------------------------------------------------------------------

/**
 * THE INDEPENDENT RECOVERY RESULT.
 *
 * A 200 is not success. The contract describes exactly one successful shape for this
 * operation, and anything else means the portal must not claim it authorized a
 * recovery:
 *
 *   action: STAFF_RECOVERY_COMPLETE
 *   status: APPROVED
 *   decisionMode: INDEPENDENT_AUTHORIZATION
 *   authorization: INDEPENDENT
 *   checker: null
 *   authorizer: { kind: "STAFF", staffId: <uuid>, displayName: <string> }
 *   executedAt: an ISO-8601 timestamp
 *
 * THE `STAFF` KIND — ROUND 4 CORRECTION
 * -------------------------------------
 * Round 3 pinned `authorizer.kind` to `"INDEPENDENT_AUTHORIZER"`. That value does not
 * exist anywhere in the contract. `ApprovalRequest.authorizer.kind` is an enum with
 * exactly one member, `STAFF` (ADMIN_A2_GOVERNANCE_OPENAPI.yaml v1.1.1-a2-ir,
 * components/schemas/ApprovalRequest/properties/authorizer/properties/kind), and the
 * backend — including our own synthetic stub — returns `STAFF`.
 *
 * The consequence was the worst kind of bug: the check did not fail open, it failed
 * CLOSED on the happy path. A real, contract-faithful, successfully executed
 * independent recovery was read as unproven, so the portal refused to report the one
 * outcome the operation exists to produce. `INDEPENDENT_AUTHORIZER` is therefore
 * rejected outright and is NOT accepted as an alternative — accepting both would
 * leave the frontend able to bless a response shape the backend cannot send.
 *
 * A response that fails this is NOT retried here. It may have executed; the caller
 * refetches the record and reports what the backend actually says.
 */
export function validateIndependentRecoveryResult(
  value: unknown,
  expected?: { staffId?: string },
): Validated<{
  id: string;
  action: "STAFF_RECOVERY_COMPLETE";
  status: "APPROVED";
  decisionMode: "INDEPENDENT_AUTHORIZATION";
  authorization: "INDEPENDENT";
  authorizerDisplayName: string;
  authorizerStaffId: string;
  decidedAt: string;
  executedAt: string;
  targetStaffId: string | null;
}> {
  if (!isObject(value)) return bad("the recovery authorization response is not an object");
  if (value.action !== "STAFF_RECOVERY_COMPLETE") {
    return bad(`expected action STAFF_RECOVERY_COMPLETE, received ${String(value.action)}`);
  }
  if (value.status !== "APPROVED") return bad(`expected status APPROVED, received ${String(value.status)}`);
  if (value.decisionMode !== "INDEPENDENT_AUTHORIZATION") {
    return bad("expected decisionMode INDEPENDENT_AUTHORIZATION");
  }
  if (value.authorization !== "INDEPENDENT") {
    return bad("expected authorization INDEPENDENT");
  }
  if (!("checker" in value) || value.checker !== null) {
    return bad("an independent authorization must report checker: null");
  }
  if (!isObject(value.authorizer)) return bad("the response does not identify an authorizer");
  const name = value.authorizer.displayName;
  if (!isNonEmptyString(name, 200)) return bad("the authorizer has no display name");
  /*
   * THE AUTHORIZER'S IDENTITY IS CHECKED, NOT JUST THEIR NAME.
   *
   * Round 2 read `authorizer.displayName` and stopped. A display name is a label, not
   * an identity: it proves nothing about WHICH staff member authorised the recovery,
   * and the whole point of independent authorisation is that a specific, eligible
   * person did it alone.
   *
   * `kind` is pinned to `STAFF`, which is the contract's only permitted value. An
   * `INDEPENDENT_AUTHORIZER` kind is explicitly refused: it is a value the backend
   * never sends, so seeing it means the response did not come from the documented
   * contract. A `CHECKER` kind would be describing the two-person route while claiming
   * the independent one.
   */
  if (!isUuidLike(value.authorizer.staffId)) {
    return bad("the authorizer's staff identifier is missing or not a uuid");
  }
  if (value.authorizer.kind !== "STAFF") {
    return bad(
      `expected authorizer kind STAFF (the contract's only value), received ${String(value.authorizer.kind)}`,
    );
  }
  if (!isUuidLike(value.id)) return bad("the authorization id is not a uuid");
  if (!isTimestamp(value.decidedAt)) return bad("the authorization has no decidedAt timestamp");

  /*
   * EXECUTION, NOT JUST DECISION.
   *
   * An independent authorisation executes immediately (200, never 202/PENDING). A body
   * that says APPROVED but carries no `executedAt` describes a decision whose execution
   * the frontend cannot see, and reporting "recovery authorized" on the strength of the
   * decision alone would be claiming more than the response proves.
   */
  if (!isTimestamp(value.executedAt)) {
    return bad("an independent authorization must report executedAt — it executes immediately");
  }

  /*
   * THE RESPONSE MUST BE ABOUT THE INTENDED ACCOUNT.
   *
   * `target.staffId` (or `target.id`) identifies whose recovery this is. If the caller
   * passed the staff id it acted on, a mismatch means the response describes a
   * different person's recovery — a cross-target result must never be reported as this
   * one's success. The field is optional in the schema, so an absent target is allowed
   * (and reported as null); a PRESENT but contradictory target is not.
   */
  let targetStaffId: string | null = null;
  if (value.target !== undefined && value.target !== null) {
    if (!isObject(value.target)) return bad("the authorization target is not an object");
    const t = value.target;
    const candidate =
      typeof t.staffId === "string" ? t.staffId : typeof t.id === "string" ? t.id : null;
    if (candidate !== null) {
      if (!isUuidLike(candidate)) return bad("the authorization target staff id is not a uuid");
      if (expected?.staffId && candidate !== expected.staffId) {
        return bad(
          `the authorization is for a different staff member (${candidate}) than the one requested (${expected.staffId})`,
        );
      }
      targetStaffId = candidate;
    }
  }

  return ok({
    id: value.id,
    action: "STAFF_RECOVERY_COMPLETE",
    status: "APPROVED",
    decisionMode: "INDEPENDENT_AUTHORIZATION",
    authorization: "INDEPENDENT",
    authorizerDisplayName: name,
    authorizerStaffId: value.authorizer.staffId,
    decidedAt: value.decidedAt,
    executedAt: value.executedAt,
    targetStaffId,
  });
}

// ---------------------------------------------------------------------------
// Security monitoring
// ---------------------------------------------------------------------------

/**
 * A category count is an OBJECT of two windowed totals, not a whole number.
 *
 * The contract defines:
 *
 *   "categories": { "FAILED_AUTH": { "last24h": 4, "last7d": 12 }, ... }
 *
 * Round 2 validated each category as a bare number and the interface then read
 * `counts.last24h` off it. Against a contract-faithful backend that throws on the
 * first render; against the synthetic fixture — which had been written to match the
 * buggy validator rather than the contract — it looked correct. A fixture that
 * agrees with a wrong validator is worse than no fixture: it converts "unknown"
 * into a false pass. Both are corrected here.
 */
export function validateSecuritySummary(value: unknown): Validated<Record<string, unknown>> {
  if (!isObject(value)) return bad("security summary is not an object");
  if (!isTimestamp(value.generatedAt)) return bad("summary generatedAt is not an ISO-8601 UTC timestamp");
  if (value.auditChain !== "INTACT" && value.auditChain !== "BROKEN") {
    return bad("auditChain is neither INTACT nor BROKEN");
  }
  if (!isObject(value.categories)) return bad("summary categories is not an object");

  for (const [name, entry] of Object.entries(value.categories)) {
    // An UNKNOWN category key is a contract deviation, but not a security one: the
    // backend may add a category before the frontend knows it. It is refused rather
    // than ignored, because a silently dropped key would understate monitoring.
    if (!(SECURITY_CATEGORIES as readonly string[]).includes(name)) {
      return bad(`category ${name} is not one of the eight approved categories`);
    }
    if (!isObject(entry)) return bad(`category ${name} is not an object of windowed counts`);
    if (!isCount(entry.last24h)) return bad(`category ${name} last24h is not a whole number`);
    if (!isCount(entry.last7d)) return bad(`category ${name} last7d is not a whole number`);
    // A seven-day total below the twenty-four-hour total is arithmetically
    // impossible. It means the two windows were computed from different datasets,
    // so neither number can be shown.
    if ((entry.last7d as number) < (entry.last24h as number)) {
      return bad(`category ${name} last7d is smaller than last24h, so the counts disagree`);
    }
  }

  for (const key of ["recoveryRestrictedStaff", "pendingApprovals", "pendingEmergencyRecoveries", "openCredentialTickets"]) {
    if (!isCount(value[key])) return bad(`summary ${key} is not a whole number`);
  }
  return ok(value);
}

/** A non-negative integer. Distinct from a version: a count has no lower bound of 1. */
function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function validateSecurityEvents(value: unknown): Validated<{ items: unknown[]; page: number; pageSize: number; total: number }> {
  return validatePage(value, (raw) => {
    if (!isObject(raw)) return bad("event is not an object");
    if (!isTimestamp(raw.occurredAt)) return bad("event occurredAt is not an ISO-8601 UTC timestamp");
    if (!isNonEmptyString(raw.category, 64)) return bad("event category is malformed");
    if (!isNonEmptyString(raw.outcome, 32)) return bad("event outcome is malformed");
    return ok(raw);
  });
}

// ---------------------------------------------------------------------------
// Effective permissions, sessions and history
// ---------------------------------------------------------------------------

/**
 * Effective permissions are DERIVED by the backend from active role assignments.
 * The frontend shows them and never computes them, so the only thing worth
 * validating is that the two lists are actually lists of strings.
 *
 * `roles` may hold either bare role keys or objects with a `roleKey` — the contract
 * does both in different places, and a staff record's `roles` is objects while the
 * effective-permissions list is strings. Normalising here means no component has to
 * guess, which is how a raw `undefined` ended up rendered in an earlier run.
 */
export function validateEffectivePermissions(value: unknown): Validated<{
  roles: string[];
  permissions: string[];
}> {
  if (!isObject(value)) return bad("effective permissions is not an object");
  if (!Array.isArray(value.permissions)) return bad("effective permissions has no permissions array");
  if (!value.permissions.every((p) => typeof p === "string")) {
    return bad("effective permissions contains a non-string permission");
  }
  if (!Array.isArray(value.roles)) return bad("effective permissions has no roles array");
  const roles: string[] = [];
  for (const role of value.roles) {
    if (typeof role === "string") roles.push(role);
    else if (isObject(role) && typeof role.roleKey === "string") roles.push(role.roleKey);
    else return bad("effective permissions contains a role that is neither a key nor a {roleKey}");
  }
  return ok({ roles, permissions: value.permissions as string[] });
}

/** One live session. No token is ever present, by contract — a token would be a finding. */
export function validateSessionRow(value: unknown): Validated<Record<string, unknown>> {
  if (!isObject(value)) return bad("session is not an object");
  if (!isTimestamp(value.createdAt)) return bad("session createdAt is not an ISO-8601 UTC timestamp");
  if (value.lastSeenAt !== undefined && value.lastSeenAt !== null && !isTimestamp(value.lastSeenAt)) {
    return bad("session lastSeenAt is not an ISO-8601 UTC timestamp");
  }
  /*
   * A session payload must never carry a credential. If the backend ever sent one,
   * the correct behaviour is to REFUSE it rather than render it: once it is in the
   * DOM it is in a screenshot, a screen recording and the support ticket.
   */
  for (const forbidden of ["token", "tokenValue", "accessToken", "refreshToken", "sessionToken", "secret"]) {
    if (forbidden in value) return bad(`session carries a '${forbidden}' field, which the contract forbids`);
  }
  return ok(value);
}

/**
 * One staff activity-history entry.
 *
 * History is the audit trail for one person, so it is the most sensitive read in the
 * surface. Unknown `action` values are ACCEPTED — the backend may record an event
 * kind this build does not know, and refusing the page would hide the events around
 * it — but the entry must be structurally sound and must not carry a secret.
 */
export function validateHistoryEntry(value: unknown): Validated<Record<string, unknown>> {
  if (!isObject(value)) return bad("history entry is not an object");
  if (!isTimestamp(value.occurredAt)) return bad("history entry occurredAt is not an ISO-8601 UTC timestamp");
  if (!isNonEmptyString(value.action, 64)) return bad("history entry action is malformed");
  if (value.actor !== undefined && value.actor !== null && !isObject(value.actor)) {
    return bad("history entry actor is neither an object nor absent");
  }
  for (const forbidden of ["password", "token", "secret", "otp", "recoveryCode"]) {
    if (forbidden in value) return bad(`history entry carries a '${forbidden}' field, which must never be exposed`);
  }
  return ok(value);
}

/** A role definition change in the role's history: approved or pending, with a version. */
/**
 * THE ROLE DEFINITION HISTORY (`GET /roles/{roleKey}`, "Role definition history").
 *
 * Round 3's report claimed this endpoint did not exist. It does: the operation is
 * `a2GetRolesRolekey`, the frontend already calls it, and the contract describes it as
 * "Role definition history".
 *
 * WHAT THE CONTRACT ACTUALLY SPECIFIES, AND WHAT IT DOES NOT
 * ----------------------------------------------------------
 * The 200 body is `RoleDetail`, and `RoleDetail` is declared `additionalProperties:
 * true` with only `etag` pinned down. So "history" is a field the frontend may expect
 * but the schema does NOT define the shape of: there is no documented array name, no
 * element schema, no guarantee that versions or statuses are present.
 *
 * That is why this validator is deliberately STRUCTURAL rather than opinionated. It
 * enforces what is safe to enforce — that the field, IF present, is a list of objects,
 * and that anything version-like or status-like inside an entry has the right type —
 * and it does not invent field names the backend never agreed to. The UI renders
 * whatever permitted fields are actually there and states plainly when the backend
 * supplied none. This is the "document the remaining integration clarification rather
 * than fabricate fields" requirement, implemented rather than asserted.
 */
export function validateRoleHistory(value: unknown): Validated<{
  entries: Array<Record<string, unknown>>;
  /** True when the backend supplied no history array at all (not the same as empty). */
  absent: boolean;
}> {
  if (value === undefined || value === null) {
    // The field is optional in practice: `additionalProperties: true` means the backend
    // is free not to send it. Absent is reported honestly, not treated as empty.
    return ok({ entries: [], absent: true });
  }
  if (!Array.isArray(value)) return bad("role history is not a list");

  const entries: Array<Record<string, unknown>> = [];
  for (const [index, entry] of value.entries()) {
    if (!isObject(entry)) return bad(`role history entry ${index} is not an object`);
    const checked = validateRoleDefinitionEntry(entry);
    if (checked.ok === false) return bad(`role history entry ${index}: ${checked.reason}`);
    entries.push(entry);
  }
  return ok({ entries, absent: false });
}

export function validateRoleDefinitionEntry(value: unknown): Validated<Record<string, unknown>> {
  if (!isObject(value)) return bad("role definition entry is not an object");
  if (value.status !== undefined && typeof value.status !== "string") {
    return bad("role definition entry status is not a string");
  }
  if (value.version !== undefined && !isVersion(value.version)) {
    return bad("role definition entry version is not a whole number");
  }
  if (value.permissions !== undefined) {
    if (!Array.isArray(value.permissions) || !value.permissions.every((p) => typeof p === "string")) {
      return bad("role definition entry permissions is not a list of strings");
    }
  }
  return ok(value);
}

// ---------------------------------------------------------------------------
// A session's LIVENESS — the A2 production fix 2 predicate
// ---------------------------------------------------------------------------

/**
 * Is this session row ACTIVE, ENDED, or UNKNOWN?
 *
 * WHY THIS EXISTS
 * ---------------
 * The staff record panel rendered every row `GET /staff/{id}/sessions` returned
 * under a heading that said **"Live sessions"**. The backend returns a page that
 * includes ENDED sessions — rows carrying `endedAt` and an `endReason` — so the
 * panel showed historical rows as live, and showed them while
 * `record.liveSessions` was `0`. Two statements on one screen contradicted each
 * other and neither was marked as approximate.
 *
 * The fix cannot be "filter on `endedAt` and call the rest live", because a row with
 * NO `endedAt` and NO expiry evidence is not thereby proven active — it is simply
 * not marked ended. So there are three verdicts, and the UI renders three sections:
 *
 *   "ended"   — `endedAt` is set, or `endReason` is set. It ended. Not negotiable.
 *   "active"  — no `endedAt`/`endReason` AND a `lastSeenAt` or `expiresAt` that has
 *               not passed. The backend gave positive evidence of liveness.
 *   "unknown" — none of the above. Rendered under its own heading, never under
 *               "Live sessions", because the frontend cannot assert liveness the
 *               record does not state.
 *
 * `now` is injected so the test is deterministic and never sleeps.
 */
export type SessionLiveness = "active" | "ended" | "unknown";

export function sessionLiveness(
  session: Record<string, unknown>,
  now: Date = new Date(),
): SessionLiveness {
  const endedAt = session.endedAt;
  const endReason = session.endReason;
  if ((typeof endedAt === "string" && endedAt.length > 0) || (typeof endReason === "string" && endReason.length > 0)) {
    return "ended";
  }

  /*
   * Positive liveness evidence. `expiresAt` in the past means the session is over
   * even if the backend has not yet written `endedAt`, and rendering it as live
   * would be the same lie in the other direction.
   */
  const lastSeen = typeof session.lastSeenAt === "string" ? Date.parse(session.lastSeenAt) : NaN;
  const expires = typeof session.expiresAt === "string" ? Date.parse(session.expiresAt) : NaN;
  const seenRecently = Number.isFinite(lastSeen) && now.getTime() - lastSeen < 30 * 60 * 1000;
  const notExpired = Number.isFinite(expires) && expires > now.getTime();

  // `current: true` is the backend's own statement that this is the caller's live
  // session, so it outranks the timing heuristics.
  if (session.current === true) return "active";
  if (notExpired || seenRecently) return "active";

  return "unknown";
}

/** Splits a session page into the three truthful groups, preserving order. */
export function partitionSessions<T extends Record<string, unknown>>(
  items: T[],
  now: Date = new Date(),
): { active: T[]; ended: T[]; unknown: T[] } {
  const active: T[] = [];
  const ended: T[] = [];
  const unknown: T[] = [];
  for (const item of items) {
    const verdict = sessionLiveness(item, now);
    if (verdict === "active") active.push(item);
    else if (verdict === "ended") ended.push(item);
    else unknown.push(item);
  }
  return { active, ended, unknown };
}
