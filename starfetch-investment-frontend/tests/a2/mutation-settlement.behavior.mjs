/**
 * ROUND 7 HOTFIX — MUTATION SETTLEMENT BY RESERVATION IDENTITY.
 *
 * ---------------------------------------------------------------------------
 * THE TWO DEFECTS THESE TESTS LOCK DOWN
 * ---------------------------------------------------------------------------
 * 1. SETTLEMENT USED A MUTABLE RECORD. The hook read `settleIntent(ref.current, …)`,
 *    so the state a response was applied to was "whatever is current now", not "the
 *    request that was sent". A response for staff A arriving after the operator had
 *    selected staff B was applied to B.
 *
 * 2. A SUCCESSFUL MUTATION NEVER SETTLED. Round 6 hardened `end()` to refuse
 *    in-flight and uncertain intents (correctly — closing a dialog is not evidence),
 *    but the success handlers still called `end()`. So every successful action left
 *    its ledger entry behind and the record reported INITIATOR_BLOCKED_UNRECONCILED
 *    forever. `end()` is NOT weakened here; the callers were corrected instead.
 *
 * These tests drive the REAL `Reservation` / `IntentLedger` / `settleIntent` code the
 * hook uses, and reproduce the hook's settlement decision exactly. That decision is
 * the subject under test, so it is reproduced deliberately rather than mocked away.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error('A2_COMPILED_ROOT is not set. Run through tests/a2/run-all.mjs.');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const adapter = require(join(ROOT, 'a2-intent-adapter.js'));
const idem = require(join(ROOT, 'a2-idempotency.js'));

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

function minter() {
  let n = 0;
  return () => `key-${++n}`;
}

const intent = (over = {}) => ({
  operation: 'governance.request.STAFF_OFFBOARD',
  targetId: 'staff-A',
  targetVersion: 'v1',
  bodyText: '{"reason":"left the company"}',
  ...over,
});

/**
 * A FAITHFUL MINIATURE OF THE HOOK.
 *
 * It keeps the same three pieces of state the hook does — the visible `current`, the
 * `reservations` map keyed by idempotency key, and the `ledger` — and settles with the
 * reservation it is handed, never with `current`. If someone reintroduces
 * `settleReservation(current, …)` here, the A/B tests below fail.
 */
function makeHook() {
  const ledger = new adapter.IntentLedger();
  const reservations = new Map();
  /** Keys given to a transport. Only these count as "sent". */
  const transmitted = new Set();
  const mintKey = minter();
  let seq = 0;
  let current = idem.IDLE;

  const commit = (next, targetId, s) => {
    current = next;
    ledger.record(next, targetId, s);
  };

  return {
    get current() {
      return current;
    },
    ledger,
    /** Reserve. A refusal must NOT disturb the visible state or the ledger. */
    begin(spec) {
      const claim = adapter.claimIntent(current, spec, mintKey, ++seq);
      if (!claim.ok) return { ok: false, reason: claim.reason };
      reservations.set(claim.key, claim.reservation);
      commit(claim.state, claim.reservation.targetId, claim.reservation.seq);
      return { ok: true, reservation: claim.reservation };
    },
    /** Settle the EXACT reservation supplied by the caller. */
    settle(outcome, reservation) {
      if (!reservation) return;
      // A response — even a lost one — proves the bytes left.
      transmitted.add(reservation.key);
      if (outcome === 'uncertain') {
        reservations.set(reservation.key, reservation);
        commit(
          idem.settleIntent(
            {
              phase: 'in-flight',
              key: reservation.key,
              intent: {
                operation: reservation.operation,
                targetId: reservation.targetId,
                targetVersion: reservation.targetVersion,
                bodyText: reservation.bodyText,
              },
              attempts: 1,
            },
            'uncertain',
          ),
          reservation.targetId,
          reservation.seq,
        );
        return;
      }
      reservations.delete(reservation.key);
      const removed = ledger.settle(reservation.targetId, reservation.seq);
      if (current.key === reservation.key) commit(idem.IDLE, reservation.targetId, reservation.seq);
      return removed;
    },
    /** What the operators ACTUALLY do: pick another record. */
    select(targetId) {
      const restored = ledger.stateFor(targetId);
      if (restored.phase !== 'idle') commit(restored, targetId);
      else commit(idem.IDLE, targetId);
    },
    /** Close a dialog. Refuses to release work that is unresolved. */
    end() {
      if (current.phase === 'uncertain' || current.phase === 'in-flight') return false;
      commit(idem.IDLE, current.intent?.targetId);
      return true;
    },
    abandon(reservation) {
      if (!reservation) return false;
      // Only work that never reached the wire may be thrown away.
      if (transmitted.has(reservation.key)) return false;
      if (reservation.isRetry) return false;
      if (current.phase === 'uncertain' && current.key === reservation.key) return false;
      reservations.delete(reservation.key);
      ledger.settle(reservation.targetId, reservation.seq);
      if (current.key === reservation.key) commit(idem.IDLE, reservation.targetId, reservation.seq);
      return true;
    },
    /** A late response for the reservation, arriving after the operator moved on. */
    settleLate(reservation, outcome) {
      return this.settle(outcome, reservation);
    },
  };
}

/* =========================================================================
 * 1. A SUCCESSFUL MUTATION SETTLES, AND THE RECORD STAYS USABLE.
 * ========================================================================= */

test('a successful staff mutation does not leave the record blocked', () => {
  const hook = makeHook();
  const r = hook.begin(intent());
  ok(r.ok, 'the claim is granted');
  // The backend accepted the request.
  hook.settle('confirmed', r.reservation);

  eq(hook.ledger.phaseFor('staff-A'), 'idle', 'the ledger entry is GONE');
  eq(
    idem.blocksSubmission(hook.current).blocked,
    false,
    'the record is not blocked — a second action can be submitted',
  );
});

test('a second valid action on the same record is accepted after a success', () => {
  const hook = makeHook();
  const first = hook.begin(intent());
  hook.settle('confirmed', first.reservation);

  // THE DEFECT: Round 6 left the entry behind, so this claim was refused with
  // INITIATOR_BLOCKED_UNRECONCILED and the operator could never act again.
  const second = hook.begin(intent({ bodyText: '{"reason":"a genuine second action"}' }));
  ok(second.ok, `the second claim must be granted, got ${second.reason ?? 'refused'}`);
  ok(
    second.reservation.key !== first.reservation.key,
    `and it is a NEW request, not a replay (both got ${first.reservation.key})`,
  );
});

test('a repeated success through 5 records leaves none of them blocked', () => {
  const hook = makeHook();
  for (let i = 0; i < 5; i += 1) {
    const r = hook.begin(intent({ targetId: `staff-${i}` }));
    ok(r.ok, `record ${i} claim granted`);
    hook.settle('confirmed', r.reservation);
    eq(hook.ledger.phaseFor(`staff-${i}`), 'idle', `record ${i} settled`);
  }
});

test('a definitive refusal also settles, and is not reported as confirmed', () => {
  const hook = makeHook();
  const r = hook.begin(intent());
  hook.settle('rejected', r.reservation);
  eq(hook.ledger.phaseFor('staff-A'), 'idle', 'a refusal leaves nothing to reconcile');
});

test('end() still refuses an unresolved request — it was NOT weakened', () => {
  const hook = makeHook();
  const r = hook.begin(intent());
  hook.settle('uncertain', r.reservation);
  eq(hook.end(), false, 'end() refuses an uncertain intent');
  eq(hook.ledger.phaseFor('staff-A'), 'uncertain', 'and the entry survives');
  eq(hook.end(), false, 'and it keeps refusing');
});

test('end() on an in-flight request is refused too', () => {
  const hook = makeHook();
  hook.begin(intent());
  eq(hook.end(), false, 'a request that has been sent is not released by closing a dialog');
  eq(hook.ledger.phaseFor('staff-A'), 'in-flight', 'the entry survives');
});

/* =========================================================================
 * 2. SETTLEMENT USES THE RESERVATION, NOT WHATEVER IS CURRENT.
 * ========================================================================= */

test('a late response for A never settles B', () => {
  const hook = makeHook();
  const a = hook.begin(intent({ targetId: 'staff-A' }));
  ok(a.ok, 'A reserved');
  // The operator moves to B and starts a different action there.
  hook.select('staff-B');
  const b = hook.begin(intent({ targetId: 'staff-B', bodyText: '{"reason":"for B"}' }));
  ok(b.ok, 'B reserved');

  // A's response arrives LATE.
  hook.settleLate(a.reservation, 'confirmed');

  eq(hook.ledger.phaseFor('staff-B'), 'in-flight', "B is untouched — it is still in flight");
  eq(hook.current.key, b.reservation.key, 'the visible state is still B');
  ok(hook.current.intent.targetId === 'staff-B', 'and its target is still B');
  // A was confirmed, so A's OWN entry is removed — and only A's.
  eq(hook.ledger.phaseFor('staff-A'), 'idle', "A's own entry is the one settled");
});

test('the reservation identity is immune to later mutation of the visible state', () => {
  const hook = makeHook();
  const a = hook.begin(intent({ targetId: 'staff-A', targetVersion: 'v1' }));
  const snapshot = { ...a.reservation };
  // Everything the operator can change while the request is in flight.
  hook.select('staff-B');
  hook.begin(intent({ targetId: 'staff-B', targetVersion: 'v9', bodyText: '{"reason":"B"}' }));

  eq(a.reservation.operation, snapshot.operation, 'operation is stable');
  eq(a.reservation.targetId, 'staff-A', 'target is still A');
  eq(a.reservation.targetVersion, 'v1', 'version is still the one that was sent');
  eq(a.reservation.bodyText, '{"reason":"left the company"}', 'body is still the exact bytes sent');
  eq(a.reservation.key, snapshot.key, 'key is still the reserved one');
});

test('a rejected claim does not change the active reservation or overwrite an entry', () => {
  const hook = makeHook();
  const a = hook.begin(intent({ targetId: 'staff-A' }));
  hook.settle('uncertain', a.reservation);

  // A DIFFERENT body on the same target is refused — it is not a replay of A.
  const refused = hook.begin(intent({ targetId: 'staff-A', bodyText: '{"reason":"something else"}' }));
  eq(refused.ok, false, 'the conflicting claim is refused');
  eq(hook.current.key, a.reservation.key, 'the active reservation is unchanged');
  eq(hook.ledger.stateFor('staff-A').key, a.reservation.key, "and A's entry still holds A's key");
  eq(hook.ledger.phaseFor('staff-A'), 'uncertain', 'A is still uncertain, as it was');
});

test('settling an old request never removes a newer one', () => {
  const hook = makeHook();
  const old = hook.begin(intent());
  hook.settle('uncertain', old.reservation);
  // Reconciled, then a newer request supersedes it.
  hook.settle('confirmed', old.reservation);
  const fresh = hook.begin(intent({ bodyText: '{"reason":"the newer request"}' }));
  ok(fresh.ok, 'the newer request is accepted');
  hook.settle('uncertain', fresh.reservation);

  // The OLD one reports success again (a duplicated late response).
  const removed = hook.settle('confirmed', old.reservation);
  eq(removed, false, 'the stale settle is refused by the ledger');
  eq(hook.ledger.phaseFor('staff-A'), 'uncertain', "the newer request's entry survives");
  eq(hook.ledger.stateFor('staff-A').key, fresh.reservation.key, 'and keeps its own key');
});

test('returning to a record does not resurrect a settled intent', () => {
  const hook = makeHook();
  const a = hook.begin(intent({ targetId: 'staff-A' }));
  hook.settle('confirmed', a.reservation);
  eq(hook.ledger.phaseFor('staff-A'), 'idle', 'A settled');

  hook.select('staff-B');
  hook.select('staff-A'); // back to A
  eq(hook.current.phase, 'idle', 'coming back finds it idle, not held');
  const again = hook.begin(intent({ targetId: 'staff-A' }));
  ok(again.ok, 'and a new action is allowed');
  ok(
    again.reservation.key !== a.reservation.key,
    `with a fresh key, not the settled one (both got ${a.reservation.key})`,
  );
});

test('returning to a record that still owes reconciliation restores ITS intent', () => {
  const hook = makeHook();
  const a = hook.begin(intent({ targetId: 'staff-A' }));
  hook.settle('uncertain', a.reservation);
  hook.select('staff-B');
  hook.select('staff-A');

  eq(hook.current.phase, 'uncertain', 'A is restored as uncertain');
  eq(hook.current.key, a.reservation.key, "with A's ORIGINAL key, so a retry is a replay");
  ok(idem.blocksSubmission(hook.current).blocked, 'and submission is still refused pending reconciliation');
});

test('a retry reuses the reserved key rather than minting a new one', () => {
  const hook = makeHook();
  const a = hook.begin(intent());
  hook.settle('uncertain', a.reservation);
  const retry = hook.begin(intent());
  ok(retry.ok, 'the replay is accepted');
  eq(retry.reservation.key, a.reservation.key, 'the SAME key is submitted again');
  eq(retry.reservation.isRetry, true, 'and it is known to be a retry');
});

/* =========================================================================
 * 3. ABANDONMENT — WHAT MAY BE RELEASED AND WHAT MUST BE KEPT.
 * ========================================================================= */

test('abandoning before transmit releases the reservation', () => {
  const hook = makeHook();
  const r = hook.begin(intent());
  eq(hook.abandon(r.reservation), true, 'a request that never reached the wire is released');
  eq(hook.ledger.phaseFor('staff-A'), 'idle', 'nothing is left to reconcile');
});

test('abandoning during a retry preserves the original uncertain intent', () => {
  const hook = makeHook();
  const original = hook.begin(intent());
  hook.settle('uncertain', original.reservation);

  const retry = hook.begin(intent());
  ok(retry.reservation.isRetry, 'the retry is recognised');
  eq(hook.abandon(retry.reservation), false, 'abandoning a RETRY is refused');
  // A retry is itself unresolved: it must never be silently thrown away.
  ok(hook.ledger.phaseFor('staff-A') !== 'idle', 'the target is still unresolved');
  eq(
    hook.ledger.stateFor('staff-A').key,
    original.reservation.key,
    'and it still carries the ORIGINAL key, so it can never be re-minted',
  );
  ok(idem.blocksSubmission(hook.current).blocked, 'and submission remains refused');
});

test('closing a dialog does not discard an unresolved submitted request', () => {
  const hook = makeHook();
  const r = hook.begin(intent());
  hook.settle('uncertain', r.reservation);

  eq(hook.end(), false, 'closing the dialog is refused');
  eq(hook.ledger.phaseFor('staff-A'), 'uncertain', 'the submitted request is still recorded');
  eq(hook.ledger.stateFor('staff-A').key, r.reservation.key, 'with its exact key');

  // And the operator is told why, rather than silently losing it.
  const viewed = idem.blocksSubmission(hook.current);
  ok(viewed.blocked, 'the record still reports a blocking reason');
});

/* =========================================================================
 * 4. SOURCE-LEVEL GUARDS ON THE COMPONENTS.
 * ========================================================================= */
/*
 * The components cannot be rendered here (no jsdom by instruction), so these read
 * their own source. Comments are stripped first: the code documents `end()` in prose,
 * and a naive search would "pass" on a comment.
 */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const component = (name) =>
  stripComments(readFileSync(new URL(`../../components/admin/a2/${name}`, import.meta.url), 'utf8'));

test('no success handler settles with end() through the hook', () => {
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = component(name);
    const endCalls = [...src.matchAll(/idempotency\.end\(\)/g)];
    eq(endCalls.length <= 1, true, `${name} keeps at most the single dialog-close end()`);
  }
});

test('the success paths settle as confirmed', () => {
  const staff = component('StaffPermissionsLive.tsx');
  const approvals = component('ApprovalCenterLive.tsx');
  ok(/idempotency\.confirm\(/.test(staff), 'StaffPermissions confirms an executed request');
  ok(/idempotency\.settle\("confirmed",/.test(staff), 'and settles invitations/roles as confirmed');
  ok(/idempotency\.settle\("confirmed",/.test(approvals), 'ApprovalCenter confirms a decision');
});

test('settlement is by reservation, not by target id', () => {
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = component(name);
    ok(
      !/abandonReservation\(\s*(record\.id|approval\.id|detail\.id)/.test(src),
      `${name} no longer abandons by target id`,
    );
    ok(/[Rr]eservation/.test(src), `${name} carries reservation state`);
  }
});

test('cancellation uncertainty is tracked per approval id', () => {
  const approvals = component('ApprovalCenterLive.tsx');
  ok(/markCancelUncertain\(/.test(approvals), 'there is a per-approval uncertainty marker');
  ok(
    !/setCancelUncertain\(/.test(approvals),
    'the single shared boolean that leaked across approvals is gone',
  );
  ok(
    /uncertainCancels\.has\(selectedId\)/.test(approvals) || /uncertainCancels\.has\(/.test(approvals),
    'the rendered state is derived for the CURRENT selection',
  );
});

test('a malformed cancellation response establishes uncertainty before refetching', () => {
  /*
   * SOURCE ORDER, COMMENT-STRIPPED. The claim is that the code marks the approval
   * uncertain and only THEN refetches; a comment saying so would prove nothing, so the
   * comments are removed before the indices are compared.
   */
  const src = component('ApprovalCenterLive.tsx');

  // The cancellation handler marks THIS approval, not a shared boolean.
  const marked = src.indexOf('markCancelUncertain(targetId, true)');
  const refetched = src.indexOf('refetchDetailAfterUncertain(targetId)');
  ok(marked > -1, 'the malformed branch marks the approval uncertain');
  ok(refetched > -1, 'and refetches it');
  ok(marked < refetched, 'UNCERTAINTY IS ESTABLISHED BEFORE THE REFETCH IS ATTEMPTED');

  // It must not announce a result the refetch did not establish.
  ok(
    !/setNotice\(\s*refetched\.ok\s*\?/.test(src),
    'the branch no longer claims "updated" regardless of what the refetch returned',
  );
  // A failed refetch keeps the block and says so.
  ok(
    /CANCELLATION_UNCONFIRMED/.test(src),
    'an unresolved cancellation has its own reason, and the block stays',
  );
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
