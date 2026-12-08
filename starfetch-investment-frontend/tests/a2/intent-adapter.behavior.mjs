/**
 * THE MUTATION-INTENT ADAPTER — behavioural tests.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE REVIEWER ASKED FOR, AND WHY THIS FILE IS DIFFERENT
 * ---------------------------------------------------------------------------
 * Round 3 tested `a2-idempotency.ts` — the state machine — thoroughly. But the defect
 * was in the ADAPTER wrapped around it, and the adapter lived inside a React hook, so
 * no test could reach it. The suite passed while the application was broken.
 *
 * These tests exercise `a2-intent-adapter.ts`, the exact module the hook now calls.
 * They are therefore testing the shipped decision path, not a parallel copy of it.
 *
 * THE CENTRAL ASSERTION, stated plainly:
 *
 *     when a claim is refused, NO key is returned, and therefore NO request is sent.
 *
 * That is proven here by driving a recording "sender" that a real component would
 * call with the claimed key. If the claim is refused there is no key to pass, and the
 * sender records nothing.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set. Run this through tests/a2/run-all.mjs.");
  process.exit(1);
}
void PROJECT_ROOT;

const adapter = await import(pathToFileURL(join(ROOT, "a2-intent-adapter.js")).href);
const idem = await import(pathToFileURL(join(ROOT, "a2-idempotency.js")).href);

const results = [];
const t = (name, cond) => results.push([cond ? "PASS" : "FAIL", name]);

let seq = 0;
const mint = () => `key-${++seq}`;

const IDLE = idem.IDLE;

/** Two different intents on the SAME record, plus one on a DIFFERENT record. */
const INVITE_ON_A = {
  operation: "governance.request.STAFF_INVITE",
  targetId: "staff-A",
  targetVersion: 3,
  bodyText: '{"email":"a@example.test","roles":["OPERATIONS"]}',
};
const SUSPEND_ON_A = {
  operation: "governance.request.STAFF_SUSPEND",
  targetId: "staff-A",
  targetVersion: 3,
  bodyText: '{"reason":"departure"}',
};
const INVITE_ON_B = {
  operation: "governance.request.STAFF_INVITE",
  targetId: "staff-B",
  targetVersion: 7,
  bodyText: '{"email":"b@example.test","roles":["COMPLIANCE"]}',
};

/**
 * A stand-in for the BFF call. In a component this is `send({ idempotencyKey: key })`.
 * It records a REQUEST only when it is actually handed a key.
 */
function makeSender() {
  const sent = [];
  return {
    sent,
    send(key, body) {
      sent.push({ key, body });
      return sent.length;
    },
  };
}

/**
 * Drives one submission exactly as the components do: claim, and only send if the
 * claim produced a key.
 */
function attempt(state, intent, sender, mintFn = mint) {
  const claim = adapter.claimIntent(state, intent, mintFn);
  if (claim.ok) sender.send(claim.key, intent.bodyText);
  return claim;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. A distinct intent receives a fresh key
// ─────────────────────────────────────────────────────────────────────────────
{
  const sender = makeSender();
  const claim = attempt(IDLE, INVITE_ON_A, sender);
  t("a distinct intent is claimed", claim.ok === true);
  t("a distinct intent receives a key", typeof claim.key === "string" && claim.key.length > 0);
  t("a claimed intent sends exactly one request", sender.sent.length === 1);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. THE CENTRAL CORRECTION: a refused intent cannot reach the BFF
// ─────────────────────────────────────────────────────────────────────────────
{
  /*
   * Build the exact situation Round 3 mishandled: an intent is submitted, its
   * response is lost (outcome unknown), and the operator then tries a DIFFERENT
   * operation on the SAME record — with the record's version unchanged, which is the
   * signature of "the record moved underneath an unresolved intent".
   */
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint);
  let state = first.state; // in-flight
  state = idem.settleIntent(state, "uncertain"); // response lost

  const sender = makeSender();
  const second = attempt(state, { ...SUSPEND_ON_A }, sender);

  t("a different intent on an unresolved record is REFUSED", second.ok === false);
  t("the refusal carries NO key at all", second.ok === false && !("key" in second));
  t("the refusal explains what to do", typeof second.reason === "string" && second.reason.length > 20);
  t("NO REQUEST IS SENT for a refused intent", sender.sent.length === 0);

  /*
   * And the unresolved intent is PRESERVED: its key and body survive the refusal, so
   * an exact retry is still a replay rather than a second change.
   */
  t("the original intent's key survives the refusal", second.state.key === first.key);
  t("the original intent itself survives the refusal", second.state.intent.operation === INVITE_ON_A.operation);
  t("the original body survives the refusal", second.state.intent.bodyText === INVITE_ON_A.bodyText);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. An exact retry of the held intent REUSES the original key (a replay)
// ─────────────────────────────────────────────────────────────────────────────
{
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint);
  let state = idem.settleIntent(first.state, "uncertain");

  const sender = makeSender();
  const retry = attempt(state, INVITE_ON_A, sender);

  t("an exact retry is permitted", retry.ok === true);
  t("an exact retry REUSES the original key (replay, not a second change)", retry.key === first.key);
  t("an exact retry sends exactly one request", sender.sent.length === 1);
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. A changed target releases the hold — the operator moved records
// ─────────────────────────────────────────────────────────────────────────────
{
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint);
  const state = idem.settleIntent(first.state, "uncertain");

  const sender = makeSender();
  const other = attempt(state, INVITE_ON_B, sender);

  t("a different record is not blocked by another record's unresolved intent", other.ok === true);
  t("the different record gets a FRESH key", other.key !== first.key);
  t("the different record sends its own request", sender.sent.length === 1);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. A changed VERSION of the same record does NOT release the hold
// ─────────────────────────────────────────────────────────────────────────────
{
  /*
   * This is the stale-version case: the record moved while an intent was unresolved.
   * The correct answer is to refetch and reconfirm, NOT to mint a second key against
   * a version the operator has not seen the outcome of.
   */
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint);
  const state = idem.settleIntent(first.state, "uncertain");

  const sender = makeSender();
  const bumped = attempt(state, { ...INVITE_ON_A, targetVersion: 4 }, sender);

  t("a changed version of the same record is REFUSED", bumped.ok === false);
  t("a changed version sends NO request", sender.sent.length === 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. In-flight: duplicate clicks cannot start a concurrent mutation
// ─────────────────────────────────────────────────────────────────────────────
{
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint); // now in-flight
  const sender = makeSender();
  const again = attempt(first.state, INVITE_ON_A, sender);

  t("a duplicate click while in-flight is REFUSED", again.ok === false);
  t("a duplicate click sends NO request", sender.sent.length === 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. The adapter cannot mint its way out of a refusal
// ─────────────────────────────────────────────────────────────────────────────
{
  /*
   * Round 3's shim called `mintKey()` in its refusal path, so a refusal produced a
   * usable key. Here the minter is instrumented: a refusal must not consume one.
   */
  let minted = 0;
  const countingMint = () => `key-${++seq}-${++minted}`;

  const first = adapter.claimIntent(IDLE, INVITE_ON_A, countingMint);
  const state = idem.settleIntent(first.state, "uncertain");
  const before = minted;

  const sender = makeSender();
  attempt(state, SUSPEND_ON_A, sender, countingMint);

  t("a refusal does NOT mint a replacement key", minted === before);
  t("a refusal produces no request even with a minting function available", sender.sent.length === 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Every settle path leaves the state honest
// ─────────────────────────────────────────────────────────────────────────────
{
  // confirmed → cleared, so the next mutation is free to start
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint);
  const confirmed = idem.settleIntent(first.state, "confirmed");
  t("a confirmed outcome releases the intent", confirmed.phase === "idle");

  const sender = makeSender();
  const nextIntent = attempt(confirmed, SUSPEND_ON_A, sender);
  t("after confirmation a different intent is permitted", nextIntent.ok === true);
  t("after confirmation the new request is sent", sender.sent.length === 1);

  // a definitive rejection → cleared too (nothing to reconcile)
  const rej = idem.settleIntent(first.state, "rejected");
  t("a definitive rejection releases the intent", rej.phase === "idle");
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. Refetch-based release (the documented reconciliation path)
// ─────────────────────────────────────────────────────────────────────────────
{
  const first = adapter.claimIntent(IDLE, INVITE_ON_A, mint);
  const held = idem.settleIntent(first.state, "uncertain");
  t("the uncertain intent is held", held.phase === "uncertain");

  const released = idem.releaseAfterRefetch(held);
  t("an authoritative refetch releases the hold", released.phase === "idle");

  const sender = makeSender();
  const after = attempt(released, SUSPEND_ON_A, sender);
  t("after reconciliation a different intent is permitted", after.ok === true);
  t("after reconciliation the new request is sent", sender.sent.length === 1);
  t("after reconciliation the new request gets a fresh key", after.key !== first.key);
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
