/**
 * STEP-UP RACE GUARDS — the decision logic the A3 dialog and its tests share.
 *
 * ===========================================================================
 * WHY THIS IS A MODULE AND NOT AN `if` INSIDE THE DIALOG
 * ===========================================================================
 * The reviewer's §5 finding was that a delayed step-up verification could authorise
 * and submit after the intent it was started for had been invalidated. The guard that
 * prevents that is a handful of comparisons — but in round 1 it lived inside a React
 * effect closure, which means the only way to test it was to mount a component and
 * hope the timing worked out. A protection that cannot be tested is a protection that
 * will regress.
 *
 * So the comparison lives here as a pure function. `A3StepUpDialog` calls it before
 * verifying and again before submitting, and `tests/a2/a3-race.behavior.mjs` drives
 * every one of the eight invalidation conditions through it.
 *
 * ===========================================================================
 * THE RULE
 * ===========================================================================
 * A step-up authorises ONE intent: an operation, a target, a target version, a body
 * digest and a specific challenge. If ANY of those changed between starting the
 * challenge and verifying it, the authorisation is for something the operator is no
 * longer looking at, and it must be discarded — not submitted, and not silently
 * re-bound.
 */

/** The intent a challenge was started for. */
export type StepUpIntent = {
  readonly challengeId: string;
  readonly operation: string;
  readonly targetId: string;
  readonly targetVersion: number;
  /** SHA-256 of the exact body bytes the mutation will send. */
  readonly bodyDigest: string;
  /** The A3 action, so a mis-keyed binding is caught too. */
  readonly action: string;
};

/**
 * Why a dialog stopped being valid.
 *
 * `UNCHANGED` is a LIFECYCLE value, not a mismatch: it means "nothing about the
 * lifecycle changed", so the intent comparison is the thing that decides.
 */
export type LifecycleState = "UNCHANGED" | "CANCELLED" | "CLOSED" | "UNMOUNTED" | "SESSION_EXPIRED";

export type AuthorizeVerdict =
  | { readonly ok: true; readonly reason: "unchanged" }
  | {
      readonly ok: false;
      readonly reason: Exclude<LifecycleState, "UNCHANGED"> | "TARGET_CHANGED" | "VERSION_CHANGED" | "BODY_CHANGED" | "CHALLENGE_REPLACED" | "OPERATION_CHANGED" | "ACTION_CHANGED";
      readonly message: string;
    };

const MESSAGES: Record<string, string> = {
  CANCELLED: "This action was cancelled. Nothing was submitted.",
  CLOSED: "The dialog was closed before the code was verified. Nothing was submitted.",
  UNMOUNTED: "The page changed before the code was verified. Nothing was submitted.",
  SESSION_EXPIRED: "Your session expired before the code was verified. Sign in again and repeat the action. Nothing was submitted.",
  TARGET_CHANGED: "The record this action applies to changed while you were authorising it. Nothing was submitted. Reopen the action.",
  VERSION_CHANGED: "The record was updated while you were authorising it, so this authorisation no longer matches it. Nothing was submitted. Reopen the action.",
  BODY_CHANGED: "The details of this action changed while you were authorising it. Nothing was submitted. Reopen the action.",
  CHALLENGE_REPLACED: "A newer verification replaced the one you were entering. Nothing was submitted. Use the current code.",
  OPERATION_CHANGED: "A different action was started while you were authorising this one. Nothing was submitted.",
  ACTION_CHANGED: "The action changed while you were authorising it. Nothing was submitted.",
};

/**
 * May the pending verification authorise the CURRENT intent?
 *
 * ORDER IS DELIBERATE. Lifecycle first: if the operator cancelled or the page went
 * away, that is the truthful reason and it is the one they can act on. A cancelled
 * dialog whose target ALSO changed must say "cancelled" — telling them "the target
 * changed" would imply the action is still available if they reopen it unchanged.
 *
 * Then the intent fields, most-specific first. `challengeId` is checked before the
 * target because a replaced challenge is the more actionable fact: the operator has a
 * newer code in hand and should use it.
 */
export function mayAuthorize(
  started: StepUpIntent,
  current: StepUpIntent,
  lifecycle: LifecycleState = "UNCHANGED",
): AuthorizeVerdict {
  // ── lifecycle ──────────────────────────────────────────────────────────
  if (lifecycle !== "UNCHANGED") {
    return { ok: false, reason: lifecycle, message: MESSAGES[lifecycle] };
  }

  // ── the challenge itself ───────────────────────────────────────────────
  if (started.challengeId !== current.challengeId) {
    return { ok: false, reason: "CHALLENGE_REPLACED", message: MESSAGES.CHALLENGE_REPLACED };
  }

  // ── the intent ─────────────────────────────────────────────────────────
  if (started.operation !== current.operation) {
    return { ok: false, reason: "OPERATION_CHANGED", message: MESSAGES.OPERATION_CHANGED };
  }
  if (started.action !== current.action) {
    return { ok: false, reason: "ACTION_CHANGED", message: MESSAGES.ACTION_CHANGED };
  }
  if (started.targetId !== current.targetId) {
    return { ok: false, reason: "TARGET_CHANGED", message: MESSAGES.TARGET_CHANGED };
  }
  if (started.targetVersion !== current.targetVersion) {
    return { ok: false, reason: "VERSION_CHANGED", message: MESSAGES.VERSION_CHANGED };
  }
  // The digest is compared EXACTLY: it is what the backend recomputes.
  if (started.bodyDigest !== current.bodyDigest) {
    return { ok: false, reason: "BODY_CHANGED", message: MESSAGES.BODY_CHANGED };
  }

  return { ok: true, reason: "unchanged" };
}

/**
 * May the token be submitted?
 *
 * THE SECOND GATE, and it is not redundant with `mayAuthorize`. `mayAuthorize` is
 * consulted BEFORE the code is verified; this is consulted AFTER, because the intent
 * can change during the network round trip. A token minted for intent A must never be
 * attached to a request for intent B — that is the "authorise one thing, submit
 * another" fault the payload hash exists to prevent.
 */
export function maySubmit(
  started: StepUpIntent,
  current: StepUpIntent,
  lifecycle: LifecycleState = "UNCHANGED",
): boolean {
  return mayAuthorize(started, current, lifecycle).ok;
}
