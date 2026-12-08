/**
 * STALE-RESPONSE PROTECTION, AS A TESTABLE PRIMITIVE.
 *
 * Round 2 added request-sequence guards to the MAIN staff and approval detail
 * loaders. The reviewer correctly found the dependent loaders — sessions, effective
 * permissions, history, role detail, role definition history, approval refetch —
 * still unprotected. Worse, the ad-hoc `let cancelled = false` closures used in
 * several places have a specific hole: they cancel on COMPONENT UNMOUNT but not on
 * TARGET CHANGE. Selecting staff member B while A's permissions request is still in
 * flight leaves A's sequence current, so A's permissions can land under B's header.
 *
 * This module makes the guard a value the caller must consult, rather than a closure
 * variable they have to remember to check. Two things are tracked:
 *
 *   • A MONOTONIC SEQUENCE per "slot" (one per resource type). Only the newest
 *     request for a slot may write.
 *   • The TARGET the response was requested for. A response whose target no longer
 *     matches the current selection is dropped even if it is the newest — because
 *     "newest" is not the same as "relevant".
 *
 * Pure. No React, no fetch. Deterministic, so the out-of-order tests are real.
 */

/** The loaders that need independent guards. One slot each, keyed by name. */
export type RequestSlot =
  | "staffDetail"
  | "staffSessions"
  | "staffEffectivePermissions"
  | "staffHistory"
  | "roleDetail"
  | "roleDefinitionHistory"
  | "approvalDetail"
  | "approvalRefetch"
  | "staffList"
  | "approvalList"
  | "securitySummary"
  | "securityEvents";

type Ticket = {
  readonly sequence: number;
  readonly targetId: string | null;
};

export type RaceGuard = {
  /**
   * Claims a ticket for a request. Call this BEFORE the fetch.
   *
   * `targetId` is the record the request is about. Pass `null` only for requests
   * with no target (a list, a summary).
   */
  claim(slot: RequestSlot, targetId: string | null): Ticket;
  /**
   * Whether a response may be written.
   *
   * Returns false when a newer request has been claimed for the slot, OR when the
   * caller's current selection no longer matches the ticket's target. Both must be
   * checked; the second is the one a sequence number alone cannot catch.
   */
  mayApply(slot: RequestSlot, ticket: Ticket, currentTargetId: string | null): boolean;
  /** Invalidates everything in flight for a slot — used when a dialog closes. */
  invalidate(slot: RequestSlot): void;
  /** Invalidates every slot — used when the operator navigates away. */
  invalidateAll(): void;
};

export function createRaceGuard(): RaceGuard {
  const sequence = new Map<RequestSlot, number>();
  const latest = new Map<RequestSlot, Ticket>();

  return {
    claim(slot, targetId) {
      const next = (sequence.get(slot) ?? 0) + 1;
      sequence.set(slot, next);
      const ticket: Ticket = { sequence: next, targetId };
      latest.set(slot, ticket);
      return ticket;
    },

    mayApply(slot, ticket, currentTargetId) {
      const newest = latest.get(slot);
      // A newer request superseded this one.
      if (!newest || newest.sequence !== ticket.sequence) return false;
      /*
       * The ticket recorded which record the response describes. If the operator has
       * since selected a different record, this response belongs to a record that is
       * no longer on screen. Applying it would show staff member A's sessions under
       * staff member B's name — the exact cross-record leak the reviewer described.
       */
      if (ticket.targetId !== currentTargetId) return false;
      return true;
    },

    invalidate(slot) {
      // Bumping the sequence makes every outstanding ticket stale.
      sequence.set(slot, (sequence.get(slot) ?? 0) + 1);
      latest.delete(slot);
    },

    invalidateAll() {
      for (const slot of [...sequence.keys()]) {
        sequence.set(slot, sequence.get(slot)! + 1);
      }
      latest.clear();
    },
  };
}

/**
 * An immutable snapshot of what the operator reviewed, for a sensitive dialog.
 *
 * The reviewer asked for "immutable target snapshots for sensitive dialogs". The
 * reason is concrete: a background refetch can replace the record object while a
 * confirmation dialog is open, and a dialog that reads `record.version` live will
 * then send a version the operator never saw — either failing as stale, or worse,
 * succeeding against a version whose contents they did not review.
 */
export type TargetSnapshot<T> = {
  readonly targetId: string;
  readonly version: number;
  readonly capturedAt: number;
  readonly value: Readonly<T>;
};

export function snapshotTarget<T extends { id: string; version: number }>(record: T, now: number): TargetSnapshot<T> {
  /*
   * A shallow copy with the identity fields frozen in place. Deep-freezing the whole
   * record would be more thorough but would also freeze objects the caller may still
   * own; the fields that matter for a mutation are the identity and the version, and
   * those are what a dialog reads.
   */
  return {
    targetId: record.id,
    version: record.version,
    capturedAt: now,
    value: { ...record },
  };
}

/**
 * Whether a snapshotted target is still what the operator is looking at.
 *
 * A dialog whose snapshot no longer matches the live record must be closed with an
 * explanation rather than submitted: the bytes it would send describe a state that
 * has moved.
 */
export function snapshotStillValid<T extends { id: string; version: number }>(
  snapshot: TargetSnapshot<T>,
  live: T | null,
): boolean {
  if (!live) return false;
  return live.id === snapshot.targetId && live.version === snapshot.version;
}
