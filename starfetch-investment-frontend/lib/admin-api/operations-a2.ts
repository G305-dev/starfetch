/**
 * THE ADMIN A2 GOVERNANCE OPERATION TABLE — all 30 operations, and nothing else.
 *
 * Transcribed from `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` at contract version
 * **1.1.1-a2-ir**. This is the frontend's ONLY declaration of what the A2 staff
 * governance surface may call. The gateway's allow-list is generated from this
 * table, and `scripts/admin-a2-contract-check.ts` re-parses the backend document
 * and asserts the table against it operation for operation, header for header.
 *
 * A1 lives in `operations.ts` and is untouched. The two tables are deliberately
 * separate: A1's 22 operations are counted by the A1 conformance test and must
 * never be inflated by A2 additions, and A2's 30 must never be quietly satisfied
 * by an A1 row. `A1_OPERATION_COUNT` / `A2_OPERATION_COUNT` below are what the
 * tests pin.
 *
 * WHY EACH COLUMN IS A COLUMN AND NOT A RULE
 * ------------------------------------------
 * The A2 contract is NOT uniform, and the differences are deliberate on the
 * backend. Two examples that a "sensible" generic rule would get wrong:
 *
 *   - `POST approvals/{id}/cancel` requires `If-Match` and NOT an
 *     `Idempotency-Key`, and does NOT require step-up. The cancellation service
 *     implements no idempotent replay, so sending a key would advertise a
 *     guarantee the backend does not make; requiring a step-up would block a
 *     maker from withdrawing their own request for no security gain.
 *   - `POST staff/invitations` requires `Idempotency-Key` and step-up but NO
 *     `If-Match`, because there is no existing record to version — the version
 *     belongs to the directory, not to a row.
 *
 * So the header requirements are read from the table, per operation, always. No
 * method-based default, no "all POSTs get everything" convenience helper. A test
 * asserts that no operation's header set can be derived from its HTTP method,
 * which is what keeps a future edit from reintroducing the universal rule.
 */

import type { AdminActivity } from "./signing";

export const A2_CONTRACT_VERSION = "1.1.1-a2-ir" as const;

/** The 30 A2 operations. Ids are stable, browser-facing and never upstream paths. */
export type A2OperationId =
  // ── Read: capabilities and catalogues ────────────────────────────────────
  | "capabilities"
  | "permissions"
  | "roles"
  | "role"
  // ── Read: staff ──────────────────────────────────────────────────────────
  | "staffList"
  | "staffDetail"
  | "staffSessions"
  | "staffHistory"
  | "staffEffectivePermissions"
  // ── Read: approvals and security monitoring ──────────────────────────────
  | "approvals"
  | "approval"
  | "securityEvents"
  | "securitySummary"
  // ── Write: step-up initiation ────────────────────────────────────────────
  | "governanceStepUp"
  // ── Write: staff directory actions ───────────────────────────────────────
  | "staffInvite"
  | "staffInvitationReissue"
  | "staffInvitationRevoke"
  | "staffSuspend"
  | "staffReinstate"
  | "staffOffboard"
  | "staffSessionsRevoke"
  | "staffMfaReset"
  | "staffRecoveryReview"
  | "staffRecoveryAuthorize"
  | "staffRoleGrant"
  | "staffRoleRevoke"
  // ── Write: role definitions and approval decisions ───────────────────────
  | "roleDefinitionChange"
  | "approvalApprove"
  | "approvalReject"
  | "approvalCancel";

/** Path placeholders this table can substitute. `operationPath` accepts only these. */
export type A2PathParam = "staffId" | "roleKey" | "approvalId";

/** Query parameters an operation may receive. Every value is validated before use. */
export type A2QueryParam =
  | "status"
  | "role"
  | "search"
  | "page"
  | "pageSize"
  | "action"
  | "targetStaffId"
  | "mine"
  | "decisionMode"
  | "category"
  | "outcome"
  | "staffId"
  | "from"
  | "to";

/**
 * `required` — the backend refuses the request without it (428 for a missing
 * If-Match, and idempotency/step-up are declared required in the contract).
 * `omit` — the operation must NOT carry it. The BFF strips an `If-Match` or an
 * `Idempotency-Key` on an `omit` operation rather than forwarding whatever the
 * browser happened to send, so the signed request can never advertise a
 * guarantee this operation does not have.
 */
export type HeaderRequirement = "required" | "omit";

export type A2Operation = {
  id: A2OperationId;
  method: "GET" | "POST";
  /** Path relative to `/api/v1/admin`. */
  path: string;
  /**
   * The permission the operation is gated by, for DISPLAY and for pre-flight
   * capability checks. It is never an authorization decision: the backend
   * re-checks every request, and the UI additionally drives its buttons from
   * `availableActions` rather than from the role name.
   */
  permission: string;
  csrf: boolean;
  idempotency: HeaderRequirement;
  ifMatch: HeaderRequirement;
  stepUp: boolean;
  /** `interactive` for anything that can change state; `passive` for reads. */
  activity: AdminActivity;
  /** Path parameters the operation consumes, in order. */
  params: readonly A2PathParam[];
  /** Query parameters the operation accepts. Anything else is refused, not forwarded. */
  query: readonly A2QueryParam[];
  /**
   * Where the `If-Match` value must come from, when the operation requires one.
   * The UI must send the `etag` of the record the user was looking at; the BFF
   * validates the shape and the contract forbids substituting a version the user
   * never saw.
   */
  etagSource?: "staff" | "approval" | "role";
  /** The success status the contract specifies. 200 for decisions, 202 for requests. */
  successStatus: 200 | 202;
};

/**
 * THE TABLE.
 *
 * Ordered to match the OpenAPI document so a reviewer can diff the two side by
 * side without re-sorting anything.
 */
export const A2_OPERATIONS: readonly A2Operation[] = [
  // ════ Capabilities ═══════════════════════════════════════════════════════
  {
    id: "capabilities",
    method: "GET",
    path: "/governance/capabilities",
    // Not permission-gated by the contract: it reports what the CALLER can do,
    // which is exactly the question a caller who lacks a permission needs
    // answered. Gating it would make a capability check impossible.
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: [],
    successStatus: 200,
  },

  // ════ Step-up initiation ═════════════════════════════════════════════════
  {
    id: "governanceStepUp",
    method: "POST",
    path: "/governance/step-up",
    permission: "staff.read",
    // CSRF only. This operation CREATES the step-up grant; it cannot require one.
    csrf: true,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "interactive",
    params: [],
    query: [],
    successStatus: 200,
  },

  // ════ Staff reads ════════════════════════════════════════════════════════
  {
    id: "staffList",
    method: "GET",
    path: "/staff",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: ["status", "role", "search", "page", "pageSize"],
    successStatus: 200,
  },
  {
    id: "staffDetail",
    method: "GET",
    path: "/staff/{staffId}",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["staffId"],
    query: [],
    successStatus: 200,
  },
  {
    id: "staffSessions",
    method: "GET",
    path: "/staff/{staffId}/sessions",
    permission: "staff.sessions.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["staffId"],
    query: ["page", "pageSize"],
    successStatus: 200,
  },
  {
    id: "staffHistory",
    method: "GET",
    path: "/staff/{staffId}/history",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["staffId"],
    query: ["page", "pageSize"],
    successStatus: 200,
  },
  {
    id: "staffEffectivePermissions",
    method: "GET",
    path: "/staff/{staffId}/effective-permissions",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["staffId"],
    query: [],
    successStatus: 200,
  },

  // ════ Staff maker requests ═══════════════════════════════════════════════
  {
    id: "staffInvite",
    method: "POST",
    path: "/staff/invitations",
    permission: "staff.invite",
    csrf: true,
    idempotency: "required",
    // No If-Match: a new invitation versions nothing. The directory version is
    // not bound, so requiring If-Match here would force the UI to invent one.
    ifMatch: "omit",
    stepUp: true,
    activity: "interactive",
    params: [],
    query: [],
    successStatus: 202,
  },
  {
    id: "staffInvitationReissue",
    method: "POST",
    path: "/staff/{staffId}/invitation/reissue",
    permission: "staff.invite",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffInvitationRevoke",
    method: "POST",
    path: "/staff/{staffId}/invitation/revoke",
    permission: "staff.invite",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffSuspend",
    method: "POST",
    path: "/staff/{staffId}/suspend",
    permission: "staff.suspend.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffReinstate",
    method: "POST",
    path: "/staff/{staffId}/reinstate",
    permission: "staff.reinstate.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffOffboard",
    method: "POST",
    path: "/staff/{staffId}/offboard",
    permission: "staff.offboard.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffSessionsRevoke",
    method: "POST",
    path: "/staff/{staffId}/sessions/revoke",
    permission: "staff.sessions.revoke.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffMfaReset",
    method: "POST",
    path: "/staff/{staffId}/mfa-reset",
    permission: "staff.mfa.reset.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffRecoveryReview",
    method: "POST",
    path: "/staff/{staffId}/recovery-review",
    permission: "staff.mfa.reset.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    /**
     * A2-IR — INDEPENDENT RECOVERY AUTHORIZATION.
     *
     * The one operation in A2 that EXECUTES a recovery rather than queueing it:
     * one eligible Super Admin independently authorizes another restricted
     * account's recovery, and the response is `200` with the approval view
     * already `APPROVED`, `decisionMode: INDEPENDENT_AUTHORIZATION`,
     * `checker: null`. There is no second approver and no "awaiting approval"
     * step to show afterwards — a UI that displays one would be lying about the
     * governance model.
     *
     * It therefore carries every possible header: CSRF, a fresh Idempotency-Key
     * per intent, the staff record's etag, and a step-up bound to
     * `governance.recovery.authorize` / `staff_account` / the staff id / the
     * staff version / the SHA-256 of the exact body bytes.
     */
    id: "staffRecoveryAuthorize",
    method: "POST",
    path: "/staff/{staffId}/recovery-authorization",
    permission: "staff.mfa.reset.approve",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 200,
  },
  {
    id: "staffRoleGrant",
    method: "POST",
    path: "/staff/{staffId}/roles/grant",
    permission: "staff.role.assign.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },
  {
    id: "staffRoleRevoke",
    method: "POST",
    path: "/staff/{staffId}/roles/revoke",
    permission: "staff.role.assign.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["staffId"],
    query: [],
    etagSource: "staff",
    successStatus: 202,
  },

  // ════ Roles and permissions ══════════════════════════════════════════════
  {
    id: "roles",
    method: "GET",
    path: "/roles",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: [],
    successStatus: 200,
  },
  {
    id: "role",
    method: "GET",
    path: "/roles/{roleKey}",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["roleKey"],
    query: [],
    successStatus: 200,
  },
  {
    id: "roleDefinitionChange",
    method: "POST",
    path: "/roles/{roleKey}/definition-changes",
    permission: "staff.role.assign.request",
    csrf: true,
    idempotency: "required",
    // The ROLE DEFINITION's etag — a different record from any staff row. Sending
    // a staff etag here would be a stale-version request dressed as a valid one.
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["roleKey"],
    query: [],
    etagSource: "role",
    successStatus: 202,
  },
  {
    id: "permissions",
    method: "GET",
    path: "/permissions",
    permission: "staff.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: [],
    successStatus: 200,
  },

  // ════ Approval Center ════════════════════════════════════════════════════
  {
    id: "approvals",
    method: "GET",
    path: "/approvals",
    permission: "approvals.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: ["status", "action", "targetStaffId", "mine", "decisionMode", "page", "pageSize"],
    successStatus: 200,
  },
  {
    id: "approval",
    method: "GET",
    path: "/approvals/{id}",
    permission: "approvals.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["approvalId"],
    query: [],
    successStatus: 200,
  },
  {
    id: "approvalApprove",
    method: "POST",
    path: "/approvals/{id}/approve",
    permission: "approvals.read",
    csrf: true,
    idempotency: "required",
    // The APPROVAL REQUEST's etag, not the target's.
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["approvalId"],
    query: [],
    etagSource: "approval",
    successStatus: 200,
  },
  {
    id: "approvalReject",
    method: "POST",
    path: "/approvals/{id}/reject",
    permission: "approvals.read",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["approvalId"],
    query: [],
    etagSource: "approval",
    successStatus: 200,
  },
  {
    /**
     * CANCEL — the corrected v1.1.1 contract.
     *
     * CSRF + If-Match (the approval's etag). NO Idempotency-Key and NO step-up.
     * The cancellation service implements no idempotent replay, so the UI must
     * disable duplicate clicks and refetch after an uncertain outcome instead of
     * retrying with a key; and a repeat cancel of a closed request is a
     * `409 APPROVAL_NOT_PENDING`, not a replay.
     */
    id: "approvalCancel",
    method: "POST",
    path: "/approvals/{id}/cancel",
    permission: "approvals.read",
    csrf: true,
    idempotency: "omit",
    ifMatch: "required",
    stepUp: false,
    activity: "interactive",
    params: ["approvalId"],
    query: [],
    etagSource: "approval",
    successStatus: 200,
  },

  // ════ Audit Logs & Security Monitoring ═══════════════════════════════════
  {
    id: "securityEvents",
    method: "GET",
    path: "/security/events",
    permission: "security.monitor.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: ["category", "outcome", "staffId", "from", "to", "page", "pageSize"],
    successStatus: 200,
  },
  {
    id: "securitySummary",
    method: "GET",
    path: "/security/summary",
    permission: "security.monitor.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: [],
    successStatus: 200,
  },
] as const;

export const A1_OPERATION_COUNT = 22;
export const A2_OPERATION_COUNT = 30;

const BY_ID = new Map<A2OperationId, A2Operation>(A2_OPERATIONS.map((op) => [op.id, op]));

export function getA2Operation(id: A2OperationId): A2Operation {
  const op = BY_ID.get(id);
  if (!op) throw new Error(`Unknown A2 operation: ${id}`);
  return op;
}

export function isA2OperationId(value: string): value is A2OperationId {
  return BY_ID.has(value as A2OperationId);
}

/** Every operation that writes. The list is asserted against the table by the tests. */
export const A2_MUTATING_OPERATIONS = A2_OPERATIONS.filter((op) => op.method === "POST");

/** Every operation that spends a step-up token. */
export const A2_STEP_UP_OPERATIONS = A2_OPERATIONS.filter((op) => op.stepUp);

/**
 * The header set an operation requires, as data.
 *
 * The BFF and the tests both read this. Because it is derived FROM the columns
 * and not from the method, `approvalCancel` produces
 * `["csrf", "ifMatch"]` and `staffInvite` produces
 * `["csrf", "idempotency", "stepUp"]`, which is precisely the contract. Any
 * future "simplification" to "POST => all four" fails the divergence test.
 */
export type RequiredHeader = "csrf" | "idempotency" | "ifMatch" | "stepUp";

export function requiredHeaders(op: A2Operation): RequiredHeader[] {
  const out: RequiredHeader[] = [];
  if (op.csrf) out.push("csrf");
  if (op.idempotency === "required") out.push("idempotency");
  if (op.ifMatch === "required") out.push("ifMatch");
  if (op.stepUp) out.push("stepUp");
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The seven role keys the contract defines. A role key is never free text. */
export const A2_ROLE_KEYS = [
  "SUPER_ADMIN",
  "OPERATIONS",
  "COMPLIANCE",
  "FINANCE",
  "INVESTMENT_MANAGER",
  "MARKETING",
  "AUDITOR",
] as const;

export type A2RoleKey = (typeof A2_ROLE_KEYS)[number];

export function isA2RoleKey(value: string): value is A2RoleKey {
  return (A2_ROLE_KEYS as readonly string[]).includes(value);
}

/**
 * Resolves an operation's concrete path, substituting ONLY the placeholders the
 * operation declares.
 *
 * Every substituted value is validated against its type before it is allowed
 * into a path. A signed request must never carry an unvalidated path segment:
 * `staffId` and `approvalId` are UUIDs, `roleKey` is one of the seven contract
 * keys. A value that fails is refused here, so no signature is ever minted for a
 * path the backend would 400 on.
 *
 * Returns `null` (never a partially-substituted path) when a required
 * placeholder is missing or invalid, so a caller cannot build
 * `/staff/{staffId}/suspend` by omission.
 */
export function a2OperationPath(
  op: A2Operation,
  values: Partial<Record<A2PathParam, string>> = {},
): string | null {
  let path = op.path;
  for (const param of op.params) {
    const raw = values[param];
    if (typeof raw !== "string" || raw.length === 0) return null;

    let safe: string;
    if (param === "roleKey") {
      if (!isA2RoleKey(raw)) return null;
      safe = raw;
    } else {
      if (!UUID_RE.test(raw)) return null;
      safe = raw.toLowerCase();
    }

    const token = param === "approvalId" ? "{id}" : `{${param}}`;
    if (!path.includes(token)) return null;
    path = path.replace(token, safe);
  }
  // A leftover placeholder means the caller's map and the table disagree.
  if (/\{[A-Za-z]+\}/.test(path)) return null;
  return path;
}
