/**
 * THE MUTATION INTENT LIFECYCLE.
 *
 * Round 2 corrected `useIdempotency()`, which minted a key from the intent's
 * identity — but the components around it still THREW THE INTENT AWAY at the two
 * moments it matters most:
 *
 *   • On an uncertain outcome (timeout, 5xx, lost response) the dialogs cleared the
 *     key and closed. The next attempt minted a NEW key, which the backend correctly
 *     treats as a DIFFERENT request. If the first request had in fact been applied,
 *     the operator had just made the change twice.
 *   • On a definitive failure (422, 403) the key was also cleared, which is harmless
 *     but made the two cases indistinguishable in the UI.
 *
 * A key is only safe to discard when we KNOW what happened to the request. This
 * module is that knowledge, expressed as data rather than as ad-hoc state in three
 * components, so it can be tested without a browser and reviewed in one place.
 *
 * THE RULES, STATED ONCE
 * ----------------------
 *  1. A new user intent gets a new key.
 *  2. The SAME intent, retried after an UNCERTAIN outcome, keeps the SAME key AND
 *     the SAME body. That is what makes the retry a replay.
 *  3. A different operation, target, version or body is a different intent and gets
 *     a different key. Reusing a key across intents is a 422 and, worse, hides a
 *     real second change.
 *  4. An intent with an UNCERTAIN result may not be replaced. Resolving it is the
 *     only way forward: either the backend can be asked what happened (refetch), or
 *     the same intent is retried with the same key.
 *  5. A definitive failure frees the intent, because the backend said it did not
 *     happen.
 *  6. A confirmed success frees the intent, because it is done.
 *  7. Only one submission of an intent runs at a time.
 *
 * Everything here is pure. No React, no fetch, no clock, no randomness that the
 * caller cannot inject. `a2-idempotency.behavior.mjs` exercises it directly.
 */

/** How a response came back. The distinction that decides whether a key is free. */
export type OutcomeClass =
  /** The backend answered definitively. The operation did or did not happen, and we know which. */
  | "confirmed"
  /** The backend answered definitively that the request was refused and nothing changed. */
  | "rejected"
  /** No answer, a truncated answer, or a 5xx. THE REQUEST MAY HAVE BEEN APPLIED. */
  | "uncertain";

/** The identity of one user intent. A change to any field is a different intent. */
export type MutationIntent = {
  /** The operation id, e.g. `staffSuspend`. */
  readonly operation: string;
  /** The record this intent is against. */
  readonly targetId: string;
  /** The record version the operator reviewed. NOT the version after a refetch. */
  readonly targetVersion: number;
  /** The EXACT body text that will be sent. Byte-identical or it is a new intent. */
  readonly bodyText: string;
};

export type IntentPhase =
  /** Nothing in flight, nothing unresolved. */
  | "idle"
  /** A submission is running. A second one must be refused. */
  | "in-flight"
  /** An attempt ended uncertainly. The intent is HELD until resolved. */
  | "uncertain";

export type IntentState = {
  readonly phase: IntentPhase;
  readonly key: string | null;
  readonly intent: MutationIntent | null;
  /** How many times this exact intent has been sent. Informational; shown to the operator. */
  readonly attempts: number;
};

export const IDLE: IntentState = { phase: "idle", key: null, intent: null, attempts: 0 };

/**
 * Two intents are the same intent only if all four identity fields are identical.
 *
 * `bodyText` is compared as a STRING, not as parsed JSON. Two bodies that differ only
 * in key order are different bytes, and the backend digests the bytes; treating them
 * as equivalent here would produce a replay the backend refuses, or worse, a
 * `SIGNATURE_BODY_MISMATCH` if the step-up was bound to the other ordering.
 */
export function sameIntent(a: MutationIntent, b: MutationIntent): boolean {
  return (
    a.operation === b.operation &&
    a.targetId === b.targetId &&
    a.targetVersion === b.targetVersion &&
    a.bodyText === b.bodyText
  );
}

export type BeginResult =
  | { readonly ok: true; readonly state: IntentState }
  | { readonly ok: false; readonly reason: "held" | "in-flight"; readonly state: IntentState };

/**
 * Opens an intent, or refuses and explains why.
 *
 * The refusal is the point. A caller that cannot distinguish "allowed" from "refused"
 * will clear the held state and start a second change — which is precisely the defect
 * this module exists to make impossible.
 */
export function beginIntent(
  state: IntentState,
  intent: MutationIntent,
  mintKey: () => string,
): BeginResult {
  if (state.phase === "in-flight") return { ok: false, reason: "in-flight", state };

  /*
   * A HELD (uncertain) intent is only released by resolving it. Two cases let a new
   * intent through, and both are required:
   *
   *   • the operator is retrying the SAME intent — then the key is REUSED, and the
   *     retry is a replay rather than a second change;
   *   • the operator has changed the target to a different RECORD. They are looking
   *     at something else now; holding a key against a record they are no longer
   *     acting on would trap them. A changed VERSION of the same record does NOT
   *     release it: that means the record moved underneath an unresolved intent, and
   *     the correct move is to refetch, not to mint a second key.
   */
  if (state.phase === "uncertain" && state.intent) {
    if (sameIntent(state.intent, intent)) {
      return { ok: true, state: { ...state, phase: "in-flight", attempts: state.attempts + 1 } };
    }
    if (state.intent.targetId !== intent.targetId) {
      return { ok: true, state: { phase: "in-flight", key: mintKey(), intent, attempts: 1 } };
    }
    return { ok: false, reason: "held", state };
  }

  // idle → new intent → new key.
  return { ok: true, state: { phase: "in-flight", key: mintKey(), intent, attempts: 1 } };
}

/**
 * Records how an attempt ended.
 *
 * This is the whole correction: `uncertain` HOLDS the key and the body; only a
 * definitive outcome releases them.
 */
export function settleIntent(state: IntentState, outcome: OutcomeClass): IntentState {
  switch (outcome) {
    case "uncertain":
      // The key and intent are KEPT. `phase: "uncertain"` is what makes the UI block
      // a fresh attempt and offer a refetch instead.
      return { ...state, phase: "uncertain" };
    case "confirmed":
    case "rejected":
      // Definitive. Nothing is unresolved, so nothing is held.
      return IDLE;
  }
}

/**
 * Releases a held intent WITHOUT resolving it.
 *
 * Only correct after an authoritative refetch has told us the true state of the
 * record. Calling it on a timeout would discard the only thing preventing a
 * duplicate, so it is deliberately a separate, explicitly-named operation rather
 * than a flag on `settleIntent`.
 */
export function releaseAfterRefetch(): IntentState {
  return IDLE;
}

/**
 * Whether a duplicate submission must be blocked right now.
 *
 * Both an in-flight attempt and a held intent block. The second is the one round 2
 * missed.
 */
export function blocksSubmission(state: IntentState): { blocked: boolean; reason: string | null } {
  if (state.phase === "in-flight") {
    return { blocked: true, reason: "This request is already being sent. Wait for it to finish." };
  }
  if (state.phase === "uncertain") {
    return {
      blocked: true,
      reason:
        "The previous attempt's outcome is unknown. Reload the record to see whether it was applied before trying again — sending it twice would apply it twice.",
    };
  }
  return { blocked: false, reason: null };
}

/**
 * Classifies an HTTP status into an outcome class.
 *
 * The line is drawn at "could this have been applied?":
 *
 *   2xx                      → confirmed
 *   4xx                      → rejected  (the backend read the request and refused it)
 *   409 on a stale version   → rejected  (definitively not applied)
 *   429                      → rejected  (definitively not applied; throttled)
 *   5xx                      → UNCERTAIN (may have been applied before failing)
 *   0 / no response          → UNCERTAIN
 *
 * A 409 is `rejected` and not `uncertain` because the contract's conflict codes are
 * returned before any write. A 5xx is uncertain because the failure may occur after
 * the write committed — that is the entire reason idempotency exists.
 */
export function classifyOutcome(status: number): OutcomeClass {
  if (status >= 200 && status < 300) return "confirmed";
  if (status >= 500) return "uncertain";
  if (status === 0) return "uncertain";
  return "rejected";
}

/**
 * The message to show after a settled attempt.
 *
 * Round 2 reported "Request cancelled" for a cancellation that came back EXPIRED.
 * A status is not a success, and the copy has to say which one happened.
 */
export function describeSettlement(
  operation: string,
  outcome: OutcomeClass,
  status: number,
): { tone: "success" | "warning" | "error"; text: string } {
  if (outcome === "confirmed") {
    return { tone: "success", text: `${humanize(operation)} was accepted by the backend.` };
  }
  if (outcome === "uncertain") {
    return {
      tone: "warning",
      text: `${humanize(operation)} may or may not have been applied — the response was lost. Reload the record to see its current state before retrying.`,
    };
  }
  return { tone: "error", text: `${humanize(operation)} was refused (HTTP ${status}). Nothing was changed.` };
}

function humanize(operation: string): string {
  return operation.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
}

/**
 * A cancellation's outcome is NOT just success/failure: the approval may have moved
 * to a state that makes "cancelled" the wrong word.
 *
 * CANCELLED  the maker withdrew it.       → success
 * EXPIRED    it timed out before we asked. → not our cancellation
 * STALE      someone else changed it first. → not our cancellation
 * APPROVED   it was decided.               → we were too late
 * REJECTED   it was refused by a checker.  → we were too late
 */
export function describeCancellationResult(
  resultStatus: string | null,
  requestedCancel: boolean,
): { tone: "success" | "warning" | "error"; text: string } | null {
  if (!requestedCancel) return null;
  switch (resultStatus) {
    case "CANCELLED":
      return { tone: "success", text: "Request cancelled. It is withdrawn and no checker can act on it." };
    case "EXPIRED":
      return { tone: "warning", text: "This request had already expired before the cancellation arrived, so it was not cancelled by you. It can no longer be acted on." };
    case "STALE":
      return { tone: "warning", text: "This request had already gone stale, so the cancellation did not apply. Reload to see its current state." };
    case "APPROVED":
      return { tone: "error", text: "This request was approved before the cancellation arrived. It is no longer cancellable." };
    case "REJECTED":
      return { tone: "error", text: "This request was rejected by a checker before the cancellation arrived. It is no longer cancellable." };
    case "PENDING":
      return { tone: "warning", text: "The request is still pending — the cancellation was not applied." };
    default:
      return { tone: "warning", text: "The request's state after the cancellation is unclear. Reload the record to see the authoritative state." };
  }
}
