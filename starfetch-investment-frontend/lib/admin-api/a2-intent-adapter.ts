/**
 * THE MUTATION-INTENT ADAPTER.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS
 * ---------------------------------------------------------------------------
 * Round 3 had a correct state machine (`a2-idempotency.ts`) wrapped in an incorrect
 * adapter. The adapter lived inside a React hook, so its decision logic could only be
 * reached through a mounted component — which meant no behavioural test could prove
 * the one thing that mattered:
 *
 *     a refused intent must not yield a key, and must not reach the BFF.
 *
 * The hook exposed a `keyFor(intent): string` shim whose refusal path was:
 *
 *     if (result.ok === false) return current.key ?? newIdempotencyKey();
 *
 * A `string` return type has nowhere to put "no". So a refusal became either the
 * HELD key (replaying a different operation's request) or a FRESH key (a brand-new
 * mutation). Both defeat the protection the state machine had just applied. The
 * reviewer's finding was structural, not incidental: the adapter's contract was
 * wrong, and the type system enforced the wrong contract.
 *
 * The decision logic is therefore lifted out of React into this pure function. It
 * takes state in, returns state plus either a key or a refusal, and has no way to
 * hand back a key when it refuses — the type says so. `useIdempotency` in `A2UI.tsx`
 * is now a thin wrapper that stores the state and calls this. That makes the adapter
 * directly testable, and `tests/a2/intent-adapter.behavior.mjs` does exactly that.
 *
 * ---------------------------------------------------------------------------
 * THE GUARANTEE
 * ---------------------------------------------------------------------------
 *   • A distinct intent receives a fresh key.
 *   • The exact same intent, retried while held, reuses the ORIGINAL key (a replay).
 *   • An unresolved intent cannot silently become a different request.
 *   • A refused claim returns NO key at all, so a caller cannot send anything.
 *   • A different TARGET releases the hold (the operator moved to another record).
 *   • A changed VERSION of the same target does NOT release it: the record moved
 *     underneath an unresolved intent, and the answer is to refetch, not to mint a
 *     second key.
 */
import {
  IDLE,
  beginIntent,
  sameIntent,
  settleIntent,
  type IntentState,
  type MutationIntent,
  type OutcomeClass,
} from "./a2-idempotency";

/**
 * THE IMMUTABLE IDENTITY OF ONE RESERVED REQUEST.
 *
 * ---------------------------------------------------------------------------
 * WHY A RESERVATION OBJECT EXISTS
 * ---------------------------------------------------------------------------
 * The hook used to settle with `settleIntent(ref.current, outcome)`. `ref.current` is
 * MUTABLE and it is shared: while request A for staff A is in flight, the operator can
 * open staff B, and `ref.current` becomes B's claim. When A's response finally arrived,
 * the settle was applied to whatever `ref.current` happened to hold — so a *confirmed*
 * A could clear B's entry, and an *uncertain* A could mark B unresolved. Worse, a late
 * "confirmed" for A could delete the entry belonging to a NEWER request on A.
 *
 * A reservation is captured at claim time and never changes. It carries everything
 * needed to settle its own request without consulting any current selection:
 *
 *   • the exact operation, target, version and body that were claimed;
 *   • the key that was minted (or reused, for a replay);
 *   • `isRetry`, which distinguishes a REPLAY of an unresolved intent from a genuinely
 *     new request — the two need opposite treatment when a step-up is abandoned;
 *   • `seq`, a monotonic stamp used to tell an old request from a newer one on the same
 *     target, so settling the old one cannot remove the new one's entry.
 *
 * Nothing here is persisted; it lives and dies with the page.
 */
export type Reservation = {
  readonly operation: string;
  readonly targetId: string;
  readonly targetVersion: number;
  readonly bodyText: string;
  readonly key: string;
  /** True when this claim REUSED a held key, i.e. it is a replay of an unresolved intent. */
  readonly isRetry: boolean;
  /** Monotonic per-hook stamp. Higher means more recent. */
  readonly seq: number;
};

/** A claimed intent, or a refusal that carries no key. */
export type IntentClaim =
  | { ok: true; key: string; state: IntentState; reservation: Reservation }
  | { ok: false; reason: string; state: IntentState };

/**
 * Claim a key for this intent, or refuse.
 *
 * NOTE THE RETURN TYPE. The refusal branch has no `key` property. That is the whole
 * correction: a caller physically cannot obtain a key from a refused claim, so it
 * cannot send a protected mutation for an intent the state machine declined.
 */
export function claimIntent(
  state: IntentState,
  intent: MutationIntent,
  mintKey: () => string,
  /** Monotonic stamp identifying this reservation among those for the same target. */
  seq = 0,
): IntentClaim {
  /*
   * `isRetry` is decided BEFORE the claim, from the state being claimed against: a
   * HELD intent with the identical identity means this claim reuses the original key.
   * That flag is what lets `abandonReservation` refuse to throw away an unresolved
   * mutation when the operator cancels the step-up on a retry.
   */
  /*
   * A DIFFERENT TARGET IS A DIFFERENT MUTATION, EVEN WHILE ONE IS IN FLIGHT.
   *
   * `beginIntent` refuses ANY claim while the state is `in-flight`, which is correct
   * for one record and wrong across records. The hook stops showing a record the
   * operator has left — deliberately, so `resumeFor` can restore what that record owes —
   * so a single in-flight request for A otherwise made EVERY other record unactionable
   * until its response arrived, and a response that never comes blocks the portal.
   *
   * A different `targetId` carries no idempotency ambiguity: it cannot share a key, cannot
   * replay the other request, and cannot produce a second change to the same record. It
   * is therefore claimed against an idle state, under a NEW key. The in-flight request
   * for A is untouched and still settles through its own reservation.
   */
  const isDifferentTarget = state.intent !== null && state.intent.targetId !== intent.targetId;

  const isRetry = state.phase === "uncertain" && state.intent !== null && sameIntent(state.intent, intent);
  const base: IntentState = isDifferentTarget ? IDLE : state;
  const result = beginIntent(base, intent, mintKey);
  if (result.ok === false) {
    /*
     * THE REFUSAL IS PROPAGATED, NOT PAPERED OVER.
     *
     * The state is returned UNCHANGED — the held intent, its original key and its
     * exact body all survive. That is what lets the operator reconcile the earlier
     * attempt (refetch, then retry the same intent as a replay) instead of losing
     * track of a mutation that may already have been applied.
     */
    return {
      ok: false,
      reason: refusalReason(result.reason),
      state: result.state,
    };
  }
  return {
    ok: true,
    key: result.state.key as string,
    state: result.state,
    reservation: {
      operation: intent.operation,
      targetId: intent.targetId,
      targetVersion: intent.targetVersion,
      bodyText: intent.bodyText,
      key: result.state.key as string,
      isRetry,
      seq,
    },
  };
}

/**
 * The sentence shown when a claim is refused.
 *
 * Held and in-flight are different situations and get different advice. Both are
 * deliberate dead ends for THIS attempt: the operator is told to reconcile, never
 * told to "try again", because trying again is what causes the double application.
 */
function refusalReason(reason: string): string {
  if (reason === "in-flight") {
    return "This request is already being sent. Wait for it to finish before starting another.";
  }
  if (reason === "held") {
    return "An earlier attempt on this record has not been confirmed — its outcome is unknown. Reload the record to see whether it was applied before trying again; sending it twice would apply it twice.";
  }
  return "This request cannot be sent yet.";
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * PER-TARGET INTENT RETENTION
 * ─────────────────────────────────────────────────────────────────────────────
 * The hook holds ONE `IntentState`. That is correct while the operator stays on one
 * record, and wrong the moment they switch: an unresolved intent for staff A would be
 * overwritten by a new intent for staff B, and A's request — which may already have
 * been applied — would be forgotten entirely. Switching back to A would then mint a
 * fresh key and re-submit it as a second change.
 *
 * `IntentLedger` keeps the unresolved intent for each target so that:
 *   • work on B never destroys A's pending reconciliation;
 *   • returning to A resumes A's intent, with its ORIGINAL key and exact body, so a
 *     retry is a replay rather than a new mutation;
 *   • a CONFIRMED or REJECTED outcome discards its entry, because there is nothing
 *     left to reconcile and retaining it would leak memory over a long session.
 *
 * Only unresolved intents are retained. Everything here lives in memory and dies with
 * the page — no key, body or step-up state is ever persisted.
 */
export class IntentLedger {
  private readonly byTarget = new Map<string, IntentState>();
  /**
   * THE RESERVATION EACH ENTRY BELONGS TO.
   *
   * Without this, settling an OLD request could remove a NEWER request's entry: both
   * live under the same target id, so a delete keyed only on the target cannot tell
   * them apart. An entry is now removed only by the reservation that created it.
   */
  private readonly owners = new Map<string, number>();

  /** The unresolved intent for a target, or IDLE when there is none. */
  stateFor(targetId: string): IntentState {
    return this.byTarget.get(targetId) ?? { phase: "idle", key: null, intent: null, attempts: 0 };
  }

  /**
   * Record the state produced by a claim or a settle, keyed by its OWN target.
   *
   * ---------------------------------------------------------------------------
   * THE DEFECT THIS REPLACES
   * ---------------------------------------------------------------------------
   * This used to resolve the key from `state.intent?.targetId` and return early when
   * that was absent:
   *
   *     const targetId = state.intent?.targetId;
   *     if (!targetId) return state;          // ← EVERY settled state dies here
   *     if (state.phase === "idle") { ... }   // ← therefore unreachable
   *
   * `settleIntent("confirmed")` and `settleIntent("rejected")` both return `IDLE`,
   * whose `intent` is `null`. So the "delete the entry" branch could never run. A
   * confirmed or definitively rejected request left its entry in the ledger forever,
   * and because `beginIntent` sees `phase: "uncertain"` on that stale entry, the
   * target stayed permanently blocked: the operator could never act on that record
   * again in the same session. The stale entry was also resurrected by `resumeFor`
   * every time they returned to the record.
   *
   * The fix is to take the target from the CALLER, who always knows which record it
   * is settling, and to fall back to the state's own intent.
   *
   * ---------------------------------------------------------------------------
   * WHY A SETTLED ENTRY MAY NOT BE RESURRECTED
   * ---------------------------------------------------------------------------
   * Once an entry is deleted, `stateFor` returns IDLE and `resumeFor` restores
   * nothing. There is deliberately no "remember it was settled" tombstone: an entry
   * that exists is an entry that still owes reconciliation, and that is the only
   * invariant the rest of the code relies on. Adding a second kind of entry would
   * mean every reader had to distinguish them, which is how the original bug got in.
   */
  record(state: IntentState, targetId?: string, seq?: number): IntentState {
    /*
     * A SETTLE REMOVES ITS EXACT ENTRY, and it must do so by target rather than by
     * phase. `idle` is the settled state, so "idle means delete" is the right rule —
     * it just needs a target to delete, which the old code never had.
     */
    if (state.phase === "idle") {
      const settled = targetId ?? state.intent?.targetId;
      if (!settled) return state;
      /*
       * OWNERSHIP CHECK. A settle that names a target but belongs to an OLDER
       * reservation must not evict the entry a NEWER one installed. `seq` is only
       * compared when both sides carry one, so callers that do not track reservations
       * keep the previous behaviour.
       */
      if (seq !== undefined) {
        const owner = this.owners.get(settled);
        if (owner !== undefined && owner > seq) return state; // newer entry wins
      }
      this.byTarget.delete(settled);
      this.owners.delete(settled);
      return state;
    }

    const key = targetId ?? state.intent?.targetId;
    if (!key) return state;
    this.byTarget.set(key, state);
    if (seq !== undefined) this.owners.set(key, seq);
    return state;
  }

  /** The reservation stamp that currently owns a target's entry, if any. */
  ownerOf(targetId: string): number | undefined {
    return this.owners.get(targetId);
  }

  /**
   * Rule an unresolved entry out FOR ONE TARGET, by recording an explicit resolution.
   *
   * Called only after an authoritative response has established what happened — a
   * validated refetch, or a response that proves the operation ran. It is a delete,
   * not a flag: see the note above on tombstones.
   */
  settle(targetId: string, seq?: number): boolean {
    /*
     * Scoped, and ownership-aware. Returns whether an entry was actually removed, so a
     * caller can tell "this was still outstanding" from "something newer replaced it".
     */
    if (seq !== undefined) {
      const owner = this.owners.get(targetId);
      if (owner !== undefined && owner > seq) return false;
    }
    const existed = this.byTarget.delete(targetId);
    this.owners.delete(targetId);
    return existed;
  }

  /** Targets currently holding an unresolved intent. Reported to the operator. */
  unresolvedTargets(): string[] {
    return [...this.byTarget.entries()]
      .filter(([, state]) => state.phase === "uncertain")
      .map(([targetId]) => targetId);
  }

  /**
   * Whether a specific target still owes reconciliation.
   *
   * `in-flight` counts. A request that is still being sent has not been settled
   * either, and treating it as clear would let a second one start concurrently.
   */
  isUnresolved(targetId: string): boolean {
    return this.byTarget.has(targetId);
  }

  /** The phase retained for a target, for tests and diagnostics. */
  phaseFor(targetId: string): string {
    return this.byTarget.get(targetId)?.phase ?? "idle";
  }

  /** Test/recovery helper. Erases every retained intent. */
  clear(): void {
    this.byTarget.clear();
    this.owners.clear();
  }
}

/**
 * ===========================================================================
 * RESERVATION LIFECYCLE — THE DECISIONS THE HOOK MAKES
 * ===========================================================================
 *
 * The async decisions below were previously inlined in `useIdempotency`, where they
 * could only be reached through a mounted component with a live network. Three
 * defects lived in them, and none could be demonstrated directly:
 *
 *   • a settle wrote `ref.current` unconditionally, so a late response for A replaced
 *     B's active intent;
 *   • abandonment was decided from `phase`, which is `in-flight` from the moment a
 *     reservation is claimed — so an unsent reservation could never be released and
 *     the record stayed blocked forever;
 *   • nothing distinguished "reserved for a step-up" from "actually transmitted".
 *
 * These are the SAME state machine and the SAME reservation model; they are only
 * lifted out of the React closure so that a test can call them. The hook keeps no
 * parallel logic — it calls these and stores the result.
 */

/** How far a reservation has got. `reserved` has not left the browser. */
export type TransmissionPhase = "reserved" | "sent";

/**
 * IS THIS RESERVATION THE ONE THE PORTAL IS CURRENTLY SHOWING?
 *
 * Both facts must hold: the keys match, and the ledger's owner for that target is not
 * NEWER than this reservation. A response to a superseded request must not overwrite
 * its replacement.
 */
export function isActiveReservation(
  reservation: Reservation,
  visibleKey: string | null,
  ownerSeq: number | undefined,
): boolean {
  if (visibleKey !== reservation.key) return false;
  if (ownerSeq !== undefined && ownerSeq > reservation.seq) return false;
  return true;
}

/**
 * WHAT AN ABANDONMENT SHOULD DO.
 *
 *   released          — nothing was sent and nothing was owed: drop it.
 *   restored-uncertain— an UNSENT REPLAY of an unresolved intent: its key IS the
 *                       original's, so the original uncertainty is put back rather than
 *                       discarded, and the record stops looking stuck in `in-flight`.
 *   transmitted       — the bytes left: not ours to discard.
 */
export type AbandonDecision =
  | { action: "noop"; reason: "no-reservation" | "not-outstanding" }
  | { action: "transmitted" }
  | { action: "restored-uncertain" }
  | { action: "released" };

export function decideAbandonment(
  reservation: Reservation | undefined,
  phase: TransmissionPhase | undefined,
): AbandonDecision {
  if (!reservation) return { action: "noop", reason: "no-reservation" };
  if (phase === undefined) return { action: "noop", reason: "not-outstanding" };
  if (phase === "sent") return { action: "transmitted" };
  if (reservation.isRetry) return { action: "restored-uncertain" };
  return { action: "released" };
}

/**
 * WHAT A SETTLEMENT MAY WRITE.
 *
 *   state       — replace the visible intent (this reservation IS the active one).
 *   ledger-only — record the outcome against its OWN target and touch nothing visible
 *                 (a stale or superseded response).
 *
 * `uncertain` differs from `confirmed`/`rejected` only in whether the ledger entry is
 * kept, which `settleIntent` still decides. What this function decides is WHERE the
 * result may be written — the part that was missing.
 */
export type SettlementWrite =
  | { scope: "state"; next: IntentState; targetId: string; seq: number }
  | { scope: "ledger-only"; next: IntentState; targetId: string; seq: number };

export function decideSettlement(
  reservation: Reservation,
  outcome: OutcomeClass,
  opts: { visibleKey: string | null; ownerSeq: number | undefined; attempts: number },
): SettlementWrite {
  /*
   * Rebuilt FROM THE RESERVATION, never from the visible state: that is what stops a
   * late response for one request describing another. `settleIntent` remains the single
   * authority on what each outcome means.
   */
  const base: IntentState = {
    phase: "in-flight",
    key: reservation.key,
    intent: {
      operation: reservation.operation,
      targetId: reservation.targetId,
      targetVersion: reservation.targetVersion,
      bodyText: reservation.bodyText,
    },
    attempts: opts.attempts,
  };
  const next = settleIntent(base, outcome);
  const scope = isActiveReservation(reservation, opts.visibleKey, opts.ownerSeq)
    ? "state"
    : "ledger-only";
  return { scope, next, targetId: reservation.targetId, seq: reservation.seq };
}

/**
 * THE ORIGINAL UNCERTAIN STATE FOR A KEY, RESTORED WHEN AN UNSENT RETRY IS ABANDONED.
 *
 * The key and the exact body are preserved, so the record shows uncertainty (and a
 * supported retry is still a replay) instead of staying permanently `in-flight`.
 */
export function restoreUncertain(reservation: Reservation, attempts: number): IntentState {
  return settleIntent(
    {
      phase: "in-flight",
      key: reservation.key,
      intent: {
        operation: reservation.operation,
        targetId: reservation.targetId,
        targetVersion: reservation.targetVersion,
        bodyText: reservation.bodyText,
      },
      attempts,
    },
    "uncertain",
  );
}
