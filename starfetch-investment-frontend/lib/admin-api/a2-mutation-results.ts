/**
 * OPERATION-SPECIFIC MUTATION RESULT VALIDATION.
 *
 * ---------------------------------------------------------------------------
 * THE DEFECT THIS CORRECTS
 * ---------------------------------------------------------------------------
 * Round 3 validated the independent recovery result properly but treated every other
 * mutation as "a 2xx came back, therefore it worked". The approve/reject handler went
 * further and discarded the response body entirely:
 *
 *     await send<ApprovalView>({ … });
 *     idempotency.settle("confirmed");
 *     onDone("Request approved and executed.");
 *
 * That message is a claim about the backend's state, and nothing in that code
 * inspected the backend's answer. A response that returned 202 (still PENDING) instead
 * of 200, or the wrong action, or someone else's target, produced the same cheerful
 * sentence. The reviewer's phrasing — "report success based primarily on receiving a
 * successful HTTP response" — is exactly right.
 *
 * ---------------------------------------------------------------------------
 * THE CONTRACT, PER OPERATION
 * ---------------------------------------------------------------------------
 * From ADMIN_A2_GOVERNANCE_OPENAPI.yaml v1.1.1-a2-ir:
 *
 *   operation                     status   what the body must say
 *   ----------------------------  -------  --------------------------------------
 *   staffInvitation              202      the STAFF_INVITE approval just created
 *   staff management requests    202      that action, PENDING, that target
 *   staff role grant/revoke      202      that action, PENDING, that target
 *   role definition change       202      ROLE_DEFINITION_CHANGE, PENDING
 *   recovery review (ordinary)   202      STAFF_RECOVERY_COMPLETE, PENDING
 *   recovery review (emergency)  202      STAFF_MFA_RESET, PENDING, emergency: true
 *   approve                      200      APPROVED + executed
 *   reject                       200      REJECTED
 *   cancel                       200      CANCELLED
 *   independent recovery         200      executed INDEPENDENT_AUTHORIZATION
 *
 * 202 means ACCEPTED FOR DECISION, not done. 200 on a decision means done. A validator
 * that does not distinguish them will eventually announce a pending request as a
 * completed one.
 *
 * ---------------------------------------------------------------------------
 * WHAT HAPPENS WHEN VALIDATION FAILS
 * ---------------------------------------------------------------------------
 * Nothing is announced as success. The mutation MAY have executed — the response was
 * a 2xx — so the caller must not resubmit with a new key. The correct move is to
 * refetch the authoritative record and report what it actually says. Every function
 * here therefore returns a discriminated result; the caller decides, but it can no
 * longer mistake "2xx" for "done".
 */
import type { ApprovalView } from "./a2-contracts";
import type { ApprovalAction, ApprovalStatus } from "./a2-enums";
import { validateApproval } from "./a2-validate";

type Ok<T> = { ok: true; value: T };
type Bad = { ok: false; reason: string };
export type Checked<T> = Ok<T> | Bad;

const bad = (reason: string): Bad => ({ ok: false, reason });

/**
 * What a validated mutation result tells the caller.
 *
 * `replayed` is carried through because an idempotent replay is a real success — the
 * original result is the answer to this request — but it is worth stating out loud so
 * the UI can explain why nothing new happened.
 */
export type ValidatedMutation = {
  id: string;
  action: ApprovalAction;
  status: ApprovalStatus;
  version: number;
  etag: string;
  replayed: boolean;
  emergency: boolean;
  targetId: string | null;
  decidedAt: string | null;
  executedAt: string | null;
};

function readMutation(
  value: unknown,
  expect: {
    status: number;
    allowedStatusCodes: readonly number[];
    /** Omit when the operation's action is not fixed by the contract (decisions). */
    action?: ApprovalAction;
    /** The approval being acted on: a response about a DIFFERENT one is not a success. */
    approvalId?: string;
    approvalStatus: readonly ApprovalStatus[];
    emergency?: boolean;
    targetId?: string;
    requireExecuted?: boolean;
  },
): Checked<ValidatedMutation> {
  /* ── 1. THE HTTP STATUS, FIRST ─────────────────────────────────────────── */
  if (!expect.allowedStatusCodes.includes(expect.status)) {
    return bad(
      `expected HTTP ${expect.allowedStatusCodes.join(" or ")}, received ${expect.status}`,
    );
  }

  /* ── 2. THE BODY MUST BE A VALID APPROVAL ──────────────────────────────── */
  const checked = validateApproval(value);
  // `Validated<T>` is a discriminated union; narrow before reading the reason.
  if (checked.ok === false) return bad(checked.reason);
  const approval = checked.value;

  /*
   * ── 2b. THE RIGHT APPROVAL ──────────────────────────────────────────────
   *
   * A decision or cancellation must answer about the request the operator acted on.
   * A well-formed APPROVED response for somebody else's approval is not this one's
   * success, and announcing it would mark the wrong row as decided in the UI.
   */
  if (expect.approvalId !== undefined && approval.id !== expect.approvalId) {
    return bad(`the response is about a different approval (${approval.id}) than the one acted on`);
  }

  /* ── 3. THE RIGHT OPERATION ────────────────────────────────────────────── */
  if (expect.action !== undefined && approval.action !== expect.action) {
    return bad(`expected action ${expect.action}, received ${String(approval.action)}`);
  }

  /* ── 4. THE RIGHT STATE ────────────────────────────────────────────────── */
  if (!expect.approvalStatus.includes(approval.status)) {
    return bad(
      `expected status ${expect.approvalStatus.join(" or ")}, received ${String(approval.status)}`,
    );
  }

  /* ── 5. THE RIGHT TARGET ───────────────────────────────────────────────── */
  /*
   * A response about a DIFFERENT record is not this request's success. Where the
   * caller knows which record it acted on, a mismatch is refused. The field is
   * optional in the schema, so an absent target is tolerated rather than invented.
   */
  const target = approval.target as { id?: unknown; staffId?: unknown } | undefined;
  const targetId =
    target && typeof target === "object"
      ? typeof target.staffId === "string"
        ? target.staffId
        : typeof target.id === "string"
          ? target.id
          : null
      : null;
  if (expect.targetId && targetId !== null && targetId !== expect.targetId) {
    return bad(`the response targets a different record (${targetId}) than the one acted on`);
  }

  /* ── 6. THE EMERGENCY FLAG, WHERE IT MATTERS ───────────────────────────── */
  if (expect.emergency !== undefined && approval.emergency !== expect.emergency) {
    return bad(
      `expected emergency: ${String(expect.emergency)}, received ${String(approval.emergency)}`,
    );
  }

  /* ── 7. EXECUTION, WHERE THE CONTRACT PROMISES IT ──────────────────────── */
  /*
   * A 200 decision means executed. A body with no `executedAt` describes a decision
   * whose execution the frontend cannot see, and "executed" is the word the success
   * message uses. Where the schema makes it optional we still require it for the
   * operations that execute synchronously, because otherwise the claim is unproven.
   */
  const executedAt = typeof approval.executedAt === "string" ? approval.executedAt : null;
  if (expect.requireExecuted && executedAt === null) {
    return bad("an executed decision must report executedAt");
  }

  return {
    ok: true,
    value: {
      id: approval.id,
      action: approval.action,
      status: approval.status,
      version: approval.version,
      etag: approval.etag,
      // Present only on an idempotent replay; absence is the normal case.
      replayed: (value as { idempotentReplay?: unknown }).idempotentReplay === true,
      emergency: approval.emergency === true,
      targetId,
      decidedAt: typeof approval.decidedAt === "string" ? approval.decidedAt : null,
      executedAt,
    },
  };
}

/**
 * A REQUEST THAT IS ACCEPTED FOR DECISION (202).
 *
 * Used by invitations, ordinary staff requests, role grants/revokes, role definition
 * changes and the two recovery-review paths. "Accepted" is not "applied": the body
 * must show the request PENDING, and the UI copy says it is awaiting a decision.
 */
export function checkRequestAccepted(
  value: unknown,
  status: number,
  expect: {
    action: ApprovalAction;
    targetId?: string;
    emergency?: boolean;
  },
): Checked<ValidatedMutation> {
  return readMutation(value, {
    status,
    allowedStatusCodes: [202],
    action: expect.action,
    // A brand-new request is PENDING. Anything else is not the answer to this call.
    approvalStatus: ["PENDING"],
    emergency: expect.emergency,
    targetId: expect.targetId,
    requireExecuted: false,
  });
}

/**
 * AN APPROVED DECISION (200).
 *
 * The contract: approving executes immediately, so the response reports APPROVED and
 * carries an execution timestamp. 202 is explicitly refused — a 202 here would mean
 * the request is still pending while the UI said "approved and executed".
 */
export function checkApproved(
  value: unknown,
  status: number,
  expect: { approvalId?: string; action?: ApprovalAction } = {},
): Checked<ValidatedMutation> {
  return readMutation(value, {
    status,
    allowedStatusCodes: [200],
    approvalStatus: ["APPROVED"],
    approvalId: expect.approvalId,
    action: expect.action,
    requireExecuted: true,
  });
}

/**
 * A REJECTED DECISION (200).
 *
 * Rejection closes the request without executing it, so there is no execution
 * timestamp to require; requiring one would fail a correct response.
 */
export function checkRejected(
  value: unknown,
  status: number,
  expect: { action?: ApprovalAction; targetId?: string; approvalId?: string } = {},
): Checked<ValidatedMutation> {
  return readMutation(value, {
    status,
    allowedStatusCodes: [200],
    action: expect.action,
    approvalStatus: ["REJECTED"],
    targetId: expect.targetId,
    approvalId: expect.approvalId,
    requireExecuted: false,
  });
}

/**
 * A CANCELLED DECISION (200).
 *
 * `EXPIRED` is accepted alongside `CANCELLED` because a request can lapse between the
 * operator's click and the backend's write; both mean "no longer pending", which is
 * what the cancel was for.
 */
export function checkCancelled(
  value: unknown,
  status: number,
  expect: { approvalId?: string } = {},
): Checked<ValidatedMutation> {
  return readMutation(value, {
    status,
    allowedStatusCodes: [200],
    approvalStatus: ["CANCELLED", "EXPIRED"],
    approvalId: expect.approvalId,
    requireExecuted: false,
  });
}
