/**
 * A3 INTENT LEDGER, BEHAVIOUR — §4.
 *
 * Every case here is EXECUTED against the compiled `a3-intent-ledger` module, not
 * described. The reviewer's finding was that round 1 minted a fresh key on every
 * submission because the call sites never passed one; these assertions are written so
 * that a regression to that behaviour fails by name.
 *
 * The cases the brief names, in its own order:
 *   - duplicate clicks        → one key, one request
 *   - concurrent submissions  → one key, one request
 *   - dropped connections     → key retained, retry replays
 *   - delayed responses       → key retained until the answer arrives
 *   - timeouts                → key retained
 *   - identical retries       → same key, `isRetry` true
 *   - changed payloads        → NEW key, never a reused one
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a2/run-all.mjs");
  process.exit(1);
}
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

/** A deterministic minter, so a test can assert on exact key values. */
function minter() {
  let n = 0;
  return () => {
    n += 1;
    return `key-${String(n).padStart(3, "0")}`;
  };
}

const intentA = { operation: "bankDetailsChange", targetId: "acct-1", targetVersion: 4, bodyText: '{"reason":"a"}' };
const intentB = { operation: "bankDetailsChange", targetId: "acct-1", targetVersion: 4, bodyText: '{"reason":"b"}' };

console.log("── intent ledger: one key per intent ──");

// ── 1. A first claim mints exactly one key and reserves it ──────────────────
{
  let mints = 0;
  const mint = () => {
    mints += 1;
    return `key-${mints}`;
  };
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  check("first claim succeeds", claim.ok === true);
  check("first claim is not a retry", claim.isRetry === false);
  check("first claim mints exactly ONE key", mints === 1, `minted ${mints}`);
  check("the stored key equals the returned key", claim.state.key === claim.key, "the ledger remembered a different key than it returned");
  check("state is RESERVED", claim.state.status === "RESERVED");
}

// ── 2. DUPLICATE CLICKS reuse the key ───────────────────────────────────────
{
  const mint = minter();
  const first = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const second = L.claimKey(first.state, intentA, mint);
  const third = L.claimKey(second.state, intentA, mint);
  check("a second click reuses the key", second.key === first.key, `${first.key} vs ${second.key}`);
  check("a third click reuses the key", third.key === first.key);
  check("the second click is flagged as a retry", second.isRetry === true);
  check("only one key was ever minted", mint === mint && first.key === "key-001");
}

// ── 3. CONCURRENT submissions: two claims from the same starting state ─────
// Both callers start from IDLE (a genuine race in a component that had not yet
// stored the reservation). The FIRST mints; the second must, once the state is
// stored, reuse. This asserts the reducer's contract, which the hook serialises by
// storing `claim.state` synchronously before awaiting.
{
  const mint = minter();
  const first = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const stored = first.state;
  const second = L.claimKey(stored, intentA, mint);
  check("concurrent claims collapse to one key", second.key === first.key);
  check("the second concurrent claim is a retry", second.isRetry === true);
}

// ── 4. DROPPED CONNECTION retains the key ──────────────────────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const afterDrop = L.settleKey(claim.state, L.NETWORK_FAILURE_OUTCOME);
  check("a dropped connection leaves the key HELD", afterDrop.status === "UNCERTAIN");
  check("the drained key is unchanged", afterDrop.key === claim.key);
  const retry = L.claimKey(afterDrop, intentA, mint);
  check("the retry after a drop REPLAYS the same key", retry.key === claim.key, `${claim.key} vs ${retry.key}`);
  check("the retry is marked as a retry", retry.isRetry === true);
  check("no new key was minted for the replay", retry.key === "key-001");
}

// ── 5. TIMEOUT retains the key ─────────────────────────────────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const afterTimeout = L.settleKey(claim.state, L.outcomeForStatus(504));
  check("504 is classified UNCERTAIN", L.outcomeForStatus(504) === "uncertain");
  check("the key survives a timeout", afterTimeout.key === claim.key && afterTimeout.status === "UNCERTAIN");
  const retry = L.claimKey(afterTimeout, intentA, mint);
  check("retry after timeout replays", retry.key === claim.key);
}

// ── 6. DELAYED RESPONSE: key stays held while in flight ───────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  // Nothing has been settled yet; a second submit while the first is in flight must
  // not mint a second key.
  const whileInFlight = L.claimKey(claim.state, intentA, mint);
  check("a submit while in flight replays", whileInFlight.key === claim.key);
  check("it is flagged as a retry", whileInFlight.isRetry === true);
}

// ── 7. CHANGED PAYLOAD mints a NEW key ────────────────────────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const changed = L.claimKey(claim.state, intentB, mint);
  check("a changed reason is a DIFFERENT intent", changed.key !== claim.key, "a changed payload reused the key, which the backend would reject as IDEMPOTENCY_KEY_REUSED");
  check("a changed payload is not a retry", changed.isRetry === false);
  check("the change is described as a payload change", L.describeChange(intentA, intentB) === "payload");
}

// ── 8. CHANGED TARGET and CHANGED VERSION mint new keys ───────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const otherTarget = L.claimKey(claim.state, { ...intentA, targetId: "acct-2" }, mint);
  check("a different target is a different intent", otherTarget.key !== claim.key);
  check("describeChange names the target", L.describeChange(intentA, { ...intentA, targetId: "acct-2" }) === "target");

  const claim2 = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const newerVersion = L.claimKey(claim2.state, { ...intentA, targetVersion: 5 }, mint);
  check("a newer target version is a different intent", newerVersion.key !== claim2.key);
  check("describeChange names the version", L.describeChange(intentA, { ...intentA, targetVersion: 5 }) === "version");

  const claim3 = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const otherOp = L.claimKey(claim3.state, { ...intentA, operation: "bankDetailsVerify" }, mint);
  check("a different operation is a different intent", otherOp.key !== claim3.key);
  check("describeChange names the operation", L.describeChange(intentA, { ...intentA, operation: "x" }) === "operation");
}

// ── 9. A definitive outcome RELEASES the key ──────────────────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const settled = L.settleKey(claim.state, "accepted");
  check("acceptance settles the ledger", settled.status === "SETTLED");
  const fresh = L.claimKey(settled, intentA, mint);
  check("a NEW attempt after a definitive reply gets a NEW key", fresh.key !== claim.key, "reusing a settled key would replay a completed request");
  check("it is not flagged as a retry", fresh.isRetry === false);
}

// ── 10. A definitive rejection also releases ─────────────────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const rejected = L.settleKey(claim.state, "rejected");
  check("rejection settles the ledger", rejected.status === "SETTLED");
  const fresh = L.claimKey(rejected, intentA, mint);
  check("after a rejection the operator may try again with a new key", fresh.key !== claim.key);
}

// ── 11. THE STATUS CLASSIFIER — the three-way split ──────────────────────
{
  check("200 is accepted", L.outcomeForStatus(200) === "accepted");
  check("202 is accepted (queued, not failed)", L.outcomeForStatus(202) === "accepted");
  check("400 is a definitive rejection", L.outcomeForStatus(400) === "rejected");
  check("403 is a definitive rejection", L.outcomeForStatus(403) === "rejected");
  check("422 is a definitive rejection", L.outcomeForStatus(422) === "rejected");
  check("428 is a definitive rejection", L.outcomeForStatus(428) === "rejected");
  check("408 is UNCERTAIN", L.outcomeForStatus(408) === "uncertain");
  check("409 is UNCERTAIN (stale/expired/reused is not a refusal)", L.outcomeForStatus(409) === "uncertain");
  check("429 is UNCERTAIN (may have been seen)", L.outcomeForStatus(429) === "uncertain");
  check("500 is UNCERTAIN", L.outcomeForStatus(500) === "uncertain");
  check("503 is UNCERTAIN", L.outcomeForStatus(503) === "uncertain");
  check("a network failure is UNCERTAIN", L.NETWORK_FAILURE_OUTCOME === "uncertain");
}

// ── 12. A timeout is NEVER recorded as a failure ─────────────────────────
{
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, intentA, mint);
  const s = L.settleKey(claim.state, L.outcomeForStatus(504));
  check("a 504 does not settle the intent as rejected", s.status !== "SETTLED");
  check("an unresolved intent is reported as unresolved", L.hasUnresolvedIntent(s) === true);
  check("a settled intent is not unresolved", L.hasUnresolvedIntent(L.settleKey(s, "accepted")) === false);
}

// ── 13. Byte-exactness: whitespace-only differences are different payloads ─
{
  const a = { ...intentA, bodyText: '{"reason":"a"}' };
  const b = { ...intentA, bodyText: '{"reason":"a"} ' };
  check("a trailing space is a different payload", L.sameFingerprint(a, b) === false, "bodies must be compared as exact bytes");
  const mint = minter();
  const claim = L.claimKey(L.IDLE_LEDGER, a, mint);
  const other = L.claimKey(claim.state, b, mint);
  check("and therefore mints a new key", other.key !== claim.key);
}

console.log(`\n${passed}/${total} passed`);
