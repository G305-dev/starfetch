/**
 * THE SUBMISSION GUARD — in-flight ownership for A3 mutations.
 *
 * ===========================================================================
 * THE DEFECT THIS REPLACES (Round 3)
 * ===========================================================================
 * `useA3Mutation` disabled its button with `phase === "submitting"`, and that is a
 * REACT STATE value. Setting state does not take effect until React re-renders, so
 * between the first click and the re-render a second click sees the OLD phase — still
 * `idle` — and starts a second submission. Two clicks 20ms apart produced two
 * concurrent requests. The ledger's `claimKey` made them share an idempotency key, so
 * the backend would collapse them if it received them; but the frontend still SENT
 * two requests, and if the first had settled the key before the second claimed, the
 * second would be a genuinely new request. That is the concurrency the brief forbids.
 *
 * The same gap let a LATE response settle a NEWER intent: submit A, open another
 * record, submit B, then A's slow 202 arrives and calls `setPhase("submitted")` and
 * `settleKey` — on B's ledger. A response must be able to settle only the submission
 * that produced it.
 *
 * ===========================================================================
 * THE MODEL
 * ===========================================================================
 * Every submission takes a TICKET. A ticket carries:
 *
 *   owner      a monotonically increasing number, unique per submission attempt in a
 *              mounted component. Comparing owners is how a late response is
 *              recognised as stale — NOT by comparing fingerprints, because a delayed
 *              response for a DIFFERENT intent is the dangerous case and fingerprints
 *              would differ by construction.
 *   key        the idempotency key this attempt was authorised to send.
 *   fingerprint what was submitted, kept so a retry can be proven byte-identical.
 *
 * The guard refuses a `begin` while `inFlight` is non-null. THE CHECK IS SYNCHRONOUS
 * and reads a ref, not state, so it cannot be missed by a click that lands before React
 * has re-rendered. That is the whole fix for duplicate submission.
 *
 * A response is accepted only if `ownsResponse(state, ticket)`. Once `cancel` or
 * `abandon` clears `inFlight`, or a newer `begin` replaces it, every older ticket is
 * stale and its response is DISCARDED — not settled, not rendered, not retried.
 *
 * ===========================================================================
 * WHY A PURE MODULE
 * ===========================================================================
 * Same reason as the ledger and the step-up guards: a protection that can only be
 * exercised by mounting a component and hoping the timing works is a protection that
 * regresses. `tests/a3/a3-submission-guard.test.mjs` drives the full state space
 * directly, including the interleavings that are hard to produce in a browser, and
 * `tests/a3/a3-mutation-hook.test.mjs` then drives the REAL hook for the interleavings
 * that are easy to produce.
 */

import type { IntentFingerprint } from "./a3-intent-ledger";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The right to send exactly one request, and to settle exactly that one. */
export type SubmissionTicket = {
  /** Unique per attempt; monotonic. The identity of the submission. */
  readonly owner: number;
  /** The idempotency key this attempt must send. Never re-minted by this module. */
  readonly key: string;
  /** What is being submitted, so a retry can be proven identical. */
  readonly fingerprint: IntentFingerprint;
  /** True when this attempt reuses a key the ledger already held. */
  readonly isRetry: boolean;
};

export type GuardState = {
  /** The one submission currently allowed to send, or null. */
  readonly inFlight: SubmissionTicket | null;
  /** The owner number to hand to the NEXT submission. */
  readonly nextOwner: number;
  /** How many submissions were refused because one was already in flight. */
  readonly suppressed: number;
};

export const IDLE_GUARD: GuardState = { inFlight: null, nextOwner: 1, suppressed: 0 };

export type BeginResult =
  | { readonly ok: true; readonly ticket: SubmissionTicket; readonly state: GuardState }
  | { readonly ok: false; readonly reason: string; readonly state: GuardState };

// ---------------------------------------------------------------------------
// Beginning
// ---------------------------------------------------------------------------

/**
 * Take a ticket for a submission, or be refused because one is already in flight.
 *
 * THE REFUSAL IS THE FEATURE. A caller that is refused must not send anything and must
 * not create a second key — the request it wanted is already on its way.
 *
 * `key` and `isRetry` come from the LEDGER, not from here: this module decides WHO may
 * send, the ledger decides WHAT key they send. Keeping those separate is what makes
 * "no automatic resubmission" enforceable — there is no code path in this module that
 * can invent a key or resend a request.
 */
export function beginSubmission(
  state: GuardState,
  key: string,
  fingerprint: IntentFingerprint,
  isRetry: boolean,
): BeginResult {
  if (state.inFlight) {
    return {
      ok: false,
      reason:
        "A submission for this console is already in progress. Wait for it to finish — sending again would create a second request.",
      state: { ...state, suppressed: state.suppressed + 1 },
    };
  }

  const ticket: SubmissionTicket = { owner: state.nextOwner, key, fingerprint, isRetry };
  return {
    ok: true,
    ticket,
    state: { inFlight: ticket, nextOwner: state.nextOwner + 1, suppressed: state.suppressed },
  };
}

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

/**
 * May this ticket's response be applied to the UI and the ledger?
 *
 * False for a ticket that was abandoned (cancel/close/navigation), superseded by a
 * newer submission, or already settled. A false answer means the caller must DISCARD
 * the response silently: no setState, no settleKey, no error banner, no retry.
 */
export function ownsResponse(state: GuardState, ticket: SubmissionTicket): boolean {
  return state.inFlight !== null && state.inFlight.owner === ticket.owner;
}

/**
 * Release the ticket after a definitive or uncertain outcome has been recorded.
 *
 * Releasing is idempotent and only affects the OWNING ticket: if a newer submission has
 * already taken over, an old release does nothing. That ordering is what stops a slow
 * response from clearing the guard for the request the operator is actually waiting on.
 */
export function endSubmission(state: GuardState, ticket: SubmissionTicket): GuardState {
  if (!ownsResponse(state, ticket)) return state;
  return { ...state, inFlight: null };
}

/**
 * Abandon the in-flight submission unconditionally.
 *
 * Used by cancel, by closing the dialog, and on unmount. The request may still be in
 * the air; that is exactly why the ticket is invalidated rather than forgotten — the
 * response, when it arrives, is recognised as belonging to an abandoned attempt and is
 * dropped instead of re-opening a dialog the operator has closed.
 *
 * NOTE WHAT THIS DOES NOT DO. It does not cancel the HTTP request (the browser may have
 * already sent it) and it does not release the ledger key. An abandoned request may
 * have been applied, so its key must stay held; dropping it here would let the next
 * attempt send a second request for something that already happened.
 */
export function abandonSubmission(state: GuardState): GuardState {
  if (!state.inFlight) return state;
  return { ...state, inFlight: null };
}

/**
 * Whether an uncertain outcome still needs reconciliation before the operator may
 * repeat the operation.
 *
 * The brief forbids automatic resubmission and requires reconciliation first. This
 * predicate is what the UI reads to show "check before retrying" instead of a plain
 * retry button.
 */
export function needsReconciliation(phase: string, hasUnresolved: boolean): boolean {
  return phase === "uncertain" || hasUnresolved;
}
