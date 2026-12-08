/**
 * MUTATION INTENT LIFECYCLE — behavioural tests.
 *
 * These import the COMPILED module and exercise it with real inputs. A successful
 * backend operation followed by a LOST RESPONSE is the central scenario the reviewer
 * asked to see proven, and it is test 4 below: the key must survive, so the retry is
 * a replay and not a second change.
 *
 * Scope, stated honestly: this proves the CLIENT's intent bookkeeping. It cannot
 * prove that a real backend replays correctly — that needs David's implementation.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set. Run this through tests/a2/run-all.mjs.");
  process.exit(1);
}
const idem = await import(pathToFileURL(join(ROOT, "a2-idempotency.js")).href);

const results = [];
const t = (name, cond) => results.push([cond ? "PASS" : "FAIL", name]);

let seq = 0;
const mint = () => `key-${++seq}`;

const intent = {
  operation: "staffSuspend",
  targetId: "staff-a",
  targetVersion: 6,
  bodyText: '{"reason":"Suspected account compromise"}',
};

// ── A new intent gets a new key ──────────────────────────────────────────────
{
  const r = idem.beginIntent(idem.IDLE, intent, mint);
  t("idle → new intent is allowed", r.ok === true);
  t("idle → mints a key", typeof r.state.key === "string" && r.state.key.length > 0);
  t("idle → phase is in-flight", r.state.phase === "in-flight");
}

// ── A second submission of the same intent while in flight is refused ────────
{
  const first = idem.beginIntent(idem.IDLE, intent, mint).state;
  const second = idem.beginIntent(first, intent, mint);
  t("concurrent duplicate is refused", second.ok === false && second.reason === "in-flight");
  t("concurrent duplicate does not mint a key", second.ok === false && second.state.key === first.key);
  t("blocksSubmission names in-flight", idem.blocksSubmission(first).blocked === true);
}

// ── A different intent while in flight is ALSO refused (no key swapping) ─────
{
  const first = idem.beginIntent(idem.IDLE, intent, mint).state;
  const other = { ...intent, targetId: "staff-b" };
  const second = idem.beginIntent(first, other, mint);
  t("changing target mid-flight is refused, not silently re-keyed", second.ok === false);
}

// ── THE CENTRAL CASE: success, then the response is lost ────────────────────
{
  // The request was sent and the backend applied it, but the response never arrived,
  // so the client sees a 5xx / network error and classifies it UNCERTAIN.
  let state = idem.beginIntent(idem.IDLE, intent, mint).state;
  const originalKey = state.key;
  state = idem.settleIntent(state, idem.classifyOutcome(503));

  t("5xx classifies as uncertain", idem.classifyOutcome(503) === "uncertain");
  t("network error (status 0) classifies as uncertain", idem.classifyOutcome(0) === "uncertain");
  t("lost response holds the intent", state.phase === "uncertain");
  t("lost response KEEPS the idempotency key", state.key === originalKey);
  t("lost response KEEPS the exact body", state.intent?.bodyText === intent.bodyText);
  t("lost response blocks resubmission", idem.blocksSubmission(state).blocked === true);

  // The retry of the SAME intent:
  const retry = idem.beginIntent(state, intent, mint);
  t("retry of a held intent is allowed", retry.ok === true);
  t("retry REUSES the same key (so it replays, not duplicates)", retry.state.key === originalKey);
  t("retry preserves the exact body", retry.state.intent?.bodyText === intent.bodyText);
  t("retry increments the attempt count", retry.state.attempts === 2);
}

// ── A DIFFERENT intent is refused while one is held ─────────────────────────
{
  let state = idem.beginIntent(idem.IDLE, intent, mint).state;
  state = idem.settleIntent(state, "uncertain");
  // Same record, but the operator edited the reason → different bytes.
  const changedBody = { ...intent, bodyText: '{"reason":"A different reason entirely"}' };
  const r = idem.beginIntent(state, changedBody, mint);
  t("changing the body while held is refused (would reuse a key for a different request)", r.ok === false && r.reason === "held");

  // Same record, bumped version → must refetch, not mint.
  const bumped = { ...intent, targetVersion: 7 };
  const r2 = idem.beginIntent(state, bumped, mint);
  t("a moved version while held is refused (refetch is required)", r2.ok === false && r2.reason === "held");
}

// ── Moving to a DIFFERENT RECORD releases the hold ──────────────────────────
{
  let state = idem.beginIntent(idem.IDLE, intent, mint).state;
  const heldKey = state.key;
  state = idem.settleIntent(state, "uncertain");
  const r = idem.beginIntent(state, { ...intent, targetId: "staff-z" }, mint);
  t("a different record is allowed while another is held", r.ok === true);
  t("a different record gets a NEW key", r.state.key !== heldKey);
}

// ── Definitive outcomes release the intent ──────────────────────────────────
{
  let state = idem.beginIntent(idem.IDLE, intent, mint).state;
  const k1 = state.key;
  state = idem.settleIntent(state, idem.classifyOutcome(202));
  t("202 classifies as confirmed", idem.classifyOutcome(202) === "confirmed");
  t("confirmed settlement returns to idle", state.phase === "idle" && state.key === null);

  let s2 = idem.beginIntent(idem.IDLE, intent, mint).state;
  s2 = idem.settleIntent(s2, idem.classifyOutcome(422));
  t("422 classifies as rejected", idem.classifyOutcome(422) === "rejected");
  t("a refused request frees the intent", s2.phase === "idle");

  let s3 = idem.beginIntent(idem.IDLE, intent, mint).state;
  t("a fresh intent after a definitive failure gets a new key", s3.key !== k1);
}

// ── 4xx that could have been applied? There are none by contract. ────────────
{
  t("409 stale version is rejected, not uncertain (no write happened)", idem.classifyOutcome(409) === "rejected");
  t("429 is rejected, not uncertain (throttled before the write)", idem.classifyOutcome(429) === "rejected");
  t("403 is rejected", idem.classifyOutcome(403) === "rejected");
  t("500 is uncertain", idem.classifyOutcome(500) === "uncertain");
}

// ── Refetch releases a hold ─────────────────────────────────────────────────
{
  let state = idem.beginIntent(idem.IDLE, intent, mint).state;
  state = idem.settleIntent(state, "uncertain");
  const released = idem.releaseAfterRefetch();
  t("an authoritative refetch releases the hold", released.phase === "idle" && released.key === null);
}

// ── Intent identity is byte-exact ───────────────────────────────────────────
{
  const a = { ...intent };
  const reordered = { ...intent, bodyText: '{"reason": "Suspected account compromise"}' };
  t("same intent matches", idem.sameIntent(a, { ...intent }) === true);
  t("a body differing only in whitespace is a DIFFERENT intent", idem.sameIntent(a, reordered) === false);
  t("a different operation is a different intent", idem.sameIntent(a, { ...intent, operation: "staffReinstate" }) === false);
}

// ── Cancellation copy must match the real status ────────────────────────────
{
  t("CANCELLED reports success", idem.describeCancellationResult("CANCELLED", true).tone === "success");
  t("EXPIRED does NOT report success", idem.describeCancellationResult("EXPIRED", true).tone !== "success");
  t("EXPIRED says it was not cancelled by you", /not cancelled by you/i.test(idem.describeCancellationResult("EXPIRED", true).text));
  t("STALE is not success", idem.describeCancellationResult("STALE", true).tone !== "success");
  t("APPROVED is an error, not success", idem.describeCancellationResult("APPROVED", true).tone === "error");
  t("REJECTED is an error", idem.describeCancellationResult("REJECTED", true).tone === "error");
  t("an unknown status is not success", idem.describeCancellationResult("SOMETHING_NEW", true).tone !== "success");
  t("no message when no cancel was requested", idem.describeCancellationResult("CANCELLED", false) === null);
}

/*
 * ── THE COMPONENTS MUST RUN THIS MODULE, NOT A COPY OF IT ─────────────────────
 *
 * Every assertion above is worthless if `useIdempotency` keeps its own refs and the
 * components never reach `settleIntent`. Round 2 was in exactly that state: a tested
 * module on a shelf beside a hook with no `uncertain` phase at all.
 *
 * These read the source. They are SOURCE-LEVEL assertions (an integration-shaped
 * check), not a rendered browser workflow: they prove the wiring exists and that the
 * old unconditional release is gone. They cannot prove a branch executes at runtime.
 */
{
  const ui = readFileSync(resolve(PROJECT_ROOT, "components", "admin", "a2", "A2UI.tsx"), "utf8");
  const staff = readFileSync(resolve(PROJECT_ROOT, "components", "admin", "a2", "StaffPermissionsLive.tsx"), "utf8");
  const approvals = readFileSync(resolve(PROJECT_ROOT, "components", "admin", "a2", "ApprovalCenterLive.tsx"), "utf8");

  t("A2UI imports the tested intent module", ui.includes('from "@/lib/admin-api/a2-idempotency"'));
  /*
   * ROUND 4: the hook delegates to the TESTED adapter, not to beginIntent directly.
   * The decision logic moved out of React into `claimIntent` so that the adapter —
   * the layer where Round 3's defect actually lived — can be exercised by tests.
   */
  t("A2UI delegates to the tested intent adapter", ui.includes("claimIntent(") && ui.includes("a2-intent-adapter"));
  // Strip comments first: the Round 4 explanatory comment QUOTES the deleted shim,
  // and a substring check that cannot tell code from commentary would fail on its own
  // documentation.
  const uiCode = ui.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  t("A2UI keeps no private key-minting shim", uiCode.includes("?? newIdempotencyKey()") === false);
  t("A2UI no longer exposes keyFor", /keyFor(?!`)/.test(ui.replace(/\*[\s\S]*?\*\//g, "")) === false);
  /*
   * ROUND 8: this assertion follows the code. The hook used to call `settleIntent`
   * directly, which meant the DECISION (whether a settle may write the visible state)
   * was only reachable through a mounted component. That decision now lives in the
   * tested adapter, and the hook delegates to it. `settleIntent` is still the single
   * authority on what each outcome MEANS — it is called by `decideSettlement` and
   * `restoreUncertain` inside `a2-intent-adapter.ts`. Asserting the old call site
   * would now be asserting that the hook kept a copy of the logic.
   */
  t("A2UI delegates the settlement decision to the tested adapter", /decideSettlement\(/.test(ui));
  t(
    "A2UI keeps no private settleIntent authority",
    ui.includes("settleIntent(") === false,
  );
  t("A2UI exposes the held phase to callers", /held:\s*state\.phase === "uncertain"/.test(ui));
  t("A2UI no longer keeps a private intent fingerprint", ui.includes("intentFingerprint") === false);

  // The defect: releasing the key on an outcome nobody observed.
  t(
    "StaffPermissions settles with settleError rather than clearing unconditionally",
    staff.includes("idempotency.settleError("),
  );
  t(
    "ApprovalCenter settles with settleError rather than clearing unconditionally",
    approvals.includes("idempotency.settleError("),
  );
  t(
    "ApprovalCenter separates the unobservable decision outcome from a plain error",
    approvals.includes("onUncertain"),
  );
  /*
   * THE SPINNER TRAP.
   *
   * `StepUpDialog` owns its own `verifying` stage and only leaves it via
   * `onAuthorized` or a cancel. A caller that swallows a failed submit without
   * changing its own stage leaves a permanent spinner on screen — the operator sees
   * a hang, not an error, and the "Retry the same request" path is unreachable.
   * A2-35 photographed exactly that before it was fixed.
   */
  t(
    "an uncertain invite returns the dialog to its form (not a stuck spinner)",
    /if \(settled\.outcome === "uncertain"\)[\s\S]{0,900}?setStage\("form"\)/.test(staff),
  );
  t(
    "an uncertain role-definition change returns to its form too",
    /setStage\("form"\);\s*\n\s*idempotency\.settleError/.test(staff),
  );

  t(
    "a held decision withholds the Approve/Reject buttons",
    /!decisionUncertain \? /.test(approvals),
  );
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
