/**
 * QUARANTINE AUTHORIZATION, BEHAVIOUR — Round 4 §1.
 *
 * EVERY CASE HERE IS EXECUTED against the compiled module. The reviewer's finding was
 * that the Round 3 helper returned `canRequest: true` for an OPEN record with a step-up
 * binding even when the supplied authorization state was DENIED, BLOCKED,
 * PENDING_APPROVAL or UNAVAILABLE. These assertions are written so that a regression to
 * that behaviour fails BY NAME, in every one of those states.
 *
 * The central case is "a valid binding alone is never authorization": each state is fed
 * a genuinely valid binding, so the only reason it can refuse is the capability object.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}
const Q = require(`${ROOT}/a3-quarantine-authority.js`);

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

const RECORD = "6a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const OTHER_RECORD = "11111111-1111-4111-8111-111111111111";
const APPROVAL = "7b2c3d4e-5f6a-4b7c-8d9e-1f2a3b4c5d6e";
const PERM = "account.quarantine.resolve";

const action = (over = {}) => ({
  RESOLVE: {
    state: "AVAILABLE",
    requiredPermission: PERM,
    checkerPermission: "account.quarantine.approve",
    blockers: [],
    ...over,
  },
});
const bind = (over = {}) => ({
  /*
   * The operation string is the FULL step-up name. Until Round 6 the fixture used the bare
   * action name `ACCOUNT_QUARANTINE_RESOLVE`, and the module accepted it because it only
   * checked that `operation` was non-empty — so the fixture was exercising a binding the
   * real app would never produce.
   */
  RESOLVE: {
    operation: "governance.request.ACCOUNT_QUARANTINE_RESOLVE",
    targetType: "account_quarantine",
    targetId: RECORD,
    targetVersion: 3,
    ...over,
  },
});
const base = (over = {}) => ({
  status: "OPEN",
  resolution: null,
  pendingApprovalRequestId: null,
  resolutionApprovalRequestId: null,
  availableActions: action(),
  stepUp: bind(),
  quarantineId: RECORD,
  /*
   * THE RECORD'S OWN VERSION (Round 7, item 1). Defaults to the version `bind()` names, so
   * the happy path is a MATCHED binding. Every version-mismatch case below changes exactly
   * one side, which is what makes the assertion prove the comparison rather than the
   * fixture.
   */
  version: 3,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. The positive path
// ---------------------------------------------------------------------------
console.log("\n── 1. AVAILABLE enables, and only AVAILABLE ──");
{
  const a = Q.quarantineAuthority(base());
  check("AVAILABLE + permission + valid binding enables resolution", a.canRequest === true, JSON.stringify(a));
  check("the verdict is attributed to availableActions, not to the binding", a.capabilitySource === "availableActions", a.capabilitySource);
  check("an enabled action carries no refusal reason", a.reason === "", a.reason);
  check("the required permission is surfaced for the operator", a.requiredPermission === PERM, a.requiredPermission);
  check("state is reported verbatim", a.state === "AVAILABLE", a.state);
  check("no blockers on an available action", a.blockers.length === 0, String(a.blockers.length));
}

// ---------------------------------------------------------------------------
// 2. THE Round 3 REGRESSION — a binding alone is never authorization
// ---------------------------------------------------------------------------
console.log("\n── 2. Every non-AVAILABLE state refuses DESPITE a valid binding ──");
for (const state of ["DENIED", "BLOCKED", "PENDING_APPROVAL", "UNAVAILABLE"]) {
  const a = Q.quarantineAuthority(base({ availableActions: action({ state }) }));
  check(`${state} + a VALID step-up binding must NOT enable resolution`, a.canRequest === false, `canRequest=${a.canRequest}`);
  check(`${state} reports its state verbatim`, a.state === state, String(a.state));
  check(`${state} explains itself in an actionable sentence`, a.reason.length > 30, a.reason);
  check(`${state} is still attributed to availableActions`, a.capabilitySource === "availableActions", a.capabilitySource);
}

// ---------------------------------------------------------------------------
// 3. DENIED specifically — the brief says it must never enable
// ---------------------------------------------------------------------------
console.log("\n── 3. DENIED ──");
{
  const a = Q.quarantineAuthority(base({ availableActions: action({ state: "DENIED" }) }));
  check("DENIED never enables resolution", a.canRequest === false);
  check("DENIED says it is a permission matter", /permission/i.test(a.reason), a.reason);
  const named = Q.quarantineAuthority(base({ availableActions: action({ state: "DENIED" }) }));
  check("DENIED still reports the permission it would have needed", named.requiredPermission === PERM, named.requiredPermission);

  // A DENIED action with a contradictory approvalRequestId must still refuse.
  const contradictory = Q.quarantineAuthority(
    base({ availableActions: action({ state: "DENIED", approvalRequestId: APPROVAL }) }),
  );
  check("DENIED with a stray approvalRequestId still refuses", contradictory.canRequest === false);
}

// ---------------------------------------------------------------------------
// 4. BLOCKED — must disable AND display blockers
// ---------------------------------------------------------------------------
console.log("\n── 4. BLOCKED ──");
{
  const a = Q.quarantineAuthority(
    base({ availableActions: action({ state: "BLOCKED", blockers: ["QUARANTINE_NOT_OPEN", "QUARANTINE_TARGET_INVALID"] }) }),
  );
  check("BLOCKED disables resolution", a.canRequest === false);
  check("BLOCKED surfaces both blocker codes", a.blockers.length === 2, String(a.blockers.length));
  check("the blocker code is the contract value, not a label", a.blockers[0].code === "QUARANTINE_NOT_OPEN", a.blockers[0].code);
  check("a known blocker gets a human label, not its own code echoed", a.blockers[0].label !== a.blockers[0].code, a.blockers[0].label);
  check("a known blocker is marked known", a.blockers[0].known === true);

  // An unknown code keeps its code and gets a fallback label — never hidden.
  const unknown = Q.quarantineAuthority(base({ availableActions: action({ state: "BLOCKED", blockers: ["A_BRAND_NEW_RULE"] }) }));
  check("an unknown blocker code is preserved", unknown.blockers[0].code === "A_BRAND_NEW_RULE", unknown.blockers[0].code);
  check("an unknown blocker still gets a readable label", unknown.blockers[0].label.length > 0);
  check("an unknown blocker is marked unknown", unknown.blockers[0].known === false);

  // Junk blockers are discarded rather than rendered as [object Object].
  const junk = Q.quarantineAuthority(
    base({ availableActions: action({ state: "BLOCKED", blockers: [null, 42, { nope: 1 }, "VALID_CODE"] }) }),
  );
  check("junk blocker entries are discarded", junk.blockers.length === 1, String(junk.blockers.length));
  check("no blocker label can be [object Object]", junk.blockers.every((b) => !/object Object/i.test(b.label)));
}

// ---------------------------------------------------------------------------
// 5. PENDING_APPROVAL — must disable AND link to the existing request
// ---------------------------------------------------------------------------
console.log("\n── 5. PENDING_APPROVAL ──");
{
  const a = Q.quarantineAuthority(
    base({ availableActions: action({ state: "PENDING_APPROVAL", approvalRequestId: APPROVAL }) }),
  );
  check("PENDING_APPROVAL disables resolution", a.canRequest === false);
  check("PENDING_APPROVAL exposes the existing request id", a.approvalRequestId === APPROVAL, String(a.approvalRequestId));
}

// ---------------------------------------------------------------------------
// 6. UNAVAILABLE
// ---------------------------------------------------------------------------
console.log("\n── 6. UNAVAILABLE ──");
{
  const a = Q.quarantineAuthority(base({ availableActions: action({ state: "UNAVAILABLE" }) }));
  check("UNAVAILABLE disables resolution", a.canRequest === false);
  check("UNAVAILABLE explains itself", a.reason.length > 20, a.reason);
}

// ---------------------------------------------------------------------------
// 7. pendingApprovalRequestId is the duplicate gate; resolutionApprovalRequestId is not
// ---------------------------------------------------------------------------
console.log("\n── 7. The two approval-id fields are NOT conflated ──");
{
  const pending = Q.quarantineAuthority(base({ pendingApprovalRequestId: APPROVAL }));
  check("an open pendingApprovalRequestId prevents a duplicate request", pending.canRequest === false);
  check("the duplicate is reported as duplicatePrevented", pending.duplicatePrevented === true);
  check("the pending request id is surfaced for linking", pending.pendingRequestId === APPROVAL, String(pending.pendingRequestId));

  // The OTHER direction: a resolution approval id alone must NOT disable.
  const onlyResolved = Q.quarantineAuthority(base({ resolutionApprovalRequestId: APPROVAL }));
  check(
    "resolutionApprovalRequestId alone does NOT block (it is not the duplicate gate)",
    onlyResolved.canRequest === true,
    `canRequest=${onlyResolved.canRequest}`,
  );

  // Both present: the duplicate gate wins.
  const both = Q.quarantineAuthority(base({ pendingApprovalRequestId: APPROVAL, resolutionApprovalRequestId: "99999999-9999-4999-8999-999999999999" }));
  check("with both fields set, the pending request is the one reported", both.pendingRequestId === APPROVAL, String(both.pendingRequestId));
}

// ---------------------------------------------------------------------------
// 8. Missing or malformed authorization FAILS CLOSED
// ---------------------------------------------------------------------------
console.log("\n── 8. Missing/malformed capability objects fail closed ──");
{
  const cases = [
    ["availableActions absent", { availableActions: undefined }],
    ["availableActions null", { availableActions: null }],
    ["availableActions is a string", { availableActions: "AVAILABLE" }],
    ["availableActions is an array", { availableActions: [] }],
    ["availableActions is a number", { availableActions: 7 }],
    ["RESOLVE key absent", { availableActions: {} }],
    ["RESOLVE is a string", { availableActions: { RESOLVE: "AVAILABLE" } }],
    ["RESOLVE is null", { availableActions: { RESOLVE: null } }],
    ["state absent", { availableActions: { RESOLVE: { blockers: [] } } }],
    ["state is a number", { availableActions: action({ state: 5 }) }],
    ["state is lower-case", { availableActions: action({ state: "available" }) }],
    ["state is not in the contract enum", { availableActions: action({ state: "MAYBE" }) }],
    ["blockers absent", { availableActions: { RESOLVE: { state: "AVAILABLE", requiredPermission: PERM } } }],
    ["blockers is a string", { availableActions: { RESOLVE: { state: "AVAILABLE", requiredPermission: PERM, blockers: "none" } } }],
    // ROUND 5 CORRECTION — `requiredPermission` IS OPTIONAL AND DOES NOT GATE.
    //
    // Round 4 listed "AVAILABLE with no requiredPermission" among the fail-closed
    // cases. That was wrong: the schema marks the field optional, so a backend that
    // omits it on a valid AVAILABLE response is CORRECT. Refusing it disabled the
    // control for a fully entitled operator and told them to report a backend fault
    // that had not occurred. `state: AVAILABLE` is the entitlement decision.
    //
    // What still fails closed is a value that is PRESENT but cannot be read as a
    // permission name — an empty string, whitespace, or a non-string — because that
    // record cannot be described to the operator truthfully.
    ["AVAILABLE with an empty requiredPermission", { availableActions: action({ requiredPermission: "" }) }],
    ["AVAILABLE with a whitespace requiredPermission", { availableActions: action({ requiredPermission: "   " }) }],
    ["AVAILABLE with a non-string requiredPermission", { availableActions: action({ requiredPermission: 42 }) }],
  ];
  for (const [label, over] of cases) {
    const a = Q.quarantineAuthority(base(over));
    check(`${label} fails closed`, a.canRequest === false, `canRequest=${a.canRequest}`);
    check(`${label} explains the refusal`, a.reason.length > 20, a.reason);
  }

  const none = Q.quarantineAuthority(base({ availableActions: undefined }));
  check("no usable capability object reports capabilitySource 'none'", none.capabilitySource === "none", none.capabilitySource);

  // ── ROUND 5: an AVAILABLE action may omit `requiredPermission` ──────────────
  // This is the exact response shape David's backend returns for a valid AVAILABLE
  // resolution: the field is optional and simply absent. It must ENABLE.
  for (const [label, over] of [
    ["requiredPermission omitted entirely", { availableActions: action({ requiredPermission: undefined }) }],
    ["requiredPermission explicitly null", { availableActions: action({ requiredPermission: null }) }],
  ]) {
    const a = Q.quarantineAuthority(base(over));
    check(`${label} still enables the resolution`, a.canRequest === true, `canRequest=${a.canRequest} reason=${a.reason}`);
    check(`${label} reports no requiredPermission rather than inventing one`, a.requiredPermission === null, String(a.requiredPermission));
    check(`${label} gives no refusal text`, a.reason === "", a.reason);
  }
}

// ---------------------------------------------------------------------------
// 9. A malformed or mis-targeted binding is a refusal
// ---------------------------------------------------------------------------
console.log("\n── 9. Unusable bindings refuse ──");
{
  const cases = [
    ["stepUp absent", { stepUp: undefined }],
    ["stepUp is an empty object", { stepUp: {} }],
    ["RESOLVE binding absent", { stepUp: { OTHER: {} } }],
    ["binding is null", { stepUp: { RESOLVE: null } }],
    ["binding targets another record", { stepUp: bind({ targetId: OTHER_RECORD }) }],
    ["binding targets another type", { stepUp: bind({ targetType: "investment_account" }) }],
    ["binding has no operation", { stepUp: bind({ operation: "" }) }],
    ["binding has no target version", { stepUp: bind({ targetVersion: undefined }) }],
    ["binding target version is not a number", { stepUp: bind({ targetVersion: "3" }) }],
  ];
  for (const [label, over] of cases) {
    const a = Q.quarantineAuthority(base(over));
    check(`${label} blocks resolution`, a.canRequest === false, `canRequest=${a.canRequest}`);
  }
}

// ---------------------------------------------------------------------------
// 9b. THE BINDING IS MATCHED EXACTLY (Round 6, item 3)
//
// Round 5 accepted any non-empty `operation`, any finite `targetVersion`, and compared
// neither against what the app would actually send. Each case below is a binding the app
// can never legitimately hold for this record, and every one of them must refuse.
// ---------------------------------------------------------------------------
console.log("\n── 9b. The binding must name this operation, record and version ──");
{
  const refuses = [
    // The operation name is the whole point: a token minted for a suspension must not
    // authorise a quarantine resolution, and `ACCOUNT_ACTIVATE` is the nearest neighbour.
    ["a different step-up operation", bind({ operation: "governance.request.ACCOUNT_SUSPEND" })],
    ["the bare action name without the governance prefix", bind({ operation: "ACCOUNT_QUARANTINE_RESOLVE" })],
    ["a direct action's operation", bind({ operation: "accounts.bank-details.verify" })],
    ["an operation with surrounding whitespace", bind({ operation: " governance.request.ACCOUNT_QUARANTINE_RESOLVE " })],
    ["an operation of the wrong case", bind({ operation: "governance.request.account_quarantine_resolve" })],
    // The version must be a non-negative INTEGER. `Number.isFinite` accepted all of these.
    ["a negative target version", bind({ targetVersion: -1 })],
    ["a fractional target version", bind({ targetVersion: 1.5 })],
    ["a target version of NaN", bind({ targetVersion: Number.NaN })],
    ["an infinite target version", bind({ targetVersion: Number.POSITIVE_INFINITY })],
  ];
  for (const [label, stepUp] of refuses) {
    const a = Q.quarantineAuthority(base({ stepUp }));
    check(`${label} blocks resolution`, a.canRequest === false, `canRequest=${a.canRequest}`);
    check(`${label} explains the refusal`, a.reason.length > 10, a.reason);
  }

  /*
   * Version zero is a REAL version — a record can legitimately be at its first revision —
   * so it must be accepted. This is the assertion that stops the fix from being "reject
   * anything small".
   *
   * ROUND 7 AMENDMENT: the binding at version 0 now has to MATCH the record's version, so
   * the fixture must put the RECORD at 0 as well. Before Round 7 this case passed with the
   * record at any version, because the binding's version was never compared to it — which
   * is precisely the defect item 1 of this round closes. Section 14 re-states it as the
   * matching v0/v0 case the brief names.
   */
  const zero = Q.quarantineAuthority(base({ version: 0, stepUp: bind({ targetVersion: 0 }) }));
  check("a target version of 0 does NOT block resolution when the record is also at 0", zero.canRequest === true, zero.reason);

  const exact = Q.quarantineAuthority(base());
  check("the exact binding still enables resolution", exact.canRequest === true, exact.reason);

  /*
   * The binding is matched against the record it is attached to, not the record the
   * operator happens to be looking at. Two open findings, one binding: the second must not
   * inherit the first's authority.
   */
  const otherFinding = Q.quarantineAuthority(base({ quarantineId: OTHER_RECORD }));
  check(
    "a binding for record A does not authorise record B",
    otherFinding.canRequest === false,
    `canRequest=${otherFinding.canRequest}`,
  );
}

// ---------------------------------------------------------------------------
// 10. Closed and outcome-carrying records are non-actionable
// ---------------------------------------------------------------------------
console.log("\n── 10. Resolved records remain non-actionable ──");
{
  for (const status of ["RESOLVED", "DISMISSED", "CANCELLED", "PENDING", "UNKNOWN_STATE"]) {
    const a = Q.quarantineAuthority(base({ status }));
    check(`status ${status} is not resolvable`, a.canRequest === false);
    check(`status ${status} explains the refusal`, a.reason.length > 10, a.reason);
  }

  const resolved = Q.quarantineAuthority(base({ status: "RESOLVED", resolution: "LINKED_EXISTING" }));
  check("a RESOLVED record with a recorded outcome is not resolvable", resolved.canRequest === false);
  check("the refusal states the recorded outcome", /linked existing/i.test(resolved.reason), resolved.reason);

  // An OPEN record that somehow carries an outcome must also refuse.
  const openWithOutcome = Q.quarantineAuthority(base({ status: "OPEN", resolution: "CREATED_ACCOUNT" }));
  check("OPEN with a recorded outcome still refuses", openWithOutcome.canRequest === false);
  check("the recorded outcome is named", /created account/i.test(openWithOutcome.reason), openWithOutcome.reason);
}

// ---------------------------------------------------------------------------
// 11. status alone confers nothing
// ---------------------------------------------------------------------------
console.log("\n── 11. status === OPEN is not authority ──");
{
  const statusOnly = Q.quarantineAuthority(base({ availableActions: undefined }));
  check("OPEN + valid binding, no capability object, does not enable", statusOnly.canRequest === false);
  check("and it reports capabilitySource 'none'", statusOnly.capabilitySource === "none");
}

// ---------------------------------------------------------------------------
// 12. maySubmitResolution re-checks the freshest record
// ---------------------------------------------------------------------------
console.log("\n── 12. The submit-path re-check ──");
{
  const ok = Q.maySubmitResolution(base());
  check("a still-available record passes the submit re-check", ok.ok === true, ok.reason);

  // The record gained a pending request while the dialog was open.
  const duped = Q.maySubmitResolution(base({ pendingApprovalRequestId: APPROVAL }));
  check("a record that gained a pending request fails the re-check", duped.ok === false);
  check("the re-check returns the duplicate reason", /awaiting a decision/i.test(duped.reason), duped.reason);

  // The action became DENIED while the dialog was open.
  const revoked = Q.maySubmitResolution(base({ availableActions: action({ state: "DENIED" }) }));
  check("a record whose action became DENIED fails the re-check", revoked.ok === false);
}

// ---------------------------------------------------------------------------
// 13. The three resolutions
// ---------------------------------------------------------------------------
console.log("\n── 13. The three resolutions ──");
{
  const keys = Object.keys(Q.QUARANTINE_RESOLUTION_REQUIREMENTS);
  check("exactly three resolutions", keys.length === 3, keys.join(","));
  check("LINK_EXISTING_ACCOUNT requires an account id", Q.QUARANTINE_RESOLUTION_REQUIREMENTS.LINK_EXISTING_ACCOUNT.requiresAccountId === true);
  check("CREATE_ACCOUNT takes no account id", Q.QUARANTINE_RESOLUTION_REQUIREMENTS.CREATE_ACCOUNT.requiresAccountId === false);
  check("NO_ACCOUNT takes no account id", Q.QUARANTINE_RESOLUTION_REQUIREMENTS.NO_ACCOUNT.requiresAccountId === false);
  check("an undefined resolution is not recognised", Q.isQuarantineResolution("REOPEN") === false);
}

// ---------------------------------------------------------------------------
// 14. THE BINDING'S VERSION MUST EQUAL THE RECORD'S VERSION (Round 7, item 1)
//
// THE DEFECT: Round 6 required `stepUp.RESOLVE.targetVersion` to be a non-negative integer
// and never compared it to `record.version`. A binding minted at version 4 therefore
// authorised a write to version 5 — the operator re-authenticated against a record that
// had since moved on, and the page offered an action it could not honour.
//
// THE SECOND HALF: the submit path read `targetVersion: record.version ?? 0`, inventing a
// version 0 the record never claimed. Zero is exactly what a first-revision record carries,
// so the fabricated value was indistinguishable from a real one.
//
// Every case below is executed against the compiled module.
// ---------------------------------------------------------------------------
console.log("\n── 14. The binding version must equal the record version ──");
{
  /*
   * THE THREE CASES THE BRIEF NAMES FIRST.
   *
   * (i) record v5 / binding v4 — the record moved on after the page loaded. THE case.
   */
  const stalePage = Q.quarantineAuthority(base({ version: 5, stepUp: bind({ targetVersion: 4 }) }));
  check("record v5 with a binding at v4 blocks resolution", stalePage.canRequest === false, `canRequest=${stalePage.canRequest}`);
  check("the stale-page refusal names the record's version", stalePage.reason.includes("version 5"), stalePage.reason);
  check("the stale-page refusal names the binding's version", stalePage.reason.includes("version 4"), stalePage.reason);
  check("the stale-page refusal tells the operator to reload", /reload/i.test(stalePage.reason), stalePage.reason);
  check("the stale-page verdict reports both versions for reconciliation", stalePage.recordVersion === 5 && stalePage.boundVersion === 4, `record=${stalePage.recordVersion} bound=${stalePage.boundVersion}`);

  /*
   * (ii) a MISSING version. Each side is removed in turn, and both must fail closed.
   *      There is NO fallback to zero on either side.
   */
  const noRecordVersion = Q.quarantineAuthority(base({ version: undefined }));
  check("a record with no version blocks resolution", noRecordVersion.canRequest === false, `canRequest=${noRecordVersion.canRequest}`);
  check("a record with no version is reported as unreadable", noRecordVersion.recordVersionReadable === false, String(noRecordVersion.recordVersionReadable));
  check("a record with no version yields no record version to fingerprint against", noRecordVersion.recordVersion === null, String(noRecordVersion.recordVersion));
  check("the missing-version refusal is about the RECORD, not the operator", /did not state a record version/i.test(noRecordVersion.reason), noRecordVersion.reason);

  const noBoundVersion = Q.quarantineAuthority(base({ stepUp: bind({ targetVersion: undefined }) }));
  check("a binding with no target version blocks resolution", noBoundVersion.canRequest === false, `canRequest=${noBoundVersion.canRequest}`);
  check("a binding with no target version reports no bound version", noBoundVersion.boundVersion === null, String(noBoundVersion.boundVersion));

  /*
   * (iii) matching v0/v0 — version ZERO IS REAL. A first-revision record legitimately sits
   *       at 0, and the whole point of removing the `?? 0` fallback is that 0 must be an
   *       ACTUAL agreement, not a fabricated one. If this failed, the fix would have broken
   *       every brand-new finding.
   */
  const zeroZero = Q.quarantineAuthority(base({ version: 0, stepUp: bind({ targetVersion: 0 }) }));
  check("record v0 with a binding at v0 ENABLES resolution", zeroZero.canRequest === true, zeroZero.reason);
  check("the v0/v0 verdict reports the agreed version", zeroZero.recordVersion === 0 && zeroZero.boundVersion === 0, `record=${zeroZero.recordVersion} bound=${zeroZero.boundVersion}`);

  /*
   * ── THE COMPARISON IS NOT "IS IT VALID", IT IS "IS IT EQUAL" ─────────────
   *
   * Both sides valid, both non-negative integers, and NOT equal. This is the class Round 6
   * missed entirely, because it only checked the left-hand side.
   */
  const accepts = [
    [0, 0], [1, 1], [5, 5], [7, 7], [999, 999],
  ];
  for (const [recordVersion, boundVersion] of accepts) {
    const a = Q.quarantineAuthority(base({ version: recordVersion, stepUp: bind({ targetVersion: boundVersion }) }));
    check(`record v${recordVersion} with a binding at v${boundVersion} enables`, a.canRequest === true, a.reason);
  }

  const refuses = [
    [5, 4, "the record moved one revision on"],
    [4, 5, "the binding is ahead of the record"],
    [1, 0, "the binding is the record's previous revision"],
    [0, 1, "the record is behind the binding"],
    [12, 2, "the versions are unrelated"],
    [3, 1_000_000, "a wild mismatch"],
  ];
  for (const [recordVersion, boundVersion, why] of refuses) {
    const a = Q.quarantineAuthority(base({ version: recordVersion, stepUp: bind({ targetVersion: boundVersion }) }));
    check(`record v${recordVersion} with a binding at v${boundVersion} blocks (${why})`, a.canRequest === false, `canRequest=${a.canRequest}`);
    check(`record v${recordVersion} with a binding at v${boundVersion} explains itself`, a.reason.length > 10, a.reason);
  }

  /*
   * ── BOTH SIDES ARE VALIDATED, NOT JUST THE BINDING ──────────────────────
   *
   * `1.5`, `-1`, `"5"` and `NaN` are not record versions on EITHER side. A record version
   * that cannot exist makes the binding unverifiable, so the action is refused — and the
   * refusal is the "unreadable record version" one, because the fault is in the response.
   */
  const badRecordVersions = [
    [1.5, "a fractional record version"],
    [-1, "a negative record version"],
    ["5", "a stringified record version"],
    [Number.NaN, "a NaN record version"],
    [Number.POSITIVE_INFINITY, "an infinite record version"],
    [null, "a null record version"],
  ];
  for (const [value, label] of badRecordVersions) {
    const a = Q.quarantineAuthority(base({ version: value }));
    check(`${label} blocks resolution`, a.canRequest === false, `canRequest=${a.canRequest}`);
    check(`${label} is reported as unreadable`, a.recordVersionReadable === false, String(a.recordVersionReadable));
  }

  /*
   * A STRINGIFIED version must not be coerced into agreement. `"3"` and 3 are different
   * values, and a serialisation fault that stringifies the record version is exactly what
   * this comparison exists to surface.
   */
  const stringified = Q.quarantineAuthority(base({ version: "3" }));
  check("a stringified record version is not coerced into agreement", stringified.canRequest === false, `canRequest=${stringified.canRequest}`);

  /*
   * ── THE SUBMIT RE-CHECK CARRIES THE SAME RULE ───────────────────────────
   *
   * `maySubmitResolution` is the gate that runs immediately before the request is signed.
   * If it did not apply the version comparison, a dialog opened on v4 and submitted after
   * the record reached v5 would still send — which is the whole defect.
   */
  const submitStale = Q.maySubmitResolution(base({ version: 5, stepUp: bind({ targetVersion: 4 }) }));
  check("the submit re-check refuses a stale version binding", submitStale.ok === false, JSON.stringify(submitStale));
  /*
   * The record version IS readable here — the disagreement is between a readable record and
   * a readable binding, which is a different fault from an unreadable record. `recordVersion`
   * therefore still reports 5, and the caller must NOT use it: `ok` is the gate. Reporting
   * the number is what lets the reconciliation panel say "the record is at 5" instead of
   * only "something changed".
   */
  check(
    "the stale re-check still reports the readable record version for reconciliation",
    submitStale.recordVersion === 5,
    String(submitStale.recordVersion),
  );

  const submitNoVersion = Q.maySubmitResolution(base({ version: undefined }));
  check("the submit re-check refuses a record with no version", submitNoVersion.ok === false, JSON.stringify(submitNoVersion));

  const submitZero = Q.maySubmitResolution(base({ version: 0, stepUp: bind({ targetVersion: 0 }) }));
  check("the submit re-check ALLOWS a genuine v0/v0 match", submitZero.ok === true, submitZero.reason);
  check("the submit re-check hands the caller the compared version (no fallback)", submitZero.recordVersion === 0, String(submitZero.recordVersion));

  const submitOk = Q.maySubmitResolution(base({ version: 7, stepUp: bind({ targetVersion: 7 }) }));
  check("the submit re-check allows a matching v7/v7", submitOk.ok === true, submitOk.reason);
  check("the submit re-check returns the matched version 7 — not a fallback", submitOk.recordVersion === 7, String(submitOk.recordVersion));

  /*
   * ── ORDER OF REFUSALS ───────────────────────────────────────────────────
   *
   * A record that is BOTH stale and already awaiting a decision must report the duplicate,
   * not the staleness. "One is already awaiting a decision" is the sentence that tells the
   * operator what to do; "reload" would be actively misleading, since reloading changes
   * nothing about an open request.
   */
  const both = Q.quarantineAuthority(
    base({ version: 5, stepUp: bind({ targetVersion: 4 }), pendingApprovalRequestId: APPROVAL }),
  );
  check("a stale record with an open request reports the duplicate first", both.canRequest === false && both.duplicatePrevented === true, both.reason);
  check("the duplicate refusal is not displaced by the version refusal", /awaiting a decision/i.test(both.reason), both.reason);
}

console.log(`\n${passed}/${total} passed`);
process.exit(passed === total ? 0 : 1);
