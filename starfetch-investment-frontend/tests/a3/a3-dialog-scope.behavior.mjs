/**
 * DIALOG-SCOPE BEHAVIOUR — Round 5, item 1.
 *
 * The brief's requirement, verbatim:
 *
 *   "Add a test that starts verification in dialog A, holds the response, cancels A,
 *    opens dialog B, then releases A's response. Assert zero authorization callbacks
 *    from A, zero mutation requests from A, and no change to B. Run this through the
 *    actual dialog."
 *
 * This file covers the DECISION layer in full and exhaustively. The "through the actual
 * dialog" half lives in `tests/a3/a3-dialog-cancel.behaviour.cjs`, which mounts the real
 * `A3StepUpDialog` and asserts on real callbacks and real network calls. Both run under
 * `npm run test:admin-a3:behavior`.
 *
 * The point of testing the pure module separately is that every branch of the rule is
 * reachable here, including ones that are awkward to time in a browser (a superseded
 * attempt inside a single dialog).
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = process.env.A2_COMPILED_ROOT;
if (!root) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}

const D = require(`${root}/a3-dialog-scope.js`);

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

// ---------------------------------------------------------------------------
// 1. Identity is monotonic and unique
// ---------------------------------------------------------------------------
console.log("\n── 1. Instance identity ──");
{
  const clock = D.createClock();
  const opened = D.openInstance(D.IDLE_SCOPE, clock);
  check("opening an instance yields an id", typeof opened.instance === "number" && opened.instance > 0, opened.instance);
  check("the opened instance is active", opened.state.activeInstance === opened.instance, opened.state.activeInstance);

  const second = D.openInstance(opened.state, clock);
  check("a second instance gets a DIFFERENT id", second.instance !== opened.instance, `${opened.instance} vs ${second.instance}`);
  check("the second instance replaces the first as active", second.state.activeInstance === second.instance, second.state.activeInstance);
  check(
    "opening a new instance discards the old instance's attempt map",
    second.state.currentAttempt[opened.instance] === undefined,
    JSON.stringify(second.state.currentAttempt),
  );

  const a = D.createClock();
  const b = D.createClock();
  check("two independent clocks can produce equal ids (why the clock is per-component)", a.next() === b.next());
}

// ---------------------------------------------------------------------------
// 2. THE BRIEF'S SEQUENCE: A starts, A cancelled, B opened, A's response late
// ---------------------------------------------------------------------------
console.log("\n── 2. The brief's sequence: start in A, hold, cancel A, open B, release A ──");
{
  const clock = D.createClock();

  // Dialog A opens and a verification attempt starts.
  const openA = D.openInstance(D.IDLE_SCOPE, clock);
  const attemptA = D.startAttempt(openA.state, openA.instance, clock);
  let scope = attemptA.state;

  // While A's response is "in flight", the operator cancels A.
  scope = D.closeInstance(scope, openA.instance);
  check("after cancelling A no instance is active", scope.activeInstance === null, scope.activeInstance);
  check("A's attempt is no longer registered", scope.currentAttempt[openA.instance] === undefined, JSON.stringify(scope.currentAttempt));

  // Dialog B opens with a BYTE-IDENTICAL intent — the hard case.
  const openB = D.openInstance(scope, clock);
  const attemptB = D.startAttempt(openB.state, openB.instance, clock);
  scope = attemptB.state;
  check("B is active", scope.activeInstance === openB.instance, scope.activeInstance);

  // NOW A's response is released.
  const verdictA = D.ownsResponse(scope, openA.instance, attemptA.attempt);
  check("A's late response does NOT own the outcome", verdictA.owned === false, JSON.stringify(verdictA));
  check(
    "the reason names the closed instance rather than a generic refusal",
    verdictA.owned === false && verdictA.reason === "INSTANCE_CLOSED",
    verdictA.owned === false ? verdictA.reason : "owned",
  );
  check("the explanation says nothing was submitted", verdictA.owned === false && /Nothing was submitted/.test(verdictA.message), verdictA.owned === false ? verdictA.message : "");

  // B is untouched. This is the "no change to B" assertion at the decision layer: asking
  // about A's response did not mutate the scope, and B's own attempt still owns its outcome.
  const verdictB = D.ownsResponse(scope, openB.instance, attemptB.attempt);
  check("B's own response DOES own the outcome", verdictB.owned === true, JSON.stringify(verdictB));
  check("B's instance is still active after A's response was considered", scope.activeInstance === openB.instance, scope.activeInstance);
  check("B's attempt is still registered", scope.currentAttempt[openB.instance] === attemptB.attempt, scope.currentAttempt[openB.instance]);

  // And the combined gate refuses A even when its intent is identical to B's.
  const settledA = D.maySettle({
    scope,
    instance: openA.instance,
    attempt: attemptA.attempt,
    intentVerdict: { ok: true },
  });
  check(
    "the combined gate refuses A even with an IDENTICAL intent (the case intent-comparison alone cannot catch)",
    settledA.ok === false,
    JSON.stringify(settledA),
  );
  const settledB = D.maySettle({
    scope,
    instance: openB.instance,
    attempt: attemptB.attempt,
    intentVerdict: { ok: true },
  });
  check("the combined gate accepts B", settledB.ok === true, JSON.stringify(settledB));
}

// ---------------------------------------------------------------------------
// 3. A superseded attempt inside ONE dialog
// ---------------------------------------------------------------------------
console.log("\n── 3. A retyped code supersedes the earlier attempt ──");
{
  const clock = D.createClock();
  const open = D.openInstance(D.IDLE_SCOPE, clock);
  const first = D.startAttempt(open.state, open.instance, clock);
  const second = D.startAttempt(first.state, open.instance, clock);

  check("the second attempt gets a different id", second.attempt !== first.attempt, `${first.attempt} vs ${second.attempt}`);

  const stale = D.ownsResponse(second.state, open.instance, first.attempt);
  check("the FIRST attempt's response is refused", stale.owned === false, JSON.stringify(stale));
  check("the reason is a superseded attempt", stale.owned === false && stale.reason === "ATTEMPT_SUPERSEDED", stale.owned === false ? stale.reason : "owned");

  const fresh = D.ownsResponse(second.state, open.instance, second.attempt);
  check("the SECOND attempt's response is accepted", fresh.owned === true, JSON.stringify(fresh));
}

// ---------------------------------------------------------------------------
// 4. An attempt cannot be registered against a dialog that is not active
// ---------------------------------------------------------------------------
console.log("\n── 4. Attempts only register against the active instance ──");
{
  const clock = D.createClock();
  const a = D.openInstance(D.IDLE_SCOPE, clock);
  const b = D.openInstance(a.state, clock); // B replaces A

  const attemptOnA = D.startAttempt(b.state, a.instance, clock);
  check("registering an attempt on the superseded instance returns attempt 0", attemptOnA.attempt === 0, attemptOnA.attempt);
  check("and does not register it", attemptOnA.state.currentAttempt[a.instance] === undefined, JSON.stringify(attemptOnA.state.currentAttempt));
  check("nor disturb B", attemptOnA.state.activeInstance === b.instance, attemptOnA.state.activeInstance);
}

// ---------------------------------------------------------------------------
// 5. The intent half still gates independently
// ---------------------------------------------------------------------------
console.log("\n── 5. Both halves must pass ──");
{
  const clock = D.createClock();
  const open = D.openInstance(D.IDLE_SCOPE, clock);
  const attempt = D.startAttempt(open.state, open.instance, clock);

  const noIntent = D.maySettle({ scope: attempt.state, instance: open.instance, attempt: attempt.attempt, intentVerdict: null });
  check("a missing intent verdict is refused", noIntent.ok === false, JSON.stringify(noIntent));
  check("with a reason about being unable to check", noIntent.ok === false && noIntent.reason === "INTENT_UNKNOWN", noIntent.ok === false ? noIntent.reason : "");

  const changed = D.maySettle({
    scope: attempt.state,
    instance: open.instance,
    attempt: attempt.attempt,
    intentVerdict: { ok: false, message: "The record was updated while you were authorising it." },
  });
  check("a changed intent is refused", changed.ok === false, JSON.stringify(changed));
  check("and the intent's own message is passed through", changed.ok === false && /record was updated/.test(changed.message), changed.ok === false ? changed.message : "");

  /*
   * ORDER: a response from a closed instance whose intent ALSO changed reports the
   * CLOSURE, not the intent. That is the truthful reason — the operator cancelled — and
   * telling them "the record changed" would imply the action is still available if they
   * reopen it unchanged.
   */
  const closed = D.closeInstance(attempt.state, open.instance);
  const bothWrong = D.maySettle({
    scope: closed,
    instance: open.instance,
    attempt: attempt.attempt,
    intentVerdict: { ok: false, message: "The record was updated while you were authorising it." },
  });
  check("a closed instance outranks a changed intent in the message", bothWrong.ok === false && bothWrong.reason === "INSTANCE_CLOSED", bothWrong.ok === false ? bothWrong.reason : "");
}

// ---------------------------------------------------------------------------
// 6. Every reason has distinct, non-empty operator copy
// ---------------------------------------------------------------------------
console.log("\n── 6. The copy ──");
{
  /*
   * EACH CASE IS BUILT FROM ITS OWN FRESH SCOPE.
   *
   * The first version of this block built all three from one shared sequence, so
   * "not active" was evaluated against a state in which A had already been closed —
   * which correctly reports INSTANCE_CLOSED, not INSTANCE_NOT_ACTIVE. The module was
   * right and the test was wrong; the three reasons are genuinely distinct and this
   * constructs each one deliberately.
   */
  const messages = new Set();
  const reasons = [];

  // (a) closed: A's attempt existed, A was closed, nothing replaced it.
  {
    const clock = D.createClock();
    const a = D.openInstance(D.IDLE_SCOPE, clock);
    const att = D.startAttempt(a.state, a.instance, clock);
    const scope = D.closeInstance(att.state, a.instance);
    const v = D.ownsResponse(scope, a.instance, att.attempt);
    check("closed: refused", v.owned === false, JSON.stringify(v));
    if (!v.owned) {
      reasons.push(v.reason);
      messages.add(v.message);
      check("closed: says nothing was submitted", /Nothing was submitted/.test(v.message), v.message);
    }
  }

  /*
   * (b) OPENING B VOIDS A'S ATTEMPTS OUTRIGHT — a stronger guarantee than "not active".
   *
   * `openInstance` replaces the attempt map rather than merging into it, so once B is
   * open there is no registered attempt for A at all and the reason is INSTANCE_CLOSED.
   * That is deliberate: it means the pending response is void at the moment B opens, not
   * merely outranked, so no later ordering can revive it.
   */
  {
    const clock = D.createClock();
    const a = D.openInstance(D.IDLE_SCOPE, clock);
    const att = D.startAttempt(a.state, a.instance, clock);
    const b = D.openInstance(att.state, clock);
    check("opening B removes A's attempt from the map", b.state.currentAttempt[a.instance] === undefined, JSON.stringify(b.state.currentAttempt));
    const v = D.ownsResponse(b.state, a.instance, att.attempt);
    check("A's response after B opened: refused", v.owned === false, JSON.stringify(v));
    if (!v.owned) {
      reasons.push(v.reason);
      messages.add(v.message);
      check("and says nothing was submitted", /Nothing was submitted/.test(v.message), v.message);
    }
  }

  /*
   * (c) INSTANCE_NOT_ACTIVE is the defensive branch: a state where an attempt IS still
   * registered for an instance that is no longer active. No sequence through this
   * module's own API produces it — `openInstance` and `closeInstance` both prevent it —
   * but the state is plain data and a future caller could construct it, so the branch is
   * exercised directly rather than left as untested code.
   */
  {
    const synthetic = { activeInstance: 99, currentAttempt: { 5: 7 } };
    const v = D.ownsResponse(synthetic, 5, 7);
    check("not active: refused", v.owned === false, JSON.stringify(v));
    check("not active: the reason is specifically INSTANCE_NOT_ACTIVE", v.owned === false && v.reason === "INSTANCE_NOT_ACTIVE", v.owned === false ? v.reason : "");
    if (!v.owned) {
      reasons.push(v.reason);
      messages.add(v.message);
      check("not active: says nothing was submitted", /Nothing was submitted/.test(v.message), v.message);
    }
  }

  // (c) superseded: a second attempt inside the SAME still-active instance.
  {
    const clock = D.createClock();
    const a = D.openInstance(D.IDLE_SCOPE, clock);
    const first = D.startAttempt(a.state, a.instance, clock);
    const second = D.startAttempt(first.state, a.instance, clock);
    const v = D.ownsResponse(second.state, a.instance, first.attempt);
    check("superseded: refused", v.owned === false, JSON.stringify(v));
    if (!v.owned) {
      reasons.push(v.reason);
      messages.add(v.message);
      check("superseded: says nothing was submitted", /Nothing was submitted/.test(v.message), v.message);
    }
  }

  check("the three refusals use three distinct reasons", new Set(reasons).size === 3, reasons.join(","));
  check("the three refusals use three distinct messages", messages.size === 3, Array.from(messages).join(" | "));
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log("");
if (failed > 0) {
  console.error(`${passed}/${passed + failed} passed — ${failed} FAILED`);
  process.exit(1);
}
console.log(`${passed}/${passed} passed`);
