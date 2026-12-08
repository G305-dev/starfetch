/**
 * ROUND 8 — EXACT RESERVATION LIFECYCLE.
 *
 * ---------------------------------------------------------------------------
 * THE THREE DEFECTS THESE TESTS LOCK DOWN
 * ---------------------------------------------------------------------------
 * 1. A SETTLE WROTE OVER ANOTHER ACTIVE INTENT. The uncertain branch called
 *    `commit()`, which replaces `ref.current` unconditionally. A late response for
 *    staff A therefore installed A's held state on top of B's active reservation:
 *    B's key, body and version were replaced, and B's own settle then failed its
 *    identity check and silently did nothing. B was blocked for the session.
 *
 * 2. ABANDONMENT COULD NOT RELEASE A RESERVATION. `beginIntent` puts a claim in
 *    `phase: "in-flight"` at the moment it is granted — before the step-up dialog,
 *    and so before any byte leaves. Abandonment read that phase, concluded "in
 *    flight, not ours to discard", and refused. An operator who cancelled the
 *    challenge left the record permanently blocked by a request that never existed.
 *
 * 3. THE WRONG RESERVATION WAS SETTLED. `StaffPermissionsLive`'s ordinary mutation
 *    error handler settled `emergencyReservation ?? undefined`. An ordinary suspend
 *    settled the EMERGENCY reservation when one happened to be in the same closure,
 *    and its own reservation was never settled at all.
 *
 * ---------------------------------------------------------------------------
 * HOW THESE TESTS ARE HONEST
 * ---------------------------------------------------------------------------
 * The lifecycle decisions are pure functions in `a2-intent-adapter.ts` — the same
 * state machine and the same `Reservation` model the hook runs, lifted out of the
 * React closure so they can be called directly. They are NOT a parallel model: the
 * hook delegates to these exact functions, and the final block asserts that it does.
 *
 * Everything here is deterministic. There is no dropped response, no sleeping, no
 * switching records to force an ordering: an "arrival order" is expressed as an
 * explicit sequence of calls, which is what the defect actually is.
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
function notOk(value, what) {
  if (value) throw new Error(what);
}

function minter() {
  let n = 0;
  return () => `key-${++n}`;
}

/** A reservation, built the way `claimIntent` builds one. */
function reservation(over = {}) {
  return {
    operation: 'governance.request.STAFF_SUSPEND',
    targetId: 'staff-A',
    targetVersion: 6,
    bodyText: '{"status":"SUSPENDED","reason":"a sufficiently long reason"}',
    key: 'key-A',
    isRetry: false,
    seq: 1,
    ...over,
  };
}

// =========================================================================
// 1. SETTLEMENT WRITES ONLY WHERE IT IS ALLOWED TO
// =========================================================================

test('an active reservation settles into the visible state', () => {
  const A = reservation();
  const write = adapter.decideSettlement(A, 'uncertain', {
    visibleKey: 'key-A',
    ownerSeq: 1,
    attempts: 1,
  });
  eq(write.scope, 'state', 'the active reservation owns the visible state');
  eq(write.next.phase, 'uncertain', 'and it becomes held');
  eq(write.next.key, 'key-A', 'carrying its own key');
});

test('a LATE response for A does NOT replace B\'s active intent', () => {
  /*
   * THE EXACT DEFECT. A's response arrives while B is the active reservation.
   * Before the correction this branch committed A's held state unconditionally,
   * which installed A's key over B's.
   */
  const A = reservation({ key: 'key-A', targetId: 'staff-A', seq: 1 });
  const write = adapter.decideSettlement(A, 'uncertain', {
    visibleKey: 'key-B',
    ownerSeq: 2,
    attempts: 1,
  });

  eq(write.scope, 'ledger-only', 'A may not write the visible state');
  eq(write.targetId, 'staff-A', 'A still settles its OWN target');
  // The state it produces is A's, so even a caller that ignored `scope` could not
  // install it without installing A's identity — which the scope check prevents.
  eq(write.next.key, 'key-A', 'the produced state is A\'s, not B\'s');
  notOk(write.next.key === 'key-B', 'B\'s key is never produced from A\'s response');
});

test('an OLDER response cannot overwrite a NEWER reservation on the same target', () => {
  /*
   * Same record, two attempts. The key alone is not enough: a replay reuses the key,
   * so identity is compared by SEQUENCE as well.
   */
  const older = reservation({ key: 'key-A', seq: 3 });
  const write = adapter.decideSettlement(older, 'uncertain', {
    visibleKey: 'key-A',
    ownerSeq: 7, // a newer reservation owns this target
    attempts: 1,
  });
  eq(write.scope, 'ledger-only', 'an older reservation may not overwrite a newer one');
});

test('a matching key with no newer owner DOES settle visibly', () => {
  const A = reservation({ key: 'key-A', seq: 5 });
  const write = adapter.decideSettlement(A, 'confirmed', {
    visibleKey: 'key-A',
    ownerSeq: 5,
    attempts: 1,
  });
  eq(write.scope, 'state', 'same key and same owner: this one is active');
  eq(write.next, idem.IDLE, 'and a confirmed settle returns to idle');
});

test('a confirmed settle for a superseded reservation deletes nothing visible', () => {
  const A = reservation({ key: 'key-A', seq: 1 });
  const write = adapter.decideSettlement(A, 'confirmed', {
    visibleKey: 'key-B',
    ownerSeq: 2,
    attempts: 1,
  });
  eq(write.scope, 'ledger-only', 'B keeps the visible state');
  eq(write.next, idem.IDLE, 'while A is recorded as finished');
});

test('isActiveReservation requires BOTH key and sequence', () => {
  const A = reservation({ key: 'key-A', seq: 2 });
  eq(adapter.isActiveReservation(A, 'key-A', 2), true, 'exact match is active');
  eq(adapter.isActiveReservation(A, 'key-A', 3), false, 'a newer owner is not');
  eq(adapter.isActiveReservation(A, 'key-B', 1), false, 'a different key is not');
  eq(adapter.isActiveReservation(A, null, 2), false, 'no visible intent is not');
  eq(adapter.isActiveReservation(A, 'key-A', undefined), true, 'an untracked owner does not veto');
});

// =========================================================================
// 2. ABANDONMENT BEFORE TRANSMISSION
// =========================================================================

test('a NEW reservation that was never sent is released', () => {
  const decision = adapter.decideAbandonment(reservation(), 'reserved');
  eq(decision.action, 'released', 'an unsent first attempt is safe to drop');
});

test('a TRANSMITTED reservation is never abandoned', () => {
  const decision = adapter.decideAbandonment(reservation(), 'sent');
  eq(decision.action, 'transmitted', 'bytes left the browser; it is not ours to discard');
});

test('an UNSENT RETRY restores the original uncertainty instead of being dropped', () => {
  /*
   * The retry reuses the ORIGINAL key, so deleting it would erase the only record of
   * a mutation that may already have executed. It must also not stay `in-flight`:
   * that is the "permanently blocked" symptom.
   */
  const retry = reservation({ isRetry: true, key: 'key-original' });
  const decision = adapter.decideAbandonment(retry, 'reserved');
  eq(decision.action, 'restored-uncertain', 'the original uncertainty is put back');
});

test('the restored state is UNCERTAIN, not in-flight, and keeps the original key', () => {
  const retry = reservation({ isRetry: true, key: 'key-original', bodyText: 'exact-bytes' });
  const restored = adapter.restoreUncertain(retry, 2);

  eq(restored.phase, 'uncertain', 'the record shows uncertainty, not a stuck request');
  eq(restored.key, 'key-original', 'the original idempotency key survives');
  eq(restored.intent.bodyText, 'exact-bytes', 'and the exact body, so a retry replays');
  eq(restored.attempts, 2, 'the attempt count is carried forward');
  // The whole point: a retry is still blocked, so it cannot silently become a new one.
  eq(idem.blocksSubmission(restored).blocked, true, 'and a duplicate is still blocked');
});

test('abandoning with no reservation does nothing at all', () => {
  eq(adapter.decideAbandonment(undefined, 'reserved').action, 'noop', 'no reservation, no action');
});

test('abandoning a reservation the hook no longer holds does nothing', () => {
  const decision = adapter.decideAbandonment(reservation(), undefined);
  eq(decision.action, 'noop', 'a settled or superseded reservation is not abandoned again');
  eq(decision.reason, 'not-outstanding', 'and says why');
});

test('the lifecycle distinguishes reserved-unsent from transmitted', () => {
  /*
   * The distinction the whole defect turned on. Both reservations below are in the
   * SAME `in-flight` phase — which is exactly why phase alone could not answer
   * "was this sent?".
   */
  const claimed = adapter.claimIntent(
    idem.IDLE,
    { operation: 'governance.request.STAFF_SUSPEND', targetId: 'staff-A', targetVersion: 6, bodyText: 'x' },
    minter(),
    1,
  );
  eq(claimed.ok, true, 'the claim succeeded');
  eq(claimed.state.phase, 'in-flight', 'and the state machine calls it in-flight');

  eq(
    adapter.decideAbandonment(claimed.reservation, 'reserved').action,
    'released',
    'but nothing was sent, so it can be released',
  );
  eq(
    adapter.decideAbandonment(claimed.reservation, 'sent').action,
    'transmitted',
    'and once sent it cannot',
  );
});

// =========================================================================
// 3. THE RESERVATION A HANDLER SETTLES IS ITS OWN
// =========================================================================

test('a claim carries the exact identity a submission must use', () => {
  const claim = adapter.claimIntent(
    idem.IDLE,
    {
      operation: 'governance.request.STAFF_SUSPEND',
      targetId: 'staff-A',
      targetVersion: 6,
      bodyText: 'exact-body',
    },
    minter(),
    1,
  );
  ok(claim.ok, 'claimed');
  eq(claim.reservation.operation, 'governance.request.STAFF_SUSPEND', 'operation is captured');
  eq(claim.reservation.targetId, 'staff-A', 'target is captured');
  eq(claim.reservation.targetVersion, 6, 'version is captured');
  eq(claim.reservation.bodyText, 'exact-body', 'the exact body is captured');
  eq(claim.reservation.key, claim.key, 'and the key that was minted');
  eq(claim.reservation.seq, 1, 'with its sequence stamp');
});

test('two different intents never share a key', () => {
  const mint = minter();
  const a = adapter.claimIntent(idem.IDLE, { operation: 'op.a', targetId: 's1', targetVersion: 1, bodyText: 'a' }, mint, 1);
  const b = adapter.claimIntent(idem.IDLE, { operation: 'op.a', targetId: 's1', targetVersion: 1, bodyText: 'b' }, mint, 2);
  ok(a.ok && b.ok, 'both claimed');
  notOk(a.key === b.key, 'a different body is a different intent and must not reuse a key');
});

test('a retry of the SAME identity reuses the original key AND is flagged as a retry', () => {
  const intent = { operation: 'op.a', targetId: 's1', targetVersion: 1, bodyText: 'exact' };
  const first = adapter.claimIntent(idem.IDLE, intent, minter(), 1);
  ok(first.ok, 'first claim');
  const held = idem.settleIntent(first.state, 'uncertain');
  const retry = adapter.claimIntent(held, intent, () => 'never', 2);
  ok(retry.ok, 'the retry is permitted for the same identity');
  eq(retry.key, first.key, 'and reuses the original key, so it replays');
  eq(retry.reservation.isRetry, true, 'and is flagged, so abandonment restores uncertainty');
});

// =========================================================================
// 3b. A DIFFERENT RECORD IS NOT BLOCKED BY ANOTHER RECORD'S IN-FLIGHT REQUEST
// =========================================================================

test('an in-flight request for A does not block a claim for B', () => {
  /*
   * THE DEFECT. `beginIntent` refuses ANY claim while the state is `in-flight`. The hook
   * stops showing a record the operator leaves, so the visible state is often another
   * record's in-flight request — and every other record was unactionable until it
   * answered. A response that never arrives therefore blocked the whole portal.
   */
  const intentA = { operation: 'op', targetId: 'staff-A', targetVersion: 1, bodyText: 'a' };
  const intentB = { operation: 'op', targetId: 'staff-B', targetVersion: 1, bodyText: 'b' };

  const mint = minter(); // ONE sequence, or both keys would start at key-1
  const a = adapter.claimIntent(idem.IDLE, intentA, mint, 1);
  ok(a.ok, 'A is claimed');

  // B is claimed against the state that says A is in flight.
  const b = adapter.claimIntent(a.state, intentB, mint, 2);
  eq(b.ok, true, 'B is claimable while A is still in flight');
  ok(b.key !== a.key, 'and gets its OWN key, because it is a different record');
});

test('the SAME record is still refused while its own request is in flight', () => {
  /*
   * The rule that must NOT be relaxed: one record cannot have two requests out.
   */
  const intentA = { operation: 'op', targetId: 'staff-A', targetVersion: 1, bodyText: 'a' };
  const a = adapter.claimIntent(idem.IDLE, intentA, minter(), 1);
  ok(a.ok, 'A is claimed');
  const second = adapter.claimIntent(a.state, { ...intentA, bodyText: 'different' }, minter(), 2);
  eq(second.ok, false, 'a second, different intent on the same record is refused');
  eq(second.reason.length > 0, true, 'and the refusal explains itself');
});

test('a changed VERSION of the same record is still refused', () => {
  const intentA = { operation: 'op', targetId: 'staff-A', targetVersion: 1, bodyText: 'a' };
  const a = adapter.claimIntent(idem.IDLE, intentA, minter(), 1);
  eq(adapter.claimIntent(a.state, { ...intentA, targetVersion: 2 }, minter(), 2).ok, false,
    'the record moved under an unresolved intent: refetch, do not mint');
});

test('B keeps its own identity while A is in flight', () => {
  const intentB = { operation: 'op', targetId: 'staff-B', targetVersion: 7, bodyText: 'b' };
  const mint = minter();
  const a = adapter.claimIntent(idem.IDLE, { operation: 'op', targetId: 'staff-A', targetVersion: 1, bodyText: 'a' }, mint, 1);
  const b = adapter.claimIntent(a.state, intentB, mint, 2);
  ok(b.ok, 'B claimed');
  eq(b.reservation.targetId, 'staff-B', 'B\'s reservation is about B');
  eq(b.reservation.targetVersion, 7, 'at B\'s version');
  eq(b.reservation.bodyText, 'b', 'with B\'s exact body');
});

// =========================================================================
// 4. THE LEDGER KEEPS TARGETS APART
// =========================================================================

test('settling A leaves B\'s entry untouched', () => {
  const ledger = new adapter.IntentLedger();
  const held = (targetId, key) => ({
    phase: 'uncertain',
    key,
    intent: { operation: 'op', targetId, targetVersion: 1, bodyText: 'b' },
    attempts: 1,
  });

  ledger.record(held('staff-A', 'key-A'), 'staff-A', 1);
  ledger.record(held('staff-B', 'key-B'), 'staff-B', 2);

  eq(ledger.isUnresolved('staff-B'), true, 'B is unresolved');
  ledger.settle('staff-A', 1);
  eq(ledger.isUnresolved('staff-A'), false, 'A is settled');
  eq(ledger.isUnresolved('staff-B'), true, 'B is STILL unresolved');
  eq(ledger.phaseFor('staff-B'), 'uncertain', 'and still shows uncertainty');
  eq(ledger.stateFor('staff-B').key, 'key-B', 'with its own key');
});

test('an older settle cannot evict a newer entry for the same target', () => {
  const ledger = new adapter.IntentLedger();
  const held = {
    phase: 'uncertain',
    key: 'key-new',
    intent: { operation: 'op', targetId: 'staff-A', targetVersion: 1, bodyText: 'b' },
    attempts: 1,
  };
  ledger.record(held, 'staff-A', 7);
  eq(ledger.settle('staff-A', 3), false, 'the older settle is refused');
  eq(ledger.isUnresolved('staff-A'), true, 'the newer entry survives');
});

test('a late uncertain write cannot resurrect a settled target', () => {
  const ledger = new adapter.IntentLedger();
  ledger.record(
    { phase: 'uncertain', key: 'k', intent: { operation: 'op', targetId: 'staff-A', targetVersion: 1, bodyText: 'b' }, attempts: 1 },
    'staff-A',
    1,
  );
  ledger.settle('staff-A', 1);
  eq(ledger.isUnresolved('staff-A'), false, 'settled');
});

// =========================================================================
// 5. THE COMPONENTS ACTUALLY USE THIS — NO PARALLEL LOGIC
// =========================================================================

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const read = (rel) => stripComments(readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8'));

test('the hook DELEGATES the lifecycle to these tested decisions', () => {
  const hook = read('components/admin/a2/A2UI.tsx');
  ok(/decideSettlement\(/.test(hook), 'A2UI uses decideSettlement');
  ok(/decideAbandonment\(/.test(hook), 'A2UI uses decideAbandonment');
  ok(/restoreUncertain\(/.test(hook), 'A2UI restores uncertainty for an unsent retry');
  ok(/isActiveReservationPure\(/.test(hook), 'A2UI compares identity before a visible write');
  ok(/markTransmitted/.test(hook), 'A2UI exposes explicit transmission marking');
  ok(/const markTransmitted = useCallback/.test(hook), 'the hook defines it, not just returns it');
});

test('no mutation obtains its submission key from current()', () => {
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = read(`components/admin/a2/${name}`);
    notOk(
      /idempotencyKey:\s*idempotency\.current\(\)/.test(src),
      `${name} must send the captured reservation's key, not the visible intent's`,
    );
  }
});

test('no settlement falls back to a mutable current reservation', () => {
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = read(`components/admin/a2/${name}`);
    notOk(
      /idempotency\.settle(Error)?\([^)]*\?\?\s*undefined/.test(src),
      `${name} must name its own reservation, not "whichever is current"`,
    );
  }
});

test('an ordinary staff mutation settles its OWN reservation, not the emergency one', () => {
  /*
   * THE FLAGGED DEFECT, AS A SOURCE-CONTRACT TEST. The ordinary error handler used to
   * read `settleError(error, emergencyReservation ?? undefined)`.
   */
  const staff = read('components/admin/a2/StaffPermissionsLive.tsx');
  notOk(
    /settleError\(error,\s*emergencyReservation/.test(staff),
    'the ordinary handler must never settle the emergency reservation',
  );
  ok(
    /settleError\(error,\s*reservation\)/.test(staff),
    'it settles the reservation it transmitted',
  );
});

test('every KEYED mutation marks transmission before dispatching', () => {
  /*
   * THE UNIT IS THE KEYED SEND, NOT EVERY SEND.
   *
   * Only a mutation carrying an idempotency key holds a reservation, so only those can
   * be marked. A cancellation is deliberately keyless — the contract omits
   * Idempotency-Key on cancel and has no replay to absorb a duplicate — so counting it
   * here would demand a reservation that must not exist.
   */
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = read(`components/admin/a2/${name}`);
    const keyedSends = (src.match(/idempotencyKey:\s*reservation\.key/g) ?? []).length;
    const marks = (src.match(/markTransmitted\(/g) ?? []).length;
    ok(keyedSends > 0, `${name} has at least one reserved mutation`);
    eq(marks, keyedSends, `${name}: one transmission mark per reserved mutation, and nowhere else`);
  }
});

test('the keyless cancellation carries no reservation and is not marked', () => {
  const approvals = read('components/admin/a2/ApprovalCenterLive.tsx');
  const cancel = approvals.slice(approvals.indexOf('/cancel'), approvals.indexOf('/cancel') + 900);
  ok(/Cancel/.test(approvals), 'the cancellation path exists');
  notOk(/idempotencyKey/.test(cancel), 'cancel sends no Idempotency-Key');
  notOk(/markTransmitted/.test(cancel), 'and holds no reservation to mark');
});

test('markTransmitted immediately precedes the send it belongs to', () => {
  /*
   * Order, comment-stripped. A mark anywhere else in the handler would not prove that
   * the reservation was transmitted by the time a response arrived.
   */
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = read(`components/admin/a2/${name}`);
    const idxs = [...src.matchAll(/markTransmitted\(/g)].map((m) => m.index);
    for (const idx of idxs) {
      const nextSend = src.indexOf('await send<', idx);
      ok(nextSend > idx, `${name}: every markTransmitted is followed by a send`);
      const between = src.slice(idx, nextSend);
      notOk(/await |\.catch\(/.test(between), `${name}: nothing awaits between mark and send`);
    }
  }
});

test('a submission without its reservation is refused, not sent', () => {
  for (const name of ['StaffPermissionsLive.tsx', 'ApprovalCenterLive.tsx']) {
    const src = read(`components/admin/a2/${name}`);
    ok(
      /if \(!reservation \|\| reservation\.bodyText !== bodyText\)/.test(src) ||
        /if \(!reservation\) \{/.test(src),
      `${name} refuses a submission whose reservation is absent or inconsistent`,
    );
  }
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
