/**
 * RECONCILING A MUTATION WHOSE OUTCOME WAS NEVER OBSERVED.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A MODULE AND NOT A FEW `setState` CALLS
 * ---------------------------------------------------------------------------
 * Round 5 shipped two reconciliation flows that looked alike and were not:
 *
 *     onReloadDecision={() => { setDecisionUncertain(false); refreshAll(); }}
 *
 * That line clears the restriction SYNCHRONOUSLY, before a request has even been
 * issued — let alone validated. If the refetch fails, or returns another record, or
 * returns a body the validator refuses, the Approve/Reject buttons come back on an
 * approval whose state is still unknown. That is the defect the reviewer described.
 *
 * The decision rules are therefore extracted here, where they are:
 *
 *   • pure, so they can be tested against every branch without a browser;
 *   • shared by the cancellation and decision flows, so the two cannot drift;
 *   • explicit about the ONE distinction that matters most:
 *
 *         A PENDING response is NOT proof that an earlier decision did not execute.
 *
 *     A cancellation and a decision are asymmetric in exactly this way. Cancellation
 *     has no replay protection and its only effect is to move the request OUT of
 *     PENDING, so a refetch that still says PENDING is authoritative evidence the
 *     cancel did not apply and it is safe to offer it again. A decision (approve or
 *     reject) EXECUTES the request; a request that is still PENDING does not tell you
 *     whether an earlier approve is what failed or what is still in flight, and
 *     re-offering the button invites a second decision against the same request.
 *     So for a decision, PENDING leaves the question open.
 *
 * ---------------------------------------------------------------------------
 * WHAT "RESOLVED" MEANS
 * ---------------------------------------------------------------------------
 * Resolved means an authoritative response for THE EXACT approval has established
 * what the record now is. Only then may the restriction be lifted — and only for
 * that approval. Everything else keeps it, and every non-answer is a distinct
 * reason so the operator is told which one happened rather than "try again".
 */

/** Terminal approval statuses. Each establishes an outcome without ambiguity. */
const TERMINAL_APPROVAL_STATUSES = new Set([
  "APPROVED",
  "REJECTED",
  "CANCELLED",
  "EXPIRED",
  "STALE",
]);

/**
 * Approval statuses that are *not* evidence about an earlier mutation.
 *
 * `PENDING` is the important one. It means "not decided yet", which is equally
 * consistent with "the earlier attempt never ran" and "the earlier attempt is still
 * being processed". It cannot distinguish them, so it cannot resolve anything.
 */
const NON_DECIDING_APPROVAL_STATUSES = new Set(["PENDING"]);

export type ReconciliationReason =
  /** The operator moved to another record while this was in flight. */
  | "superseded"
  /** The refetch threw, returned no body, or the body failed validation. */
  | "failed"
  /** The response describes a DIFFERENT approval. Never adopt it. */
  | "wrong-id"
  /** The body has no usable status. A malformed response may follow an executed write. */
  | "malformed"
  /** Still PENDING: consistent with both outcomes, so it decides nothing. */
  | "pending"
  /** A terminal status for the exact approval. The outcome is now known. */
  | "definitive";

export type ReconciliationOutcome = {
  /** Whether the restriction may be lifted for this approval. */
  readonly resolved: boolean;
  readonly reason: ReconciliationReason;
  /** The status the refetch established, when it established one. */
  readonly status: string | null;
  /** Whether the operator should be told this specific thing went wrong. */
  readonly message: string | null;
};

/** The shape of the facts the caller has after attempting a refetch. */
export type RefetchFacts = {
  /** The approval this reconciliation is ABOUT — captured before the request. */
  readonly requestedId: string;
  /** The approval selected NOW, which may have changed while the request ran. */
  readonly selectedId: string | null;
  /** Whether the refetch completed without throwing. */
  readonly ok: boolean;
  /** The returned body, or null when there was none. */
  readonly body: unknown;
};

/**
 * Decide whether an uncertain outcome has been reconciled.
 *
 * The ORDER of these checks is deliberate and is itself a security property:
 *
 *   1. SUPERSEDED first. If the selection moved, no fact about this response is
 *      usable for the current view, and a late response for approval A must never
 *      overwrite approval B.
 *   2. FAILED second, so a thrown error can never fall through to a "resolved".
 *   3. WRONG-ID third — before reading the status, because the status of a
 *      different approval says nothing about this one.
 *   4. MALFORMED fourth. A body that fails to parse may well follow an executed
 *      write, so it must leave the question OPEN rather than be treated as "no".
 *   5. PENDING fifth: explicitly non-deciding.
 *   6. Only a terminal status for the exact approval resolves it.
 */
export function reconcileUncertain(facts: RefetchFacts): ReconciliationOutcome {
  if (facts.selectedId !== facts.requestedId) {
    return {
      resolved: false,
      reason: "superseded",
      status: null,
      message: null,
    };
  }

  if (!facts.ok || facts.body === null || facts.body === undefined) {
    return {
      resolved: false,
      reason: "failed",
      status: null,
      message:
        "The request could not be reloaded, so its state is still unknown. The action stays blocked until it can be read.",
    };
  }

  const body = facts.body as { id?: unknown; status?: unknown };
  const returnedId = typeof body.id === "string" ? body.id : null;

  /*
   * A RESPONSE ABOUT A DIFFERENT APPROVAL IS REFUSED, NOT ADOPTED.
   *
   * This is the guard against a delayed response for approval A landing while
   * approval B is on screen. It is checked against the REQUESTED id, not the
   * selected one, so that "the selection moved" and "the server answered about
   * something else" are reported as the two different faults they are.
   */
  if (returnedId !== facts.requestedId) {
    return {
      resolved: false,
      reason: "wrong-id",
      status: null,
      message:
        "The reloaded request did not match the one that was being acted on, so nothing has been assumed. Reload it again to see its real state.",
    };
  }

  const status = typeof body.status === "string" ? body.status : null;
  if (!status) {
    return {
      resolved: false,
      reason: "malformed",
      status: null,
      message:
        "The reloaded request did not report a usable status, so its state is still unknown. It stays blocked until it can be read properly.",
    };
  }

  if (NON_DECIDING_APPROVAL_STATUSES.has(status)) {
    return {
      resolved: false,
      reason: "pending",
      status,
      message:
        "This request is still pending. That does not show whether the earlier attempt was applied, so the action stays blocked — a second decision on the same request could execute it twice.",
    };
  }

  if (TERMINAL_APPROVAL_STATUSES.has(status)) {
    return { resolved: true, reason: "definitive", status, message: null };
  }

  /*
   * An UNRECOGNISED status is treated as malformed rather than terminal. The enum is
   * closed in the contract; a value outside it means the body is not one this client
   * understands, and guessing that it means "finished" is how a UI ends up offering
   * an action against a record it cannot describe.
   */
  return {
    resolved: false,
    reason: "malformed",
    status,
    message:
      "The reloaded request reported a status this portal does not recognise, so its state has not been assumed. Reload it again before acting.",
  };
}

/**
 * Whether a CANCELLATION may be offered again after a reconciliation.
 *
 * Distinct from the decision rule above, and deliberately so:
 *
 *   • cancellation is re-offered ONLY when the authoritative record is PENDING and
 *     the backend still says `viewer.canCancel` — the cancel demonstrably did not
 *     apply, and there is no replay protection to worry about;
 *   • a terminal status means there is nothing left to cancel, so the button goes
 *     away and the operator is told what the record became.
 *
 * Returns `null` when the record has moved on (nothing to re-offer) and the status
 * to report, or `"PENDING"` when the button may come back.
 */
export function cancellationAfterReconcile(
  outcome: ReconciliationOutcome,
  canCancel: boolean,
): { reoffer: boolean; status: string | null } {
  /*
   * PENDING IS AN ANSWER FOR A CANCELLATION, even though `resolved` is false.
   *
   * `reconcileUncertain` deliberately reports PENDING as unresolved, because for a
   * DECISION it decides nothing. For a CANCELLATION it decides everything: the only
   * effect of a cancel is to move the request out of PENDING, so an authoritative
   * PENDING proves the cancel did not apply and it is safe to offer again. Returning
   * early on `!resolved` collapsed that distinction and left the button hidden after
   * the one refetch that should have restored it.
   */
  if (outcome.reason === "pending" && outcome.status === "PENDING") {
    return { reoffer: canCancel, status: "PENDING" };
  }
  if (!outcome.resolved) return { reoffer: false, status: null };
  return { reoffer: false, status: outcome.status };
}

/**
 * Whether a DECISION may be offered again after a reconciliation.
 *
 * It may not, on the strength of a refetch alone — and that is the whole point of
 * item 1. Even a terminal status only tells us what the record now is; it does not
 * prove who made it so. Approving a request that an earlier approve already executed
 * is exactly the double-application this integration exists to prevent.
 *
 * The operator is not trapped: the restriction is lifted for THIS approval, and any
 * future decision claims a normal fresh intent. What is forbidden is resuming the
 * SAME unresolved intent by minting a key for it.
 */
export function decisionAfterReconcile(outcome: ReconciliationOutcome): {
  liftRestriction: boolean;
  status: string | null;
} {
  if (!outcome.resolved) return { liftRestriction: false, status: outcome.status };
  return { liftRestriction: true, status: outcome.status };
}
