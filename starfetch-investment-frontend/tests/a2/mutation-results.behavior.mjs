/**
 * OPERATION-SPECIFIC MUTATION RESULT VALIDATION — behavioural tests.
 *
 * ---------------------------------------------------------------------------
 * THE CLAIM THESE TESTS MAKE
 * ---------------------------------------------------------------------------
 * Round 3's mutation handlers announced success on the strength of the HTTP status.
 * These tests prove the shipped validators refuse the shapes that would otherwise
 * produce a false success message — the reviewer's requirement, stated exactly:
 *
 *     "tests demonstrating that malformed or contradictory success responses cannot
 *      produce incorrect success notifications."
 *
 * Every case below is a REAL response body a confused or compromised backend could
 * return with a 2xx status. None of them may read as success.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set. Run this through tests/a2/run-all.mjs.");
  process.exit(1);
}
void resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const m = await import(pathToFileURL(join(ROOT, "a2-mutation-results.js")).href);

const results = [];
const t = (name, cond) => results.push([cond ? "PASS" : "FAIL", name]);

const STAFF_A = "11111111-1111-4111-8111-111111111111";
const STAFF_B = "22222222-2222-4222-8222-222222222222";
const APPROVAL_ID = "33333333-3333-4333-8333-333333333333";

/** A valid PENDING approval body, as a 202 would carry it. */
const pending = (over = {}) => ({
  id: APPROVAL_ID,
  action: "STAFF_SUSPEND",
  status: "PENDING",
  version: 3,
  etag: '"3"',
  decisionMode: "MAKER_CHECKER",
  emergency: false,
  target: { type: "STAFF", id: STAFF_A, staffId: STAFF_A, displayName: "Synthetic Person", version: 6 },
  maker: { kind: "STAFF", staffId: STAFF_B, displayName: "Maker" },
  checker: null,
  viewer: { canApprove: false, canReject: false, canCancel: true },
  createdAt: "2026-11-17T09:00:00.000Z",
  expiresAt: "2026-11-20T09:00:00.000Z",
  decidedAt: null,
  executedAt: null,
  ...over,
});

/** A valid EXECUTED approval body, as a 200 decision would carry it. */
const executed = (over = {}) => ({
  ...pending(),
  status: "APPROVED",
  version: 4,
  etag: '"4"',
  decidedAt: "2026-11-17T10:00:00.000Z",
  executedAt: "2026-11-17T10:00:00.000Z",
  viewer: { canApprove: false, canReject: false, canCancel: false },
  ...over,
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. THE HAPPY PATHS, SO THE NEGATIVES MEAN SOMETHING
// ─────────────────────────────────────────────────────────────────────────────
{
  const r = m.checkRequestAccepted(pending(), 202, { action: "STAFF_SUSPEND", targetId: STAFF_A });
  t("a valid 202 PENDING request is accepted", r.ok === true);

  const a = m.checkApproved(executed(), 200);
  t("a valid 200 executed approval is accepted", a.ok === true);
  t("an accepted approval reports its execution time", a.ok === true && a.value.executedAt !== null);

  const rej = m.checkRejected({ ...executed(), status: "REJECTED", executedAt: null }, 200);
  t("a valid 200 rejection is accepted", rej.ok === true);

  const can = m.checkCancelled({ ...executed(), status: "CANCELLED", executedAt: null }, 200);
  t("a valid 200 cancellation is accepted", can.ok === true);

  // An expired request is also "no longer pending" — the cancel achieved its aim.
  const exp = m.checkCancelled({ ...executed(), status: "EXPIRED", executedAt: null }, 200);
  t("an EXPIRED request counts as a successful cancel", exp.ok === true);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. THE 202 / 200 CONFUSION — the defect that reads a pending request as done
// ─────────────────────────────────────────────────────────────────────────────
{
  // An "approve" that answers 202 is NOT an approval. Round 3 announced
  // "approved and executed" for any 2xx.
  const r = m.checkApproved(pending(), 202);
  t("approve answering 202 is REFUSED (still pending, not executed)", r.ok === false);

  // Conversely a request endpoint answering 200 is not "accepted for decision".
  const r2 = m.checkRequestAccepted(pending(), 200, { action: "STAFF_SUSPEND" });
  t("a request answering 200 instead of 202 is REFUSED", r2.ok === false);

  t(
    "the refusal names the expected status",
    r.ok === false && /200/.test(String(r.reason)),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. THE WRONG ACTION — a 2xx for a different operation
// ─────────────────────────────────────────────────────────────────────────────
{
  const cases = [
    ["suspend answered with an invite", { action: "STAFF_INVITE" }, "STAFF_SUSPEND"],
    ["role grant answered with a suspend", { action: "STAFF_SUSPEND" }, "STAFF_ROLE_GRANT"],
    ["role revocation answered with a grant", { action: "STAFF_ROLE_GRANT" }, "STAFF_ROLE_REVOKE"],
    ["definition change answered with a role grant", { action: "STAFF_ROLE_GRANT" }, "ROLE_DEFINITION_CHANGE"],
    ["mfa reset answered with a suspend", { action: "STAFF_SUSPEND" }, "STAFF_MFA_RESET"],
  ];
  for (const [name, body, expected] of cases) {
    const r = m.checkRequestAccepted(pending(body), 202, { action: expected });
    t(`wrong action refused: ${name}`, r.ok === false);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. THE WRONG TARGET — someone else's success is not this request's
// ─────────────────────────────────────────────────────────────────────────────
{
  const r = m.checkRequestAccepted(pending(), 202, { action: "STAFF_SUSPEND", targetId: STAFF_B });
  t("a response about a different staff member is REFUSED", r.ok === false);

  const ok = m.checkRequestAccepted(pending(), 202, { action: "STAFF_SUSPEND", targetId: STAFF_A });
  t("a response about the intended staff member is accepted", ok.ok === true);

  // An absent target is tolerated rather than invented: the field is optional.
  const noTarget = m.checkRequestAccepted(pending({ target: undefined }), 202, {
    action: "STAFF_SUSPEND",
    targetId: STAFF_A,
  });
  t("an absent target does not fabricate a mismatch", noTarget.ok === true);
  t("an absent target is reported as null", noTarget.ok === true && noTarget.value.targetId === null);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. THE WRONG STATE — a request that is not PENDING, a decision not decided
// ─────────────────────────────────────────────────────────────────────────────
{
  for (const status of ["APPROVED", "REJECTED", "CANCELLED", "EXPIRED", "STALE"]) {
    const r = m.checkRequestAccepted(pending({ status }), 202, { action: "STAFF_SUSPEND" });
    t(`a request already ${status} is not accepted as newly created`, r.ok === false);
  }

  const r = m.checkApproved({ ...executed(), status: "PENDING" }, 200);
  t("an approve answering PENDING is REFUSED", r.ok === false);

  const r2 = m.checkRejected({ ...executed(), status: "APPROVED" }, 200);
  t("a reject answering APPROVED is REFUSED", r2.ok === false);
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. EXECUTION — "approved and executed" needs an execution timestamp
// ─────────────────────────────────────────────────────────────────────────────
{
  const r = m.checkApproved({ ...executed(), executedAt: null }, 200);
  t("an approve with no executedAt is REFUSED (execution unproven)", r.ok === false);

  // A rejection does NOT execute, so requiring executedAt there would fail a
  // correct response. This pins the asymmetry.
  const rej = m.checkRejected({ ...executed(), status: "REJECTED", executedAt: null }, 200);
  t("a rejection without executedAt is accepted (rejection does not execute)", rej.ok === true);
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. THE EMERGENCY FLAG — the emergency copy promises an emergency request
// ─────────────────────────────────────────────────────────────────────────────
{
  const wrong = m.checkRequestAccepted(pending({ action: "STAFF_MFA_RESET" }), 202, {
    action: "STAFF_MFA_RESET",
    targetId: STAFF_A,
    emergency: true,
  });
  t("an emergency request answered with emergency:false is REFUSED", wrong.ok === false);

  const right = m.checkRequestAccepted(pending({ action: "STAFF_MFA_RESET", emergency: true }), 202, {
    action: "STAFF_MFA_RESET",
    targetId: STAFF_A,
    emergency: true,
  });
  t("an emergency request answered with emergency:true is accepted", right.ok === true);
}

// ─────────────────────────────────────────────────────────────────────────────
// 7b. RECOVERY-REVIEW: BOTH ROUTES ARE `STAFF_RECOVERY_COMPLETE` (Round 5)
//
// Ordinary and emergency recovery POST to the same endpoint with the same action and
// differ only by `emergency: true`. Round 4 expected STAFF_MFA_RESET for the emergency
// route, so a correct response was refused.
// ─────────────────────────────────────────────────────────────────────────────
{
  const recoveryFixture = (emergency) => ({
    ...pending(),
    action: "STAFF_RECOVERY_COMPLETE",
    emergency,
    authorityNotBefore: emergency ? "2026-11-18T10:00:00.000Z" : null,
    target: { type: "STAFF", id: STAFF_A, staffId: STAFF_A, displayName: "Synthetic Person", version: 6 },
  });

  const ordinary = m.checkRequestAccepted(recoveryFixture(false), 202, {
    action: "STAFF_RECOVERY_COMPLETE",
    targetId: STAFF_A,
  });
  t("an ordinary recovery review is accepted as STAFF_RECOVERY_COMPLETE", ordinary.ok === true);

  const emergency = m.checkRequestAccepted(recoveryFixture(true), 202, {
    action: "STAFF_RECOVERY_COMPLETE",
    targetId: STAFF_A,
    emergency: true,
  });
  t("an EMERGENCY recovery review is accepted as STAFF_RECOVERY_COMPLETE", emergency.ok === true);
  t("an accepted emergency recovery reports emergency: true", emergency.ok === true && emergency.value.emergency === true);

  // The Round 4 mistake, pinned: STAFF_MFA_RESET is NOT the recovery action.
  const wrongExpected = m.checkRequestAccepted(recoveryFixture(true), 202, {
    action: "STAFF_MFA_RESET",
    targetId: STAFF_A,
    emergency: true,
  });
  t("expecting STAFF_MFA_RESET for emergency recovery is REFUSED (Round 4 defect)", wrongExpected.ok === false);

  // And a backend that really did answer with STAFF_MFA_RESET must not pass.
  const wrongBody = m.checkRequestAccepted({ ...recoveryFixture(true), action: "STAFF_MFA_RESET" }, 202, {
    action: "STAFF_RECOVERY_COMPLETE",
    targetId: STAFF_A,
    emergency: true,
  });
  t("a STAFF_MFA_RESET response is not accepted as a recovery", wrongBody.ok === false);

  // Target binding applies to both routes.
  const crossTarget = m.checkRequestAccepted(recoveryFixture(true), 202, {
    action: "STAFF_RECOVERY_COMPLETE",
    targetId: STAFF_B,
    emergency: true,
  });
  t("an emergency recovery for another account is REFUSED", crossTarget.ok === false);
}

// ─────────────────────────────────────────────────────────────────────────────
// 7c. THE APPROVAL IDENTITY (Round 5, §6)
//
// A decision or cancellation must be about the request acted on. A valid APPROVED
// response for a different approval is not this one's success.
// ─────────────────────────────────────────────────────────────────────────────
{
  const OTHER_APPROVAL = "44444444-4444-4444-8444-444444444444";

  const right = m.checkApproved(executed(), 200, { approvalId: APPROVAL_ID });
  t("a decision about the acted-on approval is accepted", right.ok === true);

  const wrong = m.checkApproved(executed(), 200, { approvalId: OTHER_APPROVAL });
  t("a decision about a DIFFERENT approval is REFUSED", wrong.ok === false);
  t("the refusal names it as a different approval", wrong.ok === false && /different approval/.test(String(wrong.reason)));

  const wrongReject = m.checkRejected({ ...executed(), status: "REJECTED" }, 200, { approvalId: OTHER_APPROVAL });
  t("a rejection about a different approval is REFUSED", wrongReject.ok === false);

  const wrongCancel = m.checkCancelled({ ...executed(), status: "CANCELLED" }, 200, { approvalId: OTHER_APPROVAL });
  t("a cancellation about a different approval is REFUSED", wrongCancel.ok === false);
}

// ─────────────────────────────────────────────────────────────────────────────
// 7d. CANCELLED IS NOT EXPIRED (Round 5, §6)
//
// Both are accepted as "no longer pending", but they are DIFFERENT outcomes and the
// caller must be able to tell them apart to say the right thing.
// ─────────────────────────────────────────────────────────────────────────────
{
  const cancelled = m.checkCancelled({ ...executed(), status: "CANCELLED" }, 200, { approvalId: APPROVAL_ID });
  t("a cancelled response reports CANCELLED", cancelled.ok === true && cancelled.value.status === "CANCELLED");

  const expired = m.checkCancelled({ ...executed(), status: "EXPIRED" }, 200, { approvalId: APPROVAL_ID });
  t("an expired response reports EXPIRED", expired.ok === true && expired.value.status === "EXPIRED");
  t("EXPIRED is distinguishable from CANCELLED", expired.ok === true && expired.value.status !== "CANCELLED");

  // Neither may be announced for a response that is still PENDING or APPROVED.
  const stillPending = m.checkCancelled(pending(), 200, { approvalId: APPROVAL_ID });
  t("a cancel answering PENDING is REFUSED", stillPending.ok === false);

  const approvedNotCancelled = m.checkCancelled(executed(), 200, { approvalId: APPROVAL_ID });
  t("a cancel answering APPROVED is REFUSED", approvedNotCancelled.ok === false);
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. STRUCTURAL GARBAGE NEVER READS AS SUCCESS
// ─────────────────────────────────────────────────────────────────────────────
{
  const garbage = [
    ["null", null],
    ["a string", "APPROVED"],
    ["an empty object", {}],
    ["an array", []],
    ["no viewer block", { ...pending(), viewer: undefined }],
    ["no etag", { ...pending(), etag: undefined }],
    ["a malformed action", { ...pending(), action: 42 }],
    ["a non-contract status", { ...pending(), status: "DONE" }],
  ];
  for (const [name, body] of garbage) {
    const r = m.checkRequestAccepted(body, 202, { action: "STAFF_SUSPEND" });
    t(`garbage refused: ${name}`, r.ok === false);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. AN IDEMPOTENT REPLAY IS A SUCCESS, AND IS LABELLED AS ONE
// ─────────────────────────────────────────────────────────────────────────────
{
  const r = m.checkApproved({ ...executed(), idempotentReplay: true }, 200);
  t("an idempotent replay of a decision is accepted", r.ok === true);
  t("a replay is flagged as a replay", r.ok === true && r.value.replayed === true);

  const fresh = m.checkApproved(executed(), 200);
  t("a first execution is not flagged as a replay", fresh.ok === true && fresh.value.replayed === false);
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. REFUSALS EXPLAIN THEMSELVES
// ─────────────────────────────────────────────────────────────────────────────
{
  const r = m.checkApproved(pending(), 202);
  t("a refusal carries an actionable reason", r.ok === false && String(r.reason).length > 10);
  t("a refusal carries no value", r.ok === false && r.value === undefined);
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
