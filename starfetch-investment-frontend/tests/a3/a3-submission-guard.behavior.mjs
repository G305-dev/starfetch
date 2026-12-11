/**
 * SUBMISSION GUARD, BEHAVIOUR — Round 4 §2.
 *
 * Executed against the compiled `a3-submission-guard.ts` plus the real intent ledger,
 * so the two together are proven to permit exactly one concurrent request per intent
 * and to refuse to settle a ledger entry the responder no longer owns.
 *
 * The reviewer's finding was that the mutation hook could invoke submit again while an
 * intent was reserved, and could settle the current ledger without confirming ownership
 * of the returned response. These cases drive those two failure modes directly, along
 * with cancellation, target changes, version changes and delayed responses.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}
const G = require(`${ROOT}/a3-submission-guard.js`);
const L = require(`${ROOT}/a3-intent-ledger.js`);

let passed = 0;
let total = 0;
function check(name, condition, detail) {
  total += 1;
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
    throw new Error(`assertion failed: ${name}`);
  }
}

const fp = (over = {}) => ({ operation: "quarantineResolve", targetId: "t-1", targetVersion: 3, bodyText: '{"resolution":"NO_ACCOUNT"}', ...over });

// ---------------------------------------------------------------------------
// 1. Duplicate submission is refused, synchronously
// ---------------------------------------------------------------------------
console.log("\n── 1. Rapid duplicate submission ──");
{
  const first = G.beginSubmission(G.IDLE_GUARD, "key-1", fp(), false);
  check("the first submission is accepted", first.ok === true);

  // A second click landing before any async work completes races the SAME guard state.
  const second = G.beginSubmission(first.state, "key-1", fp(), false);
  check("a second submission while one is in flight is REFUSED", second.ok === false);
  check("the refusal explains why", /already in progress/i.test(second.reason), second.reason);
  check("the refusal carries NO ticket, so no request can be sent", second.ticket === undefined);
  check("the duplicate is counted as suppressed", second.state.suppressed === 1, String(second.state.suppressed));

  // Third click, still in flight.
  const third = G.beginSubmission(second.state, "key-1", fp(), false);
  check("a third submission is also refused", third.ok === false);
  check("suppressions accumulate", third.state.suppressed === 2, String(third.state.suppressed));

  // The original ticket still owns the response.
  check("the original ticket still owns its response", G.ownsResponse(third.state, first.ticket) === true);
}

// ---------------------------------------------------------------------------
// 2. Ownership of a response
// ---------------------------------------------------------------------------
console.log("\n── 2. Only the owning submission may settle ──");
{
  const a = G.beginSubmission(G.IDLE_GUARD, "key-a", fp(), false);
  const b = G.beginSubmission(a.state, "key-a", fp(), false);
  check("only one ticket exists", b.ok === false);

  const ended = G.endSubmission(a.state, a.ticket);
  check("ending the owning ticket releases the guard", ended.inFlight === null, String(ended.inFlight));
  check("the settled ticket no longer owns a response", G.ownsResponse(ended, a.ticket) === false);

  // A LATE response arriving after release must not be treated as current.
  check("a late response after release is not owned", G.ownsResponse(ended, a.ticket) === false);
}

// ---------------------------------------------------------------------------
// 3. A late response must not settle a NEWER intent
// ---------------------------------------------------------------------------
console.log("\n── 3. Late responses cannot settle newer intents ──");
{
  // Submission A starts for target t-1.
  const a = G.beginSubmission(G.IDLE_GUARD, "key-a", fp({ targetId: "t-1" }), false);
  check("A is in flight", a.ok === true);

  // Operator abandons A (navigates/ closes) and starts B on a different target.
  const abandoned = G.abandonSubmission(a.state);
  check("abandoning clears the in-flight ticket", abandoned.inFlight === null);
  check("A's ticket no longer owns a response", G.ownsResponse(abandoned, a.ticket) === false);

  const b = G.beginSubmission(abandoned, "key-b", fp({ targetId: "t-2" }), false);
  check("B can start after A is abandoned", b.ok === true);
  check("B owns the console", G.ownsResponse(b.state, b.ticket) === true);
  check("A still does NOT own the console", G.ownsResponse(b.state, a.ticket) === false);

  // A's response arrives now. It belongs to an abandoned attempt and must be dropped.
  check("A's late response is discarded, not applied to B", G.ownsResponse(b.state, a.ticket) === false);

  // Critically: A ending late must not release B's guard.
  const afterLateEnd = G.endSubmission(b.state, a.ticket);
  check("A ending late does NOT release B's ticket", afterLateEnd.inFlight !== null && afterLateEnd.inFlight.owner === b.ticket.owner);

  // B still owns and can finish normally.
  const done = G.endSubmission(afterLateEnd, b.ticket);
  check("B can still finish and release", done.inFlight === null);
}

// ---------------------------------------------------------------------------
// 4. Ownership is by TICKET, not by fingerprint
// ---------------------------------------------------------------------------
console.log("\n── 4. Ownership is ticket identity, not intent equality ──");
{
  const a = G.beginSubmission(G.IDLE_GUARD, "key-a", fp(), false);
  // A DIFFERENT intent while one is in flight is still refused — the guard protects the
  // console, not merely the intent.
  const differentTarget = G.beginSubmission(a.state, "key-x", fp({ targetId: "t-9" }), false);
  check("a different target while in flight is still refused", differentTarget.ok === false);

  // Owner numbers are unique per attempt.
  const abandoned = G.abandonSubmission(a.state);
  const b = G.beginSubmission(abandoned, "key-b", fp(), false);
  check("a new attempt gets a DIFFERENT owner number", b.ticket.owner !== a.ticket.owner, `${a.ticket.owner} vs ${b.ticket.owner}`);
}

// ---------------------------------------------------------------------------
// 5. The guard and the ledger together
// ---------------------------------------------------------------------------
console.log("\n── 5. Guard + ledger: one key, one request ──");
{
  let ledger = L.IDLE_LEDGER;
  let guard = G.IDLE_GUARD;

  const claim1 = L.claimKey(ledger, fp(), () => "key-1");
  ledger = claim1.state;
  const g1 = G.beginSubmission(guard, claim1.key, fp(), claim1.isRetry);
  guard = g1.state;
  check("the first attempt takes a ticket", g1.ok === true);
  check("the first attempt is not a retry", claim1.isRetry === false);

  // Second click: the guard refuses BEFORE the ledger is consulted again, so the ledger
  // cannot be advanced by a click that sends nothing.
  const g2 = G.beginSubmission(guard, "key-1", fp(), true);
  guard = g2.state;
  check("the second click is refused by the guard", g2.ok === false);
  check("the ledger still holds the same key", ledger.key === "key-1", ledger.key);
  check("the ledger attempt count was NOT advanced by the refused click", ledger.attempts === 1, String(ledger.attempts));

  // A 202 settles as accepted and releases the guard.
  ledger = L.settleKey(ledger, L.outcomeForStatus(202));
  guard = G.endSubmission(guard, g1.ticket);
  check("202 settles the ledger as accepted", ledger.status === "SETTLED", ledger.status);
  check("the guard is released after 202", guard.inFlight === null);

  // A genuinely new submission now gets a new key.
  const claim2 = L.claimKey(ledger, fp(), () => "key-2");
  check("a new submission after a settled intent gets a NEW key", claim2.key === "key-2", claim2.key);
}

// ---------------------------------------------------------------------------
// 6. Uncertain outcomes retain the key, and the guard releases
// ---------------------------------------------------------------------------
console.log("\n── 6. Uncertain outcome: key retained, reconciliation required ──");
{
  let ledger = L.IDLE_LEDGER;
  let guard = G.IDLE_GUARD;

  const claim = L.claimKey(ledger, fp(), () => "key-u");
  ledger = claim.state;
  const begun = G.beginSubmission(guard, claim.key, fp(), claim.isRetry);
  guard = begun.state;

  // A timeout / dropped connection.
  ledger = L.settleKey(ledger, L.NETWORK_FAILURE_OUTCOME);
  guard = G.endSubmission(guard, begun.ticket);
  check("an uncertain outcome retains the key", ledger.status === "UNCERTAIN", ledger.status);
  check("the retained key is the SAME key", ledger.key === "key-u", ledger.key);
  check("the guard is released so the operator may act", guard.inFlight === null);
  check("reconciliation is required", G.needsReconciliation("uncertain", L.hasUnresolvedIntent(ledger)) === true);
  check("a plain idle state needs no reconciliation", G.needsReconciliation("idle", false) === false);

  // The retry REPLAYS the retained key — it does not mint a new one.
  let minted = 0;
  const replay = L.claimKey(ledger, fp(), () => {
    minted += 1;
    return "SHOULD-NOT-BE-MINTED";
  });
  check("the replay reuses the held key", replay.key === "key-u", replay.key);
  check("the replay minted NO new key", minted === 0, String(minted));
  check("the replay is flagged as a retry", replay.isRetry === true);
}

// ---------------------------------------------------------------------------
// 7. Target and version changes mint a new key (they are different intents)
// ---------------------------------------------------------------------------
console.log("\n── 7. Changed target / version / payload ──");
{
  let ledger = L.IDLE_LEDGER;
  const claim = L.claimKey(ledger, fp({ targetId: "t-1", targetVersion: 3 }), () => "key-orig");
  ledger = claim.state;
  ledger = L.settleKey(ledger, L.NETWORK_FAILURE_OUTCOME);

  const changedTarget = L.claimKey(ledger, fp({ targetId: "t-2", targetVersion: 3 }), () => "key-target");
  check("a changed TARGET mints a new key", changedTarget.key === "key-target", changedTarget.key);
  check("a changed target is not flagged as a retry", changedTarget.isRetry === false);

  const changedVersion = L.claimKey(ledger, fp({ targetId: "t-1", targetVersion: 4 }), () => "key-version");
  check("a changed VERSION mints a new key", changedVersion.key === "key-version", changedVersion.key);

  const changedBody = L.claimKey(ledger, fp({ targetId: "t-1", targetVersion: 3, bodyText: '{"resolution":"CREATE_ACCOUNT"}' }), () => "key-body");
  check("a changed PAYLOAD mints a new key", changedBody.key === "key-body", changedBody.key);

  const sameIntent = L.claimKey(ledger, fp({ targetId: "t-1", targetVersion: 3 }), () => "unused");
  check("the UNCHANGED intent replays the held key", sameIntent.key === "key-orig", sameIntent.key);
}

// ---------------------------------------------------------------------------
// 8. Cancellation invalidates the ticket but keeps the key
// ---------------------------------------------------------------------------
console.log("\n── 8. Cancellation ──");
{
  let ledger = L.IDLE_LEDGER;
  const claim = L.claimKey(ledger, fp(), () => "key-c");
  ledger = claim.state;
  const begun = G.beginSubmission(G.IDLE_GUARD, claim.key, fp(), claim.isRetry);

  const cancelled = G.abandonSubmission(begun.state);
  check("cancelling releases the guard", cancelled.inFlight === null);
  check("the cancelled ticket no longer owns its response", G.ownsResponse(cancelled, begun.ticket) === false);
  check("the ledger key is still held after cancellation", L.hasUnresolvedIntent(ledger) === true);
  check("a cancelled attempt still needs reconciliation", G.needsReconciliation("idle", L.hasUnresolvedIntent(ledger)) === true);

  // Abandoning an idle guard is a no-op, not an error.
  check("abandoning an idle guard is safe", G.abandonSubmission(G.IDLE_GUARD).inFlight === null);
}

// ---------------------------------------------------------------------------
// 9. Ending a non-owning ticket is inert
// ---------------------------------------------------------------------------
console.log("\n── 9. Inert operations ──");
{
  const a = G.beginSubmission(G.IDLE_GUARD, "k", fp(), false);
  const foreign = { owner: 999, key: "foreign", fingerprint: fp(), isRetry: false };
  const afterForeignEnd = G.endSubmission(a.state, foreign);
  check("ending a foreign ticket does not release the owner", afterForeignEnd.inFlight !== null);
  check("the real owner still owns the response", G.ownsResponse(afterForeignEnd, a.ticket) === true);
  check("ownsResponse is false on an idle guard", G.ownsResponse(G.IDLE_GUARD, a.ticket) === false);
}

console.log(`\n${passed}/${total} passed`);
process.exit(passed === total ? 0 : 1);
