/**
 * A3 STEP-UP RACE PROTECTION, BEHAVIOUR — §5.
 *
 * THE FINDING: a delayed step-up verification must never authorise or submit after
 * the intent it was started for has been invalidated. Round 1's dialog had a single
 * `cancelled` flag checked only in the promise continuation, so a code entered into a
 * dialog whose target had since changed could still call `onAuthorized` and hand a
 * token to a caller holding a DIFFERENT body.
 *
 * WHAT IS TESTED HERE. The dialog's guards are React effects, which cannot be driven
 * without a renderer. So the decision logic is factored into `a3-race.ts` as a pure
 * state machine and executed directly: the dialog and the tests call the SAME
 * function. Each of the eight invalidation conditions the brief names is a case.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a2/run-all.mjs");
  process.exit(1);
}
const R = require(`${ROOT}/a3-race.js`);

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

const base = {
  challengeId: "challenge-1",
  operation: "governance.request.ACCOUNT_SUSPEND",
  targetId: "acct-1",
  targetVersion: 4,
  bodyDigest: "a".repeat(64),
  action: "ACCOUNT_SUSPEND",
};

console.log("── step-up race protection ──");

// ── 1. An unchanged intent may be authorised ───────────────────────────────
{
  const v = R.mayAuthorize(base, { ...base });
  check("an unchanged intent is authorised", v.ok === true);
  check("the reason is `unchanged`", v.reason === "unchanged");
}

// ── 2. Each of the EIGHT invalidation conditions is refused, by name ──────
const conditions = [
  ["CANCELLED", { ...base }, "CANCELLED"],
  ["CLOSED", { ...base }, "CLOSED"],
  ["UNMOUNTED", { ...base }, "UNMOUNTED"],
  ["TARGET_CHANGED", { ...base, targetId: "acct-2" }, "UNCHANGED"],
  ["VERSION_CHANGED", { ...base, targetVersion: 5 }, "UNCHANGED"],
  ["BODY_CHANGED", { ...base, bodyDigest: "b".repeat(64) }, "UNCHANGED"],
  ["CHALLENGE_REPLACED", { ...base, challengeId: "challenge-2" }, "UNCHANGED"],
  ["OPERATION_CHANGED", { ...base, operation: "governance.request.ACCOUNT_CLOSE" }, "UNCHANGED"],
];

for (const [expectedReason, current, lifecycle] of conditions) {
  const v = R.mayAuthorize(base, current, lifecycle);
  check(`${expectedReason} refuses authorisation`, v.ok === false, `got ok=${v.ok}`);
  check(`${expectedReason} is reported as its own reason`, v.reason === expectedReason, `got ${v.reason}`);
  check(`${expectedReason} produces an operator-readable message`, typeof v.message === "string" && v.message.length > 20);
}

// ── 3. SESSION EXPIRED is refused ────────────────────────────────────────
{
  const v = R.mayAuthorize(base, { ...base }, "SESSION_EXPIRED");
  check("an expired session refuses authorisation", v.ok === false && v.reason === "SESSION_EXPIRED");
}

// ── 4. THE ORDER OF THE CHECKS MATTERS ───────────────────────────────────
// A cancelled dialog whose target ALSO changed must report CANCELLED: the operator
// cancelled, and telling them "the target changed" would imply the action is still
// available if they re-open it unchanged.
{
  const v = R.mayAuthorize(base, { ...base, targetId: "acct-9" }, "CANCELLED");
  check("cancellation outranks a simultaneous target change", v.reason === "CANCELLED", `got ${v.reason}`);
}

// ── 5. A stale verification cannot produce a token ───────────────────────
// `maySubmit` is the second gate: even if verification somehow returned, the caller
// must not submit.
{
  check("a valid verification may be submitted", R.maySubmit(base, { ...base }) === true);
  check("a verification for a changed target may NOT be submitted", R.maySubmit(base, { ...base, targetId: "acct-2" }) === false);
  check("a verification for a changed body may NOT be submitted", R.maySubmit(base, { ...base, bodyDigest: "c".repeat(64) }) === false);
  check("a verification after unmount may NOT be submitted", R.maySubmit(base, { ...base }, "UNMOUNTED") === false);
}

// ── 6. Re-opening with an identical intent is safe ───────────────────────
// A new challenge id is a NEW authorisation for the same intent, which is allowed:
// the operator simply asked for a fresh code.
{
  const reopened = { ...base, challengeId: "challenge-3" };
  const v = R.mayAuthorize(reopened, reopened);
  check("a fresh challenge for the same intent may authorise", v.ok === true);
  // But a token minted under the OLD challenge must not be submitted against it.
  check("a token from a replaced challenge may not be submitted", R.maySubmit(base, reopened) === false);
}

// ── 7. Every refusal carries a message an operator can act on ────────────
{
  const reasons = new Set();
  for (const [, current, lifecycle] of conditions) {
    const v = R.mayAuthorize(base, current, lifecycle);
    if (v.ok === false) reasons.add(v.message);
  }
  check("distinct conditions produce distinct messages", reasons.size === conditions.length, `${reasons.size} distinct messages for ${conditions.length} conditions`);
  check("no message tells the operator something was submitted", [...reasons].every((m) => !/submitted|applied|saved/i.test(m) || /not submitted|nothing was submitted|Nothing was submitted/i.test(m)));
}

console.log(`\n${passed}/${total} passed`);
