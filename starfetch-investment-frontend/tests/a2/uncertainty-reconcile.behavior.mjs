/**
 * RECONCILING AN UNCERTAIN OUTCOME — THE RULES THE COMPONENTS NOW OBEY.
 *
 * ---------------------------------------------------------------------------
 * WHAT WAS WRONG
 * ---------------------------------------------------------------------------
 * The Approval Center cleared its restrictions on the strength of nothing:
 *
 *     onReloadDecision={() => { setDecisionUncertain(false); refreshAll(); }}
 *
 * ...and its cancellation path asked a single question — "is the refetched status
 * still PENDING?" — which cannot distinguish a failed reload from an authoritative
 * answer, and reads the status of whatever body came back without checking whose it
 * was.
 *
 * These tests pin the corrected contract, including the asymmetry that must not be
 * flattened: a PENDING answer resoles a CANCELLATION but does NOT resolve a DECISION.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error('A2_COMPILED_ROOT is not set. Run through tests/a2/run-all.mjs.');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { reconcileUncertain, cancellationAfterReconcile, decisionAfterReconcile } = require(
  join(ROOT, 'a2-uncertainty.js'),
);

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  FAIL  ${name}\n          ${error.message}`);
    failed += 1;
  }
}

function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}
function ok(value, what) {
  if (!value) throw new Error(what);
}

const A = 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb';

const approval = (over = {}) => ({ id: A, status: 'PENDING', viewer: { canCancel: true }, ...over });

console.log('── uncertainty-reconcile.behavior.mjs ────────────────');

// ---------------------------------------------------------------------------
// 1. FAILED RELOAD KEEPS THE RESTRICTION.
// ---------------------------------------------------------------------------
test('a refetch that threw resolves NOTHING', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: false, body: null });
  eq(out.resolved, false, 'still unresolved');
  eq(out.reason, 'failed', 'reported as failed');
  ok(out.message && /still unknown/.test(out.message), 'and the operator is told why');
});

test('a refetch with no body resolves NOTHING', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: null });
  eq(out.resolved, false, 'no body is not an answer');
});

test('a body with no usable status resolves NOTHING and is called malformed', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: { id: A } });
  eq(out.resolved, false, 'a malformed body may follow an executed write');
  eq(out.reason, 'malformed', 'so it is explicitly malformed, not "no"');
});

test('an UNRECOGNISED status is treated as malformed, not terminal', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: { id: A, status: 'WEIRD' } });
  eq(out.resolved, false, 'an unknown value must not be read as finished');
  eq(out.reason, 'malformed', 'reported as malformed');
});

// ---------------------------------------------------------------------------
// 2. A RESPONSE ABOUT ANOTHER APPROVAL IS REFUSED.
// ---------------------------------------------------------------------------
test("a body describing approval B cannot resolve approval A's uncertainty", () => {
  const out = reconcileUncertain({
    requestedId: A,
    selectedId: A,
    ok: true,
    body: { id: B, status: 'CANCELLED' },
  });
  eq(out.resolved, false, 'the wrong record is never adopted');
  eq(out.reason, 'wrong-id', 'reported as the specific fault it is');
  eq(out.status, null, 'and no status is taken from it');
});

// ---------------------------------------------------------------------------
// 3. RECORD SWITCHING DURING RECONCILIATION.
// ---------------------------------------------------------------------------
test('a late response after the operator moved to another record is IGNORED', () => {
  const out = reconcileUncertain({
    requestedId: A,
    selectedId: B,
    ok: true,
    body: { id: A, status: 'APPROVED' },
  });
  eq(out.resolved, false, 'it must not touch the new selection');
  eq(out.reason, 'superseded', 'superseded is reported distinctly from a failure');
  eq(out.message, null, 'no message: the operator is looking at something else');
});

test('superseded is checked BEFORE the body is even read', () => {
  // A malformed body plus a moved selection is still just "superseded".
  const out = reconcileUncertain({ requestedId: A, selectedId: B, ok: true, body: null });
  eq(out.reason, 'superseded', 'ordering: supersession wins');
});

// ---------------------------------------------------------------------------
// 4. PENDING DOES NOT DECIDE A DECISION.
// ---------------------------------------------------------------------------
test('a PENDING answer does NOT prove an earlier decision did not execute', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: approval() });
  eq(out.resolved, false, 'PENDING is consistent with both outcomes');
  eq(out.reason, 'pending', 'reported explicitly');
  ok(/does not show whether the earlier attempt was applied/.test(out.message), 'and explained');
});

test('a decision restriction is NOT lifted on a PENDING answer', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: approval() });
  eq(decisionAfterReconcile(out).liftRestriction, false, 'the Approve/Reject buttons stay withheld');
});

// ---------------------------------------------------------------------------
// 5. A TERMINAL STATUS DOES RESOLVE — AND LIFTS THE DECISION RESTRICTION.
// ---------------------------------------------------------------------------
for (const status of ['APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'STALE']) {
  test(`a definitive ${status} for the exact approval resolves it`, () => {
    const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: { id: A, status } });
    eq(out.resolved, true, `${status} establishes the outcome`);
    eq(out.status, status, 'the status is carried through');
    eq(decisionAfterReconcile(out).liftRestriction, true, 'and the restriction is lifted for THIS approval');
  });
}

// ---------------------------------------------------------------------------
// 6. CANCELLATION MAY BE RE-OFFERED ONLY ON AN AUTHORITATIVE PENDING.
// ---------------------------------------------------------------------------
test('cancellation is re-offered on an authoritative PENDING with permission', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: approval() });
  eq(cancellationAfterReconcile(out, true), { reoffer: true, status: 'PENDING' }, 'safe to offer again');
});

test('cancellation is NOT re-offered when the viewer may no longer cancel', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: approval({ viewer: { canCancel: false } }) });
  /*
   * A PENDING record the viewer cannot cancel is still an authoritative answer about
   * the cancel — but re-offering a button the backend would refuse is wrong, so the
   * status is reported and the button stays away.
   */
  eq(cancellationAfterReconcile(out, false), { reoffer: false, status: 'PENDING' }, 'no button without permission');
});

test('cancellation is NOT re-offered after a failed reload', () => {
  const out = reconcileUncertain({ requestedId: A, selectedId: A, ok: false, body: null });
  eq(cancellationAfterReconcile(out, true), { reoffer: false, status: null }, 'a failed reload re-offers nothing');
});

// ---------------------------------------------------------------------------
// 7. CANCELLED AND EXPIRED REMAIN DISTINCT.
// ---------------------------------------------------------------------------
test('CANCELLED and EXPIRED are reported as the different outcomes they are', () => {
  const cancelled = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: { id: A, status: 'CANCELLED' } });
  const expired = reconcileUncertain({ requestedId: A, selectedId: A, ok: true, body: { id: A, status: 'EXPIRED' } });
  eq(cancelled.status, 'CANCELLED', 'cancelled');
  eq(expired.status, 'EXPIRED', 'expired');
  ok(cancelled.status !== expired.status, 'the distinction survives reconciliation');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
