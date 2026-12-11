/**
 * DIALOG INSTANCE SCOPE — whose response is this, and may it settle anything?
 *
 * ===========================================================================
 * THE GAP (Round 5, item 1)
 * ===========================================================================
 * `a3-race.ts` already compares an intent against the CURRENT intent, and it does that
 * correctly. What it cannot do is answer a question about IDENTITY ACROSS DIALOG
 * INSTANCES: if dialog A is cancelled and dialog B opened, and A's verify response then
 * arrives, is A's answer still meaningful?
 *
 * The Round 4 guard answered "the lifecycle is CANCELLED, so no" — which is right — but
 * it did so by reading a `lifecycle` ref that the component reset to `"UNCHANGED"` at the
 * start of EVERY effect run. Cancelling A and opening B both run the effect cleanup, and
 * the `open`-derived value in the cleanup could not distinguish "A was cancelled" from
 * "A was replaced by B". The response was discarded, but only by an accident of ordering,
 * and nothing in the code made that guarantee explicit or testable.
 *
 * ===========================================================================
 * THE RULE NOW
 * ===========================================================================
 * A verification attempt carries an ATTEMPT ID and the DIALOG INSTANCE it belongs to.
 * A response may produce an authorization callback only if ALL of these hold:
 *
 *   1. its attempt is still the CURRENT attempt of its own dialog instance;
 *   2. that dialog instance is still the ACTIVE instance;
 *   3. that instance has not been cancelled, closed or unmounted;
 *   4. the intent (operation, action, target, version, body digest, challenge) still
 *      matches — the check `a3-race.ts` already performs.
 *
 * Conditions 1–3 are about WHICH DIALOG; condition 4 is about WHICH INTENT. Both are
 * required, and they fail independently: a second dialog can carry a byte-identical
 * intent (the operator reopened the same action after cancelling), which is exactly the
 * case where intent comparison alone would wrongly accept A's late response.
 *
 * This module is pure and holds no React state, so the sequence the brief describes —
 * start in A, hold, cancel A, open B, release A — can be driven in a test without a
 * browser, AND the dialog uses the same functions, so the test executes the protection
 * rather than describing it.
 */

// ---------------------------------------------------------------------------
// Installation identity
// ---------------------------------------------------------------------------

/**
 * A monotonic counter for dialog instances and attempts.
 *
 * Deliberately NOT random: two instances must be comparable, and the ordering is useful
 * in the message ("a newer verification replaced this one"). Not a timestamp either —
 * two instances can be created in the same millisecond, and equality on a clock is not
 * identity.
 */
export type ScopeClock = { readonly next: () => number };

export function createClock(start = 1): ScopeClock {
  let value = start;
  return {
    next: () => {
      const current = value;
      value += 1;
      return current;
    },
  };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type DialogScopeState = {
  /** The one dialog instance allowed to act, or null when none is open. */
  readonly activeInstance: number | null;
  /** For each open instance, the attempt currently allowed to settle a response. */
  readonly currentAttempt: Readonly<Record<number, number>>;
};

export const IDLE_SCOPE: DialogScopeState = { activeInstance: null, currentAttempt: {} };

/**
 * ── A SHARED REGISTRY OF OPEN DIALOGS ─────────────────────────────────────────
 *
 * THIS IS THE PART ROUND 5 GOT WRONG FIRST TIME, AND IT IS THE WHOLE POINT.
 *
 * The obvious implementation keeps the scope in a `useRef` on the dialog component. It
 * looks right and it fails the one case the brief names: dialog A and dialog B are two
 * COMPONENT INSTANCES, so each has its own ref. A's late response consults A's ref, which
 * still says "A is the active instance" — because nothing in B ever wrote to it — and A
 * authorises. The per-component ref makes the instances invisible to each other, so the
 * guard silently approves exactly the response it exists to discard.
 *
 * (This was not theory. The dialog-cancel suite failed on its headline assertion with the
 * per-component version, and passed once the registry became shared. The failing run is
 * recorded in the Round 5 evidence.)
 *
 * So the registry lives HERE, at module scope, and every instance registers into it. It is
 * keyed by nothing and holds one active dialog because that is the truth of the UI: only
 * one modal is interactable at a time.
 *
 * WHY A MODULE-SCOPE MUTABLE IS ACCEPTABLE HERE: it holds no user data, no token and no
 * business state — only counters. It is equivalent to the "currently open modal" fact the
 * DOM already encodes, and it is reset by `openInstance`. A page that somehow mounted two
 * independent step-up dialogs would behave correctly anyway: the second is the active one,
 * which is exactly what a user sees.
 */
export type SharedScopeRegistry = { current: DialogScopeState };

/** The process-wide registry. One per browser tab, which is one modal at a time. */
export const DIALOG_SCOPE: SharedScopeRegistry = { current: IDLE_SCOPE };

/** A clock shared by every instance, so ids from different dialogs cannot collide. */
export const DIALOG_CLOCK: ScopeClock = createClock();

/** Open a dialog instance. Returns the new state and the instance id. */
export function openInstance(state: DialogScopeState, clock: ScopeClock): { state: DialogScopeState; instance: number } {
  const instance = clock.next();
  return {
    state: { activeInstance: instance, currentAttempt: { [instance]: 0 } },
    instance,
  };
}

/**
 * Register a verification attempt inside an instance.
 *
 * A NEW attempt invalidates the previous one IN THE SAME INSTANCE: if the operator
 * mistyped a code and tried again, the first attempt's response must not settle the
 * second attempt's outcome. That is the "challenge replaced" case, enforced by identity
 * rather than by comparing challenge strings.
 */
export function startAttempt(
  state: DialogScopeState,
  instance: number,
  clock: ScopeClock,
): { state: DialogScopeState; attempt: number } {
  if (state.activeInstance !== instance) {
    // An attempt cannot be registered against a dialog that is not the active one.
    return { state, attempt: 0 };
  }
  const attempt = clock.next();
  return {
    state: { ...state, currentAttempt: { ...state.currentAttempt, [instance]: attempt } },
    attempt,
  };
}

/** Cancel, close or unmount an instance. Every pending attempt in it becomes void. */
export function closeInstance(state: DialogScopeState, instance: number): DialogScopeState {
  const currentAttempt = { ...state.currentAttempt };
  delete currentAttempt[instance];
  return {
    activeInstance: state.activeInstance === instance ? null : state.activeInstance,
    currentAttempt,
  };
}

// ---------------------------------------------------------------------------
// The question the dialog asks
// ---------------------------------------------------------------------------

export type ResponseOwnership =
  | { readonly owned: true }
  | {
      readonly owned: false;
      readonly reason: "INSTANCE_NOT_ACTIVE" | "ATTEMPT_SUPERSEDED" | "INSTANCE_CLOSED";
      readonly message: string;
    };

const MESSAGES = {
  INSTANCE_NOT_ACTIVE:
    "This verification belongs to a dialog that is no longer the active one. Nothing was submitted.",
  ATTEMPT_SUPERSEDED:
    "A newer verification replaced the one that produced this answer. Nothing was submitted from the earlier attempt.",
  INSTANCE_CLOSED: "This dialog was cancelled or closed before the answer arrived. Nothing was submitted.",
} as const;

/**
 * Does the response from `(instance, attempt)` own the outcome?
 *
 * THE ORDER OF THE CHECKS IS THE EXPLANATION THE OPERATOR GETS, so it is deliberate:
 *
 *   - An instance that is no longer ACTIVE is the strongest fact: the operator is looking
 *     at a different dialog, and telling them "a newer verification replaced yours" would
 *     suggest they should retype a code into the dialog they closed.
 *   - Within the active instance, a superseded attempt means they retyped. "Use the
 *     current code" is then the right instruction.
 *   - A closed instance that was never replaced is a plain cancellation.
 */
export function ownsResponse(
  state: DialogScopeState,
  instance: number,
  attempt: number,
): ResponseOwnership {
  const registered = state.currentAttempt[instance];

  if (registered === undefined) {
    return { owned: false, reason: "INSTANCE_CLOSED", message: MESSAGES.INSTANCE_CLOSED };
  }
  if (state.activeInstance !== instance) {
    return { owned: false, reason: "INSTANCE_NOT_ACTIVE", message: MESSAGES.INSTANCE_NOT_ACTIVE };
  }
  if (registered !== attempt) {
    return { owned: false, reason: "ATTEMPT_SUPERSEDED", message: MESSAGES.ATTEMPT_SUPERSEDED };
  }
  return { owned: true };
}

/**
 * THE COMBINED GATE, which is what the dialog actually calls.
 *
 * Both halves must agree: the response must own its dialog scope, AND the intent must be
 * unchanged. Returning the first failing reason keeps the message truthful — a response
 * from a cancelled dialog whose intent ALSO changed reports the cancellation, because
 * that is what the operator did.
 */
export function maySettle(opts: {
  readonly scope: DialogScopeState;
  readonly instance: number;
  readonly attempt: number;
  /** The result of `mayAuthorize` from `a3-race.ts`, or null when it could not run. */
  readonly intentVerdict: { readonly ok: true } | { readonly ok: false; readonly message: string } | null;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly message: string } {
  const ownership = ownsResponse(opts.scope, opts.instance, opts.attempt);
  if (!ownership.owned) return { ok: false, reason: ownership.reason, message: ownership.message };

  if (!opts.intentVerdict) {
    return {
      ok: false,
      reason: "INTENT_UNKNOWN",
      message: "This action could not be checked against what was started. Nothing was submitted. Reopen the action.",
    };
  }
  if (!opts.intentVerdict.ok) {
    return { ok: false, reason: "INTENT_CHANGED", message: opts.intentVerdict.message };
  }

  return { ok: true };
}
