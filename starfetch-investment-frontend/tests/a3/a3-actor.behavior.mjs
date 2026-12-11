/**
 * AUDIT ACTOR IDENTIFICATION, BEHAVIOUR — Round 4 §3.
 *
 * Executed against the compiled `actor.ts`. Each case is one of David's rules, plus the
 * contradictory and missing inputs the brief names. The two Round 3 inferences that are
 * now forbidden each get a case that fails by name if they return:
 *
 *   - a missing actorKind with a staff id must be "Unknown actor", NOT staff;
 *   - staffDisplayName must not be consulted at all.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}
const A = require(`${ROOT}/actor.js`);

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

const STAFF_ID = "c0ffee00-1111-4111-8111-222233334444";
const L = A.ACTOR_LABELS;

// ---------------------------------------------------------------------------
// 1. The five defined labels
// ---------------------------------------------------------------------------
console.log("\n── 1. David's five rules ──");
{
  const named = A.describeActor({ actorKind: "STAFF", actorStaffId: STAFF_ID, resolvedStaffName: "A. Okafor" });
  check("STAFF with an authorized resolved identity shows that identity", named.label === "A. Okafor", named.label);
  check("it is classed STAFF", named.kind === "STAFF");
  check("it is not flagged unavailable", named.identityUnavailable === false);
  check("it carries a short reference", named.reference === "c0ffee00…", String(named.reference));

  const anonymous = A.describeActor({ actorKind: "STAFF", actorStaffId: STAFF_ID, resolvedStaffName: null });
  check("STAFF with no resolvable identity shows the exact phrase", anonymous.label === L.STAFF_UNRESOLVED, anonymous.label);
  check("the phrase is 'Staff (identity unavailable)'", anonymous.label === "Staff (identity unavailable)", anonymous.label);
  check("it remains classed STAFF", anonymous.kind === "STAFF");
  check("it is flagged as identity-unavailable", anonymous.identityUnavailable === true);
  check("it keeps a reference so two rows correlate", anonymous.reference === "c0ffee00…", String(anonymous.reference));

  check("SYSTEM reads 'System'", A.describeActor({ actorKind: "SYSTEM" }).label === "System");
  check("CLI reads 'Operator / CLI'", A.describeActor({ actorKind: "CLI" }).label === "Operator / CLI");
  check("BFF reads 'Gateway (BFF)'", A.describeActor({ actorKind: "BFF" }).label === "Gateway (BFF)");
  check("a missing actorKind reads 'Unknown actor'", A.describeActor({}).label === "Unknown actor");
}

// ---------------------------------------------------------------------------
// 2. THE ROUND 3 INFERENCE REMOVED — no kind must never become STAFF
// ---------------------------------------------------------------------------
console.log("\n── 2. Missing actorKind is NOT inferred to be STAFF ──");
{
  const withId = A.describeActor({ actorStaffId: STAFF_ID });
  check("a staff id with NO actorKind is 'Unknown actor'", withId.label === "Unknown actor", withId.label);
  check("it is NOT classed STAFF", withId.kind !== "STAFF", withId.kind);
  check("it is NOT flagged identityUnavailable (that would imply we know it was staff)", withId.identityUnavailable === false);
  check("the staff id is still shown as a correlation reference", withId.reference === "c0ffee00…", String(withId.reference));

  const noId = A.describeActor({ actorKind: undefined });
  check("no kind and no id is 'Unknown actor'", noId.label === "Unknown actor", noId.label);
  check("and carries no reference", noId.reference === null, String(noId.reference));

  const empty = A.describeActor({ actorKind: "" });
  check("an empty-string actorKind is 'Unknown actor'", empty.label === "Unknown actor", empty.label);

  const nullKind = A.describeActor({ actorKind: null, actorStaffId: STAFF_ID });
  check("a null actorKind with an id is 'Unknown actor'", nullKind.label === "Unknown actor", nullKind.label);
}

// ---------------------------------------------------------------------------
// 3. staffDisplayName is not consulted
// ---------------------------------------------------------------------------
console.log("\n── 3. staffDisplayName is never read ──");
{
  /*
   * The Round 3 behaviour was that this produced "A. Okafor" (or, with no kind, promoted
   * the row to STAFF). David has confirmed the field is not supplied on security events,
   * so neither may happen. Passing it now must change NOTHING.
   */
  const kindless = A.describeActor({ staffDisplayName: "A. Okafor" });
  check("staffDisplayName alone does not produce a name", kindless.label === "Unknown actor", kindless.label);
  check("staffDisplayName alone does not promote the row to STAFF", kindless.kind === "UNKNOWN", kindless.kind);

  const staffKindless = A.describeActor({ actorKind: "STAFF", staffDisplayName: "A. Okafor" });
  check("a staffDisplayName on a STAFF row is not used as the name", staffKindless.label === L.STAFF_UNRESOLVED, staffKindless.label);

  const identity = A.describeActor({ actorKind: "STAFF", resolvedStaffName: "B. Adeyemi" });
  check("only resolvedStaffName produces a name", identity.label === "B. Adeyemi", identity.label);
}

// ---------------------------------------------------------------------------
// 4. Contradictory input: the kind wins over a name on a non-human row
// ---------------------------------------------------------------------------
console.log("\n── 4. Contradictory actor information ──");
{
  for (const kind of ["SYSTEM", "CLI", "BFF"]) {
    const a = A.describeActor({ actorKind: kind, actorStaffId: STAFF_ID, resolvedStaffName: "A. Okafor" });
    check(`${kind} with a staff name still renders as ${kind}`, a.label === L[kind], a.label);
    check(`${kind} with a staff name does not show the name`, !/Okafor/.test(a.label));
    check(`${kind} carries no staff reference`, a.reference === null, String(a.reference));
  }

  const wrongCase = A.describeActor({ actorKind: " system " });
  check("a padded, lower-case kind is normalised", wrongCase.label === "System", wrongCase.label);

  const numericKind = A.describeActor({ actorKind: 42, actorStaffId: STAFF_ID });
  check("a non-string kind is 'Unknown actor'", numericKind.label === "Unknown actor", numericKind.label);

  const unknownKind = A.describeActor({ actorKind: "SCHEDULER" });
  check("an A2-era spelling is NOT silently mapped to System", unknownKind.label === "Unknown actor", unknownKind.label);
  check("the unrecognised value is preserved for a tooltip", unknownKind.unrecognisedKind === "SCHEDULER", String(unknownKind.unrecognisedKind));

  const job = A.describeActor({ actorKind: "JOB" });
  check("JOB is likewise not mapped to System", job.label === "Unknown actor", job.label);
}

// ---------------------------------------------------------------------------
// 5. targetId is never an actor
// ---------------------------------------------------------------------------
console.log("\n── 5. targetId and unrelated ids ──");
{
  // A row whose only identifier is the object acted upon must not attribute an actor.
  const withTarget = A.describeActor({ targetId: STAFF_ID });
  check("a targetId alone is 'Unknown actor'", withTarget.label === "Unknown actor", withTarget.label);
  check("a targetId is never used as a reference", withTarget.reference === null, String(withTarget.reference));
  check("a targetId does not change the kind", withTarget.kind === "UNKNOWN", withTarget.kind);

  // The brief: do not substitute an unrelated staffId for actorStaffId. The module only
  // reads actorStaffId, so a `staffId` key is inert here — asserted so a future refactor
  // cannot start reading it.
  const unrelated = A.describeActor({ actorKind: "STAFF", staffId: "deadbeef-0000-4000-8000-000000000000" });
  check("an unrelated staffId is not used as the actor reference", unrelated.reference === null, String(unrelated.reference));
  check("but the STAFF kind still renders as identity-unavailable", unrelated.label === L.STAFF_UNRESOLVED, unrelated.label);
}

// ---------------------------------------------------------------------------
// 6. Labels are always non-empty and never leak a raw object
// ---------------------------------------------------------------------------
console.log("\n── 6. Total function over junk input ──");
{
  const junk = [undefined, null, 0, "", "x", [], {}, { actorKind: {} }, { actorKind: [] }, { actorStaffId: {} }];
  for (const input of junk) {
    const a = A.describeActor(input ?? {});
    check(`junk input ${JSON.stringify(input) ?? "undefined"} yields a non-empty label`, typeof a.label === "string" && a.label.length > 0, String(a.label));
    check(`junk input ${JSON.stringify(input) ?? "undefined"} never renders [object Object]`, !/object Object/i.test(a.label));
  }
  check("actorLabel convenience returns the same label", A.actorLabel({ actorKind: "CLI" }) === "Operator / CLI");
}

console.log(`\n${passed}/${total} passed`);
process.exit(passed === total ? 0 : 1);
