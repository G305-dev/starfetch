/**
 * BANK DETAILS REDACTION AND SOURCE MATCHING, BEHAVIOUR — Round 4 §4.
 *
 * The brief names six situations that must be clearly distinguished:
 *
 *   - information hidden by permissions
 *   - missing bank information
 *   - details that no longer match the current source
 *   - an unavailable source
 *   - pending independent verification
 *   - superseded records
 *
 * Round 3 rendered none of `redacted` or `matchesSource`, so two of those six were
 * indistinguishable from ordinary states. These cases pin all six, and prove that no two
 * of them share a headline (which would mean the page is telling an operator to do the
 * same thing for two different problems).
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}
const D = require(`${ROOT}/a3-bank-disclosure.js`);
const E = require(`${ROOT}/a3-enums.js`);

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

const reasonLabel = (r) => E.bankSourceReasonLabel(r);
const rec = (over = {}) => ({
  status: "PENDING_VERIFICATION",
  bankName: "Zenith Bank",
  accountNumberMasked: "******1234",
  redacted: false,
  matchesSource: true,
  ...over,
});

// ---------------------------------------------------------------------------
console.log("\n── 1. The six situations are distinct ──");
{
  const hidden = D.classifyBankRecord(rec({ redacted: true, bankName: null, accountNumberMasked: null }));
  const missing = D.classifyBankRecord(null);
  const mismatch = D.classifyBankRecord(rec({ matchesSource: false }));
  const unavailable = D.classifyBankSource({ state: "UNAVAILABLE", reason: "JOINT_BANK_SOURCE_NOT_SUPPORTED" }, reasonLabel);
  const pending = D.classifyBankRecord(rec());
  const superseded = D.classifyBankRecord(rec({ status: "SUPERSEDED" }));

  check("hidden-by-permission has its own code", hidden.code === "HIDDEN_BY_PERMISSION", hidden.code);
  check("missing has its own code", missing.code === "MISSING", missing.code);
  check("source mismatch has its own code", mismatch.code === "SOURCE_MISMATCH", mismatch.code);
  check("unavailable source has its own code", unavailable.code === "SOURCE_UNAVAILABLE", unavailable.code);
  check("pending verification has its own code", pending.code === "PENDING_VERIFICATION", pending.code);
  check("superseded has its own code", superseded.code === "SUPERSEDED", superseded.code);

  const headlines = [hidden, missing, mismatch, unavailable, pending, superseded].map((s) => s.headline);
  check("no two of the six share a headline", new Set(headlines).size === 6, `${new Set(headlines).size} distinct`);
  check("every situation has a non-empty headline", headlines.every((h) => h.length > 20));
}

// ---------------------------------------------------------------------------
console.log("\n── 2. Hidden by permissions is NOT missing ──");
{
  const hidden = D.classifyBankRecord(rec({ redacted: true, bankName: null, accountNumberMasked: null }));
  check("a redacted record is flagged hidden", hidden.hidden === true);
  check("its headline says the details are hidden, not absent", /hidden/i.test(hidden.headline), hidden.headline);
  check("its headline names permissions as the cause", /role cannot read|permission/i.test(hidden.headline), hidden.headline);
  check("it does NOT claim the investor has no bank details", !/no bank (record|name)|none on file/i.test(hidden.headline));

  check("a null record is NOT flagged hidden", D.classifyBankRecord(null).hidden === false);
  check("a null record says there is no record", /no bank record/i.test(D.classifyBankRecord(null).headline));

  // The render predicate must never show identity for a redacted record.
  check("mayShowBankIdentity is false for a redacted record", D.mayShowBankIdentity(rec({ redacted: true })) === false);
  check("mayShowBankIdentity is false when both fields are null", D.mayShowBankIdentity(rec({ bankName: null, accountNumberMasked: null })) === false);
  check("mayShowBankIdentity is false for a null record", D.mayShowBankIdentity(null) === false);
  check("mayShowBankIdentity is true for an ordinary record", D.mayShowBankIdentity(rec()) === true);
  check("mayShowBankIdentity is true with only a name present", D.mayShowBankIdentity(rec({ accountNumberMasked: null })) === true);
}

// ---------------------------------------------------------------------------
console.log("\n── 3. Source mismatch outranks pending verification ──");
{
  const mismatch = D.classifyBankRecord(rec({ matchesSource: false, status: "PENDING_VERIFICATION" }));
  check("a pending record whose source moved on classifies as SOURCE_MISMATCH", mismatch.code === "SOURCE_MISMATCH", mismatch.code);
  check("it says it cannot be verified", /cannot be verified/i.test(mismatch.headline), mismatch.headline);
  check("it says it cannot support an activation", /activation/i.test(mismatch.headline), mismatch.headline);
  check("it blocks verification", mismatch.blocksVerification === true);
  check("its next step mentions rejecting and re-adopting", /[Rr]eject/.test(mismatch.nextStep), String(mismatch.nextStep));

  // matchesSource === true must NOT be treated as a mismatch.
  check("matchesSource true is an ordinary pending record", D.classifyBankRecord(rec({ matchesSource: true })).code === "PENDING_VERIFICATION");
  // Absent matchesSource must not be guessed as false OR true — it is simply not stated,
  // and the record keeps its status-based classification.
  check("an absent matchesSource does not fabricate a mismatch", D.classifyBankRecord(rec({ matchesSource: undefined })).code === "PENDING_VERIFICATION");
}

// ---------------------------------------------------------------------------
console.log("\n── 4. The source's five states, with INCOMPLETE ≠ NOT_APPROVED ──");
{
  const ok = D.classifyBankSource({ state: "OK", matchesCurrent: false, bankName: "GTBank", accountNumberMasked: "******5678" }, reasonLabel);
  check("OK is adoptable", /can be adopted/.test(ok.headline), ok.headline);
  check("OK with matchesCurrent blocks nothing", ok.blocksVerification === false);

  const unchanged = D.classifyBankSource({ state: "OK", matchesCurrent: true }, reasonLabel);
  check("OK + matchesCurrent warns about BANK_DETAILS_UNCHANGED", /BANK_DETAILS_UNCHANGED/.test(unchanged.headline), unchanged.headline);

  const missing = D.classifyBankSource({ state: "MISSING" }, reasonLabel);
  check("MISSING names BANK_DETAILS_MISSING", /BANK_DETAILS_MISSING/.test(missing.headline), missing.headline);

  const incomplete = D.classifyBankSource({ state: "INCOMPLETE" }, reasonLabel);
  check("INCOMPLETE names BANK_SOURCE_INCOMPLETE", /BANK_SOURCE_INCOMPLETE/.test(incomplete.headline), incomplete.headline);
  check("INCOMPLETE says the investor must complete it", /complete/i.test(incomplete.nextStep), String(incomplete.nextStep));

  const notApproved = D.classifyBankSource({ state: "NOT_APPROVED" }, reasonLabel);
  check("NOT_APPROVED names BANK_SOURCE_NOT_APPROVED", /BANK_SOURCE_NOT_APPROVED/.test(notApproved.headline), notApproved.headline);
  check("NOT_APPROVED says the investor is waiting on an approval", /approval/i.test(notApproved.nextStep), String(notApproved.nextStep));
  check(
    "INCOMPLETE and NOT_APPROVED do NOT share a headline",
    incomplete.headline !== notApproved.headline,
  );
  check(
    "INCOMPLETE and NOT_APPROVED do NOT share a next step",
    incomplete.nextStep !== notApproved.nextStep,
  );

  const unavailable = D.classifyBankSource({ state: "UNAVAILABLE", reason: "JOINT_BANK_SOURCE_NOT_SUPPORTED" }, reasonLabel);
  check("UNAVAILABLE renders the backend's reason", /joint accounts are not supported/i.test(unavailable.headline), unavailable.headline);
  check("UNAVAILABLE blocks verification", unavailable.blocksVerification === true);

  const ownerInvalid = D.classifyBankSource({ state: "UNAVAILABLE", reason: "OWNER_INVALID" }, reasonLabel);
  check("a different unavailable reason produces different copy", ownerInvalid.headline !== unavailable.headline);

  const nullSource = D.classifyBankSource(null, reasonLabel);
  check("a null source is treated as unavailable", nullSource.code === "SOURCE_UNAVAILABLE", nullSource.code);

  const unknown = D.classifyBankSource({ state: "SOMETHING_NEW" }, reasonLabel);
  check("an unrecognised source state is treated as unavailable, not as OK", unknown.code === "SOURCE_UNAVAILABLE", unknown.code);
  check("and it says so", /does not recognise/i.test(unknown.headline), unknown.headline);
}

// ---------------------------------------------------------------------------
console.log("\n── 5. Superseded and rejected records are not actionable ──");
{
  const superseded = D.classifyBankRecord(rec({ status: "SUPERSEDED" }));
  check("SUPERSEDED keeps its own code", superseded.code === "SUPERSEDED");
  check("SUPERSEDED blocks verification", superseded.blocksVerification === true);
  check("SUPERSEDED points at the current record", /current record/i.test(superseded.nextStep), String(superseded.nextStep));

  const rejected = D.classifyBankRecord(rec({ status: "REJECTED" }));
  check("REJECTED has its own code", rejected.code === "REJECTED");
  check("REJECTED requires a new change request", /change/i.test(rejected.nextStep), String(rejected.nextStep));
  check("REJECTED is not the same statement as SUPERSEDED", rejected.headline !== superseded.headline);

  const verified = D.classifyBankRecord(rec({ status: "VERIFIED" }));
  check("VERIFIED has its own code", verified.code === "VERIFIED");
  check("VERIFIED offers no next step", verified.nextStep === null);
}

// ---------------------------------------------------------------------------
console.log("\n── 6. Unknown statuses fail towards needing a decision ──");
{
  const unknown = D.classifyBankRecord(rec({ status: "BRAND_NEW_STATE" }));
  check("an unrecognised record status is treated as pending, never as verified", unknown.code === "PENDING_VERIFICATION", unknown.code);
  check("a redacted record's status is still reported truthfully", D.classifyBankRecord(rec({ redacted: true, status: "SUPERSEDED" })).code === "HIDDEN_BY_PERMISSION");
}

console.log(`\n${passed}/${total} passed`);
process.exit(passed === total ? 0 : 1);
