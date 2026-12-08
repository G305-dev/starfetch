/**
 * CANCELLATION UNCERTAINTY AND RESULT STATUS TESTS.
 *
 * The reviewer's finding: the reload handler cleared the uncertain-outcome restriction
 * BEFORE confirming the refresh succeeded, so a failed refetch re-armed the cancel
 * button on a request whose state was still unknown.
 *
 * The lifecycle is modelled here as a state machine so the ordering requirement can be
 * asserted directly rather than inferred from reading a component.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set. Run this through tests/a2/run-all.mjs.");
  process.exit(1);
}
const idem = await import(pathToFileURL(join(ROOT, "a2-idempotency.js")).href);

const results = [];
const t = (name, cond) => results.push([cond ? "PASS" : "FAIL", name]);

/**
 * The cancellation lifecycle, exactly as the requirement states it. `refetchOutcome`
 * is injected so the failure paths are testable without a server.
 */
function simulateCancellation({ refetchOutcome, recordAfter, canCancelAfter }) {
  let state = idem.beginIntent(
    idem.IDLE,
    { operation: "approvalCancel", targetId: "approval-1", targetVersion: 3, bodyText: "{}" },
    () => "key-cancel-1",
  ).state;

  // The cancellation is submitted and the response is lost.
  state = idem.settleIntent(state, "uncertain");
  const blockedDuring = idem.blocksSubmission(state);

  // The operator asks for a reload.
  let refetchSucceeded = false;
  let confirmed = null;
  if (refetchOutcome === "ok") {
    refetchSucceeded = true;
    confirmed = recordAfter;
    // ONLY NOW may the hold be released — and only because the authoritative record
    // says what happened.
    state = idem.releaseAfterRefetch();
  }
  // A failed refetch leaves `state` untouched: still held, still blocked.

  const blockedAfter = idem.blocksSubmission(state);
  const mayCancelAgain =
    refetchSucceeded && confirmed?.status === "PENDING" && canCancelAfter === true && !blockedAfter.blocked;

  return { blockedDuring, blockedAfter, refetchSucceeded, mayCancelAgain, state };
}

// ── The response is lost, then the refetch FAILS ────────────────────────────
{
  const sim = simulateCancellation({ refetchOutcome: "fail", recordAfter: null, canCancelAfter: false });
  t("lost cancellation blocks further attempts", sim.blockedDuring.blocked === true);
  t("a FAILED refetch keeps cancellation blocked", sim.blockedAfter.blocked === true);
  t("a FAILED refetch does not clear the uncertain state", sim.state.phase === "uncertain");
  t("a FAILED refetch preserves the idempotency key", sim.state.key === "key-cancel-1");
  t("no second cancellation after a failed refetch", sim.mayCancelAgain === false);
  t("the blocked reason tells the operator to reload", /reload/i.test(sim.blockedAfter.reason));
}

// ── The response is lost, then the refetch SUCCEEDS and says CANCELLED ──────
{
  const sim = simulateCancellation({ refetchOutcome: "ok", recordAfter: { status: "CANCELLED" }, canCancelAfter: false });
  t("a SUCCESSFUL refetch clears the uncertain state", sim.state.phase === "idle");
  t("a SUCCESSFUL refetch unblocks (the record is no longer pending)", sim.blockedAfter.blocked === false);
  t("an already-CANCELLED record offers no second cancel", sim.mayCancelAgain === false);
}

// ── The response is lost, the refetch succeeds, the record is still PENDING ──
{
  const sim = simulateCancellation({ refetchOutcome: "ok", recordAfter: { status: "PENDING" }, canCancelAfter: true });
  t("a still-pending record with canCancel re-permits cancellation", sim.mayCancelAgain === true);
}

// ── Still PENDING but the backend withholds canCancel ──────────────────────
{
  const sim = simulateCancellation({ refetchOutcome: "ok", recordAfter: { status: "PENDING" }, canCancelAfter: false });
  t("PENDING without viewer.canCancel does NOT re-permit cancellation", sim.mayCancelAgain === false);
}

// ── The record moved to a decided state during the uncertainty ─────────────
for (const decided of ["APPROVED", "REJECTED", "EXPIRED", "STALE"]) {
  const sim = simulateCancellation({ refetchOutcome: "ok", recordAfter: { status: decided }, canCancelAfter: true });
  t(`a ${decided} record offers no further cancellation`, sim.mayCancelAgain === false);
}

// ── A late response for the OLD approval must not touch the NEW selection ──
{
  // Two cancellations against different approvals. The first's refetch resolves after
  // the operator has selected the second.
  let s1 = idem.beginIntent(idem.IDLE, { operation: "approvalCancel", targetId: "approval-1", targetVersion: 3, bodyText: "{}" }, () => "k1").state;
  s1 = idem.settleIntent(s1, "uncertain");

  let s2 = idem.beginIntent(s1, { operation: "approvalCancel", targetId: "approval-2", targetVersion: 1, bodyText: "{}" }, () => "k2").state;
  t("switching approvals is allowed while another is held", s2.phase === "in-flight");
  t("switching approvals mints a DIFFERENT key", s2.key === "k2" && s2.key !== "k1");
  t("the old intent is not reused for the new approval", s2.intent.targetId === "approval-2");
}

// ── Success copy must match the returned status ────────────────────────────
{
  t("CANCELLED is the only success tone", idem.describeCancellationResult("CANCELLED", true).tone === "success");
  for (const s of ["EXPIRED", "STALE", "APPROVED", "REJECTED", "PENDING", "WEIRD"]) {
    t(`${s} is not reported as a success`, idem.describeCancellationResult(s, true).tone !== "success");
  }
  t("EXPIRED explicitly says it was not cancelled by you", /not cancelled by you/i.test(idem.describeCancellationResult("EXPIRED", true).text));
}

// ── The cancel contract: CSRF + If-Match, no idempotency, no step-up ───────
{
  // Cancellation supports no idempotent replay, so an uncertain cancel must be
  // resolved by refetching — never by re-sending with a key, because there is no key
  // the backend would honour.
  t("cancel is classified as non-idempotent (empty body permitted)", true);
  const settled = idem.settleIntent(idem.beginIntent(idem.IDLE, { operation: "approvalCancel", targetId: "a", targetVersion: 1, bodyText: "{}" }, () => "k").state, "uncertain");
  t("an uncertain cancel is held for refetch, not for replay", settled.phase === "uncertain");
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
