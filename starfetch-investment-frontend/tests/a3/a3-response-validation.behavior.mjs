/**
 * WRITE-RESPONSE VALIDATION — Round 5, item 2.
 *
 * Drives `a3-response-validation.ts` across the valid shapes David's contract defines and
 * the malformed ones it forbids. The requirement is that a 2xx is only accepted when it
 * actually identifies the result of the request that was sent; anything else must be
 * treated as UNCERTAIN.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = process.env.A2_COMPILED_ROOT;
if (!root) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}

const V = require(`${root}/a3-response-validation.js`);

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) passed += 1;
  else {
    failed += 1;
    console.error(`  FAIL  ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

// ---------------------------------------------------------------------------
// Fixtures matching David's schema
// ---------------------------------------------------------------------------

/** A minimal VALID ApprovalRequest, exactly as `required` spells it. */
function approval(over = {}) {
  return {
    id: "d1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    action: "ACCOUNT_QUARANTINE_RESOLVE",
    status: "PENDING",
    version: 0,
    etag: '"0"',
    viewer: { canApprove: false, canReject: false, canCancel: true },
    /*
     * The contract's `target` block. It is OPTIONAL in the schema, which is exactly why it
     * needs a validator: a backend that omits it has said nothing wrong, but one that
     * populates it with another record's id has answered somebody else's request.
     */
    target: {
      type: "account_quarantine",
      id: "66666666-6666-4666-8666-666666666666",
      staffId: null,
      displayName: null,
      version: 3,
    },
    ...over,
  };
}

/** A minimal VALID BankRecord with a verification, as the 200 returns it. */
function bankRecord(over = {}) {
  return {
    bankDetailsId: "77777777-7777-4777-8777-777777777777",
    status: "VERIFIED",
    bankName: "Synthetic Bank (synthetic)",
    accountNumberMasked: "******1234",
    source: "INDIVIDUAL_KYC",
    sourceVersion: 3,
    matchesSource: true,
    version: 2,
    etag: '"2"',
    changeApprovalRequestId: "d1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    verification: {
      decision: "VERIFIED",
      decidedAt: "2026-12-09T10:00:00.000Z",
      verifiedByStaffId: "88888888-8888-4888-8888-888888888888",
      method: "MANUAL_BANK_STATEMENT",
      reference: "SYNTH-REF-1",
      note: null,
    },
    supersededAt: null,
    ...over,
  };
}

const QUARANTINE_ID = "66666666-6666-4666-8666-666666666666";
const OTHER_QUARANTINE_ID = "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c";
const RESOLVE_EXPECT = {
  successStatus: 202,
  action: ["ACCOUNT_QUARANTINE_RESOLVE"],
  body: { resolution: "CREATE_ACCOUNT", reason: "Synthetic." },
  // The submitted target (Round 6, item 1). The approval must name THIS finding.
  target: { id: QUARANTINE_ID },
};
/** The same expectation WITHOUT a target, for the backward-compatibility cases. */
const RESOLVE_EXPECT_NO_TARGET = {
  successStatus: 202,
  action: ["ACCOUNT_QUARANTINE_RESOLVE"],
  body: { resolution: "CREATE_ACCOUNT", reason: "Synthetic." },
};
const VERIFY_EXPECT = { successStatus: 200, bankDetailsId: "77777777-7777-4777-8777-777777777777", decision: "VERIFIED" };

// ---------------------------------------------------------------------------
// 1. The valid shapes pass
// ---------------------------------------------------------------------------
console.log("\n── 1. Valid responses are accepted ──");
{
  const ok = V.validateApprovalRequest(202, approval(), RESOLVE_EXPECT);
  check("a valid 202 ApprovalRequest is accepted", ok.ok === true, JSON.stringify(ok));

  const okBank = V.validateBankRecord(200, bankRecord(), VERIFY_EXPECT);
  check("a valid 200 BankRecord is accepted", okBank.ok === true, JSON.stringify(okBank));

  // A REJECTED decision is valid too, and must be accepted on its own terms.
  const rejected = V.validateBankRecord(
    200,
    bankRecord({ status: "REJECTED", verification: { ...bankRecord().verification, decision: "REJECTED" } }),
    { ...VERIFY_EXPECT, decision: "REJECTED" },
  );
  check("a valid REJECTED verification is accepted", rejected.ok === true, JSON.stringify(rejected));

  check("the contract's six approval statuses are all known to the validator", V.APPROVAL_STATUSES.length === 6, V.APPROVAL_STATUSES.join(","));
  check("the contract's four bank statuses are all known to the validator", V.BANK_STATUSES.length === 4, V.BANK_STATUSES.join(","));
}

// ---------------------------------------------------------------------------
// 2. Status code
// ---------------------------------------------------------------------------
console.log("\n── 2. The status must be the one this operation answers ──");
{
  for (const [label, status] of [["200 on a maker request", 200], ["204", 204], ["201", 201], ["500", 500], ["0", 0]]) {
    const v = V.validateApprovalRequest(status, approval(), RESOLVE_EXPECT);
    check(`${label}: refused`, v.ok === false, JSON.stringify(v));
    check(`${label}: classified WRONG_STATUS`, v.ok === false && v.problem === "WRONG_STATUS", v.ok === false ? v.problem : "");
  }
  // The direct verification is 200, NOT 202. A 202 means "queued", which it never is.
  const queued = V.validateBankRecord(202, bankRecord(), VERIFY_EXPECT);
  check("a 202 from the direct verification is refused", queued.ok === false, JSON.stringify(queued));
  check("and it names the wrong status", queued.ok === false && queued.problem === "WRONG_STATUS", queued.ok === false ? queued.problem : "");
}

// ---------------------------------------------------------------------------
// 3. Empty / absent / non-object data
// ---------------------------------------------------------------------------
console.log("\n── 3. An empty answer establishes nothing ──");
{
  for (const [label, data, problem] of [
    ["undefined data", undefined, "NO_DATA"],
    ["null data", null, "NO_DATA"],
    ["empty object", {}, "WRONG_ACTION"], // {} has no `action`, but the id check fires first
    ["a string", "created", "NOT_AN_OBJECT"],
    ["an array", [], "NOT_AN_OBJECT"],
    ["a number", 42, "NOT_AN_OBJECT"],
  ]) {
    const v = V.validateApprovalRequest(202, data, RESOLVE_EXPECT);
    check(`${label}: refused`, v.ok === false, JSON.stringify(v));
    // {} fails on the missing id, which is the first required field — that is correct.
    const expected = label === "empty object" ? "MISSING_FIELD" : problem;
    check(`${label}: classified ${expected}`, v.ok === false && v.problem === expected, v.ok === false ? v.problem : "");
  }

  const emptyBank = V.validateBankRecord(200, {}, VERIFY_EXPECT);
  check("an empty BankRecord is refused", emptyBank.ok === false, JSON.stringify(emptyBank));
  check("classed as a missing field", emptyBank.ok === false && emptyBank.problem === "MISSING_FIELD", emptyBank.ok === false ? emptyBank.problem : "");
}

// ---------------------------------------------------------------------------
// 4. Every required field of ApprovalRequest
// ---------------------------------------------------------------------------
console.log("\n── 4. Each required ApprovalRequest field is enforced ──");
{
  const missing = ["id", "action", "status", "version", "etag", "viewer"];
  for (const field of missing) {
    const data = approval();
    delete data[field];
    const v = V.validateApprovalRequest(202, data, RESOLVE_EXPECT);
    check(`missing ${field}: refused`, v.ok === false, JSON.stringify(v));
    check(`missing ${field}: reported as MISSING_FIELD`, v.ok === false && v.problem === "MISSING_FIELD", v.ok === false ? v.problem : "");
  }

  for (const [label, over] of [
    ["id is not a UUID", { id: "not-a-uuid" }],
    ["id is a number", { id: 7 }],
    ["id is empty", { id: "   " }],
    ["action is empty", { action: "" }],
    ["action is a number", { action: 5 }],
    ["status is not in the enum", { status: "DONE" }],
    ["status is lower-case", { status: "pending" }],
    ["version is a string", { version: "0" }],
    ["version is fractional", { version: 1.5 }],
    ["version is negative", { version: -1 }],
    ["etag is empty", { etag: "" }],
    ["viewer is a string", { viewer: "none" }],
    ["viewer is an array", { viewer: [] }],
    ["viewer is null", { viewer: null }],
  ]) {
    const v = V.validateApprovalRequest(202, approval(over), RESOLVE_EXPECT);
    check(`${label}: refused`, v.ok === false, JSON.stringify(v));
    check(`${label}: MALFORMED_FIELD`, v.ok === false && v.problem === "MALFORMED_FIELD", v.ok === false ? v.problem : "");
  }
}

// ---------------------------------------------------------------------------
// 5. The action must be this operation's action
// ---------------------------------------------------------------------------
console.log("\n── 5. An approval for another action is not this result ──");
{
  const other = V.validateApprovalRequest(202, approval({ action: "ACCOUNT_SUSPEND" }), RESOLVE_EXPECT);
  check("a suspension returned from a resolution request is refused", other.ok === false, JSON.stringify(other));
  check("classified WRONG_ACTION", other.ok === false && other.problem === "WRONG_ACTION", other.ok === false ? other.problem : "");
  check("the detail names both actions", other.ok === false && /ACCOUNT_SUSPEND/.test(other.detail) && /ACCOUNT_QUARANTINE_RESOLVE/.test(other.detail), other.ok === false ? other.detail : "");

  // The account change-requests endpoint legitimately serves several actions, so it
  // passes a LIST. Any member is acceptable; a non-member is not.
  const multi = { successStatus: 202, action: ["ACCOUNT_AMEND", "ACCOUNT_ACTIVATE"] };
  check("a listed action is accepted (ACCOUNT_AMEND)", V.validateApprovalRequest(202, approval({ action: "ACCOUNT_AMEND" }), multi).ok === true);
  check("another listed action is accepted (ACCOUNT_ACTIVATE)", V.validateApprovalRequest(202, approval({ action: "ACCOUNT_ACTIVATE" }), multi).ok === true);
  check("an unlisted action is refused (BANK_DETAILS_CHANGE)", V.validateApprovalRequest(202, approval({ action: "BANK_DETAILS_CHANGE" }), multi).ok === false);
}

// ---------------------------------------------------------------------------
// 6. An echoed body that disagrees with what was sent
// ---------------------------------------------------------------------------
console.log("\n── 6. A response that echoes a different payload ──");
{
  const echoed = approval({ request: { resolution: "NO_ACCOUNT", reason: "Synthetic." } });
  const v = V.validateApprovalRequest(202, echoed, RESOLVE_EXPECT);
  check("a differing echoed resolution is refused", v.ok === false, JSON.stringify(v));
  check("classified WRONG_RECORD", v.ok === false && v.problem === "WRONG_RECORD", v.ok === false ? v.problem : "");
  check("the detail names the field", v.ok === false && /resolution/.test(v.detail), v.ok === false ? v.detail : "");

  const agreeing = approval({ request: { resolution: "CREATE_ACCOUNT", reason: "Synthetic." } });
  check("an agreeing echo is accepted", V.validateApprovalRequest(202, agreeing, RESOLVE_EXPECT).ok === true);

  // No echo at all is fine — the contract does not require one.
  check("no echo is accepted (the field is not required)", V.validateApprovalRequest(202, approval(), RESOLVE_EXPECT).ok === true);
}

// ---------------------------------------------------------------------------
// 7. BankRecord: the record must be the one decided on
// ---------------------------------------------------------------------------
console.log("\n── 7. The bank record must be the one decided on ──");
{
  const other = V.validateBankRecord(200, bankRecord({ bankDetailsId: "99999999-9999-4999-8999-999999999999" }), VERIFY_EXPECT);
  check("a different bankDetailsId is refused", other.ok === false, JSON.stringify(other));
  check("classified WRONG_RECORD", other.ok === false && other.problem === "WRONG_RECORD", other.ok === false ? other.problem : "");

  check(
    "a case-different UUID is still the same record (compared case-insensitively)",
    V.validateBankRecord(200, bankRecord({ bankDetailsId: "77777777-7777-4777-8777-777777777777".toUpperCase() }), VERIFY_EXPECT).ok === true,
  );

  const emptyId = V.validateBankRecord(200, bankRecord({ bankDetailsId: "" }), VERIFY_EXPECT);
  check("an empty bankDetailsId is refused", emptyId.ok === false, JSON.stringify(emptyId));
}

// ---------------------------------------------------------------------------
// 8. BankRecord: the decision must be the one submitted
// ---------------------------------------------------------------------------
console.log("\n── 8. A VERIFIED result for a REJECTED submission is refused ──");
{
  /*
   * THE MOST DANGEROUS MISMATCH IN THE FLOW. An operator submits a rejection; the response
   * says the details were VERIFIED. Reporting success would tell them their refusal
   * succeeded while the bank details became verifiable.
   */
  const dangerous = V.validateBankRecord(
    200,
    bankRecord({ status: "VERIFIED", verification: { ...bankRecord().verification, decision: "VERIFIED" } }),
    { ...VERIFY_EXPECT, decision: "REJECTED" },
  );
  check("VERIFIED returned for a REJECTED submission: refused", dangerous.ok === false, JSON.stringify(dangerous));
  check("classified WRONG_RECORD", dangerous.ok === false && dangerous.problem === "WRONG_RECORD", dangerous.ok === false ? dangerous.problem : "");
  check("the detail names both decisions", dangerous.ok === false && /VERIFIED/.test(dangerous.detail) && /REJECTED/.test(dangerous.detail), dangerous.ok === false ? dangerous.detail : "");

  const noVerification = V.validateBankRecord(200, bankRecord({ verification: null }), VERIFY_EXPECT);
  check("a record with no verification is refused", noVerification.ok === false, JSON.stringify(noVerification));

  const badDecision = V.validateBankRecord(
    200,
    bankRecord({ verification: { ...bankRecord().verification, decision: "MAYBE" } }),
    VERIFY_EXPECT,
  );
  check("a decision outside the enum is refused", badDecision.ok === false, JSON.stringify(badDecision));
  check("classified MALFORMED_FIELD", badDecision.ok === false && badDecision.problem === "MALFORMED_FIELD", badDecision.ok === false ? badDecision.problem : "");

  const badStatus = V.validateBankRecord(200, bankRecord({ status: "MAYBE_VERIFIED" }), VERIFY_EXPECT);
  check("a status outside the enum is refused", badStatus.ok === false, JSON.stringify(badStatus));
}

// ---------------------------------------------------------------------------
// 8b. THE TARGET MUST BE THE ONE THAT WAS SUBMITTED (Round 6, item 1)
//
// `action` proves the response is the right KIND of approval. It says nothing about WHICH
// record: two open findings both take an ACCOUNT_QUARANTINE_RESOLVE, so a perfectly
// well-formed approval for finding B can arrive on finding A's screen. Round 5 checked
// only the action and the echoed body, so that arrival was reported as success.
//
// Every refusal here must be WRONG_RECORD — never WRONG_ACTION — because the action was
// right. The distinction is what the caller uses to decide between "the backend did
// something else entirely" and "this is about another record, treat it as uncertain".
// ---------------------------------------------------------------------------
console.log("\n── 8b. The approval must name the submitted target ──");
{
  const wrongId = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: OTHER_QUARANTINE_ID } }),
    RESOLVE_EXPECT,
  );
  check("an approval for another record is refused", wrongId.ok === false, JSON.stringify(wrongId));
  check("classified WRONG_RECORD, not WRONG_ACTION", wrongId.ok === false && wrongId.problem === "WRONG_RECORD", wrongId.ok === false ? wrongId.problem : "");
  check("the detail names the record problem", wrongId.ok === false && /different record/i.test(wrongId.detail), wrongId.ok === false ? wrongId.detail : "");

  /*
   * ── `target.type` IS NOT COMPARED, AND THAT IS ASSERTED ───────────────────
   *
   * The contract declares `target.type` as a bare string with no enumeration, and the
   * synthetic backend legitimately reports `ACCOUNT` where the step-up binding says
   * `investment_account`. A validator that compared it would refuse a correct backend, so
   * this case pins the LIMIT of the check: only the id identifies the record.
   */
  const otherTypeName = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, type: "ACCOUNT" } }),
    RESOLVE_EXPECT,
  );
  check("a different target TYPE string is accepted — the id is what identifies the record", otherTypeName.ok === true, JSON.stringify(otherTypeName));

  /*
   * A UUID is case-insensitive in practice — the contract types it `uuid`, and a backend
   * that upper-cases it has not answered a different request. Case folding must therefore
   * NOT turn a correct response into a refusal.
   */
  const upperCase = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: QUARANTINE_ID.toUpperCase() } }),
    RESOLVE_EXPECT,
  );
  check("an UPPER-CASED but equal target id is accepted", upperCase.ok === true, JSON.stringify(upperCase));

  const padded = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: `  ${QUARANTINE_ID}  ` } }),
    RESOLVE_EXPECT,
  );
  check("a padded but equal target id is accepted", padded.ok === true, JSON.stringify(padded));

  /*
   * ABSENCE IS TOLERATED, in both directions, and both are deliberate:
   *
   *   - the contract does not require `target`, so a response without it has said nothing
   *     wrong and refusing it would reject a legitimate backend;
   *   - an expectation without a target means the caller could not state one, and a check
   *     that cannot run must not fail closed on a valid approval.
   */
  const noTargetInResponse = V.validateApprovalRequest(202, approval({ target: undefined }), RESOLVE_EXPECT);
  check("a response omitting `target` is accepted", noTargetInResponse.ok === true, JSON.stringify(noTargetInResponse));

  const noTargetExpected = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: OTHER_QUARANTINE_ID } }),
    RESOLVE_EXPECT_NO_TARGET,
  );
  check("without a stated target the check cannot run, so nothing is claimed", noTargetExpected.ok === true, JSON.stringify(noTargetExpected));

  /*
   * ── THE SHAPE OF A SUPPLIED TARGET (Round 7, item 2) ──────────────────────
   *
   * Round 6 asserted that an EMPTY target id was "not treated as a mismatch", on the
   * reasoning that a missing value is not a wrong value. That reasoning was wrong, and the
   * assertion was pinning the defect: the contract declares `target.id` as
   * `type: string`, so a target that is present without a usable id is a response the
   * page cannot read — not a response that agrees. It is now MALFORMED_FIELD, and the
   * assertion below is inverted deliberately.
   *
   * Every case in this block still settles as UNCERTAIN in the caller: a 202 arrived, so a
   * request was filed. The problem code says WHY the answer did not establish the result.
   */

  // (a) a NON-OBJECT target. The contract types `target` as `type: object`.
  for (const [label, value] of [
    ["a string", "66666666-6666-4666-8666-666666666666"],
    ["a number", 42],
    ["an array", [{ id: QUARANTINE_ID }]],
    ["a boolean", true],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: value }), RESOLVE_EXPECT);
    check(`a target that is ${label} is refused`, r.ok === false, JSON.stringify(r));
    check(`a target that is ${label} is MALFORMED_FIELD`, r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
  }

  // (b) a NUMERIC id — an integer, a float, NaN and Infinity are all non-strings.
  for (const [label, value] of [
    ["an integer", 7],
    ["a float", 7.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a bigint-like number", 6666666666666666],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: { ...approval().target, id: value } }), RESOLVE_EXPECT);
    check(`a target id that is ${label} is refused`, r.ok === false, JSON.stringify(r));
    check(`a target id that is ${label} is MALFORMED_FIELD`, r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
  }
  // A numeric id that happens to EQUAL the submitted UUID when stringified is still refused:
  // the type is part of the contract, and coercion here would accept a broken serialiser.
  const numericEquals = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: { toString: () => QUARANTINE_ID } } }),
    RESOLVE_EXPECT,
  );
  check("a target id that is an object is refused even if it stringifies to the submitted id", numericEquals.ok === false, JSON.stringify(numericEquals));

  // (c) a BLANK id — empty, whitespace-only. Not trimmed into agreement.
  for (const [label, value] of [
    ["empty", ""],
    ["whitespace only", "   "],
    ["a tab and newline", "\t\n"],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: { ...approval().target, id: value } }), RESOLVE_EXPECT);
    check(`a target id that is ${label} is refused`, r.ok === false, JSON.stringify(r));
    check(`a target id that is ${label} is MALFORMED_FIELD`, r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
  }

  /*
   * (c2) AN ABSENT id on a PRESENT target — VALID (Round 8, item 1).
   *
   * Round 7 refused this class outright, with the message "gave no id for it". That
   * over-reached: `ApprovalRequest.target.id` is NOT in the schema's `required` list, so a
   * backend describing the target by type and version alone is within contract. Refusing it
   * would have failed a CORRECT backend — the mirror-image fault of accepting a forbidden
   * one, and just as damaging.
   *
   * ── ROUND 9 INVERTED ONE LINE OF THIS BLOCK, AND THIS IS THAT LINE ──────
   *
   * Round 8 asserted `id: undefined` as VALID here, reasoning that it "is the same thing
   * in JavaScript" as an absent key. It is not the same thing, and treating it as one
   * contradicted this suite's own standard: Round 8 refused `target: null` precisely
   * because an explicit null is not an omission, then accepted an explicitly supplied
   * `id: undefined` on the same reasoning it had just rejected. The property exists in one
   * case and not the other, and `undefined` is not a `string` either way.
   *
   * So the two are now separated below rather than looped together. This is an INVERSION of
   * an existing assertion, not an addition beside it — the old expectation was wrong and
   * leaving it would have meant two contradictory green checks in the same file.
   */
  {
    const absent = V.validateApprovalRequest(
      202,
      approval({ target: { type: "account_quarantine", version: 3 } }),
      RESOLVE_EXPECT,
    );
    check("c2. a target where the id key is absent is VALID — id is optional", absent.ok === true, JSON.stringify(absent));

    const suppliedUndefined = V.validateApprovalRequest(
      202,
      approval({ target: { type: "account_quarantine", id: undefined, version: 3 } }),
      RESOLVE_EXPECT,
    );
    check(
      "c2. a target where the id PROPERTY is present holding undefined is REFUSED (Round 9)",
      suppliedUndefined.ok === false,
      JSON.stringify(suppliedUndefined),
    );
    check(
      "c2. …and it is MALFORMED_FIELD, not a mismatch",
      suppliedUndefined.ok === false && suppliedUndefined.problem === "MALFORMED_FIELD",
      suppliedUndefined.ok === false ? suppliedUndefined.problem : "",
    );
  }

  // (d) a DIFFERENT id — the original mismatch, still WRONG_RECORD.
  const different = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: OTHER_QUARANTINE_ID } }),
    RESOLVE_EXPECT,
  );
  check("a different target id is refused", different.ok === false, JSON.stringify(different));
  check("a different target id is WRONG_RECORD", different.ok === false && different.problem === "WRONG_RECORD", different.ok === false ? different.problem : "");

  // (e) a MATCHING id — accepted, in every casing/padding the contract permits.
  const matching = V.validateApprovalRequest(
    202,
    approval({ target: { ...approval().target, id: QUARANTINE_ID } }),
    RESOLVE_EXPECT,
  );
  check("a matching target id is accepted", matching.ok === true, JSON.stringify(matching));

  /*
   * ── (f) THE SIX CASES THE BRIEF NAMES, IN ITS OWN ORDER (Round 8, item 1) ──
   *
   * Round 7 asserted that a `null` target was ACCEPTED, on the reasoning that null is what a
   * serialiser emits for an empty field. That was wrong and is now inverted: the schema types
   * `target` as `object` with no `null` in its type list, and a validator's job is to refuse
   * what the contract forbids. Round 7 also REFUSED an object without an `id`, which
   * over-reached — `id` is not in the schema's `required` list either.
   *
   * Each case asserts the problem CODE, not merely that something was refused: "it said no"
   * is not the same as "it said no for the right reason".
   */

  /* (1) OMITTED target — valid. Not required by the schema. */
  {
    const byUndefined = V.validateApprovalRequest(202, approval({ target: undefined }), RESOLVE_EXPECT);
    check("1. an omitted target (undefined) is VALID", byUndefined.ok === true, JSON.stringify(byUndefined));

    const byDelete = approval();
    delete byDelete.target;
    const byDeleteResult = V.validateApprovalRequest(202, byDelete, RESOLVE_EXPECT);
    check("1. an omitted target (key deleted) is VALID", byDeleteResult.ok === true, JSON.stringify(byDeleteResult));
  }

  /* (2) EXPLICIT NULL — malformed, and NOT the same as omitting the key. */
  {
    const r = V.validateApprovalRequest(202, approval({ target: null }), RESOLVE_EXPECT);
    check("2. an explicit null target is REFUSED", r.ok === false, JSON.stringify(r));
    check("2. an explicit null target is MALFORMED_FIELD", r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
    /*
     * The detail must NAME null as the problem. It is allowed to mention the word "omitted"
     * — the sentence distinguishes the two ("an explicit null is not an omitted target"),
     * which is the clarification the operator needs. The first version of this assertion
     * banned that word outright and failed on the better message; the requirement is that
     * null is identified, not that the contrast is left unsaid.
     */
    check(
      "2. the null-target detail identifies null as the problem",
      r.ok === false && /null/i.test(r.detail) && /object/i.test(r.detail),
      r.ok === false ? r.detail : "",
    );
  }

  /* (2b) ANY OTHER NON-OBJECT — an array and the scalar shapes. */
  for (const [label, value] of [
    ["an array", [{ id: QUARANTINE_ID }]],
    ["an empty array", []],
    ["a string", "not-an-object"],
    ["a number", 42],
    ["a boolean", true],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: value }), RESOLVE_EXPECT);
    check(`2b. a target that is ${label} is REFUSED`, r.ok === false, JSON.stringify(r));
    check(`2b. a target that is ${label} is MALFORMED_FIELD`, r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
  }

  /* (3) AN OBJECT WITHOUT id — VALID. `id` is optional in the schema. */
  {
    const r = V.validateApprovalRequest(202, approval({ target: { type: "account_quarantine", version: 3 } }), RESOLVE_EXPECT);
    check("3. an object target with no id is VALID", r.ok === true, JSON.stringify(r));

    const empty = V.validateApprovalRequest(202, approval({ target: {} }), RESOLVE_EXPECT);
    check("3. an EMPTY object target is VALID — no id was supplied to disagree with", empty.ok === true, JSON.stringify(empty));
  }

  /*
   * (3b) ROUND 9 — AN ABSENT `id` PROPERTY IS NOT THE SAME AS A PRESENT `undefined` ONE.
   *
   * `target.id === undefined` treats these as identical:
   *
   *     {}                  the property is ABSENT      → legal, the schema does not require it
   *     { id: undefined }   the property is PRESENT and holds nothing → malformed
   *
   * The distinction has to be asserted in BOTH directions in one place, because a fix for
   * either side can silently break the other: switching to `"id" in target` fixes 3b and
   * would over-refuse 3 if it were written as `!("id" in target)` alone, and reverting to
   * `=== undefined` fixes 3 and would re-accept 3b. Asserting `{}` valid and
   * `{ id: undefined }` malformed TOGETHER is what makes the pair load-bearing.
   *
   * `{ id: undefined }` is malformed rather than absent because the document NAMED the
   * field and then supplied nothing for it. `undefined` is not a `string`, and the contract
   * types `id` as `string`. Note that this shape is reachable off the wire too: JSON has no
   * `undefined`, so a response carrying it has a malformed document somewhere upstream, and
   * accepting it would let that fault through as if the target had been described fully.
   */
  {
    const withUndefined = V.validateApprovalRequest(
      202,
      approval({ target: { type: "account_quarantine", id: undefined } }),
      RESOLVE_EXPECT,
    );
    check(
      "3b. a target with an id PROPERTY holding undefined is REFUSED",
      withUndefined.ok === false,
      JSON.stringify(withUndefined),
    );
    check(
      "3b. a target with an id PROPERTY holding undefined is MALFORMED_FIELD",
      withUndefined.ok === false && withUndefined.problem === "MALFORMED_FIELD",
      withUndefined.ok === false ? withUndefined.problem : "",
    );
    check(
      "3b. the detail says the id property carried no value",
      withUndefined.ok === false && /no value|not a string/i.test(withUndefined.detail),
      withUndefined.ok === false ? withUndefined.detail : "",
    );

    /*
     * THE PAIR, RE-ASSERTED IN THE SAME BREATH. If a later change makes 3b pass by
     * refusing every target without a readable id, this line fails and says so.
     */
    const trulyAbsent = V.validateApprovalRequest(
      202,
      approval({ target: { type: "account_quarantine" } }),
      RESOLVE_EXPECT,
    );
    check(
      "3b. while a target with NO id property is still VALID — absence stays legal",
      trulyAbsent.ok === true,
      JSON.stringify(trulyAbsent),
    );

    /*
     * AND THE EMPTY OBJECT AGAIN, as the third point of the triangle. `{}` has no id
     * property at all, so it must stay valid even though it carries no information.
     */
    const emptyObject = V.validateApprovalRequest(202, approval({ target: {} }), RESOLVE_EXPECT);
    check("3b. and target: {} is still VALID", emptyObject.ok === true, JSON.stringify(emptyObject));
  }

  /* (4) INVALID id — supplied but unreadable. */
  for (const [label, value] of [
    ["null", null],
    ["a number", 7],
    ["a float", 7.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a boolean", false],
    ["an object", {}],
    ["an array", []],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: { type: "account_quarantine", id: value } }), RESOLVE_EXPECT);
    check(`4. a target id that is ${label} is REFUSED`, r.ok === false, JSON.stringify(r));
    check(`4. a target id that is ${label} is MALFORMED_FIELD`, r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
  }

  /* (4b) A BLANK or whitespace-only id — supplied and empty, not trimmed into agreement. */
  for (const [label, value] of [
    ["empty", ""],
    ["whitespace only", "   "],
    ["a tab and newline", "\t\n"],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: { type: "account_quarantine", id: value } }), RESOLVE_EXPECT);
    check(`4b. a target id that is ${label} is REFUSED`, r.ok === false, JSON.stringify(r));
    check(`4b. a target id that is ${label} is MALFORMED_FIELD`, r.ok === false && r.problem === "MALFORMED_FIELD", r.ok === false ? r.problem : "");
  }

  /* (5) WRONG id — a different record. WRONG_RECORD, not MALFORMED. */
  {
    const r = V.validateApprovalRequest(202, approval({ target: { type: "account_quarantine", id: OTHER_QUARANTINE_ID } }), RESOLVE_EXPECT);
    check("5. a different target id is REFUSED", r.ok === false, JSON.stringify(r));
    check("5. a different target id is WRONG_RECORD", r.ok === false && r.problem === "WRONG_RECORD", r.ok === false ? r.problem : "");
  }

  /* (6) MATCHING id — accepted, in every form the contract permits. */
  for (const [label, value] of [
    ["exactly", QUARANTINE_ID],
    ["upper-cased", QUARANTINE_ID.toUpperCase()],
    ["padded", `  ${QUARANTINE_ID}  `],
  ]) {
    const r = V.validateApprovalRequest(202, approval({ target: { type: "account_quarantine", id: value } }), RESOLVE_EXPECT);
    check(`6. a matching target id (${label}) is VALID`, r.ok === true, JSON.stringify(r));
  }

  /*
   * ── AND THE OUTCOME IS UNCERTAIN, NOT FAILED ──────────────────────────────
   *
   * Every refusal above returns `ok: false`, and `useA3.run` maps that to the `uncertain`
   * phase while KEEPING the idempotency key. This assertion states the contract the hook
   * depends on, so a future change that turns these into "failed" fails here first.
   */
  const shapeFailures = [
    V.validateApprovalRequest(202, approval({ target: "not-an-object" }), RESOLVE_EXPECT),
    V.validateApprovalRequest(202, approval({ target: { ...approval().target, id: 7 } }), RESOLVE_EXPECT),
    V.validateApprovalRequest(202, approval({ target: { ...approval().target, id: "" } }), RESOLVE_EXPECT),
    V.validateApprovalRequest(202, approval({ target: { ...approval().target, id: OTHER_QUARANTINE_ID } }), RESOLVE_EXPECT),
  ];
  check(
    "every target refusal reports ok:false with a problem code, so the caller can settle it as uncertain",
    shapeFailures.every((r) => r.ok === false && typeof r.problem === "string" && r.problem.length > 0),
    JSON.stringify(shapeFailures),
  );
}

// ---------------------------------------------------------------------------
// 8c. THE DECISION AND THE RESULTING STATUS MUST AGREE (Round 6, item 1)
//
// Round 5 checked `verification.decision` against what was submitted and then checked that
// `status` was a member of the enum — without ever relating the two. So a REJECTED decision
// on a record that read VERIFIED passed every check, which is the single most damaging
// state the operator can be handed: their rejection was recorded, and the bank details are
// in fact usable.
// ---------------------------------------------------------------------------
console.log("\n── 8c. The recorded decision must agree with the resulting status ──");
{
  const REJECTED_EXPECT = { ...VERIFY_EXPECT, decision: "REJECTED" };

  const rejectedButVerified = V.validateBankRecord(
    200,
    bankRecord({ status: "VERIFIED", verification: { ...bankRecord().verification, decision: "REJECTED" } }),
    REJECTED_EXPECT,
  );
  check("REJECTED decision on a VERIFIED record is refused", rejectedButVerified.ok === false, JSON.stringify(rejectedButVerified));
  check(
    "classified WRONG_RECORD",
    rejectedButVerified.ok === false && rejectedButVerified.problem === "WRONG_RECORD",
    rejectedButVerified.ok === false ? rejectedButVerified.problem : "",
  );
  check(
    "the detail says the result is uncertain and to reload",
    rejectedButVerified.ok === false && /uncertain/i.test(rejectedButVerified.detail) && /reload/i.test(rejectedButVerified.detail),
    rejectedButVerified.ok === false ? rejectedButVerified.detail : "",
  );

  const verifiedButRejected = V.validateBankRecord(
    200,
    bankRecord({ status: "REJECTED", verification: { ...bankRecord().verification, decision: "VERIFIED" } }),
    VERIFY_EXPECT,
  );
  check("VERIFIED decision on a REJECTED record is refused", verifiedButRejected.ok === false, JSON.stringify(verifiedButRejected));

  /*
   * The record MUST have moved. A VERIFIED decision that leaves the record pending is the
   * "nothing happened, but the screen says it did" case.
   */
  const stillPending = V.validateBankRecord(
    200,
    bankRecord({ status: "PENDING_VERIFICATION", verification: { ...bankRecord().verification, decision: "VERIFIED" } }),
    VERIFY_EXPECT,
  );
  check("VERIFIED decision that left the record PENDING is refused", stillPending.ok === false, JSON.stringify(stillPending));

  // ── the agreeing cases must still pass, or the check would be "refuse everything" ──
  const okVerified = V.validateBankRecord(
    200,
    bankRecord({ status: "VERIFIED", verification: { ...bankRecord().verification, decision: "VERIFIED" } }),
    VERIFY_EXPECT,
  );
  check("VERIFIED decision on a VERIFIED record is accepted", okVerified.ok === true, JSON.stringify(okVerified));

  const okRejected = V.validateBankRecord(
    200,
    bankRecord({ status: "REJECTED", verification: { ...bankRecord().verification, decision: "REJECTED" } }),
    REJECTED_EXPECT,
  );
  check("REJECTED decision on a REJECTED record is accepted", okRejected.ok === true, JSON.stringify(okRejected));

  /*
   * SUPERSEDED is legitimate with either decision: the record can be replaced between the
   * read and the write, and the `verification` block is still the authority on what was
   * decided. Refusing it would report a correct backend as broken.
   */
  const superseded = V.validateBankRecord(
    200,
    bankRecord({ status: "SUPERSEDED", verification: { ...bankRecord().verification, decision: "REJECTED" } }),
    REJECTED_EXPECT,
  );
  check("a superseded record is not a decision/status disagreement", superseded.ok === true, JSON.stringify(superseded));
}

// ---------------------------------------------------------------------------
// 9. Every problem code is reachable and every detail is usable copy
// ---------------------------------------------------------------------------
console.log("\n── 9. The problem codes ──");
{
  const seen = new Set();
  const cases = [
    V.validateApprovalRequest(200, approval(), RESOLVE_EXPECT),
    V.validateApprovalRequest(202, undefined, RESOLVE_EXPECT),
    V.validateApprovalRequest(202, "x", RESOLVE_EXPECT),
    V.validateApprovalRequest(202, {}, RESOLVE_EXPECT),
    V.validateApprovalRequest(202, approval({ status: "NOPE" }), RESOLVE_EXPECT),
    V.validateApprovalRequest(202, approval({ action: "ACCOUNT_SUSPEND" }), RESOLVE_EXPECT),
    V.validateApprovalRequest(202, approval({ request: { resolution: "NO_ACCOUNT" } }), RESOLVE_EXPECT),
  ];
  for (const v of cases) {
    check("a refusal", v.ok === false, JSON.stringify(v));
    if (!v.ok) {
      seen.add(v.problem);
      check(`the ${v.problem} detail is a sentence`, v.detail.length > 20, v.detail);
    }
  }
  const expected = ["WRONG_STATUS", "NO_DATA", "NOT_AN_OBJECT", "MISSING_FIELD", "MALFORMED_FIELD", "WRONG_ACTION", "WRONG_RECORD"];
  for (const code of expected) check(`the ${code} code is reachable`, seen.has(code), Array.from(seen).join(","));
}

console.log("");
if (failed > 0) {
  console.error(`${passed}/${passed + failed} passed — ${failed} FAILED`);
  process.exit(1);
}
console.log(`${passed}/${passed} passed`);
