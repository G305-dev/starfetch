/**
 * INTENT-LEDGER LIFECYCLE — AGAINST THE REAL `IntentLedger` CLASS.
 *
 * ---------------------------------------------------------------------------
 * THE DEFECT THESE TESTS LOCK DOWN
 * ---------------------------------------------------------------------------
 * `IntentLedger.record()` read the target from the NEW state before handling the idle
 * case:
 *
 *     const targetId = state.intent?.targetId;
 *     if (!targetId) return state;
 *     if (state.phase === "idle") { this.byTarget.delete(targetId); return state; }
 *
 * Settling returns `IDLE`, and `IDLE.intent` is `null`. So `return state` always ran
 * first and the `delete` was unreachable. A confirmed request stayed in the ledger
 * forever, and `beginIntent` — which sees `phase: "uncertain"` on the stale entry —
 * permanently refused every later action on that record.
 *
 * The tests below would each have failed before the correction. They are written
 * against the adapter's own API and exercise the lifecycle the components use, not a
 * parallel copy of it.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error('A2_COMPILED_ROOT is not set. Run through tests/a2/run-all.mjs.');
  process.exit(1);
}

/*
 * The compiled modules are COMMONJS (tsc emits `--module commonjs`), while this suite
 * is ESM like the others in this directory. `createRequire` bridges the two without
 * adding a bundler or a dependency.
 */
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

/** A key minter with no randomness, so a replay is distinguishable from a re-mint. */
function minter() {
  let n = 0;
  return () => `key-${++n}`;
}

const intent = (over = {}) => ({
  operation: 'staffSuspend',
  targetId: 'staff-A',
  targetVersion: 3,
  bodyText: '{"reason":"A reason long enough"}',
  ...over,
});

console.log('── intent-ledger.behavior.mjs ────────────────────────');

// ---------------------------------------------------------------------------
// 1. THE ORIGINAL DEFECT: a settled entry must be DELETED.
// ---------------------------------------------------------------------------
test('a confirmed request removes its exact ledger entry', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint);
  ok(claim.ok, 'the first claim must be granted');
  ledger.record(claim.state, 'staff-A');
  eq(ledger.phaseFor('staff-A'), 'in-flight', 'entry recorded');

  // Settle as confirmed — the value `settleIntent("confirmed")` produces is IDLE.
  const settled = idem.settleIntent(claim.state, 'confirmed');
  eq(settled.phase, 'idle', 'a confirmed settle is idle');
  eq(settled.intent, null, 'and carries NO intent — this is why the old delete never ran');

  ledger.record(settled, 'staff-A');
  eq(ledger.phaseFor('staff-A'), 'idle', 'the entry is gone');
  eq(ledger.unresolvedTargets(), [], 'nothing is left unresolved');
});

test('a definitively rejected request removes its exact ledger entry', () => {
  const ledger = new adapter.IntentLedger();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), minter());
  ledger.record(claim.state, 'staff-A');
  ledger.record(idem.settleIntent(claim.state, 'rejected'), 'staff-A');
  eq(ledger.phaseFor('staff-A'), 'idle', 'a rejection is also a settle, so it deletes too');
});

test('settling is scoped: another target keeps its unresolved entry', () => {
  const ledger = new adapter.IntentLedger();
  const a = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), minter());
  ledger.record(a.state, 'staff-A');
  ledger.record(idem.settleIntent(a.state, 'uncertain'), 'staff-A');

  const b = adapter.claimIntent(ledger.stateFor('staff-B'), intent({ targetId: 'staff-B' }), minter());
  ledger.record(b.state, 'staff-B');

  // A is resolved; B must be untouched.
  ledger.record(idem.settleIntent(ledger.stateFor('staff-A'), 'confirmed'), 'staff-A');
  eq(ledger.phaseFor('staff-A'), 'idle', 'A settled');
  eq(ledger.phaseFor('staff-B'), 'in-flight', 'B survives A being settled');
});

// ---------------------------------------------------------------------------
// 2. A SETTLED REQUEST CANNOT BE RESURRECTED BY RETURNING TO THE RECORD.
// ---------------------------------------------------------------------------
test('returning to a settled record does not resurrect its intent', () => {
  const ledger = new adapter.IntentLedger();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), minter());
  ledger.record(claim.state, 'staff-A');
  ledger.record(idem.settleIntent(claim.state, 'confirmed'), 'staff-A');

  // What `resumeFor` does when the operator navigates back.
  const restored = ledger.stateFor('staff-A');
  eq(restored.phase, 'idle', 'a settled target resumes idle, not uncertain');
  eq(ledger.isUnresolved('staff-A'), false, 'and owes nothing');
});

test('a settled record accepts a genuinely new intent with a FRESH key', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const first = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint);
  ledger.record(first.state, 'staff-A');
  ledger.record(idem.settleIntent(first.state, 'confirmed'), 'staff-A');

  const second = adapter.claimIntent(
    ledger.stateFor('staff-A'),
    intent({ bodyText: '{"reason":"A different reason entirely"}' }),
    mint,
  );
  ok(second.ok, 'a settled record must be actionable again — the defect made this impossible');
  ok(second.key !== first.key, 'and the new intent gets a new key');
});

// ---------------------------------------------------------------------------
// 3. AN UNRESOLVED INTENT IS PRESERVED, EXACTLY.
// ---------------------------------------------------------------------------
test('an unresolved request retains operation, target, version, body and key', () => {
  const ledger = new adapter.IntentLedger();
  const original = intent();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), original, minter());
  ledger.record(idem.settleIntent(claim.state, 'uncertain'), 'staff-A');

  const held = ledger.stateFor('staff-A');
  eq(held.phase, 'uncertain', 'still held');
  eq(held.key, claim.key, 'the ORIGINAL key is retained');
  eq(held.intent.operation, original.operation, 'operation retained');
  eq(held.intent.targetId, original.targetId, 'target retained');
  eq(held.intent.targetVersion, original.targetVersion, 'version retained');
  eq(held.intent.bodyText, original.bodyText, 'the EXACT body text is retained');
});

test('retrying an unresolved intent replays the ORIGINAL key', () => {
  const ledger = new adapter.IntentLedger();
  const original = intent();
  const mint = minter();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), original, mint);
  ledger.record(idem.settleIntent(claim.state, 'uncertain'), 'staff-A');

  const retry = adapter.claimIntent(ledger.stateFor('staff-A'), original, mint);
  ok(retry.ok, 'an exact retry is allowed');
  eq(retry.key, claim.key, 'and it is a REPLAY, not a second mutation');
});

test('a DIFFERENT body on the same target is refused while unresolved', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint);
  ledger.record(idem.settleIntent(claim.state, 'uncertain'), 'staff-A');

  const other = adapter.claimIntent(
    ledger.stateFor('staff-A'),
    intent({ bodyText: '{"reason":"Edited after the failure"}' }),
    mint,
  );
  eq(other.ok, false, 'a changed body is a different intent and must not be minted');
  ok(!('key' in other), 'and the refusal carries NO key at all');
});

// ---------------------------------------------------------------------------
// 4. SWITCHING RECORDS PRESERVES UNRESOLVED AND IN-FLIGHT WORK.
// ---------------------------------------------------------------------------
test('switching records preserves the unresolved intent of the first', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const a = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint);
  ledger.record(idem.settleIntent(a.state, 'uncertain'), 'staff-A');

  // Operator moves to B and starts something there.
  const b = adapter.claimIntent(ledger.stateFor('staff-B'), intent({ targetId: 'staff-B' }), mint);
  ledger.record(b.state, 'staff-B');

  eq(ledger.phaseFor('staff-A'), 'uncertain', "A's unresolved work survives the switch");
  eq(ledger.stateFor('staff-A').key, a.key, "and keeps A's original key");
  eq(ledger.phaseFor('staff-B'), 'in-flight', 'B is independently in flight');
});

test('two unresolved targets are both reported', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  for (const t of ['staff-A', 'staff-B']) {
    const c = adapter.claimIntent(ledger.stateFor(t), intent({ targetId: t }), mint);
    ledger.record(idem.settleIntent(c.state, 'uncertain'), t);
  }
  eq(ledger.unresolvedTargets().sort(), ['staff-A', 'staff-B'], 'both owe reconciliation');
});

// ---------------------------------------------------------------------------
// 5. A LATE RESPONSE CANNOT SETTLE ANOTHER RECORD'S INTENT.
// ---------------------------------------------------------------------------
test('settling with the wrong target leaves the real entry untouched', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const a = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint);
  ledger.record(idem.settleIntent(a.state, 'uncertain'), 'staff-A');
  const b = adapter.claimIntent(ledger.stateFor('staff-B'), intent({ targetId: 'staff-B' }), mint);
  ledger.record(b.state, 'staff-B');

  /*
   * A response for B arrives late, while the operator is on A. It must not clear A's
   * entry, and it must not invent one for a record that has none.
   */
  ledger.record(idem.settleIntent(b.state, 'confirmed'), 'staff-B');
  eq(ledger.phaseFor('staff-A'), 'uncertain', "A's restriction survives a settle aimed at B");
  eq(ledger.phaseFor('staff-B'), 'idle', 'B is settled');

  // And a settle naming a record with NO entry must not create one.
  ledger.record(idem.settleIntent(b.state, 'uncertain'), 'staff-C');
  eq(ledger.phaseFor('staff-C'), 'uncertain', 'an explicit settle records the named target');
  eq(ledger.phaseFor('staff-A'), 'uncertain', 'still untouched');
});

test('isUnresolved counts in-flight as unresolved', () => {
  const ledger = new adapter.IntentLedger();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), minter());
  ledger.record(claim.state, 'staff-A');
  eq(ledger.isUnresolved('staff-A'), true, 'a request still being sent has not been settled');
});

// ---------------------------------------------------------------------------
// 6. DIALOG CLOSURE DOES NOT DISCARD UNRESOLVED WORK.
// ---------------------------------------------------------------------------
test('the ledger holds an unresolved entry until it is explicitly settled', () => {
  const ledger = new adapter.IntentLedger();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), minter());
  ledger.record(idem.settleIntent(claim.state, 'uncertain'), 'staff-A');

  // Nothing in closing a dialog reaches the ledger. Only `settle` may remove it.
  eq(ledger.phaseFor('staff-A'), 'uncertain', 'closing a dialog changes nothing by itself');
  ledger.settle('staff-A');
  eq(ledger.phaseFor('staff-A'), 'idle', 'and an explicit settle is what removes it');
});


// ---------------------------------------------------------------------------
// 7. ROUND 7 HOTFIX — EXACT INTENT SETTLEMENT
// ---------------------------------------------------------------------------
/*
 * These cover the defect where the hook settled with `settleIntent(ref.current, …)`.
 * `ref.current` is shared and mutable: while request A for staff A was in flight the
 * operator could open staff B, and A's response would then be applied to B's claim.
 */
test('a reservation carries the full immutable identity', () => {
  const ledger = new adapter.IntentLedger();
  const original = intent();
  const claim = adapter.claimIntent(ledger.stateFor('staff-A'), original, minter(), 7);
  ok(claim.ok, 'the claim is granted');
  const r = claim.reservation;
  eq(r.operation, original.operation, 'operation captured');
  eq(r.targetId, original.targetId, 'target captured');
  eq(r.targetVersion, original.targetVersion, 'version captured');
  eq(r.bodyText, original.bodyText, 'exact body captured');
  eq(r.key, claim.key, 'the minted key captured');
  eq(r.seq, 7, 'the monotonic stamp captured');
  eq(r.isRetry, false, 'a first attempt is not a retry');
});

test('a retry reservation is marked as a retry and reuses the original key', () => {
  const ledger = new adapter.IntentLedger();
  const original = intent();
  const mint = minter();
  const first = adapter.claimIntent(ledger.stateFor('staff-A'), original, mint, 1);
  ledger.record(idem.settleIntent(first.state, 'uncertain'), 'staff-A', 1);
  const retry = adapter.claimIntent(ledger.stateFor('staff-A'), original, mint, 2);
  eq(retry.reservation.isRetry, true, 'the reservation knows it is a replay');
  eq(retry.key, first.key, 'and reuses the ORIGINAL key');
});

test('a refused claim returns NO reservation and does not change state', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const first = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint, 1);
  ledger.record(idem.settleIntent(first.state, 'uncertain'), 'staff-A', 1);
  const refused = adapter.claimIntent(
    ledger.stateFor('staff-A'),
    intent({ bodyText: '{"reason":"a different reason entirely"}' }),
    mint,
    2,
  );
  eq(refused.ok, false, 'refused');
  ok(!('reservation' in refused), 'a refusal carries no reservation of its own');
  // And the original entry survives intact for reconciliation.
  eq(ledger.phaseFor('staff-A'), 'uncertain', "A's unresolved entry is untouched by the refusal");
  eq(ledger.stateFor('staff-A').key, first.key, 'with its original key');
});

test('settling an OLD request does not remove a NEWER one on the same target', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  // Request 1 for staff A.
  const r1 = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint, 1);
  ledger.record(idem.settleIntent(r1.state, 'uncertain'), 'staff-A', 1);
  // Resolved, then a NEWER request 2 on the same record.
  ledger.settle('staff-A', 1);
  const r2 = adapter.claimIntent(
    ledger.stateFor('staff-A'),
    intent({ bodyText: '{"reason":"a second, newer request"}' }),
    mint,
    2,
  );
  ledger.record(idem.settleIntent(r2.state, 'uncertain'), 'staff-A', 2);

  // Request 1's late response arrives now and claims success.
  const removed = ledger.settle('staff-A', 1);
  eq(removed, false, 'the older settle is refused');
  eq(ledger.phaseFor('staff-A'), 'uncertain', "the NEWER request's entry survives");
  eq(ledger.stateFor('staff-A').key, r2.key, 'and it is still request 2s key');
});

test('settling the CURRENT request does remove its entry', () => {
  const ledger = new adapter.IntentLedger();
  const r = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), minter(), 5);
  ledger.record(idem.settleIntent(r.state, 'uncertain'), 'staff-A', 5);
  const removed = ledger.settle('staff-A', 5);
  eq(removed, true, 'the current settle succeeds');
  eq(ledger.phaseFor('staff-A'), 'idle', 'and the record is actionable again');
});

test('a successful settle on one target leaves another target untouched', () => {
  const ledger = new adapter.IntentLedger();
  const mint = minter();
  const a = adapter.claimIntent(ledger.stateFor('staff-A'), intent(), mint, 1);
  ledger.record(idem.settleIntent(a.state, 'uncertain'), 'staff-A', 1);
  const b = adapter.claimIntent(ledger.stateFor('staff-B'), intent({ targetId: 'staff-B' }), mint, 2);
  ledger.record(idem.settleIntent(b.state, 'uncertain'), 'staff-B', 2);

  // A is confirmed and removed.
  ledger.record(idem.settleIntent(ledger.stateFor('staff-A'), 'confirmed'), 'staff-A', 1);
  eq(ledger.phaseFor('staff-A'), 'idle', 'A settled');
  eq(ledger.phaseFor('staff-B'), 'uncertain', 'B still owes reconciliation');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
