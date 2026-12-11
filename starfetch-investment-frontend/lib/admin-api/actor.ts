/**
 * WHO ACTED — the one place that turns a backend audit row into a label.
 *
 * ===========================================================================
 * DAVID'S RULES, EXACTLY
 * ===========================================================================
 *   STAFF with an authorized resolvable identity   → the authorized identity
 *   STAFF without an authorized resolvable identity → "Staff (identity unavailable)"
 *   SYSTEM                                          → "System"
 *   CLI                                             → "Operator / CLI"
 *   BFF                                             → "Gateway (BFF)"
 *   Unknown or missing actorKind                    → "Unknown actor"
 *
 * The audit log is evidence, and the worse failure is not showing too little — it is
 * showing something FALSE. Every rule below exists to stop a specific false claim.
 *
 * ===========================================================================
 * TWO INFERENCES REMOVED IN ROUND 4
 * ===========================================================================
 * Round 3 contained two shortcuts that David has now forbidden by name.
 *
 *   1. **Inferring STAFF from a missing `actorKind` because a staff id was present.**
 *      This was rationalised as "evidence a person acted". It is not: an id on a row
 *      with no kind is unattributable, and a backend that omits the kind has told us
 *      nothing about what acted. Mapping it to STAFF made an unknown actor look like a
 *      person whose name we merely could not resolve — two different facts. It now
 *      returns "Unknown actor", and the presence of an id changes only the reference
 *      shown beside it, never the kind.
 *
 *   2. **Trusting `staffDisplayName` on a security event.** Round 3 used it as an
 *      authoritative name and even promoted a kindless row to STAFF on the strength of
 *      it. David has confirmed the field is NOT currently supplied on security events,
 *      so relying on it was both unfounded and would have silently changed behaviour
 *      the day it appeared. It is no longer read at all. A staff name may ONLY come
 *      from `resolvedStaffName`, which the caller obtained under its own permissions.
 *
 * `targetId` is NEVER an actor. It names the object acted upon — the account, the bank
 * record, the investor. Using it would attribute a system reconciliation to the very
 * investor whose record it touched.
 *
 * ===========================================================================
 * NO UNAUTHORIZED LOOKUPS
 * ===========================================================================
 * Resolving `actorStaffId` to a name needs an endpoint the viewer may not hold. This
 * module never performs a lookup; the caller supplies `resolvedStaffName` only if it
 * was permitted to fetch it. When none is supplied the label degrades to a permitted
 * reference — never to a name, and never to "System".
 */

/** The actor kinds the backend can record. `UNKNOWN` is ours, for anything else. */
export type ActorKind = "STAFF" | "SYSTEM" | "CLI" | "BFF" | "UNKNOWN";

export type ActorDescriptor = {
  /** The label to render. Always non-empty. */
  label: string;
  /** The kind that produced the label, after normalisation. */
  kind: ActorKind;
  /**
   * A permitted secondary reference (a short staff id) shown beside the label, or null.
   * Never a name that was not resolved by an authorized lookup.
   */
  reference: string | null;
  /**
   * True when a human did this but we cannot name them. The UI renders this distinctly
   * so a reviewer can tell "we know it was a person, not who" from "we have no idea
   * what acted".
   */
  identityUnavailable: boolean;
  /** The raw `actorKind` as supplied, when it was not understood. For a title attribute. */
  unrecognisedKind?: string | null;
};

/** What the caller knows about the actor, from the audit row. */
export type ActorInput = {
  /** `actorKind` from the backend, verbatim. May be absent on older rows. */
  actorKind?: unknown;
  /** `actorStaffId` — a UUID, or null. NEVER a display name, NEVER a target. */
  actorStaffId?: unknown;
  /**
   * A name returned by an ALREADY-AUTHORIZED lookup the caller performed. The caller is
   * responsible for having permission; this module does not check it because it cannot
   * see the session, and it does not fetch.
   */
  resolvedStaffName?: string | null;
};

export const ACTOR_LABELS = {
  STAFF: "Staff",
  STAFF_UNRESOLVED: "Staff (identity unavailable)",
  SYSTEM: "System",
  CLI: "Operator / CLI",
  BFF: "Gateway (BFF)",
  UNKNOWN: "Unknown actor",
} as const;

/**
 * Short, safe reference for a staff id: the first 8 characters.
 *
 * Enough to correlate two events in the same log without reproducing a full identifier
 * in a screenshot, a report or a shared screen.
 */
function shortRef(staffId: string): string | null {
  const trimmed = staffId.trim();
  return trimmed.length >= 8 ? `${trimmed.slice(0, 8)}…` : null;
}

/**
 * Normalise a raw kind.
 *
 * `null` means "no kind was supplied at all"; `"UNKNOWN"` means "a kind was supplied
 * but this build does not understand it". THEY ARE DIFFERENT INPUTS that produce the
 * SAME label — "Unknown actor" — but they are kept distinct internally so the raw value
 * can be surfaced for a value we did not understand, and so neither is ever mistaken for
 * evidence of STAFF.
 *
 * Anything not in the four defined kinds — including the A2-era spellings SCHEDULER and
 * JOB that older pages accepted — is NOT guessed at. Silently mapping SCHEDULER to
 * "System" would be the exact class of inference this module exists to prevent.
 */
function normaliseKind(raw: unknown): ActorKind | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (!upper) return null;
  if (upper === "STAFF") return "STAFF";
  if (upper === "SYSTEM") return "SYSTEM";
  if (upper === "CLI") return "CLI";
  if (upper === "BFF") return "BFF";
  return "UNKNOWN";
}

/**
 * Map an audit row to a label.
 *
 * THE ORDER OF DECISION, and why it is this order:
 *
 *   1. Normalise the kind. It is the backend's statement about WHAT acted, so it is
 *      consulted before anything else and it is never overridden by a name.
 *
 *   2. STAFF is the only kind a name may attach to. A `resolvedStaffName` on a SYSTEM,
 *      CLI or BFF row is CONTRADICTORY input, and the kind wins: attributing a nightly
 *      job to a named employee is precisely the misattribution this module prevents.
 *      The name is discarded rather than rendered.
 *
 *   3. No kind at all, or an unrecognised one, is "Unknown actor". A staff id does not
 *      change that; it only supplies a reference. See the header note on the Round 3
 *      inference that was removed.
 */
export function describeActor(input: ActorInput): ActorDescriptor {
  const kind = normaliseKind(input.actorKind);
  const staffId =
    typeof input.actorStaffId === "string" && input.actorStaffId.trim().length > 0 ? input.actorStaffId : null;

  const resolved =
    typeof input.resolvedStaffName === "string" && input.resolvedStaffName.trim().length > 0
      ? input.resolvedStaffName.trim()
      : null;

  // ── STAFF: the only kind that can carry a person's name ──────────────────
  if (kind === "STAFF") {
    if (resolved) {
      return {
        label: resolved,
        kind: "STAFF",
        reference: staffId ? shortRef(staffId) : null,
        identityUnavailable: false,
      };
    }
    /*
     * No name. Either the lookup was not permitted, or it returned nothing. Both are the
     * same fact to the reviewer: it was a staff member whose identity we cannot state.
     * "Staff" alone would overstate what we know; "System" would be a lie; "Unknown
     * actor" would throw away the fact that it WAS a person.
     */
    return {
      label: ACTOR_LABELS.STAFF_UNRESOLVED,
      kind: "STAFF",
      reference: staffId ? shortRef(staffId) : null,
      identityUnavailable: true,
    };
  }

  // ── Non-human kinds. A name, if one was somehow supplied, is discarded ───
  if (kind === "SYSTEM") {
    return { label: ACTOR_LABELS.SYSTEM, kind: "SYSTEM", reference: null, identityUnavailable: false };
  }
  if (kind === "CLI") {
    return { label: ACTOR_LABELS.CLI, kind: "CLI", reference: null, identityUnavailable: false };
  }
  if (kind === "BFF") {
    return { label: ACTOR_LABELS.BFF, kind: "BFF", reference: null, identityUnavailable: false };
  }

  /*
   * ── No kind, or a kind we do not understand ──────────────────────────────
   *
   * BOTH RENDER AS "Unknown actor". A staff id, if present, is shown as a reference so
   * two rows can be correlated — but it does NOT promote the row to STAFF. That
   * promotion was the Round 3 defect: "we cannot identify the actor" and "we know it was
   * a staff member we cannot name" are different statements, and only the second
   * requires evidence that the backend has not given.
   */
  const rawKind =
    typeof input.actorKind === "string" && input.actorKind.trim().length > 0 ? input.actorKind.trim() : null;

  return {
    label: ACTOR_LABELS.UNKNOWN,
    kind: "UNKNOWN",
    /*
     * The id IS shown, as a correlation reference only.
     *
     * This is the narrow part of the Round 3 behaviour worth keeping: if a row carries an
     * id, two events can be tied together in the log. What it must NOT do — and no longer
     * does — is use that id as evidence of a KIND. The label above is "Unknown actor"
     * either way; the reference says "these two rows share an identifier", nothing more.
     */
    reference: staffId ? shortRef(staffId) : null,
    identityUnavailable: false,
    unrecognisedKind: kind === "UNKNOWN" ? rawKind : null,
  };
}

/** Convenience: just the label. */
export function actorLabel(input: ActorInput): string {
  return describeActor(input).label;
}
