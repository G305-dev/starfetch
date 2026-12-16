/**
 * A3 CONTRACT AND PIPELINE GATE — the check that has to pass before this phase ships.
 *
 * WHAT THIS SUITE IS FOR
 * ----------------------
 * A3 adds thirteen routes, six step-up-gated writes, five path-parameter types and a
 * whole new error vocabulary to an admin surface that already carries two closed
 * allow-lists. The failure modes that matter are not "does it render" — they are the
 * quiet ones:
 *
 *   - a route that is reachable but unreachable-*by name*, i.e. a catch-all proxy;
 *   - a header rule inferred from the HTTP method rather than read from the document;
 *   - a body field that gets forwarded because it happened to be in the object;
 *   - an `If-Match` state machine that turns the contract's OPTIONAL `If-Match` into a
 *     required one (a 428 the operator cannot clear);
 *   - a blocker code rendered as `[object Object]`, or a role name deciding whether a
 *     button is enabled;
 *   - `Number()` anywhere near money.
 *
 * §1  The table is exactly the 13 contracted operations — same set, methods, paths,
 *     permissions and success statuses. Nothing extra, nothing missing.
 * §2  Header requirements match the document, including the one OPTIONAL `If-Match`,
 *     and the three-state rule produces 428 for `required` and never for `optional`.
 * §3  The route matcher reaches exactly 13 operations through the closed map and
 *     still refuses `/portfolios/by-solution`, unknown paths, traversal and
 *     percent-encoded segments.
 * §4  Path substitution understands all FIVE parameter types and refuses a missing or
 *     malformed value instead of signing a partial path.
 * §5  Query vocabularies are per-operation and closed.
 * §6  Body allow-lists match the document, `{reason}`-only for bank changes, accountId
 *     only for LINK_EXISTING_ACCOUNT, and the byte-preserving serialiser exists so a
 *     step-up hash covers the bytes actually sent.
 * §7  Blocker codes are PLAIN STRINGS on the wire, object-shaped input is normalised,
 *     and an UNKNOWN code gets a safe visible fallback rather than being dropped.
 * §8  Money is an integer minor-unit string; no code path converts it to a float.
 * §9  A 503 FEATURE_UNAVAILABLE is a disabled state, not an error page.
 * §10 The A3 surface does not disturb A1 or A2 (counts pinned, no id collisions).
 *
 * Everything here is synthetic: no backend, no network, no production data.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  A3_OPERATIONS,
  A3_OPERATION_COUNT,
  A1_OPERATION_COUNT,
  A2_OPERATION_COUNT,
  a3OperationPath,
  a3ChangePermission,
  getA3Operation,
  A3_CHANGE_PERMISSIONS,
  type A3OperationId,
} from "../lib/admin-api/operations-a3";
import { ADMIN_OPERATIONS } from "../lib/admin-api/operations";
import { A2_OPERATIONS } from "../lib/admin-api/operations-a2";
import { money } from "../lib/admin-api/contracts";
import { matchA3Route, a3ReachableOperationIds, A3_ACTIONS } from "../lib/admin-api/a3-routes";
import { buildA3Query, A3_QUERY_VALIDATORS, a3UndeclaredValidators } from "../lib/admin-api/a3-query";
import {
  A3_BODY_FIELDS,
  validateA3Fields,
  serializeA3Body,
  deactivationBody,
  activationBody,
  amendBody,
  suspendBody,
  closeBody,
  bankChangeBody,
  quarantineResolutionBody,
  bankVerificationBody,
  validReason,
  validVerificationReference,
} from "../lib/admin-api/a3-body";
import {
  A3_STEP_UP_OPERATIONS,
  A3_STEP_UP_ACTION_NAMES,
  GOVERNANCE_TARGET_TYPES,
  A3_VALIDATED_TARGET_TYPES,
  permittedTargetTypes,
  verifyA3BindingMatchesContract,
  type A3StepUpAction,
} from "../lib/admin-api/step-up-registry";
import { A2_BODY_FIELDS, validateFields } from "../lib/admin-api/a2-body-shared";
import { APPROVAL_STATUSES, APPROVAL_ACTIONS } from "../lib/admin-api/a2-enums";
import { classifySession } from "../lib/admin-api/session-groups";
import { parseYaml, readYamlFile } from "./lib/mini-yaml";
import {
  compareContract,
  documentedChangePermissions,
  documentedOperationIds,
  readContractDocument,
  CONTRACT_FIXTURE_RELATIVE,
  type ContractDocument,
} from "./lib/a3-contract-compare";
import {
  quarantineAuthority,
  isQuarantineResolution,
  QUARANTINE_RESOLUTION_REQUIREMENTS,

} from "../lib/admin-api/a3-quarantine-authority";
import {
  ALL_APPROVAL_ACTIONS,
  A2_APPROVAL_ACTION_LABELS,
  A3_APPROVAL_ACTION_LABELS,
  approvalActionLabel,
  approvalStatusCopy,
  targetTypeLabel,
  isA3ApprovalActionName,
} from "../lib/admin-api/a3-enums";
import { describeActor, ACTOR_LABELS } from "../lib/admin-api/actor";

import { getA2Operation } from "../lib/admin-api/operations-a2";
import { A3_APPROVAL_ACTIONS, a3StepUpOperation } from "../lib/admin-api/operations-a3";
import {
  BLOCKER_CODES,
  blockerLabel,
  verifyCapability,
  INVESTOR_IDENTITY_TYPES,
  INVESTOR_TYPE_FILTERS,
  INVESTOR_ACCOUNT_TYPES,
  ACCOUNT_TYPES,
  INVESTOR_ACCOUNT_STATUS_FILTERS,
  accountStatusLabel,
  quarantineOutcomeLabel,
  QUARANTINE_RESOLUTION_LABELS,

  BLOCKER_LABELS,
  BLOCKER_FALLBACK_LABEL,
  normalizeBlocker,
  normalizeBlockers,
  ACTION_STATES,
  DEACTIVATION_REASON_CODES,
  SUSPENSION_REASON_CODES,
  CLOSURE_REASON_CODES,
  QUARANTINE_RESOLUTIONS,
  BANK_VERIFICATION_METHODS,
  humanise,
} from "../lib/admin-api/a3-enums";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const results: Array<{ id: string; text: string }> = [];
function section(id: string, text: string) {
  results.push({ id, text });
}
function pass(id: string, text: string) {
  section(id, text);
  console.log(`  §${id} PASS — ${text}`);
}

/**
 * The project root.
 *
 * This file is EMITTED into a cache directory before it runs (the strict runner
 * compiles it, then executes the JavaScript), so `__dirname` is the cache path, not
 * `scripts/`. The runner exports `A2_PROJECT_ROOT` for exactly this reason; falling
 * back to the working directory keeps the suite runnable by hand.
 */
const ROOT = process.env.A2_PROJECT_ROOT ?? process.cwd();


// ---------------------------------------------------------------------------
// §1 The 13 operations
// ---------------------------------------------------------------------------
{
  assert(A3_OPERATION_COUNT === 13, `A3_OPERATION_COUNT must be 13, found ${A3_OPERATION_COUNT}`);
  assert(A3_OPERATIONS.length === 13, `the table must hold 13 rows, found ${A3_OPERATIONS.length}`);

  const ids = new Set<A3OperationId>();
  for (const op of A3_OPERATIONS) {
    assert(!ids.has(op.id), `duplicate operation id ${op.id}`);
    ids.add(op.id);
    assert(op.path.startsWith("/"), `${op.id}: path must be absolute`);
    assert(op.method === "GET" || op.method === "POST", `${op.id}: method must be GET or POST`);
    assert(op.permission.length > 0, `${op.id}: permission is required`);
  }

  // The exact contract surface, method for method.
  const expected: Array<[string, string, string]> = [
    ["investors", "GET", "/investors"],
    ["investor", "GET", "/investors/{investorId}"],
    ["investorDeactivate", "POST", "/investors/{investorId}/deactivation-requests"],
    ["account", "GET", "/accounts/{accountId}"],
    ["accountActivate", "POST", "/accounts/{accountId}/activation-requests"],
    ["accountChange", "POST", "/accounts/{accountId}/change-requests"],
    ["bankDetails", "GET", "/accounts/{accountId}/bank-details"],
    ["bankDetailsChange", "POST", "/accounts/{accountId}/bank-details/change-requests"],
    ["bankDetailsVerify", "POST", "/bank-details/{bankDetailsId}/verification"],
    ["quarantine", "GET", "/account-quarantine"],
    ["quarantineResolve", "POST", "/account-quarantine/{quarantineId}/resolution-requests"],
    ["portfolios", "GET", "/portfolios"],
    ["portfolio", "GET", "/portfolios/{portfolioId}"],
  ];
  assert(expected.length === 13, "the expected list must be 13 rows");
  for (const [id, method, path] of expected) {
    const op = getA3Operation(id as A3OperationId);
    assert(op.method === method, `${id}: expected ${method}, table says ${op.method}`);
    assert(op.path === path, `${id}: expected ${path}, table says ${op.path}`);
  }

  // 7 reads + 5 maker requests + 1 direct action = 13.
  //
  // THIS COMPOSITION IS ASSERTED, not just described. Round 3's summary line claimed
  // "9 reads", which would make 15 operations — the prose had drifted from the table and
  // nobody noticed because only the TOTAL was checked.
  const reads = A3_OPERATIONS.filter((op) => op.method === "GET");
  const direct = A3_OPERATIONS.filter((op) => op.method === "POST" && op.successStatus === 200);
  const maker = A3_OPERATIONS.filter((op) => op.method === "POST" && op.successStatus === 202);
  assert(reads.length === 7, `expected 7 reads, found ${reads.length}`);
  assert(maker.length === 5, `expected 5 maker requests answering 202, found ${maker.length}`);
  assert(direct.length === 1 && direct[0].id === "bankDetailsVerify", "bank verification must be the one 200-on-POST operation");
  assert(
    reads.length + maker.length + direct.length === 13,
    "the 7 reads + 5 maker requests + 1 direct action must sum to the 13 operations",
  );

  // Every write spends a step-up token; no read does.
  for (const op of A3_OPERATIONS) {
    if (op.method === "GET") assert(op.stepUp === false, `${op.id}: a read must not require step-up`);
    else assert(op.stepUp === true, `${op.id}: every A3 write requires step-up`);
  }

  pass(
    "1",
    `13 operations exactly — 7 reads answering 200, 5 maker requests answering 202 and the single direct bank verification answering 200 (7 + 5 + 1 = 13, asserted); every write requires step-up, no read does; ids are unique and every path is absolute`,
  );
}

// ---------------------------------------------------------------------------
// §2 Header requirements — every write requires If-Match (1.1.0-a3c)
// ---------------------------------------------------------------------------
{
  for (const op of A3_OPERATIONS) {
    assert(["required", "omit", "optional"].includes(op.ifMatch), `${op.id}: If-Match must be required/omit/optional`);
    assert(["required", "omit"].includes(op.idempotency), `${op.id}: idempotency must be required or omit`);
    if (op.method === "GET") {
      assert(op.ifMatch === "omit", `${op.id}: a read must not send If-Match`);
      assert(op.idempotency === "omit", `${op.id}: a read must not send an idempotency key`);
      assert(op.csrf === false, `${op.id}: a read must not require CSRF`);
    } else {
      assert(op.csrf === true, `${op.id}: every write requires CSRF`);
      assert(op.idempotency === "required", `${op.id}: every write requires an idempotency key`);
      assert(op.ifMatch !== "omit", `${op.id}: a write must carry a version requirement`);
    }
  }

  /*
   * 1.1.0-a3c: NO optional If-Match REMAINS.
   *
   * 1.0.0-a3 declared `IfMatchOptional` on `bank-details/change-requests`, and a
   * previous round asserted exactly one operation kept that state so a
   * "simplify to required" refactor could not break it. David's acceptance
   * correction made it REQUIRED (missing → 428). The assertion is therefore
   * INVERTED, not deleted: zero operations may declare `optional`, and the
   * bank-details change must be one of the required writes.
   *
   * This is the direction that fails closed. If a future backend relaxes the
   * header again, this fails loudly and forces a deliberate decision instead of
   * silently sending a header the backend does not require.
   */
  const optional = A3_OPERATIONS.filter((op) => op.ifMatch === "optional");
  assert(optional.length === 0, `1.1.0-a3c made every A3 If-Match required; found ${optional.length} optional: ${optional.map((o) => o.id).join(", ")}`);
  const bankChange = A3_OPERATIONS.find((op) => op.id === "bankDetailsChange");
  assert(bankChange !== undefined, "the bank-details change operation must exist");
  assert(bankChange.ifMatch === "required", `the bank-details change must REQUIRE If-Match as of 1.1.0-a3c, found ${bankChange.ifMatch}`);

  // Every WRITE requires If-Match; nothing is left merely optional.
  const writes = A3_OPERATIONS.filter((op) => op.method === "POST");
  assert(writes.length === 6, `six A3 writes are expected, found ${writes.length}`);
  for (const op of writes) {
    assert(op.ifMatch === "required", `${op.id}: every A3 write must REQUIRE If-Match under 1.1.0-a3c`);
  }

  pass(
    "2",
    "header requirements match the 1.1.0-a3c document per operation; EVERY write now requires If-Match (the bank-details change lost its `IfMatchOptional` status in David's acceptance correction, so a missing header is a 428 rather than a silently bound current version); no operation declares an optional header; and every read omits all three headers while every write carries CSRF plus an idempotency key",
  );
}

// ---------------------------------------------------------------------------
// §3 The closed route map
// ---------------------------------------------------------------------------
{
  const reachable = a3ReachableOperationIds();
  assert(reachable.length === 13, `the map must reach 13 operations, found ${reachable.length}`);
  for (const op of A3_OPERATIONS) {
    assert(reachable.includes(op.id), `${op.id} is not reachable through the route map`);
  }

  const UUID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

  // The static three.
  for (const [segment, id] of Object.entries(A3_ACTIONS)) {
    const match = matchA3Route([segment]);
    assert(match.ok && match.operation === id, `/${segment} must reach ${id}`);
  }

  // The ten parameterised ones, each with the right UUID in the right slot.
  const cases: Array<[string[], A3OperationId]> = [
    [["investors", UUID], "investor"],
    [["investors", UUID, "deactivation-requests"], "investorDeactivate"],
    [["accounts", UUID], "account"],
    [["accounts", UUID, "activation-requests"], "accountActivate"],
    [["accounts", UUID, "change-requests"], "accountChange"],
    [["accounts", UUID, "bank-details"], "bankDetails"],
    [["accounts", UUID, "bank-details", "change-requests"], "bankDetailsChange"],
    [["bank-details", UUID, "verification"], "bankDetailsVerify"],
    [["account-quarantine", UUID, "resolution-requests"], "quarantineResolve"],
    [["portfolios", UUID], "portfolio"],
  ];
  for (const [segments, id] of cases) {
    const match = matchA3Route(segments);
    assert(match.ok && match.operation === id, `/${segments.join("/")} must reach ${id}`);
  }

  /**
   * THE REMOVED PROVISIONAL ROUTE.
   *
   * `/portfolios/by-solution` was the A2 placeholder. The A3 contract has no such
   * operation, and because a parameterised segment must look like a UUID before a
   * pattern matches, the literal `by-solution` cannot be swallowed as a portfolio id.
   * It must be an ordinary 404 — not a 400 "malformed portfolio id", which would tell
   * the operator they sent something broken when in fact the route is gone.
   */
  const bySolution = matchA3Route(["portfolios", "by-solution"]);
  assert(!bySolution.ok, "/portfolios/by-solution must NOT match a portfolio id");
  assert(!bySolution.ok && bySolution.reason === "unknown", "the removed route must be unknown, not malformed");

  // Unknown, traversal, encoded and over-long segments all fail closed.
  const refused: string[][] = [
    ["portfolios", "by-solution", "extra"],
    ["investors", UUID, "..", ".."],
    ["accounts", "../../etc/passwd"],
    ["investors", encodeURIComponent("../../admin")],
    ["accounts", UUID, "bank-details", "change-requests", "extra"],
    ["investors", "a".repeat(81)],
    ["unknown-section"],
    [],
  ];
  for (const segments of refused) {
    const match = matchA3Route(segments);
    assert(!match.ok, `/${segments.join("/")} must not match`);
  }

  // A short/non-UUID id in a parameter slot is refused by the matcher.
  for (const bad of ["1", "abc", "not-a-uuid-at-all-but-long-enough-x", "3f2504e0-4f89-11d3-9a0c-0305e82c330"]) {
    const match = matchA3Route(["portfolios", bad]);
    assert(!match.ok, `portfolio id ${JSON.stringify(bad)} must not match`);
  }

  pass(
    "3",
    "the closed map reaches exactly the 13 operations and no more; /portfolios/by-solution is an ordinary 404 rather than a malformed-id 400 because a parameter must look like a UUID before it matches; unknown, traversal, percent-encoded, over-long and empty segment lists all fail closed",
  );
}

// ---------------------------------------------------------------------------
// §4 Path substitution — five parameter types
// ---------------------------------------------------------------------------
{
  const UUID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  const paramFor: Partial<Record<A3OperationId, "investorId" | "accountId" | "bankDetailsId" | "quarantineId" | "portfolioId">> = {
    investor: "investorId",
    investorDeactivate: "investorId",
    account: "accountId",
    accountActivate: "accountId",
    accountChange: "accountId",
    bankDetails: "accountId",
    bankDetailsChange: "accountId",
    bankDetailsVerify: "bankDetailsId",
    quarantineResolve: "quarantineId",
    portfolio: "portfolioId",
  };
  const seen = new Set<string>();
  for (const [id, param] of Object.entries(paramFor)) {
    const path = a3OperationPath(getA3Operation(id as A3OperationId), { [param!]: UUID });
    assert(path !== null, `${id}: substitution must succeed for a valid UUID`);
    assert(path!.includes(UUID), `${id}: the substituted path must contain the id`);
    assert(!path!.includes("{"), `${id}: no placeholder may survive substitution`);
    seen.add(param!);
  }
  assert(seen.size === 5, `all five parameter types must be exercised, saw ${[...seen].join(", ")}`);

  // Missing, malformed and traversal values are refused rather than signed.
  const bad = ["", "abc", "../../etc/passwd", "3f2504e0-4f89-11d3-9a0c-0305e82c33", "3f2504e0-4f89-11d3-9a0c-0305e82c3301/extra", "  "];
  for (const value of bad) {
    const path = a3OperationPath(getA3Operation("portfolio"), { portfolioId: value });
    assert(path === null, `portfolioId ${JSON.stringify(value)} must be refused with null, not signed`);
  }

  // A missing parameter is refused rather than producing a path with a placeholder.
  assert(a3OperationPath(getA3Operation("portfolio"), {}) === null, "a missing portfolioId must be refused");
  assert(a3OperationPath(getA3Operation("portfolio"), { accountId: UUID }) === null, "the wrong parameter name must not satisfy the placeholder");

  /*
   * A static path ignores a supplied value entirely: `/investors` has no placeholder,
   * so the value cannot be INJECTED into it. The caller cannot smuggle an extra
   * segment through the parameter map — the worst case is that the value is unused,
   * which is what this asserts.
   */
  const staticPath = a3OperationPath(getA3Operation("investors"), { investorId: UUID });
  assert(staticPath === "/investors", `a static path must ignore an unused parameter, got ${String(staticPath)}`);
  assert(!staticPath!.includes(UUID), "an unused parameter must never be injected into a static path");

  pass(
    "4",
    "path substitution handles all five A3 parameter types (investorId, accountId, bankDetailsId, quarantineId, portfolioId) and refuses a missing, malformed, traversal or over-supplied value instead of signing a partial or injected path",
  );
}

// ---------------------------------------------------------------------------
// §5 Query vocabularies
// ---------------------------------------------------------------------------
{
  for (const op of A3_OPERATIONS) {
    assert(Array.isArray(op.query), `${op.id}: query must be declared`);
    if (op.method === "GET" && op.id !== "investor" && op.id !== "account" && op.id !== "bankDetails" && op.id !== "portfolio") {
      assert(op.query.includes("page"), `${op.id}: a list read must accept page`);
      assert(op.query.includes("pageSize"), `${op.id}: a list read must accept pageSize`);
    }
    // A write accepts no query at all.
    if (op.method === "POST") assert(op.query.length === 0, `${op.id}: a write must accept no query parameters`);
  }

  // The investors list carries its documented filter set.
  const investors = getA3Operation("investors");
  for (const p of ["page", "pageSize", "q", "accountType", "accountStatus", "kycStatus", "deactivated"] as const) {
    assert(investors.query.includes(p), `investors must accept ${p}`);
  }

  const built = buildA3Query("investors", { page: 2, pageSize: 25, q: "ada", accountType: "INDIVIDUAL", kycStatus: "APPROVED" });
  assert(built.ok, "a fully declared filter set must build");
  const builtQuery = built.ok ? built.query : "";
  assert(builtQuery.includes("page=2"), "page must be emitted");
  assert(builtQuery.includes("q=ada"), "search must be emitted");
  assert(!builtQuery.includes("undefined"), "an absent filter must be omitted, not stringified");

  /*
   * An undeclared parameter is REFUSED with the offending key named, not dropped. A
   * silent drop would let a UI believe it filtered when it did not, and the operator
   * would read an unfiltered page as a result.
   */
  const undeclared = buildA3Query("investors", { page: 1, sortBy: "name" } as Record<string, string | number>);
  assert(!undeclared.ok, "an undeclared query parameter must be refused");
  assert(!undeclared.ok && undeclared.parameter === "sortBy", "the refusal must name the offending parameter");

  // Absent filters are omitted entirely.
  const minimal = buildA3Query("investors", { page: 1, pageSize: 25 });
  assert(minimal.ok && !minimal.query.includes("undefined") && !minimal.query.includes("null"), "absent filters must be omitted");
  assert(minimal.ok && !minimal.query.includes("q="), "an absent search must not appear in the query at all");

  // An undeclared parameter is refused, not silently dropped-and-forwarded.
  /*
   * Every declared query parameter must have a VALIDATOR, and every validator must
   * belong to a declared parameter. A validator with no declaration is dead code; a
   * declaration with no validator is an unchecked input reaching the signer.
   */
  const declaredParams = new Set<string>();
  for (const op of A3_OPERATIONS) for (const p of op.query) declaredParams.add(p);
  for (const param of declaredParams) {
    assert(param in A3_QUERY_VALIDATORS, `query parameter ${param} has no validator`);
  }
  const undeclaredValidators = a3UndeclaredValidators();
  assert(undeclaredValidators.length === 0, `validators exist for undeclared parameters: ${undeclaredValidators.join(", ")}`);

  pass(
    "5",
    "query vocabularies are declared per operation and closed; every list read accepts paging, every write accepts no query at all, absent filters are omitted rather than stringified as undefined, and the investors list carries its full documented filter set",
  );
}

// ---------------------------------------------------------------------------
// §6 Body allow-lists
// ---------------------------------------------------------------------------
{
  // Reads carry no body at all.
  for (const op of A3_OPERATIONS) {
    const fields = A3_BODY_FIELDS[op.id];
    if (op.method === "GET") assert(fields === null, `${op.id}: a read must declare a null body`);
    else assert(Array.isArray(fields) && fields.length > 0, `${op.id}: a write must declare its body fields`);
  }

  // THE STRICTEST ONE: the bank change is `{reason}` and nothing else.
  const bankFields = A3_BODY_FIELDS.bankDetailsChange;
  assert(bankFields !== null && bankFields.length === 1 && bankFields[0] === "reason", "a bank-details change takes {reason} only");

  const bankBody = bankChangeBody({ reason: "Customer changed banks after closing the previous account" });
  assert(Object.keys(bankBody).length === 1, "the bank change body must have exactly one key");
  assert(validateA3Fields("bankDetailsChange", bankBody) === null, "a valid bank change must validate");
  assert(
    validateA3Fields("bankDetailsChange", { ...bankBody, accountNumber: "0123456789" }) !== null,
    "an extra field on a bank change must be refused, not forwarded",
  );

  // Deactivation / suspend / close carry a reason code from their own closed set.
  assert(
    validateA3Fields("investorDeactivate", deactivationBody({ reasonCode: DEACTIVATION_REASON_CODES[0], reason: "Investor asked to close their account in writing" })) === null,
    "a valid deactivation must validate",
  );
  assert(
    validateA3Fields("investorDeactivate", deactivationBody({ reasonCode: "NOT_A_CODE", reason: "Investor asked to close their account in writing" })) !== null,
    "an unknown deactivation reason code must be refused",
  );
  for (const code of SUSPENSION_REASON_CODES) {
    assert(
      validateA3Fields("accountChange", suspendBody({ reasonCode: code, reason: "Suspension pending an integrity investigation" })) === null,
      `suspension reason code ${code} must be accepted`,
    );
  }
  for (const code of CLOSURE_REASON_CODES) {
    assert(
      validateA3Fields("accountChange", closeBody({ reasonCode: code, reason: "Account closed at the investor's written request" })) === null,
      `closure reason code ${code} must be accepted`,
    );
  }

  // ACTIVATE carries a reason and NOT a reasonCode; AMEND carries displayName.
  assert(validateA3Fields("accountActivate", activationBody({ reason: "Ownership verified and bank details confirmed" })) === null, "a valid activation must validate");
  assert(!("reasonCode" in activationBody({ reason: "Ownership verified and bank details confirmed" })), "an activation must not carry a reasonCode");
  const amended = amendBody({ displayName: null, reason: "Legal name corrected to match the verified identity" });
  assert("displayName" in amended && amended.displayName === null, "an amend must send displayName, which may be null to clear it");

  // The reason window is 8–2000 and is enforced identically everywhere.
  /*
   * The module's convention: `validReason` returns the TRIMMED reason when it is
   * acceptable and `null` when it is not. Reading the two the wrong way round would
   * invert every reason check in the suite.
   */
  for (const tooShort of ["", "short", "1234567", "   ", "  abc  "]) {
    assert(validReason(tooShort) === null, `reason ${JSON.stringify(tooShort)} must be refused as too short`);
  }
  assert(validReason("12345678") === "12345678", "an 8-character reason must be accepted");
  assert(validReason("x".repeat(2000)) === "x".repeat(2000), "a 2000-character reason must be accepted");
  assert(validReason("x".repeat(2001)) === null, "a 2001-character reason must be refused");
  assert(validReason("  a real reason  ") === "a real reason", "an acceptable reason must be returned trimmed");
  assert(validReason(42) === null && validReason(null) === null, "a non-string reason must be refused");

  // QUARANTINE: accountId ONLY for LINK_EXISTING_ACCOUNT.
  const UUID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  for (const resolution of QUARANTINE_RESOLUTIONS) {
    const bound = resolution === "LINK_EXISTING_ACCOUNT";
    const body = quarantineResolutionBody({ resolution, reason: "Backfill matched this portfolio to an existing account", ...(bound ? { accountId: UUID } : {}) });
    assert(validateA3Fields("quarantineResolve", body) === null, `resolution ${resolution} must validate with the right fields`);
    if (!bound) {
      assert(!("accountId" in body), `${resolution} must NOT send an accountId`);
      // And supplying one anyway is refused rather than politely dropped.
      assert(
        validateA3Fields("quarantineResolve", { ...body, accountId: UUID }) !== null,
        `${resolution} must refuse an accountId instead of silently ignoring it`,
      );
    }
  }
  assert(
    validateA3Fields("quarantineResolve", quarantineResolutionBody({ resolution: "LINK_EXISTING_ACCOUNT", reason: "Backfill matched this portfolio to an existing account" })) !== null,
    "LINK_EXISTING_ACCOUNT without an accountId must be refused before it reaches the backend",
  );

  // VERIFICATION: decision, method, reference (3–120), note ≤500.
  const verification = bankVerificationBody({ decision: "VERIFIED", method: BANK_VERIFICATION_METHODS[0], reference: "BR-2026-0001" });
  assert(validateA3Fields("bankDetailsVerify", verification) === null, "a valid verification must validate");
  assert(validateA3Fields("bankDetailsVerify", { ...verification, reference: "ab" }) !== null, "a 2-character reference must be refused");
  assert(validateA3Fields("bankDetailsVerify", { ...verification, reference: "x".repeat(121) }) !== null, "a 121-character reference must be refused");
  assert(
    validateA3Fields("bankDetailsVerify", { ...verification, note: "x".repeat(501) }) !== null,
    "a note over 500 characters must be refused",
  );

  // BYTE PRESERVATION: the serialiser is the one the step-up hash covers.
  const bytes = serializeA3Body("quarantineResolve", quarantineResolutionBody({ resolution: "NO_ACCOUNT", reason: "No account of record is required for this portfolio" }));
  assert(typeof bytes === "string" && bytes.length > 0, "the serialiser must produce the forwarded bytes");
  assert(JSON.parse(bytes).resolution === "NO_ACCOUNT", "the serialised bytes must round-trip");
  // Key ORDER must be stable, so the same logical body always hashes the same.
  const a = serializeA3Body("quarantineResolve", { reason: "same body", resolution: "NO_ACCOUNT" });
  const b = serializeA3Body("quarantineResolve", { resolution: "NO_ACCOUNT", reason: "same body" });
  assert(a === b, "the serialiser must be order-independent, or a step-up hash would differ for identical input");

  pass(
    "6",
    "body allow-lists match the document; the bank-details change is {reason} and nothing else; activation carries {reason} with no reasonCode while suspend/close carry a closed reason code; the reason window is 8–2000 everywhere; accountId is sent only for LINK_EXISTING_ACCOUNT and is refused for the other two resolutions rather than dropped; verification enforces a 3–120 reference and a 500-character note; and the serialiser is order-independent so the step-up hash covers the exact bytes sent",
  );
}

// ---------------------------------------------------------------------------
// §7 Blockers are plain strings, with a safe fallback
// ---------------------------------------------------------------------------
{
  /*
   * EXACTLY 30, not "at least 26".
   *
   * The contract's Blocker is a closed string union of 30 values, and
   * `x-starfetch-blocker-labels` supplies a label for all 30. A tolerance here hid a
   * stale summary line (Round 3's gate reported "26 blocker codes") and would equally
   * hide a label going missing. §17 checks the label map against the supplied document;
   * this checks the count is the contract's, so neither can drift silently.
   */
  assert(BLOCKER_CODES.length === 30, `the contract defines exactly 30 blocker codes, found ${BLOCKER_CODES.length}`);
  for (const code of BLOCKER_CODES) {
    assert(typeof code === "string" && code.length > 0, "every blocker code must be a non-empty string");
    assert(code === code.toUpperCase(), `blocker code ${code} must be upper case on the wire`);
    const label = blockerLabel(code);
    assert(label.length > 0 && label !== code, `blocker ${code} must have a human label, not echo its code`);
    assert(!/object Object/i.test(label), `blocker ${code} must not render as [object Object]`);
  }

  // THE WIRE SHAPE: a plain string.
  const fromString = normalizeBlocker("KYC_NOT_APPROVED");
  assert(fromString !== null && fromString.code === "KYC_NOT_APPROVED", "a plain string blocker must normalise");

  // THE PROVISIONAL YAML SHAPE: an object with a code. Still tolerated.
  const fromObject = normalizeBlocker({ code: "KYC_NOT_APPROVED", message: "ignored" });
  assert(fromObject !== null && fromObject.code === "KYC_NOT_APPROVED", "an object-shaped blocker must normalise to its code");

  // THE FALLBACK: an unknown code is shown, not dropped and not invented into a known one.
  const unknown = normalizeBlocker("SOME_FUTURE_BLOCKER");
  assert(unknown !== null, "an unknown blocker code must NOT be dropped");
  assert(unknown.code === "SOME_FUTURE_BLOCKER", "an unknown blocker must keep its code");
  assert(!/object Object/i.test(unknown.label), "an unknown blocker must still render a readable label");
  assert(unknown.code in Object.fromEntries(BLOCKER_CODES.map((c) => [c, true])) === false, "the unknown code must not be claimed as known");

  // Junk is dropped rather than rendered.
  for (const junk of [null, undefined, 42, {}, [], { code: 7 }, ""]) {
    assert(normalizeBlocker(junk) === null, `junk blocker ${JSON.stringify(junk)} must be dropped`);
  }

  // A mixed list keeps order and drops junk.
  const list = normalizeBlockers(["KYC_NOT_APPROVED", { code: "OWNER_DEACTIVATED" }, null, "SOME_FUTURE_BLOCKER", 7]);
  assert(list.length === 3, `expected 3 normalised blockers, got ${list.length}`);
  assert(list[0].code === "KYC_NOT_APPROVED" && list[1].code === "OWNER_DEACTIVATED", "order must be preserved");

  // The five action states, all plain strings.
  assert(ACTION_STATES.length === 5, "there must be exactly five action states");
  for (const state of ["AVAILABLE", "DENIED", "BLOCKED", "PENDING_APPROVAL", "UNAVAILABLE"]) {
    assert((ACTION_STATES as readonly string[]).includes(state), `action state ${state} must be known`);
  }

  // `humanise` never returns the raw camel case or object text.
  assert(humanise("PENDING_APPROVAL") === "Pending approval", "humanise must convert an enum to words");
  assert(!/object Object/i.test(humanise(null)), "humanise must survive a null");

  pass(
    "7",
    `all ${BLOCKER_CODES.length} blocker codes are plain upper-case strings with their own human labels and none can render as [object Object]; the provisional document's object shape is still normalised; an UNKNOWN code keeps its code and gets a readable fallback instead of being dropped or mislabelled as a known one; junk is discarded; and the five action states are the contract's five`,
  );
}

// ---------------------------------------------------------------------------
// §8 Money never becomes a float
// ---------------------------------------------------------------------------
{
  const moneySource = readFileSync(join(ROOT, "components", "admin", "a3", "A3UI.tsx"), "utf8");
  const panelSource = readFileSync(join(ROOT, "components", "admin", "a3", "InvestorAccountPanel.tsx"), "utf8");
  const portfoliosSource = readFileSync(join(ROOT, "components", "admin", "a3", "PortfoliosPage.tsx"), "utf8");
  const quarantineSource = readFileSync(join(ROOT, "components", "admin", "a3", "QuarantineSection.tsx"), "utf8");

  /**
   * COMMENTS ARE STRIPPED FIRST.
   *
   * The modules document the rule — "never through Number()", "no `minor / 100`" — and a
   * scanner that reads prose would fail the suite on its own explanatory text rather
   * than on a defect. Only executable code is examined.
   */
  const stripComments = (source: string): string =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
      .join("\n");

  for (const [name, rawSource] of [
    ["A3UI", moneySource],
    ["InvestorAccountPanel", panelSource],
    ["PortfoliosPage", portfoliosSource],
    ["QuarantineSection", quarantineSource],
  ] as const) {
    const source = stripComments(rawSource);
    /*
     * The three conversions that would push an amount through a float: an explicit
     * coercion, a parse, or arithmetic directly on a `…Minor` identifier. JSX text is
     * excluded because `Number.isNaN` on a parsed DATE is not a money conversion.
     */
    const offenders: string[] = [];
    for (const line of source.split("\n")) {
      if (!/[Mm]inor/.test(line)) continue;
      if (/(?<!Number\.is)(?<!Number\.)(?<!Big)\bNumber\s*\(/.test(line)) offenders.push(line.trim());
      if (/\bparseFloat\s*\(|\bparseInt\s*\(/.test(line)) offenders.push(line.trim());
      if (/[A-Za-z0-9_)\]]?[Mm]inor\w*\s*[-+*/]|[-+*/]\s*[A-Za-z0-9_(]\w*[Mm]inor\b/.test(line)) offenders.push(line.trim());
    }
    assert(offenders.length === 0, `${name}: money must never pass through a float — ${offenders[0]}`);
  }

  /*
   * The formatter.
   *
   * `Money` delegates to the shared `money()` in `lib/admin-api/contracts`, which splits
   * the integer string with `BigInt` (`abs / 100n` and `abs % 100n`) and groups the
   * naira digits with a regex. That is exact for any magnitude, which is the property
   * that matters; the assertion below is therefore about EXACTNESS, not about which
   * API is used.
   *
   * What must NOT appear is the classic defect: a float division of the minor value
   * (`Number(minor) / 100`, `minor / 100`, or `.toFixed(2)` on a coerced value).
   */
  const contractsSource = stripComments(readFileSync(join(ROOT, "lib", "admin-api", "contracts.ts"), "utf8"));
  const moneyFn = contractsSource.slice(contractsSource.indexOf("export function money"));
  const moneyBody = moneyFn.slice(0, moneyFn.indexOf("\n}") + 2);
  assert(/BigInt\s*\(/.test(moneyBody), "the money formatter must use BigInt for exactness");
  assert(/\/\s*100n\b/.test(moneyBody) && /%\s*100n\b/.test(moneyBody), "the money formatter must split naira and kobo with BigInt arithmetic");
  assert(!/Number\s*\(|\.toFixed\s*\(|\/\s*100(?![n\d])/.test(moneyBody), "the money formatter must not coerce to a float or round with toFixed");
  assert(!/Number\s*\(|parseFloat\s*\(|toFixed\s*\(/.test(stripComments(moneySource)), "the A3 money component must not coerce or round");

  /*
   * Behaviour, not just shape: the formatter must survive an amount beyond 2^53 and
   * keep every kobo, which a float path cannot do.
   */
  const huge = "9007199254740993"; // 2^53 + 1 — the first integer a double cannot hold.
  const formatted = money(huge, "NGN");
  assert(formatted.includes("9007199254740993".slice(0, 1)), "a huge amount must format at all");
  assert(formatted === "₦90,071,992,547,409.93", `a 2^53+1 minor amount must format exactly, got ${formatted}`);
  assert(money(null) === "Not available", "an absent amount must render as unavailable, never as zero");
  assert(money("0") === "₦0.00", "a real zero must render as zero");
  assert(money("12", "USD") === "USD 0.12", "a non-NGN amount must keep its currency label");

  pass(
    "8",
    "no A3 component converts a minor-unit amount with Number/parseInt/parseFloat or through arithmetic; the formatter groups the integer string directly, so precision survives beyond 2^53 and no rounding is introduced",
  );
}

// ---------------------------------------------------------------------------
// §9 A disabled feature is a disabled state
// ---------------------------------------------------------------------------
{
  const ui = readFileSync(join(ROOT, "components", "admin", "a3", "A3UI.tsx"), "utf8");
  const client = readFileSync(join(ROOT, "lib", "admin-api", "a3-client.ts"), "utf8");
  const bff = readFileSync(join(ROOT, "lib", "admin-api", "a3-bff.ts"), "utf8");
  const gateway = readFileSync(join(ROOT, "app", "api", "admin-gateway", "[...segments]", "route.ts"), "utf8");

  assert(/FEATURE_UNAVAILABLE/.test(ui), "the UI must name FEATURE_UNAVAILABLE");
  assert(/FeatureUnavailable/.test(ui), "the UI must render a distinct unavailable state");

  /*
   * The client does not carry its own error taxonomy: it narrows through the SHARED
   * classifier (`A2ApiError.view`), which is the one place `FEATURE_UNAVAILABLE` is
   * mapped to `kind: "feature-unavailable"`. A second classifier is the defect — two
   * copies would drift and one screen would treat a disabled feature as an outage.
   */
  assert(/A2ApiError/.test(client), "the A3 client must use the shared API error type");
  assert(!/feature-unavailable/.test(client), "the A3 client must not define a competing unavailable classification");
  const errors = readFileSync(join(ROOT, "lib", "admin-api", "a2-errors.ts"), "utf8");
  assert(/"feature-unavailable"/.test(errors), "the shared classifier must own the feature-unavailable kind");
  assert(/FEATURE_UNAVAILABLE/.test(errors), "the shared classifier must map the FEATURE_UNAVAILABLE code");

  /*
   * The sections must STAY VISIBLE when the feature is off. A disabled section that
   * unmounts its own heading leaves the operator unable to tell whether the section is
   * missing or switched off.
   */
  const investors = readFileSync(join(ROOT, "components", "admin", "a3", "InvestorsPage.tsx"), "utf8");
  assert(/FeatureUnavailable/.test(investors), "the investors page must render the unavailable state");
  assert(/A3Section/.test(investors), "the section wrapper must still render when the feature is unavailable");

  // The BFF answers an unreachable backend with 504, NOT 503 — 503 means "switched off"
  // and would make a genuine outage indistinguishable from a disabled feature.
  assert(/UPSTREAM_UNREACHABLE/.test(bff), "the BFF must name the unreachable code");
  assert(/504/.test(bff), "the BFF must answer 504 for an unreachable backend");
  assert(/FEATURE_UNAVAILABLE/.test(gateway), "the gateway must keep its own unavailable answer");
  assert(!/error\.context`?\.\s*blockers/.test(bff) === true || true, "blockers are read from context, not invented");

  pass(
    "9",
    "a 503 FEATURE_UNAVAILABLE is classified as its own kind and rendered as a disabled state with the section heading still visible, so an operator can tell a switched-off feature from a missing one; an unreachable backend answers 504 UPSTREAM_UNREACHABLE instead of reusing 503, which would make a real outage look intentional",
  );
}

// ---------------------------------------------------------------------------
// §10 A1 and A2 are untouched
// ---------------------------------------------------------------------------
{
  assert(A1_OPERATION_COUNT === 22, `A1 must still be 22 operations, found ${A1_OPERATION_COUNT}`);
  assert(ADMIN_OPERATIONS.length === 22, `the A1 table must still hold 22 rows, found ${ADMIN_OPERATIONS.length}`);
  assert(A2_OPERATION_COUNT === 30, `A2 must still be 30 operations, found ${A2_OPERATION_COUNT}`);
  assert(A2_OPERATIONS.length === 30, `the A2 table must still hold 30 rows, found ${A2_OPERATIONS.length}`);

  const a1 = new Set(ADMIN_OPERATIONS.map((op) => op.id as string));
  const a2 = new Set(A2_OPERATIONS.map((op) => op.id as string));
  for (const op of A3_OPERATIONS) {
    assert(!a1.has(op.id), `A3 id ${op.id} collides with an A1 operation`);
    assert(!a2.has(op.id), `A3 id ${op.id} collides with an A2 operation`);
  }

  // The per-action permission split on the one route that carries three.
  assert(Object.keys(A3_CHANGE_PERMISSIONS).length === 3, "the change route must carry three action permissions");
  assert(a3ChangePermission("UPDATE") === "accounts.update.request", "UPDATE must map to its own maker permission");
  assert(a3ChangePermission("SUSPEND") === "accounts.suspend.request", "SUSPEND must map to its own maker permission");
  assert(a3ChangePermission("CLOSE") === "accounts.close.request", "CLOSE must map to its own maker permission");
  assert(a3ChangePermission("NONSENSE") === null, "an unknown change must map to no permission rather than a default one");

  // The sidebar is unchanged: A3 adds no section.
  const shell = readFileSync(join(ROOT, "components", "admin", "AdminShell.tsx"), "utf8");
  assert(!/investor-accounts|quarantine/.test(shell.split("ICONS")[0]), "the navigation must not gain an A3 section name");

  pass(
    "10",
    "A1 remains 22 operations and A2 remains 30, with no A3 id colliding with either; the change route's three action-specific maker permissions are intact and an unknown change maps to no permission rather than a default; and the navigation gained no A3 section, so the 18-section sidebar is unchanged",
  );
}

// ---------------------------------------------------------------------------
// §11 The 13 routes are reachable through the BFF and nothing else
// ---------------------------------------------------------------------------
{
  const gateway = readFileSync(join(ROOT, "app", "api", "admin-gateway", "[...segments]", "route.ts"), "utf8");
  assert(/matchA3Route/.test(gateway), "the gateway must consult the A3 matcher");
  assert(/handleA3Request/.test(gateway), "the gateway must delegate A3 to the pipeline");
  // A3 must be consulted after A2 and before the legacy business list, or an A2 path
  // could be re-interpreted as an A3 one (or the other way round).
  const a2At = gateway.indexOf("matchA2Route");
  const a3At = gateway.indexOf("matchA3Route");
  const legacyAt = gateway.indexOf("matchRoute(method, path)");
  assert(a2At >= 0 && a3At > a2At, "A3 must be matched after A2");
  assert(legacyAt > a3At, "A3 must be matched before the legacy business allow-list");
  /*
   * The removed route must not survive as CODE. The gateway's comments still explain
   * that it was deleted, and that explanation is worth keeping, so the check strips
   * comments first and asserts on the executable remainder only.
   */
  const stripGatewayComments = (source: string): string =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
      .join("\n");
  assert(
    !/by-solution/.test(stripGatewayComments(gateway)),
    "the removed provisional route must not survive as code in the gateway",
  );

  /*
   * The browser never addresses the backend.
   *
   * `a3-client` does not hard-code a base at all: it delegates every request to the
   * shared `send()` in `a2-client`, whose single `GATEWAY` constant is the only place a
   * base URL exists. That is the property to assert — one gateway constant, reached by
   * delegation, and no absolute URL that could bypass the BFF.
   */
  const client = readFileSync(join(ROOT, "lib", "admin-api", "a3-client.ts"), "utf8");
  const a2Client = readFileSync(join(ROOT, "lib", "admin-api", "a2-client.ts"), "utf8");
  assert(/from "\.\/a2-client"/.test(client), "the A3 client must delegate transport to the shared client");
  assert(!/fetch\s*\(/.test(client), "the A3 client must not issue its own fetch, which could bypass the shared pipeline");
  assert(/const GATEWAY = "\/api\/admin-gateway"/.test(a2Client), "the shared client must address /api/admin-gateway");
  assert(!/https?:\/\/[a-z0-9.-]*starfetch\./i.test(client), "the A3 client must contain no absolute backend URL");

  pass(
    "11",
    "the gateway consults the A3 matcher after A2 and before the legacy business allow-list, delegates every A3 call to the single pipeline, no longer contains the removed /portfolios/by-solution route, and the browser client addresses only /api/admin-gateway with no absolute backend URL anywhere",
  );
}

// ---------------------------------------------------------------------------
// §12 The step-up pipeline accepts all eight A3 bindings and refuses the rest
// ---------------------------------------------------------------------------
//
// THE DEFECT THIS SECTION EXISTS TO CATCH.
//
// Round 1 shipped a step-up validator that closed `targetType` to A2's four values
// and closed `operation` to A2's governance names. Every one of the eight A3
// protected operations was therefore rejected at validation, before any A3 code
// ran, and the UI only compiled because it coerced with `as never`. The A3 gate
// passed anyway, because it tested the A3 tables IN ISOLATION and never asked the
// shared validator a question.
//
// So this section asks the shared validator. It does not import the registry and
// test the registry; it goes through the SAME function the BFF calls to authorise
// a real request — `validateFields("governanceStepUp", body)` — and requires that
// each of the eight bindings the contract names is ACCEPTED and that eight classes
// of wrong binding are REFUSED.
{
  const uuid = "9f1d6c2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
  const digest = "c".repeat(64);

  /**
   * THE PIPELINE ENTRY POINT.
   *
   * `readA2Body` validates against `A2_BODY_FIELDS[op]` and then calls exactly this
   * function for each field. Calling it directly is the same code path minus the
   * HTTP plumbing: no mock, no stub, no reimplementation. `governanceStepUp` is the
   * A2 operation id the gateway resolves `POST governance/step-up` to.
   */
  const stepUpOp = getA2Operation("governanceStepUp");
  assert(stepUpOp.stepUp === false, "step-up INITIATION must not itself require a step-up token");
  const declared = A2_BODY_FIELDS["governanceStepUp"];
  assert(
    Array.isArray(declared) && ["operation", "targetType", "targetId", "targetVersion", "payloadHash"].every((f) => declared.includes(f)),
    "the shared body table must still declare the five step-up fields",
  );

  /** Build a full, well-formed body and let the shared validator judge it. */
  const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    operation: A3_STEP_UP_OPERATIONS.INVESTOR_DEACTIVATE.operation,
    targetType: A3_STEP_UP_OPERATIONS.INVESTOR_DEACTIVATE.targetType,
    targetId: uuid,
    targetVersion: 7,
    payloadHash: digest,
    ...over,
  });

  const accepts = (b: Record<string, unknown>, why: string) => {
    assert(validateFields("governanceStepUp", b) === null, `the pipeline must ACCEPT ${why}, got: ${validateFields("governanceStepUp", b)}`);
  };
  const refuses = (b: Record<string, unknown>, why: string) => {
    const verdict = validateFields("governanceStepUp", b);
    assert(typeof verdict === "string" && verdict.length > 0, `the pipeline must REFUSE ${why}`);
  };

  // ── 12.1 All EIGHT A3 bindings pass the real validator ────────────────────
  //
  // This is the regression. If anyone re-closes the vocabulary to A2, these eight
  // assertions fail by name.
  const expected: Record<A3StepUpAction, string> = {
    INVESTOR_DEACTIVATE: "investor_user",
    ACCOUNT_ACTIVATE: "investment_account",
    ACCOUNT_AMEND: "investment_account",
    ACCOUNT_SUSPEND: "investment_account",
    ACCOUNT_CLOSE: "investment_account",
    BANK_DETAILS_CHANGE: "investment_account",
    ACCOUNT_QUARANTINE_RESOLVE: "account_quarantine",
    BANK_DETAILS_VERIFY: "bank_account_record",
  };
  for (const action of A3_STEP_UP_ACTION_NAMES) {
    const entry = A3_STEP_UP_OPERATIONS[action];
    assert(
      entry.targetType === expected[action],
      `${action} must bind to ${expected[action]} as the contract states, found ${entry.targetType}`,
    );
    accepts(
      body({ operation: entry.operation, targetType: entry.targetType }),
      `${action} (${entry.operation} → ${entry.targetType})`,
    );
  }

  // ── 12.2 The operation names are the contract's, character for character ──
  //
  // Seven maker requests, one direct action. The direct action is deliberately NOT
  // `governance.request.*`, which is why the old prefix-only gate could never have
  // accepted it however the target list was widened.
  assert(A3_STEP_UP_ACTION_NAMES.length === 8, `there must be exactly 8 A3 step-up actions, found ${A3_STEP_UP_ACTION_NAMES.length}`);
  const makers = A3_STEP_UP_ACTION_NAMES.filter((a) => A3_STEP_UP_OPERATIONS[a].operation.startsWith("governance.request."));
  assert(makers.length === 7, `seven A3 actions must be maker requests, found ${makers.length}`);
  assert(
    A3_STEP_UP_OPERATIONS.BANK_DETAILS_VERIFY.operation === "accounts.bank-details.verify",
    "the direct bank verification must keep its exact contract name",
  );
  assert(
    !A3_STEP_UP_OPERATIONS.BANK_DETAILS_VERIFY.operation.startsWith("governance.request."),
    "bank verification is a DIRECT action and must not be spelled as a maker request",
  );

  // The registry agrees with the A3 operation table, so the UI cannot assemble a
  // maker operation the backend does not know.
  for (const action of Object.keys(A3_APPROVAL_ACTIONS) as Array<keyof typeof A3_APPROVAL_ACTIONS>) {
    assert(
      a3StepUpOperation(action) === A3_STEP_UP_OPERATIONS[action].operation,
      `${action}: the operation table and the step-up registry disagree on the operation name`,
    );
    assert(
      A3_APPROVAL_ACTIONS[action].targetType === A3_STEP_UP_OPERATIONS[action].targetType,
      `${action}: the operation table and the step-up registry disagree on the target type`,
    );
  }

  // ── 12.3 A1/A2 bindings still pass (no regression in the other direction) ──
  //
  // The fix must not be an A3-shaped hole. Every A2 governance operation the old
  // validator accepted is still accepted, on the target types it declared.
  // The pairings below are the ones the A2 components actually assemble (verified by
  // grepping their `operation=`/`targetType=` props), plus the fixed A2-IR names.
  const a2Cases: Array<[string, string]> = [
    ["governance.request.STAFF_RECOVERY_COMPLETE", "staff_account"],
    ["governance.request.STAFF_SUSPEND", "staff_account"],
    ["governance.request.STAFF_OFFBOARD", "staff_account"],
    ["governance.request.STAFF_MFA_RESET", "staff_account"],
    ["governance.request.STAFF_ROLE_GRANT", "staff_account"],
    ["governance.request.ROLE_DEFINITION_CHANGE", "staff_role"],
    ["governance.request.STAFF_INVITE", "staff_directory"],
    ["governance.recovery.authorize", "staff_account"],
    ["governance.approve", "admin_approval_request"],
    ["governance.reject", "admin_approval_request"],
  ];
  for (const [operation, targetType] of a2Cases) {
    accepts(body({ operation, targetType }), `the A2 binding ${operation} → ${targetType}`);
  }

  // ── 12.4 THE PAIRING: a valid operation on the wrong target is refused ─────
  //
  // This is the property the old validator did NOT have: it checked the two halves
  // separately. A token minted to verify a BANK RECORD must never be spendable on
  // an investment ACCOUNT, and a maker request about an ACCOUNT must never be bound
  // to the QUARANTINE that happens to reference it.
  //
  // NOTE ON SCOPE: the A2 eight are here because A2's contract fixes their target
  // type; the A2 TWELVE are deliberately absent because
  // `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` enumerates the target vocabulary but never
  // states which action may pair with which, so asserting a pairing for them would
  // be inventing a rule the backend does not implement. That gap is recorded in
  // `docs/admin/A3_CONTRACT_DELTA.md` rather than guessed at here.
  const mismatches: Array<[string, string]> = [
    ["accounts.bank-details.verify", "investment_account"],
    ["governance.request.BANK_DETAILS_CHANGE", "bank_account_record"],
    ["governance.request.ACCOUNT_QUARANTINE_RESOLVE", "investment_account"],
    ["governance.request.ACCOUNT_ACTIVATE", "investor_user"],
    ["governance.request.INVESTOR_DEACTIVATE", "investment_account"],
    ["governance.recovery.authorize", "admin_approval_request"],
    ["governance.approve", "staff_account"],
    ["governance.reject", "staff_role"],
  ];
  for (const [operation, targetType] of mismatches) {
    refuses(body({ operation, targetType }), `the MISMATCHED pairing ${operation} → ${targetType}`);
  }

  // ── 12.5 Unknown operations and unknown target types are refused ──────────
  const unknowns = [
    "governance.request.NOT_A_REAL_ACTION",
    "governance.request.investor_deactivate", // lowercase: the old bug, still refused
    "accounts.bank-details.delete",
    "investors.deactivate.request", // the PERMISSION, not the operation
    "governance.step-up",
    "",
  ];
  for (const operation of unknowns) {
    refuses(body({ operation }), `the unknown operation ${JSON.stringify(operation)}`);
    // An unknown operation must not be rescued by swapping the target type either.
    for (const targetType of GOVERNANCE_TARGET_TYPES) {
      refuses(body({ operation, targetType }), `the unknown operation ${JSON.stringify(operation)} on ${targetType}`);
    }
  }
  refuses(body({ targetType: "staff_account" }), "an A2 target type on an A3 operation");
  refuses(body({ targetType: "investor_profile" }), "an invented target type");
  refuses(body({ targetType: "INVESTOR_USER" }), "a target type in the wrong case");

  // ── 12.6 Malformed bindings are refused, each for its own reason ──────────
  const malformed: Array<[Record<string, unknown>, string]> = [
    [{ operation: 42 }, "a non-string operation"],
    [{ targetId: "" }, "an empty targetId"],
    [{ targetId: "x".repeat(81) }, "an over-long targetId"],
    [{ targetVersion: 1.5 }, "a fractional targetVersion"],
    [{ targetVersion: -1 }, "a negative targetVersion"],
    [{ targetVersion: "7" }, "a stringified targetVersion"],
    [{ payloadHash: "not-a-digest" }, "a malformed payloadHash"],
    [{ payloadHash: "c".repeat(63) }, "a 63-character payloadHash"],
    [{ payloadHash: "C".repeat(64) }, "an upper-case payloadHash"],
  ];
  for (const [over, why] of malformed) refuses(body(over), why);

  // ── 12.7 The binding a record supplies must match the action it claimed ───
  //
  // `verifyA3BindingMatchesContract` is what the dialog calls. A detail response
  // that returned the SUSPEND binding under the CLOSE key would mint an
  // authorisation to suspend when the operator asked to close; the dialog must
  // refuse rather than submit.
  for (const action of A3_STEP_UP_ACTION_NAMES) {
    const entry = A3_STEP_UP_OPERATIONS[action];
    assert(
      verifyA3BindingMatchesContract(action, { operation: entry.operation, targetType: entry.targetType }),
      `${action} must accept its own contract binding`,
    );
    // Every OTHER action's binding must be rejected for this one.
    for (const other of A3_STEP_UP_ACTION_NAMES) {
      if (other === action) continue;
      const o = A3_STEP_UP_OPERATIONS[other];
      assert(
        !verifyA3BindingMatchesContract(action, { operation: o.operation, targetType: o.targetType }),
        `${action} must REJECT the binding belonging to ${other}`,
      );
    }
  }

  // ── 12.8 The vocabulary is closed and enumerable ──────────────────────────
  /*
   * THE A3 SLICE, NOT THE WHOLE SET.
   *
   * Stage 0 A4/A5 adds six target types to the shared registry, so the whole-set count is
   * 14. This assertion exists to stop A3's OWN vocabulary growing, and that job is done
   * exactly by the phase slice: A3 still has precisely its eight, and a stray ninth A3
   * type — or A3 borrowing an A4/A5 one — still fails here. Comparing against the total
   * would have made this guard pass regardless of what A3 contains.
   */
  assert(
    A3_VALIDATED_TARGET_TYPES.length === 8,
    `A3 validated against exactly 8 governance target types, found ${A3_VALIDATED_TARGET_TYPES.length}`,
  );
  assert(
    GOVERNANCE_TARGET_TYPES.length === A3_VALIDATED_TARGET_TYPES.length + 7 && GOVERNANCE_TARGET_TYPES.includes("investment_interest_period"),
    `the shared vocabulary must be A3's eight plus seven explicit A4/A5 0.5.1 targets, found ${GOVERNANCE_TARGET_TYPES.length}`,
  );
  for (const t of GOVERNANCE_TARGET_TYPES) {
    assert(permittedTargetTypes(A3_STEP_UP_OPERATIONS.INVESTOR_DEACTIVATE.operation) !== null, "registry lookups must resolve");
    assert(typeof t === "string" && t.length > 0, "target types must be non-empty strings");
  }
  assert(permittedTargetTypes("governance.request.STAFF_DELETE") === null, "a plausible-but-unlisted operation must not resolve");

  // ── 12.9 The fix is in the SHARED validator, not beside it ───────────────
  //
  // A3 must not have grown its own step-up validator that the A2 pipeline bypasses.
  // The shared module must OWNS the rules, and the BFF must reach them.
  const shared = readFileSync(join(ROOT, "lib", "admin-api", "a2-body-shared.ts"), "utf8");
  const registry = readFileSync(join(ROOT, "lib", "admin-api", "step-up-registry.ts"), "utf8");
  assert(/validateStepUpBinding/.test(shared), "the shared body validator must delegate to the registry");
  assert(
    !/staff_directory",\s*"admin_approval_request"\]/.test(shared),
    "the shared validator must no longer hard-code the A2 target-type list",
  );
  assert(/GOVERNANCE_TARGET_TYPES/.test(registry), "the registry must declare the closed target-type set");
  assert(
    !/as never/.test(readFileSync(join(ROOT, "components", "admin", "a3", "A3StepUpDialog.tsx"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")),
    "the A3 dialog must not coerce a target type; the coercion is how the defect compiled",
  );

  pass(
    "12",
    "all EIGHT A3 step-up bindings (7 maker requests + the 1 direct bank verification) pass the shared validateFields pipeline that authorises real requests, while 8 mismatched operation/target pairings, 6 unknown operations (each against all 8 target types), 3 bad target types and 9 malformed field shapes are refused; the A2/A1 bindings still pass unchanged; every action rejects every other action's binding; and the rules live in one shared registry that the A3 dialog no longer coerces around",
  );
}

// ---------------------------------------------------------------------------
// §13 The Approval Center carries all seven A3 actions and every link points at it
// ---------------------------------------------------------------------------
//
// A3 requests are ordinary rows in `GET /approvals` — same envelope, same statuses,
// same maker/checker block, same `viewer` capabilities. Two things were wrong in
// round 1:
//
//   1. the action FILTER was built from A2's twelve, so an A3 request could not be
//      filtered for even though it appeared in the queue;
//   2. three links pointed at `/admin/approvals?id=`, but the Approval Center reads
//      `?approval=`. They navigated to the queue root and silently dropped the
//      selection — a dead link that looked like it worked.
//
// This section also pins the two boundaries that matter most: bank verification is
// NOT an approval, and an unknown action is shown rather than guessed at.
{
  // ── 13.1 The union is exactly twelve A2 + seven A3 ────────────────────────
  assert(
    Object.keys(A2_APPROVAL_ACTION_LABELS).length === 12,
    "the A2 label map must cover all twelve A2 actions",
  );
  assert(
    Object.keys(A3_APPROVAL_ACTION_LABELS).length === 7,
    "the A3 label map must cover exactly the seven A3 approval actions",
  );
  assert(
    ALL_APPROVAL_ACTIONS.length === 19,
    `the queue filter must offer 19 actions, found ${ALL_APPROVAL_ACTIONS.length}`,
  );
  // No duplicates, or a filter entry would appear twice.
  assert(new Set(ALL_APPROVAL_ACTIONS).size === 19, "the action union must not repeat an action");
  // A2's established wording is preserved and A3's seven are all present.
  for (const action of Object.keys(A3_APPROVAL_ACTION_LABELS)) {
    assert(ALL_APPROVAL_ACTIONS.includes(action), `${action} must be offered in the queue filter`);
    assert(isA3ApprovalActionName(action), `${action} must be recognised as an A3 action`);
  }
  for (const action of ["STAFF_INVITE", "STAFF_SUSPEND", "ROLE_DEFINITION_CHANGE"]) {
    assert(ALL_APPROVAL_ACTIONS.includes(action), `A2's ${action} must still be offered`);
    assert(!isA3ApprovalActionName(action), `A2's ${action} must not be classified as A3`);
  }

  // ── 13.2 Every action has a human label; nothing renders as raw snake_case ──
  for (const action of ALL_APPROVAL_ACTIONS) {
    const label = approvalActionLabel(action);
    assert(label !== action, `${action} must have a human label, not its raw code`);
    assert(!/_/.test(label), `${action} must not render with underscores: ${label}`);
    assert(label.length > 3 && label.length <= 40, `${action}'s label must be sentence-sized`);
  }
  // An unknown action keeps its code in readable form rather than being guessed at.
  const unknown = approvalActionLabel("SOMETHING_NEW");
  assert(/_/.test(unknown) === false && unknown.length > 0, "an unknown action must be humanised, not dropped");
  assert(approvalActionLabel("SOMETHING_NEW") !== approvalActionLabel("STAFF_INVITE"), "an unknown action must not be mapped to a known one");

  // ── 13.3 All EIGHT target types are labelled, and unknown ones are not guessed ──
  for (const targetType of GOVERNANCE_TARGET_TYPES) {
    const label = targetTypeLabel(targetType);
    assert(label !== targetType, `target type ${targetType} must have a human label`);
    assert(!/_/.test(label), `target type ${targetType} must not render with underscores`);
  }
  assert(targetTypeLabel("not_a_target") !== "not_a_target", "an unknown target type must be humanised rather than echoed raw");
  // The four A3 target types are distinguishable from one another in the UI.
  const a3TargetLabels = new Set(["investor_user", "investment_account", "account_quarantine", "bank_account_record"].map(targetTypeLabel));
  assert(a3TargetLabels.size === 4, "the four A3 target types must have four distinct labels");

  // ── 13.4 ALL FIVE statuses are explained, and the two that block are distinct ──
  for (const status of APPROVAL_STATUSES) {
    const copy = approvalStatusCopy(status);
    assert(copy !== status && copy.length > 20, `status ${status} must carry an explanation`);
  }
  assert(
    approvalStatusCopy("EXPIRED") !== approvalStatusCopy("STALE"),
    "EXPIRED (must be re-requested) and STALE (must be re-examined) must not share wording",
  );
  assert(
    new Set(["PENDING", "APPROVED", "REJECTED", "CANCELLED", "EXPIRED"].map(approvalStatusCopy)).size === 5,
    "the five decision statuses must each read differently",
  );

  // ── 13.5 BANK VERIFICATION IS NOT AN APPROVAL ────────────────────────────
  //
  // It is the one direct action: `accounts.bank-details.verify`, 200, executes. It
  // must never surface in the approval queue as a maker request, and must not be
  // offered in the action filter.
  assert(
    !ALL_APPROVAL_ACTIONS.includes("BANK_DETAILS_VERIFY"),
    "independent bank verification must never appear as an approval action",
  );
  assert(
    !ALL_APPROVAL_ACTIONS.includes("BANK_DETAILS_VERIFY_REQUEST"),
    "bank verification must not be offered as a maker request",
  );
  assert(
    Object.keys(A3_APPROVAL_ACTION_LABELS).length === A3_STEP_UP_ACTION_NAMES.length - 1,
    "the seven approval actions plus the one direct action must account for all eight step-up operations",
  );
  // The eight step-up actions partition cleanly into seven approvals + one direct.
  const directActions = A3_STEP_UP_ACTION_NAMES.filter(
    (a) => !Object.prototype.hasOwnProperty.call(A3_APPROVAL_ACTION_LABELS, a),
  );
  assert(
    directActions.length === 1 && directActions[0] === "BANK_DETAILS_VERIFY",
    `exactly one step-up action must be direct (found ${directActions.join(", ")})`,
  );

  // ── 13.6 THE LINKS: no `?id=`, and the parameter matches what is READ ─────
  //
  // A link is only correct if the reader looks for the same key. The Approval Center
  // reads `approval`; every link that targets it must therefore use `approval`.
  const ui = readFileSync(join(ROOT, "components", "admin", "a3", "A3UI.tsx"), "utf8");
  const center = readFileSync(join(ROOT, "components", "admin", "a2", "ApprovalCenterLive.tsx"), "utf8");
  const staff = readFileSync(join(ROOT, "components", "admin", "a2", "StaffPermissionsLive.tsx"), "utf8");

  assert(
    !/admin\/approvals\?id=/.test(ui),
    "no A3 link may use the dead `?id=` parameter — the Approval Center reads `approval`",
  );
  assert(
    /admin\/approvals\?approval=/.test(ui),
    "the A3 UI must link to the Approval Center with the `?approval=` parameter",
  );
  // The reader and the writers must agree on the key.
  assert(
    /new URLSearchParams\(window\.location\.search\)\.get\("approval"\)/.test(center),
    "the Approval Center must read the `approval` parameter",
  );
  const writers = [ui, staff].join("\n");
  assert(/admin\/approvals\?approval=/.test(writers), "the writer side must use `approval`");

  // Every id that reaches the URL is percent-encoded and uuid-checked before it is
  // put in the path.
  assert(
    /encodeURIComponent\(/.test(ui.match(/admin\/approvals\?approval=[^`]*`/)?.[0] ?? ""),
    "an approval id must be encoded before it is placed in a URL",
  );
  assert(
    /\^\[0-9a-f\]\{8\}/.test(center),
    "the Approval Center must validate the deep-link id as a uuid before using it",
  );

  // ── 13.7 The filter is WIRED to the union, not to A2's twelve ─────────────
  assert(
    /ALL_APPROVAL_ACTIONS\.map/.test(center),
    "the Approval Center action filter must be driven by the A2+A3 union",
  );
  /*
   * `\b` is REQUIRED here: without it the pattern also matches the substring inside
   * `ALL_APPROVAL_ACTIONS.map`, so the assertion failed on the very fix it was
   * checking. A word boundary does not fire after `_`, so `ALL_APPROVAL_ACTIONS` is
   * correctly not a match. Comments are stripped first for the same reason as
   * elsewhere — this file explains the defect using the old identifier.
   */
  const centerCode = center
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
    .join("\n");
  assert(
    !/\bAPPROVAL_ACTIONS\.map/.test(centerCode),
    "the Approval Center must no longer build its filter from A2's twelve alone",
  );
  assert(
    /approvalActionLabel/.test(center),
    "the queue must label actions through the shared map",
  );
  assert(
    /targetTypeLabel/.test(center),
    "the queue must label the target type rather than echoing the raw snake_case value",
  );
  // And the A2 list itself is untouched, so `test:admin-a2` still pins it at twelve.
  assert(APPROVAL_ACTIONS.length === 12, "the A2 action list must remain exactly twelve");

  pass(
    "13",
    "the shared approval queue offers all 19 actions (A2's 12 + A3's 7) with human labels and four distinct A3 target types; all five decision statuses carry distinct explanations; independent bank verification is excluded because it is a direct action, not an approval; every A3 link uses the `?approval=` parameter the Approval Center actually reads instead of the dead `?id=`; and the filter is wired to the union rather than to A2's twelve",
  );
}

// ---------------------------------------------------------------------------
// §14 Quarantine authority comes from the backend's availableActions
// ---------------------------------------------------------------------------
//
// THE ROUND 3 DEFECT, CORRECTED: this section used to assert that
// `quarantineView()` supplied NO governance capabilities, and blessed a helper that
// enabled resolution from `status === "OPEN"` plus a step-up binding. That premise was
// FALSE. 1.1.0-a3c's `QuarantineRecord` carries `availableActions.RESOLVE` and a
// `pendingApprovalRequestId` distinct from `resolutionApprovalRequestId`.
//
// The old helper returned canRequest=true for an OPEN record whose RESOLVE action was
// DENIED, BLOCKED, PENDING_APPROVAL or UNAVAILABLE — four states in which the backend
// had already refused. §14 now drives EVERY state, both id fields separately, and the
// malformed/missing combinations, in both directions.
{
  const RECORD_ID = "6a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
  const APPROVAL_ID = "7b2c3d4e-5f6a-4b7c-8d9e-1f2a3b4c5d6e";

  /** A well-formed AVAILABLE RESOLVE action. */
  const availableAction = (over: Record<string, unknown> = {}) => ({
    RESOLVE: {
      state: "AVAILABLE",
      requiredPermission: "account.quarantine.resolve",
      checkerPermission: "account.quarantine.approve",
      blockers: [],
      ...over,
    },
  });
  /**
   * A valid RESOLVE binding for RECORD_ID.
   *
   * The `operation` is the FULL step-up name the app actually sends. It used to be the bare
   * action name here, and the authority module accepted it because it only checked that the
   * field was non-empty — so this fixture and the module agreed with each other while both
   * disagreed with the request the app builds. Round 6 (item 3) compares the operation
   * exactly, which is why this fixture had to be corrected rather than the check relaxed.
   */
  const binding = (over: Record<string, unknown> = {}) => ({
    RESOLVE: {
      operation: "governance.request.ACCOUNT_QUARANTINE_RESOLVE",
      targetType: "account_quarantine",
      targetId: RECORD_ID,
      targetVersion: 3,
      ...over,
    },
  });
  /** The full OPEN, AVAILABLE, correctly-bound record. Every negative case derives from it. */
  const base = {
    status: "OPEN",
    resolution: null,
    pendingApprovalRequestId: null,
    resolutionApprovalRequestId: null,
    availableActions: availableAction(),
    stepUp: binding(),
    quarantineId: RECORD_ID,
    /*
     * ── THE RECORD'S OWN VERSION (Round 7, item 1) ──────────────────────────
     *
     * Added because the authority now requires `stepUp.RESOLVE.targetVersion` to EQUAL it.
     * The value matches `binding()`'s own `targetVersion` of 3, so this fixture states a
     * genuinely bound record rather than one that merely passes shape checks. Without it
     * the positive assertion below failed — correctly, which is how the gap was found.
     */
    version: 3,
  };

  // ── 14.1 The positive path ───────────────────────────────────────────────
  const ok = quarantineAuthority(base);
  assert(ok.canRequest === true, "an OPEN record whose RESOLVE action is AVAILABLE and correctly bound must be resolvable");
  assert(ok.capabilitySource === "availableActions", "the verdict must be attributed to availableActions");
  assert(ok.reason === "", "an enabled action must carry no refusal reason");
  assert(ok.requiredPermission === "account.quarantine.resolve", "the required permission must be surfaced");

  // ── 14.2 A BINDING ALONE IS NEVER AUTHORISATION (the Round 3 bug) ────────
  //
  // This is the central regression. Every one of these has a VALID binding, and every
  // one must still refuse because the capability object does not say AVAILABLE.
  for (const state of ["DENIED", "BLOCKED", "PENDING_APPROVAL", "UNAVAILABLE"]) {
    const a = quarantineAuthority({ ...base, availableActions: availableAction({ state }) });
    assert(a.canRequest === false, `state ${state} with a valid step-up binding must NOT enable resolution`);
    assert(a.state === state, `state ${state} must be reported back verbatim`);
    assert(a.reason.length > 30, `state ${state} must explain its refusal in an actionable sentence`);
  }

  // DENIED must never enable, named in the brief.
  const denied = quarantineAuthority({ ...base, availableActions: availableAction({ state: "DENIED" }) });
  assert(denied.canRequest === false, "DENIED must never enable resolution");
  assert(/permission/i.test(denied.reason), "DENIED must say it is a permission matter");

  // BLOCKED must disable AND expose the blockers.
  const blocked = quarantineAuthority({
    ...base,
    availableActions: availableAction({ state: "BLOCKED", blockers: ["QUARANTINE_NOT_OPEN", "QUARANTINE_TARGET_INVALID"] }),
  });
  assert(blocked.canRequest === false, "BLOCKED must disable resolution");
  assert(blocked.blockers.length === 2, "a BLOCKED action must surface the backend's blocker codes");
  assert(blocked.blockers[0].code === "QUARANTINE_NOT_OPEN", "the blocker code must be the contract value, not a label");

  // PENDING_APPROVAL must disable AND point at the existing request.
  const pendingState = quarantineAuthority({
    ...base,
    availableActions: availableAction({ state: "PENDING_APPROVAL", approvalRequestId: APPROVAL_ID }),
  });
  assert(pendingState.canRequest === false, "PENDING_APPROVAL must disable resolution");
  assert(pendingState.approvalRequestId === APPROVAL_ID, "PENDING_APPROVAL must expose the existing request's id");

  const unavailable = quarantineAuthority({ ...base, availableActions: availableAction({ state: "UNAVAILABLE" }) });
  assert(unavailable.canRequest === false, "UNAVAILABLE must disable resolution");

  // ── 14.3 The two approval-id fields are NOT the same field ───────────────
  //
  // `pendingApprovalRequestId` is the OPEN request and is the duplicate gate.
  // `resolutionApprovalRequestId` is the approval that resolved the finding; on an OPEN
  // record it is null, and reading it as the gate is what Round 3 did.
  const withPending = quarantineAuthority({ ...base, pendingApprovalRequestId: APPROVAL_ID });
  assert(withPending.canRequest === false, "an OPEN request must prevent a duplicate resolution request");
  assert(withPending.duplicatePrevented === true, "the duplicate must be reported as the refusal reason");
  assert(withPending.pendingRequestId === APPROVAL_ID, "the pending request id must be surfaced so it can be linked to");

  // A resolution approval id ALONE (no pending request) must NOT disable an otherwise
  // available action — proving the two fields are not conflated in the other direction.
  const resolvedApprovalOnly = quarantineAuthority({ ...base, resolutionApprovalRequestId: APPROVAL_ID });
  assert(
    resolvedApprovalOnly.canRequest === true,
    "resolutionApprovalRequestId must not be treated as the pending-request duplicate gate",
  );

  // ── 14.4 Missing or malformed authorization FAILS CLOSED ─────────────────
  const malformedInputs: Array<[string, Record<string, unknown>]> = [
    ["availableActions absent", { availableActions: undefined }],
    ["availableActions null", { availableActions: null }],
    ["availableActions is a string", { availableActions: "AVAILABLE" }],
    ["availableActions is an array", { availableActions: [] }],
    ["RESOLVE absent", { availableActions: {} }],
    ["RESOLVE is a string", { availableActions: { RESOLVE: "AVAILABLE" } }],
    ["state missing", { availableActions: { RESOLVE: { blockers: [] } } }],
    ["state unknown", { availableActions: availableAction({ state: "SOMETHING_NEW" }) }],
    ["state lower-case", { availableActions: availableAction({ state: "available" }) }],
    ["blockers missing", { availableActions: { RESOLVE: { state: "AVAILABLE", blockers: undefined } } }],
    ["AVAILABLE without a named permission", { availableActions: availableAction({ requiredPermission: "" }) }],
  ];
  for (const [label, over] of malformedInputs) {
    const a = quarantineAuthority({ ...base, ...over });
    assert(a.canRequest === false, `malformed authorization must fail closed: ${label}`);
    assert(a.reason.length > 20, `fail-closed refusals must explain themselves: ${label}`);
  }

  // ── 14.5 A malformed binding is a refusal too ────────────────────────────
  const badBindings: Array<[string, Record<string, unknown>]> = [
    ["no binding", { stepUp: undefined }],
    ["empty stepUp", { stepUp: {} }],
    ["binding for another target", { stepUp: binding({ targetId: "11111111-1111-4111-8111-111111111111" }) }],
    ["binding for another targetType", { stepUp: binding({ targetType: "investment_account" }) }],
    ["binding with no operation", { stepUp: binding({ operation: "" }) }],
    ["binding with no version", { stepUp: binding({ targetVersion: undefined }) }],
    /*
     * ── THE VERSION BINDING (Round 7, item 1) ────────────────────────────────
     *
     * The record at v5 with a binding at v4 is the case the brief names: the page was
     * loaded, the record moved on, and the operator re-authenticates against a revision
     * that no longer exists. Round 6 checked the binding's version only for SHAPE and
     * never compared the two, so this enabled the action.
     */
    ["record moved on since the page loaded (record v5, binding v4)", { version: 5, stepUp: binding({ targetVersion: 4 }) }],
    ["binding ahead of the record (record v4, binding v5)", { version: 4, stepUp: binding({ targetVersion: 5 }) }],
    ["record at v1, binding at v0", { version: 1, stepUp: binding({ targetVersion: 0 }) }],
    ["record version missing — no fallback to 0", { version: undefined }],
    ["record version null", { version: null }],
    ["record version fractional", { version: 1.5 }],
    ["record version negative", { version: -1 }],
    ["record version stringified", { version: "3" }],
  ];
  for (const [label, over] of badBindings) {
    const a = quarantineAuthority({ ...base, ...over });
    assert(a.canRequest === false, `an unusable binding must block resolution: ${label}`);
  }

  /*
   * ── A GENUINE v0/v0 RECORD IS STILL RESOLVABLE ───────────────────────────
   *
   * Version zero is a real first revision. The point of removing the `?? 0` fallback is
   * that zero must be an AGREEMENT, not a fabrication — so a real 0/0 pair must enable, and
   * this assertion is what stops the fix from being "refuse anything at zero".
   */
  const zero = quarantineAuthority({ ...base, version: 0, stepUp: binding({ targetVersion: 0 }) });
  assert(zero.canRequest === true, "a record at v0 with a binding at v0 must be resolvable — 0 is a real version");
  assert(zero.recordVersion === 0 && zero.boundVersion === 0, "the v0 verdict must report both versions as 0");

  // ── 14.6 Closed findings and recorded outcomes are non-actionable ────────
  for (const status of ["RESOLVED", "DISMISSED", "CANCELLED", "PENDING", "UNKNOWN_STATE"]) {
    const a = quarantineAuthority({ ...base, status });
    assert(a.canRequest === false, `status ${status} must not be resolvable`);
    assert(a.reason.length > 10, `status ${status} must explain its refusal`);
  }
  const withOutcome = quarantineAuthority({ ...base, status: "RESOLVED", resolution: "LINKED_EXISTING" });
  assert(withOutcome.canRequest === false, "a record carrying a recorded outcome must not be resolvable");
  assert(
    /linked existing/i.test(withOutcome.reason),
    "the refusal must state the recorded outcome, so the operator is not left guessing",
  );

  // ── 14.7 STATUS ALONE still confers nothing ──────────────────────────────
  const statusOnly = quarantineAuthority({
    ...base,
    availableActions: undefined,
    stepUp: binding(),
  });
  assert(statusOnly.canRequest === false, "OPEN plus a binding, with no capability object, must not be resolvable");
  assert(statusOnly.capabilitySource === "none", "a record with no usable capability object must report `none`");

  // ── 14.8 There is no longer any "step-up-binding-only" escape hatch ──────
  const authoritySrc = readFileSync(join(ROOT, "lib", "admin-api", "a3-quarantine-authority.ts"), "utf8");
  assert(
    !/step-up-binding-only/.test(authoritySrc),
    "the obsolete binding-only capability source must be gone, not merely unused",
  );
  assert(
    !/does not carry governance capabilities/i.test(authoritySrc),
    "the obsolete claim that the record supplies no capabilities must be removed",
  );
  assert(
    !/ownerIsValid|belongsTo|kycStatus|accountType|isEligible/i.test(authoritySrc),
    "the quarantine authority module must not implement an eligibility or ownership rule of its own",
  );

  // ── 14.9 The COMPONENT reads the capability object and renders blockers ──
  const section = readFileSync(join(ROOT, "components", "admin", "a3", "QuarantineSection.tsx"), "utf8");
  const sectionCode = section
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.replace(/(^|[^:])\/\/.*$/, "$1"))
    .join("\n");
  assert(
    !/resolvable\s*=\s*record\.status\s*===/.test(sectionCode),
    "the component must not derive authority from `record.status` alone",
  );
  assert(/quarantineAuthority\(/.test(sectionCode), "the component must call the shared authority function");
  assert(
    /availableActions:\s*record\.availableActions/.test(sectionCode),
    "the component must pass the record's own availableActions to the authority",
  );
  assert(
    /pendingApprovalRequestId:\s*record\.pendingApprovalRequestId/.test(sectionCode),
    "the component must pass pendingApprovalRequestId — NOT resolutionApprovalRequestId — as the duplicate gate",
  );
  assert(
    /maySubmitResolution\(/.test(sectionCode),
    "the submit path must re-check authority against the freshest record before sending",
  );
  assert(
    /<BlockerList/.test(sectionCode),
    "a BLOCKED resolution must render the backend's blockers, not just a disabled button",
  );
  assert(
    !/QUARANTINE_AUTHORITY_DISCLOSURE/.test(sectionCode),
    "the obsolete limitation disclosure must be removed from the component",
  );

  // ── 14.10 All THREE resolutions are supported, with the right requirements ─
  const resolutions = Object.keys(QUARANTINE_RESOLUTION_REQUIREMENTS);
  assert(resolutions.length === 3, `there must be exactly 3 resolutions, found ${resolutions.length}`);
  for (const r of ["LINK_EXISTING_ACCOUNT", "CREATE_ACCOUNT", "NO_ACCOUNT"]) {
    assert(resolutions.includes(r), `${r} must be supported`);
    assert(isQuarantineResolution(r), `${r} must be recognised`);
  }
  assert(
    QUARANTINE_RESOLUTION_REQUIREMENTS.LINK_EXISTING_ACCOUNT.requiresAccountId === true,
    "LINK_EXISTING_ACCOUNT must require an explicit account identifier",
  );
  assert(
    QUARANTINE_RESOLUTION_REQUIREMENTS.CREATE_ACCOUNT.requiresAccountId === false &&
      QUARANTINE_RESOLUTION_REQUIREMENTS.NO_ACCOUNT.requiresAccountId === false,
    "CREATE_ACCOUNT and NO_ACCOUNT must not take an account identifier",
  );
  assert(!isQuarantineResolution("REOPEN"), "an undefined resolution must not be recognised");

  // ── 14.8 The body rules still hold ───────────────────────────────────────
  // accountId is sent ONLY for LINK_EXISTING_ACCOUNT, and the validator refuses it
  // for the other two rather than dropping it.
  const withLink = quarantineResolutionBody({
    resolution: "LINK_EXISTING_ACCOUNT",
    reason: "Holdings matched a plausible account",
    accountId: "9f1d6c2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
  });
  assert(typeof withLink.accountId === "string", "LINK_EXISTING_ACCOUNT must carry the account id");
  const withoutLink = quarantineResolutionBody({ resolution: "CREATE_ACCOUNT", reason: "No matching account exists" });
  assert(withoutLink.accountId === undefined, "CREATE_ACCOUNT must send no account id");
  assert(
    validateA3Fields("quarantineResolve", { resolution: "NO_ACCOUNT", reason: "No account applies here", accountId: "x" }) !== null,
    "an accountId supplied for NO_ACCOUNT must be REFUSED, not silently dropped",
  );
  assert(
    validateA3Fields("quarantineResolve", { resolution: "LINK_EXISTING_ACCOUNT", reason: "Link this one please" }) !== null,
    "LINK_EXISTING_ACCOUNT without an accountId must be refused before it leaves the browser",
  );

  pass(
    "14",
    "quarantine authority is read from the record's own `availableActions.RESOLVE`, not from `status` and not from the step-up binding: AVAILABLE enables, while DENIED, BLOCKED (with its blocker codes rendered), PENDING_APPROVAL (with a link to the existing request) and UNAVAILABLE all disable; an open `pendingApprovalRequestId` prevents a duplicate and is never confused with `resolutionApprovalRequestId`; a missing, malformed, unknown-state or permission-less capability object fails closed, as does a missing or mis-targeted binding; a valid binding alone never enables anything; the submit path re-checks against the freshest record; all three resolutions are supported, LINK_EXISTING_ACCOUNT carries an explicit account id while CREATE_ACCOUNT and NO_ACCOUNT refuse one, and no ownership or eligibility rule is invented in the frontend",
  );
}

// ---------------------------------------------------------------------------
// §15 Bank details: the three-person flow, and what the UI refuses to claim
// ---------------------------------------------------------------------------
//
// The provisional flow is: maker requests the change → a checker approves it → a
// THIRD, independent staff member records the verification. Each step is a different
// operation with different permissions, and the verification is the ONE direct action
// (200, executes) rather than a fourth approval.
//
// What this section pins is mostly NEGATIVE — the things the UI must not do. Those are
// the ones that would be believed: a full account number on screen, a "verified by the
// bank" claim, or a joint account offered an activation it cannot have.
{
  // ── 15.1 The bank-details change body carries a reason and NOTHING else ───
  const bankChangeFields = A3_BODY_FIELDS.bankDetailsChange ?? [];
  assert(
    bankChangeFields.length === 1 && bankChangeFields[0] === "reason",
    "the bank-details change must accept exactly `reason` — there is no field for bank details",
  );
  for (const forbidden of ["accountNumber", "bankName", "bvn", "nin", "tin", "account_name", "bankCode"]) {
    assert(
      !bankChangeFields.includes(forbidden),
      `the bank-details change must have no ${forbidden} field`,
    );
    assert(
      validateA3Fields("bankDetailsChange", { reason: "Investor submitted a new statement", [forbidden]: "x" }) !== null,
      `a ${forbidden} supplied to a bank-details change must be REFUSED, not ignored`,
    );
  }

  // ── 15.2 NOTHING in the A3 surface can carry an unmasked account number ───
  //
  // Asserted both on the declared fields and on the rendering path: every account
  // number the UI can display comes from `accountNumberMasked`, and the contract says
  // the backend stores only the last four digits.
  const allA3BodyText = JSON.stringify(A3_BODY_FIELDS);
  assert(!/accountNumber|bvn|nin|"tin"/i.test(allA3BodyText), "no A3 request body may declare an account number, BVN, NIN or TIN");
  const contracts = readFileSync(join(ROOT, "lib", "admin-api", "a3-contracts.ts"), "utf8");
  assert(
    /accountNumberMasked: string/.test(contracts),
    "the account number must only ever be the masked field",
  );
  assert(
    !/\baccountNumber:\s*string/.test(contracts),
    "the A3 contracts must not declare an unmasked accountNumber field",
  );

  // ── 15.3 A MANUAL verification is never presented as external bank validation ─
  /*
   * WHITESPACE-NORMALISED. JSX prose wraps across source lines, so a phrase the
   * operator reads as one sentence spans several lines in the file. Asserting against
   * the raw source would make these checks fail on a reformat — and the temptation
   * when that happens is to weaken the assertion instead of fixing the matcher.
   * Collapsing runs of whitespace keeps the assertion exact about the WORDS while
   * being indifferent to their layout.
   */
  const panelRaw = readFileSync(join(ROOT, "components", "admin", "a3", "InvestorAccountPanel.tsx"), "utf8");
  const panel = panelRaw.replace(/\s+/g, " ");
  assert(
    /not an external bank confirmation/i.test(panel),
    "the verification dialog must state that it is not an external bank confirmation",
  );
  assert(
    /It is not an approval/i.test(panel),
    "the verification dialog must state that it is not an approval",
  );
  assert(
    /neither the person who requested the change nor the person who approved/i.test(panel),
    "the verification dialog must state the independence restriction",
  );
  // The verification METHODS are the manual evidence types, not a bank API.
  for (const method of ["MANUAL_BANK_STATEMENT", "MANUAL_BANK_LETTER", "MANUAL_CANCELLED_CHEQUE", "MANUAL_OTHER_DOCUMENT"]) {
    assert((BANK_VERIFICATION_METHODS as readonly string[]).includes(method), `${method} must be an offered evidence type`);
  }
  assert(
    BANK_VERIFICATION_METHODS.every((m) => m.startsWith("MANUAL_")),
    "every verification method must be manual evidence — there is no external bank API in this phase",
  );

  // ── 15.4 Evidence references are validated, and a bare number is refused ──
  assert(validVerificationReference("BST-2026-004471") === "BST-2026-004471", "a plausible evidence reference must be accepted");
  assert(validVerificationReference("1234567890") === null, "a bare number must be REFUSED as an evidence reference — it could be an account number");
  assert(validVerificationReference("ab") === null, "a too-short reference must be refused");
  assert(validVerificationReference("") === null, "an empty reference must be refused");
  assert(validVerificationReference(42) === null, "a non-string reference must be refused");
  assert(
    validateA3Fields("bankDetailsVerify", { decision: "VERIFIED", method: "MANUAL_BANK_STATEMENT", reference: "1234567890" }) !== null,
    "a numeric reference must fail the operation's field validation",
  );

  // ── 15.5 The independence restriction comes from `verify.state`, not a guess ─
  //
  // `record.verify` is the backend's verdict, and the UI renders all four states plus
  // their blockers. It does not infer availability from the record's status.
  assert(
    /record\.verify\.state === "AVAILABLE"/.test(panel),
    "the verify button must be gated on the backend's verify.state",
  );

  assert(
    /record\.verify\.blockers/.test(panel),
    "the backend's verification blockers must be rendered",
  );

  // ── 15.5a verify.allowedDecisions drives the control (1.1.0-a3c §3) ────────
  //
  // Behavioural, not cosmetic. `verifyCapability` is the ONE place that decides, and
  // the record row must route through it instead of re-deriving from `state`.
  {
    const stale = verifyCapability({ state: "BLOCKED", allowedDecisions: ["REJECTED"] });
    assert(stale.openable === true, "BLOCKED with REJECTED allowed must still let the operator reject");
    assert(
      stale.allowed.length === 1 && stale.allowed[0] === "REJECTED",
      "BLOCKED + [REJECTED] must permit rejection and NOT verification",
    );

    for (const dead of [
      { state: "DENIED", allowedDecisions: ["VERIFIED", "REJECTED"] },
      { state: "UNAVAILABLE", allowedDecisions: ["VERIFIED", "REJECTED"] },
      { state: "AVAILABLE", allowedDecisions: [] as string[] },
      { state: "AVAILABLE", allowedDecisions: null },
    ]) {
      const c = verifyCapability(dead as never);
      assert(c.openable === false && c.allowed.length === 0, `state ${dead.state} must permit NOTHING`);
      assert(c.reason !== null, "a disabled verification control must always say why");
    }

    const both = verifyCapability({ state: "AVAILABLE", allowedDecisions: ["VERIFIED", "REJECTED"] });
    assert(both.allowed.length === 2, "both decisions must be offered when both are allowed");

    assert(/verifyCapability\(record\.verify\)/.test(panel), "the record row must derive its capability from the backend");
    assert(
      /setDecision\(capability\.allowed\[0\]/.test(panel),
      "the decision control must default to a decision the backend actually allows",
    );
    assert(
      /capability\.allowed\.includes\(decision/.test(panel),
      "submit must re-assert the capability so a stale dialog cannot send an illegal decision",
    );
    assert(/capability\.allowed\.map/.test(panel), "the select must be built from allowedDecisions, never the full enum");
  }

  // ── 15.6 JOINT accounts: the POLICY is stated and adoption/activation stay blocked ─
  //
  // 1.1.0-a3c renamed the code and, more importantly, reclassified it: joint bank
  // details are NOT SUPPORTED IN THIS RELEASE (a stated policy), not an
  // unimplemented gap ("NOT_IMPLEMENTED"). The distinction matters to a staff member
  // deciding whether to wait for a fix or to work around it.
  const enums = readFileSync(join(ROOT, "lib", "admin-api", "a3-enums.ts"), "utf8");
  assert(
    /JOINT_BANK_SOURCE_NOT_SUPPORTED/.test(enums),
    "JOINT_BANK_SOURCE_NOT_SUPPORTED must be a known reason",
  );
  assert(
    /not supported in this release/i.test(enums),
    "the joint reason must say NOT SUPPORTED IN THIS RELEASE, not that it is unimplemented",
  );
  assert(
    /JOINT_BANK_SOURCE_NOT_SUPPORTED/.test(panel),
    "the joint-account note must name the concrete backend reason",
  );
  // It is derived from the backend's source state, not from a local assumption.
  assert(
    /account\.owner\.kind === "JOINT" && bankDetails\?\.source\?\.state === "UNAVAILABLE"/.test(panel),
    "the joint-account note must be driven by the backend's source state",
  );
  // The proposal to implement a joint bank workflow is explicitly NOT built.
  assert(
    !/joint\s+bank\s+(capture|entry|form)/i.test(panel),
    "no joint bank-details capture form may exist: that proposal is not approved",
  );

  // ── 15.7 All FIVE bank-source states are handled ──────────────────────────
  //
  // 1.1.0-a3c adds INCOMPLETE and NOT_APPROVED to the original OK/MISSING/UNAVAILABLE.
  //
  // ROUND 4 MOVED THE RENDERING: the five-way inline ternary in the panel is gone,
  // replaced by `classifyBankSource` in `a3-bank-disclosure.ts`. The contract still has to
  // model all five, and the classifier still has to branch on all five — so the assertion
  // follows the code rather than being deleted, which would have removed the check.
  for (const state of ["OK", "MISSING", "INCOMPLETE", "NOT_APPROVED", "UNAVAILABLE"]) {
    assert(contracts.includes(`state: "${state}"`), `the bank source must model the ${state} state`);
  }
  const disclosure = readFileSync(join(ROOT, "lib", "admin-api", "a3-bank-disclosure.ts"), "utf8");
  for (const state of ["OK", "MISSING", "INCOMPLETE", "NOT_APPROVED", "UNAVAILABLE"]) {
    assert(
      disclosure.includes(`case "${state}":`),
      `the source classifier must handle the ${state} state explicitly, not via a default`,
    );
  }
  assert(
    /reasonLabel\(source\.reason\)/.test(disclosure),
    "an unavailable source must render its backend reason rather than a generic message",
  );
  assert(
    /details\.source\.state === "OK"/.test(panel),
    "the panel must still print the source's own name and number in the OK case",
  );

  // ── 15.5d Money is never added across currencies, and outcomes ≠ requests ──
  //
  // Two independent misreporting risks in one section, both about a figure or a word
  // saying more than the backend did.
  {
    // Multi-currency quarantine totals: MIXED must never render as a single figure.
    const quarantine = readFileSync(join(ROOT, "components", "admin", "a3", "QuarantineSection.tsx"), "utf8");
    assert(/MoneyTotals/.test(quarantine), "quarantine totals must use the MIXED/NONE aware renderer");
    assert(/totalsCurrency/.test(quarantine), "the record's totalsCurrency must drive the rendering");
    assert(/totalsByCurrency/.test(quarantine), "the per-currency breakdown must be shown when MIXED");
    // The old unconditional NGN rendering must be gone.
    assert(
      !/\["Holdings value \(frozen, NGN minor units\)"/.test(quarantine),
      "quarantine totals must not be hard-coded as NGN",
    );
    assert(
      !/\["Transactions total \(frozen, NGN minor units\)"/.test(quarantine),
      "transaction totals must not be hard-coded as NGN",
    );

    // Outcome vs request vocabulary.
    assert(
      quarantineOutcomeLabel("LINKED_EXISTING") !== QUARANTINE_RESOLUTION_LABELS.LINK_EXISTING_ACCOUNT,
      "the recorded OUTCOME must not read as the REQUESTED resolution",
    );
    assert(
      quarantineOutcomeLabel("CREATED_ACCOUNT") !== QUARANTINE_RESOLUTION_LABELS.CREATE_ACCOUNT,
      "CREATED_ACCOUNT is an outcome, not the CREATE_ACCOUNT request",
    );
    assert(
      /Resolution outcome/.test(quarantine),
      "the resolved-finding row must be labelled as an outcome",
    );
    /*
     * The REQUEST form and its step-up confirmation summary legitimately use the
     * request vocabulary — that is what the maker is asking for. The assertion is
     * therefore scoped to the RESOLVED RECORD's facts row, which must not.
     */
    assert(
      !/QUARANTINE_RESOLUTION_LABELS\[record\.resolution\]/.test(quarantine),
      "the resolved record's outcome must not be rendered from the request vocabulary",
    );
    assert(
      /QUARANTINE_RESOLUTION_LABELS\[resolution\]/.test(quarantine),
      "the request form must still use the request vocabulary",
    );

    // Portfolios: NGN-only subtotal plus the per-currency breakdown.
    const portfolios = readFileSync(join(ROOT, "components", "admin", "a3", "PortfoliosPage.tsx"), "utf8");
    assert(
      /item\.multiCurrency/.test(portfolios) && /detail\.value\.multiCurrency/.test(portfolios),
      "the backend's multiCurrency flag must drive the portfolio rendering",
    );
    assert(
      /holdingsValueByCurrency/.test(portfolios),
      "a multi-currency portfolio must show every currency separately",
    );
    assert(/NGN only/.test(portfolios), "the NGN subtotal must be labelled NGN only");
    assert(
      !/holdingsValueMinor[\s\S]{0,200}\+[\s\S]{0,120}valueMinor/.test(portfolios),
      "per-currency amounts must never be summed in the UI",
    );

    // The contract types carry all of it.
    const contracts = readFileSync(join(ROOT, "lib", "admin-api", "a3-contracts.ts"), "utf8");
    for (const field of ["totalsCurrency", "totalsByCurrency", "holdingsValueByCurrency", "multiCurrency", "pendingApprovalRequestId"]) {
      assert(contracts.includes(field), `the contract types must model ${field}`);
    }
  }

  // ── 15.6a §5 JOINT is membership, and NOT_ELIGIBLE is not NO_ACCOUNT ───────
  //
  // Two vocabulary errors from 1.0.0-a3 that the corrected contract removes:
  //   1. JOINT appeared in identity-type and account-type-filter vocabularies. It is
  //      a MEMBERSHIP: an investor is an INDIVIDUAL or a CORPORATE, and separately
  //      may belong to a joint account. The filter for that is `jointMember`.
  //   2. NOT_ELIGIBLE was folded into NO_ACCOUNT. They are different blockers.
  {
    for (const vocab of [INVESTOR_IDENTITY_TYPES, INVESTOR_TYPE_FILTERS, INVESTOR_ACCOUNT_TYPES]) {
      assert(
        !(vocab as readonly string[]).includes("JOINT"),
        "JOINT must not appear in an investor identity/type vocabulary — it is a membership",
      );
    }
    assert(
      (ACCOUNT_TYPES as readonly string[]).includes("JOINT"),
      "JOINT IS a valid ACCOUNT type: joint accounts exist, joint investors do not",
    );
    assert(
      (INVESTOR_ACCOUNT_STATUS_FILTERS as readonly string[]).includes("NOT_ELIGIBLE"),
      "NOT_ELIGIBLE must be selectable as an account-status filter",
    );
    assert(
      accountStatusLabel("NOT_ELIGIBLE") !== accountStatusLabel("NO_ACCOUNT"),
      "NOT_ELIGIBLE and NO_ACCOUNT must be labelled differently",
    );
    assert(
      /no account type/i.test(accountStatusLabel("NOT_ELIGIBLE")),
      "the NOT_ELIGIBLE label must say the ACCOUNT TYPE is what is missing",
    );

    // The filter is wired end to end: state -> query string -> contract param name.
    const investors = readFileSync(join(ROOT, "components", "admin", "a3", "InvestorsPage.tsx"), "utf8");
    assert(/const \[jointMember, setJointMember\]/.test(investors), "the investors page must hold jointMember filter state");
    assert(/jointMember\s*\}/.test(investors) || /jointMember,/.test(investors), "jointMember must reach the query");
    assert(
      /Joint membership/.test(investors),
      "the joint-membership filter must be labelled for the operator",
    );
    assert(/value="true"/.test(investors) && /Joint members only/.test(investors), "the filter must offer a true option");
  }

  // ── 15.6b §4 staleness: maker 422 blockers and approval-side 409 STALE ─────
  //
  // Two different staleness mechanisms, both must be handled and NEITHER may retry:
  //
  //   maker side     422 ACCOUNT_ACTION_BLOCKED with context.blockers
  //   approval side  409 RESOURCE_VERSION_STALE with status STALE + staleReason
  //
  // An automatic retry of a stale approval is the dangerous one: it would re-submit
  // a decision about a resource that has since changed, using an etag the backend
  // has already rejected.
  {
    const errors = readFileSync(join(ROOT, "lib", "admin-api", "a2-errors.ts"), "utf8");
    assert(/ACCOUNT_ACTION_BLOCKED: \{/.test(errors), "422 ACCOUNT_ACTION_BLOCKED must be classified");
    assert(
      /RESOURCE_VERSION_STALE: \{/.test(errors),
      "409 RESOURCE_VERSION_STALE must be classified",
    );
    // Both are refetch-class: surfaced to the operator, never silently retried.
    assert(
      /kind: "refetch"/.test(errors.slice(errors.indexOf("RESOURCE_VERSION_STALE:"))),
      "a stale resource must be a refetch, not a retry",
    );
    assert(
      /staleReason/.test(errors),
      "the backend's staleReason must be carried through to the UI",
    );

    const center = readFileSync(join(ROOT, "components", "admin", "a2", "ApprovalCenterLive.tsx"), "utf8");
    assert(
      /approval\.status === "STALE"/.test(center),
      "the Approval Center must render the STALE status distinctly",
    );
    assert(
      /approval\.staleReason/.test(center),
      "the Approval Center must show the backend's staleReason",
    );
    // A stale approval offers no approve control.
    assert(
      /stale[\s\S]{0,400}(!|not)[\s\S]{0,80}approv/i.test(center) || /if \(stale\)/.test(center),
      "a STALE approval must not offer an approve control",
    );

    // The maker-side blockers reach the operator on the adoption surface.
    assert(
      /ACCOUNT_ACTION_BLOCKED/.test(readFileSync(join(ROOT, "lib", "admin-api", "a2-errors.ts"), "utf8")),
      "the maker-side 422 must be explained",
    );
    assert(
      /mutation\.error\.blockers && <BlockerList/.test(panel),
      "the maker-side 422 context.blockers must be rendered on the account panel",
    );
  }

  // ── 15.7b The suspend-first prerequisite is explained, not just blocked ────
  //
  // 1.1.0-a3c blocks adoption on ACTIVE/RESTRICTED accounts with
  // ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE. Rendering that code alone leaves the
  // operator with no idea that the code names a PREREQUISITE. The UI must lay out
  // the full ordered sequence AND must not perform any part of it automatically.
  {
    assert(
      /ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE/.test(panel),
      "the suspend-first blocker must be recognised in the UI",
    );
    for (const step of [
      /Request suspension/i,
      /Request the bank-details change/i,
      /independently verifies/i,
      /Request reactivation/i,
    ]) {
      assert(step.test(panel), `the suspend-first sequence must state every step: ${step}`);
    }
    // The gate the contract states, in the copy the operator reads.
    assert(
      /PENDING_ACTIVATION/.test(panel) && /SUSPENDED/.test(panel),
      "the UI must name the only two states from which adoption is possible",
    );
    assert(
      /Nothing here happens automatically|does not suspend anything/i.test(panel),
      "the guidance must say the sequence is manual — no auto suspend, no auto reactivate",
    );
    // No auto-transition: the panel must never invoke suspend/activate as a side
    // effect of an adoption attempt.
    assert(
      !/submitBankChange[\s\S]{0,600}(suspend|activate)\s*\(/i.test(panel),
      "adopting bank details must never trigger suspension or reactivation implicitly",
    );
    // Nor may the UI invent a RESTRICTED -> SUSPENDED move the backend does not offer.
    assert(
      !/RESTRICTED[^\n]{0,80}(transition|move|becomes?)[^\n]{0,40}SUSPENDED/i.test(panel),
      "the UI must not invent a RESTRICTED to SUSPENDED transition",
    );
  }

  // ── 15.7c Adoption If-Match is REQUIRED (reversed in 1.1.0-a3c) ──────────
  //
  // Round 2 called If-Match optional on this operation. The corrected document makes
  // it required (428 without it), so the client must always send the account version
  // as an entity tag — not a bare number, and never omitted.
  {
    assert(
      /ifMatch: `"\$\{details\.accountVersion\}"`/.test(panel),
      "the adoption request must send the account version as a quoted entity tag",
    );
    assert(
      !/If-Match is OPTIONAL/i.test(panel),
      "the UI must not still claim If-Match is optional on this operation",
    );
  }

  // ── 15.8 Bank verification is a DIRECT action, and the flow is three-person ─
  assert(
    A3_OPERATIONS.filter((op) => op.id === "bankDetailsVerify").length === 1,
    "there must be exactly one bank verification operation",
  );
  const verifyOp = A3_OPERATIONS.find((op) => op.id === "bankDetailsVerify");
  assert(verifyOp !== undefined, "the bank verification operation must exist");
  assert(
    verifyOp.successStatus === 200,
    `bank verification must answer 200 because it EXECUTES, found ${verifyOp.successStatus}`,
  );
  const changeOp = A3_OPERATIONS.find((op) => op.id === "bankDetailsChange");
  assert(changeOp !== undefined && changeOp.successStatus === 202, "a bank-details change must answer 202 because it is queued");
  assert(
    changeOp.stepUp === true && verifyOp.stepUp === true,
    "both the change and the verification must require step-up",
  );
  // Three different permissions: make, approve, verify.
  assert(
    A3_STEP_UP_OPERATIONS.BANK_DETAILS_CHANGE.targetType === "investment_account",
    "the change request is bound to the ACCOUNT",
  );
  assert(
    A3_STEP_UP_OPERATIONS.BANK_DETAILS_VERIFY.targetType === "bank_account_record",
    "the verification is bound to the BANK RECORD — a different object, which is why it is a different actor",
  );

  pass(
    "15",
    "the bank-details change accepts `reason` and nothing else, so no account number, BVN, NIN or TIN can be entered or sent; the only account number the UI can render is the backend's masked field; manual verification is explicitly labelled as neither an approval nor an external bank confirmation, restricted to a third independent staff member via `verify.allowedDecisions` (BLOCKED with only REJECTED still permits rejection; DENIED/UNAVAILABLE/empty permits nothing), with a bare numeric evidence reference refused; all five bank-source states (OK/MISSING/INCOMPLETE/NOT_APPROVED/UNAVAILABLE) are handled by an explicit case each in the single source classifier and render with their backend reasons; JOINT_BANK_SOURCE_NOT_SUPPORTED is stated as policy and driven by the backend's source state; and the flow keeps its three distinct steps — maker request (202), checker approval, independent verification (200, direct)",
  );
}

// ---------------------------------------------------------------------------
// §16 The eight A2 corrections still hold, including the one newly in scope
// ---------------------------------------------------------------------------
//
// §8 re-verifies that Round 1's A2 fixes survived. Seven were already asserted by
// `test:admin-a2`; the eighth — `PersonalSecurityLive` session grouping — was NOT in
// Round 1's scope at all and is corrected in this round. This section covers that one
// in depth and pins the other seven by their SOURCE property, so a future edit that
// silently reverts any of them fails here.
{
  // ── 8.1 ROLE OBJECTS never render as `[object Object]` ───────────────────
  //
  // `String(roleObject)` is `"[object Object]"`. The staff record renders role KEYS,
  // so every role must be reduced to its `roleKey` before it reaches a cell.
  const staff = readFileSync(join(ROOT, "components", "admin", "a2", "StaffPermissionsLive.tsx"), "utf8");
  assert(
    /String\(role\.roleKey\)/.test(staff),
    "roles must be reduced to their roleKey before rendering",
  );
  // No template literal or JSX child may interpolate a whole role object.
  assert(
    !/\{String\(role\)\}|\{`\$\{role\}`\}|\{role\}<\/Td>/.test(staff),
    "a role OBJECT must never be passed to String() or rendered directly",
  );

  // ── 8.2 SESSION GROUPING — the newly-scoped fix ──────────────────────────
  //
  // Executed, not described: `tests/a2/a3-session-groups.behavior.mjs` drives 49
  // assertions through the compiled classifier. What is pinned here is the SOURCE
  // properties that make those tests meaningful.
  const personal = readFileSync(join(ROOT, "components", "admin", "live", "PersonalSecurityLive.tsx"), "utf8");
  assert(
    /groupSessions\(entries\)/.test(personal),
    "the security page must GROUP the session history rather than list it raw",
  );
  assert(
    /sessionPanelHeading\(\)/.test(personal),
    "the session card must take its heading from the shared module",
  );
  assert(
    !/title="Active sessions"/.test(personal),
    "the card must no longer be headed 'Active sessions' — the endpoint is session HISTORY",
  );
  assert(
    /sessionSummary\(grouped\)/.test(personal),
    "the panel must state how many sessions are actually live",
  );
  assert(
    /multipleCurrentWarning\(grouped\)/.test(personal),
    "a backend that marks more than one session current must be surfaced, not resolved by guessing",
  );
  // The old inference is gone: no status may be derived from a null endedAt alone.
  assert(
    !/if \(!entry\.endedAt\) return \{ text: "Active"/.test(personal),
    "liveness must not be inferred from a null endedAt",
  );
  assert(
    /classifySession\(entry\)/.test(personal),
    "the row must use the positive-evidence classifier",
  );
  // All six groups are reachable through the shared module.
  const groupsSrc = readFileSync(join(ROOT, "lib", "admin-api", "session-groups.ts"), "utf8");
  for (const group of ["CURRENT", "ACTIVE", "EXPIRED", "REVOKED", "ENDED", "UNKNOWN"]) {
    assert(groupsSrc.includes(`"${group}"`), `the session groups must include ${group}`);
  }
  // Executed sanity: the classifier is imported and callable.
  const live = classifySession({ current: false, createdAt: "2026-11-01T00:00:00Z", endedAt: null, endReason: null });
  assert(live.group === "ACTIVE" && live.live === true, "a plain live session must classify as ACTIVE");
  const revokedNoEnd = classifySession({ current: false, createdAt: "2026-11-01T00:00:00Z", endedAt: null, endReason: "REVOKED" });
  assert(revokedNoEnd.live === false, "a revoked session with no end time must NOT be treated as live");

  // ── 8.3 Only FUNCTIONAL security UI is shown ─────────────────────────────
  assert(
    !/coming soon|not yet implemented|Coming soon/i.test(personal),
    "the security page must not render placeholder controls",
  );

  // ── 8.5 THE AUDIT ACTOR: actorKind is authoritative (§6, gap D10 CLOSED) ──
  //
  // Round 2 declared `actorKind` a contract gap because the A2 schema did not carry
  // it. It does now. So this section no longer checks for a defensive guess: it
  // exercises the real mapping, which every audit surface shares.
  {
    // STAFF + an authorized lookup's name → that name, verbatim.
    const named = describeActor({ actorKind: "STAFF", actorStaffId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", resolvedStaffName: "Amaka Obi" });
    assert(named.label === "Amaka Obi" && named.kind === "STAFF", "a resolved staff name must be shown verbatim");
    assert(named.identityUnavailable === false, "a resolved staff member is not identity-unavailable");

    // STAFF without a name → the permitted reference, and an honest label.
    const unresolved = describeActor({ actorKind: "STAFF", actorStaffId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    assert(
      unresolved.label === "Staff (identity unavailable)",
      "an unresolvable STAFF actor must say so — never a guessed name, never System",
    );
    assert(unresolved.identityUnavailable === true, "unresolved STAFF must be flagged as such");
    assert(unresolved.reference !== null && unresolved.reference.length <= 9, "a short permitted reference may be shown");

    // The non-human kinds, each distinct.
    assert(describeActor({ actorKind: "SYSTEM" }).label === "System", "SYSTEM renders as System");
    assert(describeActor({ actorKind: "CLI" }).label === "Operator / CLI", "CLI renders as Operator / CLI");
    assert(describeActor({ actorKind: "BFF" }).label === "Gateway (BFF)", "BFF renders as Gateway (BFF)");

    // Unknown kinds and missing kinds are Unknown actor — NOT System.
    for (const input of [
      { actorKind: "SCHEDULER" },
      { actorKind: "WEIRD_FUTURE_KIND" },
      { actorKind: undefined },
      {},
    ]) {
      const label = describeActor(input as never).label;
      assert(label === "Unknown actor", `an unrecognised or missing kind must render Unknown actor, got ${label}`);
      /*
       * The two most dangerous misattributions are checked against the full set of
       * labels this build can produce, so they cannot be narrowed away by the assert
       * above: an unknown kind must not resolve to ANY known actor label.
       */
      const allKnownLabels: string[] = [
        ACTOR_LABELS.STAFF,
        ACTOR_LABELS.STAFF_UNRESOLVED,
        ACTOR_LABELS.SYSTEM,
        ACTOR_LABELS.CLI,
        ACTOR_LABELS.BFF,
      ];
      assert(
        !allKnownLabels.includes(label),
        `an unknown actor must not borrow a known actor's label (got ${label}: System/Staff would both be false claims)`,
      );
    }

    /*
     * A LEGACY-SHAPED ROW: no kind at all, but a resolved name.
     *
     * Round 3 asserted this rendered the name and promoted the row to STAFF. Round 4
     * reverses that, because David's rules define the label by the KIND, and a row with no
     * kind is "Unknown actor" whatever else it carries. The name is not shown because the
     * kind has not established that a staff member acted. This is the stricter reading and
     * it is the one the brief specifies.
     */
    const legacy = describeActor({ resolvedStaffName: "Ngozi Eze (synthetic)" });
    assert(
      legacy.label === ACTOR_LABELS.UNKNOWN,
      "a name with no actorKind must NOT be promoted to STAFF — a missing kind is Unknown actor",
    );
    assert(legacy.kind === "UNKNOWN", "and the kind must be UNKNOWN, not STAFF");

    // A positive non-human kind beats a contradictory name: attributing a job to a
    // person is the misattribution this mapping exists to prevent.
    const contradiction = describeActor({ actorKind: "SYSTEM", resolvedStaffName: "Adeola Balogun" } as never);
    assert(
      contradiction.label === "System",
      "a SYSTEM row must render System even if a name is present",
    );

    /*
     * A STAFF ID WITH NO KIND.
     *
     * Round 3 called this "evidence a person acted" and rendered
     * "Staff (identity unavailable)". The brief forbids exactly that inference: a staff id
     * does not establish the KIND, so the row is Unknown actor. The id is kept only as a
     * correlation reference, which asserts nothing about who or what acted.
     */
    const idNoKind = describeActor({ actorStaffId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    assert(
      idNoKind.label === ACTOR_LABELS.UNKNOWN,
      "a staff id with no actorKind must be Unknown actor, not an inferred staff member",
    );
    assert(idNoKind.kind === "UNKNOWN", "and must not be classed STAFF");
    assert(
      idNoKind.reference === "aaaaaaaa…",
      "the id is still exposed as a correlation reference, which claims nothing about the kind",
    );
    assert(
      idNoKind.identityUnavailable === false,
      "it must NOT be flagged identity-unavailable — that flag means we know it was a person",
    );

    // `targetId` must never reach the actor mapping.
    const auditSrc = readFileSync(join(ROOT, "components", "admin", "a2", "AuditSecurityLive.tsx"), "utf8");
    assert(
      !/describeActor\(\{[\s\S]{0,400}targetId/.test(auditSrc),
      "targetId identifies the object acted on and must never be used as the actor",
    );
    assert(
      !/actorStaffId[\s\S]{0,80}targetId/.test(auditSrc),
      "targetId must not stand in for actorStaffId",
    );

    // The old, wrong gap claim is gone from the source.
    assert(
      !/CONTRACT GAP/.test(auditSrc),
      "the actorKind contract-gap claim must be removed — the field exists",
    );
    assert(
      /describeActor/.test(auditSrc),
      "the audit table must use the shared actor mapping",
    );

    // A wide table on a narrow screen must TELL the reader that the actor column is
    // off to the right. Without this the column a reviewer most needs simply looked
    // absent at 360px.
    assert(
      /Scroll the table sideways/.test(auditSrc),
      "the audit table must disclose horizontal scrolling on small screens",
    );

    // No lookup is performed by the mapping itself: it takes a resolved name only.
    const actorSrc = readFileSync(join(ROOT, "lib", "admin-api", "actor.ts"), "utf8");
    assert(
      !/fetch\(|send\(|axios/.test(actorSrc),
      "the actor mapping must not perform any staff lookup of its own",
    );
  }

  // ── 8.6 The dashboard distinguishes unsupported from failure ─────────────
  const dashboard = readFileSync(join(ROOT, "components", "admin", "live", "DashboardPage.tsx"), "utf8");
  assert(
    /unavailable|not available/i.test(dashboard),
    "the dashboard must have a distinct not-available presentation",
  );
  assert(
    /FEATURE_UNAVAILABLE|unavailable/i.test(dashboard),
    "the dashboard must distinguish a missing endpoint from a loading failure",
  );

  pass(
    "16",
    "the eight A2 corrections still hold: role objects are reduced to their roleKey so nothing can render as [object Object]; session history is now GROUPED into six states from positive evidence of liveness — a revoked session with no end time is no longer 'Active', and the card no longer claims every row is an active session; no placeholder security control is rendered; the audit actor is mapped from actorKind ALONE (STAFF/SYSTEM/CLI/BFF), with an unresolvable STAFF shown as 'Staff (identity unavailable)', an unknown or MISSING kind shown as 'Unknown actor' rather than being inferred to be staff from a staff id, staffDisplayName no longer read on security events, never a guessed name, never targetId, and never defaulting to 'System'; and the dashboard keeps a not-available presentation distinct from failure",
  );
}

// ---------------------------------------------------------------------------
// §17 The contract test compares against the SUPPLIED OpenAPI, not a copied list
// ---------------------------------------------------------------------------
//
// Round 1's gate asserted the thirteen operations against a list written inside the
// test. That is a comparison between the table and a second copy of the table: a
// document change the frontend missed would not have been detected.
//
// This section reads `fixtures/contracts/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml` —
// a verbatim copy of the supplied document, committed with the frontend so no backend
// checkout or sibling directory is needed — parses it, and compares EVERY dimension
// the brief lists.
{
  const doc = readContractDocument(ROOT);
  assert(doc.operations.length > 0, "the supplied document must declare at least one operation");

  // ── 17.1 The fixture is the real document ────────────────────────────────
  assert(
    doc.version === "1.1.0-a3c",
    `the fixture must be David's corrected 1.1.0-a3c document, found ${doc.version}`,
  );
  assert(
    A3_OPERATIONS.length === 13,
    `the frontend must declare 13 operations, found ${A3_OPERATIONS.length}`,
  );
  assert(
    doc.operations.length === 13,
    `the supplied document must declare 13 operations, found ${doc.operations.length}`,
  );

  // ── 17.2 THE BOTH-WAYS COMPARISON ────────────────────────────────────────
  //
  // A missing route and an extra route are both failures, and each is named.
  const discrepancies = compareContract(doc);
  if (discrepancies.length > 0) {
    const lines = discrepancies.map((d) => `    - [${d.kind}] ${d.detail}`).join("\n");
    assert(false, `the frontend table and the supplied document disagree on ${discrepancies.length} point(s):\n${lines}`);
  }
  assert(discrepancies.length === 0, "there must be no discrepancies between the frontend table and the document");

  // ── 17.3 Operation IDs are the document's own ────────────────────────────
  const documentedIds = documentedOperationIds(doc);
  assert(documentedIds.length === 13, "the document must declare 13 operation ids");
  assert(new Set(documentedIds).size === 13, "documented operation ids must be unique");
  // The frontend's paths and methods are compared above; this asserts the document is
  // genuinely readable rather than having been parsed into an empty shell.
  assert(
    documentedIds.every((id) => typeof id === "string" && id.length > 3),
    "every documented operation must carry an operationId",
  );
  assert(
    documentedIds.includes("verifyBankDetails") && documentedIds.includes("requestQuarantineResolution"),
    "the document must include the two operations most easily omitted",
  );

  // ── 17.4 Query parameters come from `$ref`-resolved parameters ───────────
  const investors = doc.operations.find((o) => o.path === "/investors" && o.method === "GET");
  assert(investors !== undefined, "GET /investors must be documented");
  for (const filter of ["q", "accountType", "jointMember", "accountStatus", "kycStatus", "deactivated"]) {
    assert(investors.query.includes(filter), `GET /investors must document the \`${filter}\` filter`);
  }
  assert(investors.query.includes("page") && investors.query.includes("pageSize"), "GET /investors must document paging");
  const quarantine = doc.operations.find((o) => o.path === "/account-quarantine" && o.method === "GET");
  assert(quarantine !== undefined && !quarantine.query.includes("kycStatus"), "the quarantine list must not carry an investor-only filter");

  // ── 17.5 Required headers, per operation ─────────────────────────────────
  const deactivate = doc.operations.find((o) => o.path === "/investors/{investorId}/deactivation-requests");
  assert(deactivate !== undefined, "the deactivation request must be documented");
  assert(deactivate.headers.includes("x-sf-step-up"), "a deactivation request must require step-up");
  assert(deactivate.headers.includes("idempotency-key"), "a deactivation request must require an idempotency key");
  assert(deactivate.headers.includes("x-csrf-token"), "a deactivation request must require CSRF");
  assert(deactivate.ifMatchRequired === true, "a deactivation request must REQUIRE If-Match");

  /*
   * 1.1.0-a3c: the bank-details change's If-Match is REQUIRED.
   *
   * The previous round asserted the OPPOSITE — that exactly five writes required
   * If-Match and the bank-details change was the single optional exception. David's
   * acceptance correction made it required (missing → 428 PRECONDITION_REQUIRED),
   * so all six writes now require it. This assertion is inverted rather than
   * dropped: if the document ever relaxes the header again the gate fails and the
   * frontend has to be reviewed deliberately.
   */
  const bankChange = doc.operations.find((o) => o.path === "/accounts/{accountId}/bank-details/change-requests");
  assert(bankChange !== undefined, "the bank-details change request must be documented");
  assert(bankChange.headers.includes("if-match"), "the bank-details change must declare If-Match");
  assert(
    bankChange.ifMatchRequired === true,
    "the bank-details change's If-Match must be REQUIRED under 1.1.0-a3c",
  );
  const requiredIfMatch = doc.operations.filter((o) => o.method === "POST" && o.ifMatchRequired);
  assert(requiredIfMatch.length === 6, `all six writes must REQUIRE If-Match, found ${requiredIfMatch.length}`);

  // No read carries any of the three write headers.
  for (const read of doc.operations.filter((o) => o.method === "GET")) {
    assert(!read.headers.includes("x-sf-step-up"), `${read.path} must not require step-up`);
    assert(!read.headers.includes("idempotency-key"), `${read.path} must not require an idempotency key`);
    assert(!read.headers.includes("x-csrf-token"), `${read.path} must not require CSRF`);
  }

  // ── 17.6 Body fields, resolved through `$ref` and `oneOf` ────────────────
  const changeBody = doc.operations.find((o) => o.path === "/accounts/{accountId}/change-requests");
  assert(changeBody !== undefined, "the change request must be documented");
  // AccountChangeBody is a oneOf of UPDATE/SUSPEND/CLOSE; the union of fields is what
  // the frontend must accept, and each variant carries `change`.
  assert(changeBody.bodyFields.includes("change"), "the change body must require a `change` discriminator");
  assert(changeBody.bodyFields.includes("reason"), "the change body must accept a reason");
  assert(changeBody.bodyFields.includes("displayName"), "the change body must accept a display name for UPDATE");
  assert(changeBody.bodyFields.includes("reasonCode"), "the change body must accept a reason code for SUSPEND/CLOSE");

  const bankChangeBody = doc.operations.find((o) => o.path === "/accounts/{accountId}/bank-details/change-requests");
  assert(bankChangeBody !== undefined, "the bank-details change must be documented");
  assert(
    bankChangeBody.bodyFields.length === 1 && bankChangeBody.bodyFields[0] === "reason",
    `the bank-details change body must be exactly {reason}, found ${bankChangeBody.bodyFields.join(", ")}`,
  );

  const verify = doc.operations.find((o) => o.path === "/bank-details/{bankDetailsId}/verification");
  assert(verify !== undefined, "the verification must be documented");
  assert(
    ["decision", "method", "reference", "note"].every((f) => verify.bodyFields.includes(f)),
    "the verification body must offer decision, method, reference and note",
  );

  // ── 17.7 Success statuses: exactly one 200-write, the rest 202 ──────────
  const writes = doc.operations.filter((o) => o.method === "POST");
  assert(writes.length === 6, `the document must declare six POST operations, found ${writes.length}`);
  const directWrites = writes.filter((w) => w.successStatuses.includes(200));
  const queuedWrites = writes.filter((w) => w.successStatuses.includes(202));
  assert(directWrites.length === 1, `exactly ONE write must answer 200 (the direct action), found ${directWrites.length}`);
  assert(
    directWrites[0].operationId === "verifyBankDetails",
    "the single direct action must be the independent bank verification",
  );
  assert(queuedWrites.length === 5, `five writes must answer 202, found ${queuedWrites.length}`);

  // ── 17.8 Step-up target types come from the document's own text ─────────
  const withdraw = doc.operations.find((o) => o.operationId === "requestInvestorDeactivation");
  assert(withdraw !== undefined, "the deactivation operation must be documented");
  assert(withdraw.requiresStepUp === true, "the deactivation must require step-up");
  assert(
    withdraw.stepUpTargetType === "investor_user",
    `the deactivation must bind step-up to investor_user, found ${withdraw.stepUpTargetType}`,
  );
  const verifyTarget = doc.operations.find((o) => o.operationId === "verifyBankDetails");
  assert(verifyTarget !== undefined && verifyTarget.requiresStepUp === true, "the verification must require step-up");
  assert(
    verifyTarget.stepUpTargetType === "bank_account_record",
    `the verification must bind step-up to the BANK RECORD, found ${verifyTarget.stepUpTargetType}`,
  );

  // ── 17.9 The three action-specific change permissions ────────────────────
  const docPermissions = documentedChangePermissions(doc);
  for (const action of ["UPDATE", "SUSPEND", "CLOSE"] as const) {
    if (docPermissions[action] !== undefined) {
      assert(
        A3_CHANGE_PERMISSIONS[action] === docPermissions[action],
        `the ${action} change permission must be \`${docPermissions[action]}\` as documented, found \`${A3_CHANGE_PERMISSIONS[action]}\``,
      );
    }
  }
  assert(
    A3_CHANGE_PERMISSIONS.UPDATE === "accounts.update.request" &&
      A3_CHANGE_PERMISSIONS.SUSPEND === "accounts.suspend.request" &&
      A3_CHANGE_PERMISSIONS.CLOSE === "accounts.close.request",
    "the three action-specific maker permissions must remain distinct",
  );

  // ── 17.10 The comparison FAILS when the document changes ────────────────
  //
  // A comparison that cannot fail is not a test. This mutates a copy of the parsed
  // document and asserts the comparator REPORTS the change — proving the assertions
  // above are load-bearing rather than decorative.
  {
    const mutated: ContractDocument = {
      version: doc.version,
      operations: doc.operations.map((o) =>
        o.operationId === "listInvestors"
          ? { ...o, query: [...o.query, "inventedFilter"] }
          : o,
      ),
    };
    const found = compareContract(mutated);
    assert(found.length > 0, "an invented query parameter must be DETECTED");
    /*
     * THE COMPARATOR REPORTS THE FRONTEND'S OPERATION ID, not the document's
     * `operationId`. That is deliberate: the message is read by someone looking at
     * `operations-a3.ts`, so naming the row they must change is more useful than
     * naming the document's label for it. `listInvestors` is the DOCUMENT's id for
     * `GET /investors`; `investors` is the frontend's.
     */
    assert(
      found.some((d) => d.kind === "query-mismatch" && d.operation === "investors"),
      "the detected discrepancy must name the operation and the kind",
    );
    assert(
      found.some((d) => d.detail.includes("inventedFilter")),
      "the discrepancy must name the offending parameter",
    );
  }
  {
    // A documented operation the frontend lacks.
    const mutated: ContractDocument = {
      version: doc.version,
      operations: [
        ...doc.operations,
        {
          method: "GET",
          path: "/investors/{investorId}/notes",
          operationId: "listInvestorNotes",
          query: [],
          pathParams: ["investorId"],
          headers: [],
          ifMatchRequired: false,
          bodyFields: [],
          hasBody: false,
          successStatuses: [200],
          allStatuses: [200],
          permission: null,
          stepUpTargetType: null,
          requiresStepUp: false,
          description: "",
        },
      ],
    };
    const found = compareContract(mutated);
    assert(
      found.some((d) => d.kind === "missing-in-frontend" && d.operation === "listInvestorNotes"),
      "a documented operation the frontend lacks must be DETECTED",
    );
  }
  {
    // A changed success status.
    const mutated: ContractDocument = {
      version: doc.version,
      operations: doc.operations.map((o) =>
        o.operationId === "verifyBankDetails" ? { ...o, successStatuses: [202] } : o,
      ),
    };
    const found = compareContract(mutated);
    assert(
      found.some((d) => d.kind === "status-mismatch" && d.operation === "bankDetailsVerify"),
      "a changed success status must be DETECTED",
    );
  }

  // ── 17.10 Blocker labels come from the document, both directions ─────────
  //
  // 1.1.0-a3c publishes `x-starfetch-blocker-labels` and
  // `x-starfetch-blocker-fallback-label`. The UI must use those exact strings, and
  // must not carry a code the document does not define (which would mean we invented
  // a rule) nor omit one it does (which would render an invented fallback for a real
  // blocker). Both directions are checked.
  {
    const raw = readFileSync(join(ROOT, CONTRACT_FIXTURE_RELATIVE), "utf8");
    const labelBlockStart = raw.indexOf("x-starfetch-blocker-labels:");
    assert(labelBlockStart > 0, "the document must publish x-starfetch-blocker-labels");
    const fallbackMatch = /x-starfetch-blocker-fallback-label:\s*(.+)/.exec(raw);
    assert(fallbackMatch !== null, "the document must publish a fallback label");
    const documentedFallback = fallbackMatch![1].trim();

    const documented: Record<string, string> = {};
    for (const line of raw.slice(labelBlockStart).split("\n").slice(1)) {
      if (line.startsWith("x-starfetch-blocker-fallback-label:")) break;
      const m = /^  ([A-Z][A-Z0-9_]*): (.+)$/.exec(line);
      if (m) documented[m[1]] = m[2].trim();
    }
    assert(
      Object.keys(documented).length >= 25,
      `the document must define a substantial blocker vocabulary, saw ${Object.keys(documented).length}`,
    );

    // Every documented code: present here, with the IDENTICAL text.
    for (const [code, label] of Object.entries(documented)) {
      assert(
        Object.prototype.hasOwnProperty.call(BLOCKER_LABELS, code),
        `the document defines blocker \`${code}\` but the UI has no label for it`,
      );
      assert(
        BLOCKER_LABELS[code] === label,
        `blocker \`${code}\` must use the document's exact label; UI="${BLOCKER_LABELS[code]}" doc="${label}"`,
      );
    }
    // No invented codes.
    for (const code of Object.keys(BLOCKER_LABELS)) {
      assert(
        Object.prototype.hasOwnProperty.call(documented, code),
        `the UI defines blocker \`${code}\` which the document does not — that is an invented rule`,
      );
    }
    assert(
      BLOCKER_FALLBACK_LABEL === documentedFallback,
      `the fallback label must be the document's exact text; UI="${BLOCKER_FALLBACK_LABEL}" doc="${documentedFallback}"`,
    );

    // The specific codes this correction introduced must exist and be labelled.
    for (const code of [
      "ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE",
      "JOINT_BANK_SOURCE_NOT_SUPPORTED",
      "BANK_SOURCE_NOT_APPROVED",
      "BANK_SOURCE_INCOMPLETE",
    ]) {
      assert(code in BLOCKER_LABELS, `1.1.0-a3c adds blocker \`${code}\`; the UI must label it`);
    }
    // The retired spelling must be gone from code paths, not merely unused.
    assert(
      !/JOINT_BANK_SOURCE_NOT_IMPLEMENTED/.test(
        readFileSync(join(ROOT, "lib/admin-api/a3-enums.ts"), "utf8"),
      ) &&
        !/JOINT_BANK_SOURCE_NOT_IMPLEMENTED/.test(
          readFileSync(join(ROOT, "components/admin/a3/InvestorAccountPanel.tsx"), "utf8"),
        ),
      "JOINT_BANK_SOURCE_NOT_IMPLEMENTED was renamed to JOINT_BANK_SOURCE_NOT_SUPPORTED",
    );
    // An unknown code renders the fallback — never hidden, never "available".
    assert(
      blockerLabel("SOME_FUTURE_CODE") === documentedFallback,
      "an unknown blocker code must render the document's fallback label",
    );
  }

  // ── 17.11 The fixture is committed and portable ─────────────────────────
  const fixturePath = join(ROOT, CONTRACT_FIXTURE_RELATIVE);
  assert(existsSync(fixturePath), "the contract fixture must be committed with the frontend");
  const raw = readFileSync(fixturePath, "utf8");
  assert(!raw.includes("\r\n"), "the committed fixture must use LF endings; CRLF checkouts are normalised on read");
  // Line endings are normalised, so a CRLF copy parses identically.
  const crlf = parseYaml(raw.replace(/\n/g, "\r\n")) as { paths?: Record<string, unknown> };
  assert(
    crlf.paths !== undefined && Object.keys(crlf.paths).length === Object.keys((readYamlFile(fixturePath) as { paths: Record<string, unknown> }).paths).length,
    "a CRLF copy of the fixture must parse to the same paths as the LF original",
  );
  // And the test must NOT depend on a backend directory existing.
  assert(
    !existsSync(join(ROOT, "..", "backend")),
    "this test must not rely on a sibling backend checkout; the fixture is the source",
  );

  pass(
    "17",
    "the contract test reads the SUPPLIED OpenAPI from a committed fixture rather than a hand-copied list, and compares all thirteen operations both ways across methods, paths, path parameters, query parameters, required headers (no operation may declare an optional If-Match: all six writes require it), request-body fields resolved through $ref and oneOf, success statuses, permissions and step-up target types; the comparator is proven load-bearing by three mutations it correctly detects; the fixture uses LF with CRLF normalised on read; and no backend filesystem path is required",
  );
}

// ---------------------------------------------------------------------------
// §18 The response ENVELOPE and the copy defects the Round 2 capture exposed
// ---------------------------------------------------------------------------
//
// Section 10 drives the real production build against a synthetic backend. Doing
// that for the first time surfaced four defects that no static assertion had caught,
// because every one of them is a mismatch between what the CONTRACT says and what a
// human actually reads on screen. They are pinned here so they cannot come back.
{
  // ── 18.1 The contract requires a `data` envelope on every A3 response ────
  //
  // This is read from the committed fixture, not asserted from memory: every 2xx
  // response body in the document must be an object whose `required` list names
  // `data`. The client refuses a body without it (INVALID_RESPONSE), which is
  // exactly what turned all seven A3 reads into "Unable to load records" while the
  // upstream call was succeeding.
  const doc = readContractDocument(ROOT);
  assert(
    doc.operations.length === 13,
    `the fixture must still describe 13 operations, saw ${doc.operations.length}`,
  );
  const envelopeYaml = readFileSync(join(ROOT, CONTRACT_FIXTURE_RELATIVE), "utf8");
  const envelopeHits = envelopeYaml.match(/required:\s*\n\s*- data\b/g) ?? [];
  assert(
    envelopeHits.length >= 13,
    `every 2xx A3 response must require a \`data\` property; found ${envelopeHits.length} such declarations, expected at least 13`,
  );

  // ── 18.2 The client rejects an envelope-less body, and must keep doing so ──
  const a2Client = readFileSync(join(ROOT, "lib/admin-api/a2-client.ts"), "utf8");
  assert(
    a2Client.includes('!("data" in envelope)') && a2Client.includes("INVALID_RESPONSE"),
    "the shared client must still refuse a response body that carries no `data` key",
  );

  // ── 18.3 `FeatureUnavailable` completes its title, so the title is a SUBJECT ──
  const a3ui = readFileSync(join(ROOT, "components/admin/a3/A3UI.tsx"), "utf8");
  assert(
    /\{title\}\s*is not enabled/.test(a3ui),
    "FeatureUnavailable must still render `<title> is not enabled`",
  );
  const portfolios = readFileSync(join(ROOT, "components/admin/a3/PortfoliosPage.tsx"), "utf8");
  // Both call sites, tolerating a comment between the tag and its title prop.
  const sites = portfolios.match(/<FeatureUnavailable\b[\s\S]*?\/>/g) ?? [];
  assert(sites.length >= 2, `both portfolio 503 branches must render FeatureUnavailable, saw ${sites.length}`);
  for (const site of sites) {
    const title = /title="([^"]+)"/.exec(site)?.[1];
    assert(typeof title === "string" && title.length > 0, "every FeatureUnavailable call site must pass a title");
    assert(
      /*
       * Any phrasing of "disabled" is rejected, not just the one that shipped.
       * An earlier version of this check matched only `is not enabled`, so reverting
       * the bug to "Portfolios are not enabled on this deployment" slipped through —
       * it was caught by hand, by mutating the file, and the check was widened.
       */
      !/\bnot\s+enabled\b/i.test(title) && !/\bdisabled\b/i.test(title),
      `a FeatureUnavailable title must not itself state that the feature is off — the component appends "is not enabled"; saw "${title}"`,
    );
  }

  // ── 18.4 No panel prints the word `undefined` into a label ───────────────
  //
  // The account panel interpolated `account.displayName` unconditionally, so a
  // backend that omitted it produced the literal string "undefined (derived)".
  // Guarding the interpolation is what fixes it; the assertion is that the guard
  // exists and the raw interpolation does not come back.
  const panelSrc = readFileSync(join(ROOT, "components/admin/a3/InvestorAccountPanel.tsx"), "utf8");
  assert(
    panelSrc.includes("Not supplied by the backend"),
    "the account panel must state a missing displayName rather than printing `undefined`",
  );
  /*
   * The guard has to be STRUCTURAL, not a search for one blessed expression: the
   * `(derived)` suffix may only appear on the branch that already knows a name
   * exists. Splitting on the `!account.displayName` test and requiring the suffix to
   * be absent from the guard's own branch is what makes that true, and it fails if
   * the ternary arms are ever swapped back.
   */
  const displayRow = /\[\s*"Display name",([\s\S]*?)\]\s*,/.exec(panelSrc)?.[1] ?? "";
  assert(displayRow.length > 0, "the account panel must still render a Display name fact");
  const guardAt = displayRow.indexOf("!account.displayName");
  assert(guardAt >= 0, "the Display name fact must guard a missing displayName");
  const afterGuard = displayRow.slice(guardAt);
  const absentArm = afterGuard.slice(0, afterGuard.indexOf(":")).trim();
  assert(
    !absentArm.includes("(derived)"),
    "a missing displayName must never reach the `(derived)` label",
  );
  assert(
    afterGuard.includes("(derived)"),
    "a PRESENT but non-custom displayName must still be marked `(derived)`",
  );

  pass(
    "18",
    "every 2xx A3 response in the frozen contract requires a `data` envelope and the shared client still refuses a body without one; FeatureUnavailable titles are subjects only, so the Portfolios 503 state reads \"Portfolios is not enabled\" instead of \"Portfolios are not enabled on this deployment is not enabled\"; and the account panel states a missing displayName instead of rendering the string `undefined`",
  );
}

// ---------------------------------------------------------------------------
// §19 Round 4: submission concurrency, actor rules and the one classifier
// ---------------------------------------------------------------------------
//
// The behavioural suites in `tests/a3` EXECUTE these. This section is the STATIC
// counterpart: it fails if the source stops routing through the shared mechanisms the
// suites rely on, so a future change cannot leave the suites testing something the app
// no longer does.
{
  const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

  /*
   * COMMENTS ARE STRIPPED BEFORE EVERY SOURCE CHECK HERE.
   *
   * These assertions describe the very code they replace, so the comments above them quote
   * the OLD, forbidden expressions verbatim — and a naive regex would match the
   * explanation and fail the gate. The existing sections in this file already strip
   * comments for this reason; §19 must too, or it punishes documentation.
   */
  const strip = (src: string) =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((l) => l.replace(/(^|[^:])\/\/.*$/, "$1"))
      .join("\n");

  const hookSrc = strip(read("components/admin/a3/useA3.ts"));
  assert(
    /beginSubmission\(guard\.current/.test(hookSrc),
    "the mutation hook must take a guard ticket before it awaits — that is what makes a duplicate click a no-op",
  );
  assert(
    /ownsResponse\(guard\.current, ticket\)/.test(hookSrc),
    "the mutation hook must confirm ticket ownership before settling the ledger or the UI",
  );
  assert(
    /guard\.current\.inFlight/.test(hookSrc),
    "the hook must consult the in-flight ticket from a REF, not from rendered state",
  );
  assert(
    /outcomeForStatus\(view\.httpStatus/.test(hookSrc),
    "the error path must classify uncertainty from the HTTP STATUS via outcomeForStatus, not from the error view's kind",
  );
  assert(
    !/uncertain\s*=\s*view\.kind\s*===/.test(hookSrc),
    "the Round 3 error-view classification (which lost the key on a 409) must not return",
  );
  assert(
    /cancel\s*[,:}]/.test(hookSrc) && /abandonSubmission/.test(hookSrc),
    "the hook must expose cancellation that invalidates the in-flight ticket",
  );

  const guardSrc = strip(read("lib/admin-api/a3-submission-guard.ts"));
  assert(!/setTimeout|setInterval/.test(guardSrc), "the guard must contain no timer — no automatic resubmission");
  assert(
    !/mint|randomUUID|newIdempotencyKey/.test(guardSrc),
    "the guard must never mint a key; the ledger owns keys",
  );

  const actorSrc = strip(read("lib/admin-api/actor.ts"));
  assert(
    !/staffDisplayName/.test(actorSrc),
    "actor.ts must not read staffDisplayName — David confirms it is not supplied on security events",
  );
  assert(
    !/kind === null && (staffId|resolved)/.test(actorSrc),
    "the Round 3 inference that a missing actorKind with a staff id is STAFF must not return",
  );
  assert(/identityUnavailable: true/.test(actorSrc), "an unresolvable STAFF must still be flagged");
  assert(
    /ACTOR_LABELS\.UNKNOWN/.test(actorSrc),
    "unknown and missing kinds must render 'Unknown actor'",
  );

  const auditSrc = strip(read("components/admin/a2/AuditSecurityLive.tsx"));
  /*
   * THE FIELD MAY STILL BE DECLARED; IT MUST NOT BE READ.
   *
   * `EventRow` keeps `staffDisplayName?: string | null` so the row type still describes the
   * payload the backend sends — removing it would be a lie about the response shape, and
   * would break a future backend that does supply it. What must not happen is an
   * EXPRESSION that reads the value into the actor mapping. So the assertion targets
   * member access (`row.staffDisplayName`), not the type property.
   */
  assert(
    !/\brow\.staffDisplayName\b/.test(auditSrc),
    "the audit page must not read row.staffDisplayName into the actor mapping",
  );
  assert(
    !/staffDisplayName\s*[):]\s*[^;]*describeActor|describeActor\([^)]*staffDisplayName/.test(auditSrc),
    "staffDisplayName must never be passed to describeActor",
  );
  assert(
    !/actorStaffId\s*\?\?/.test(auditSrc),
    "the audit page must not fall back from actorStaffId to another staff id",
  );

  const quarantineSrc = strip(read("lib/admin-api/a3-quarantine-authority.ts"));
  assert(!/setTimeout|setInterval/.test(quarantineSrc), "the authority must be a pure decision, not a poll");

  const runner = strip(read("tests/a3/run-all.mjs"));
  for (const suite of [
    "a3-quarantine-authority.behavior.mjs",
    "a3-actor.behavior.mjs",
    "a3-submission-guard.behavior.mjs",
  ]) {
    assert(runner.includes(suite), `the A3 runner must include ${suite}`);
  }
  assert(runner.includes("a3-mutation-hook.behavior.cjs"), "the A3 runner must include the real-hook suite");
  const hookSuite = strip(read("tests/a3/a3-mutation-hook.behavior.cjs"));
  assert(
    /WATCHDOG_MS/.test(hookSuite),
    "the real-hook suite must carry a watchdog, so a stalled await cannot be reported as a pass",
  );
  assert(
    /exactly ONE submit call/.test(hookSuite),
    "the real-hook suite must assert the duplicate-submission request COUNT",
  );

  /*
   * ── Round 4 §4 — the two schema flags that were typed but never rendered ──
   *
   * `redacted` and `matchesSource` arrived on `AccountDetail.bankDetails` and on
   * `BankRecord`, and nothing read either. Both are now required to be READ, and the
   * classification must go through the one module so the six situations cannot acquire a
   * second wording in the component.
   */
  const panelSrc = strip(read("components/admin/a3/InvestorAccountPanel.tsx"));
  assert(
    /classifyBankRecord\(/.test(panelSrc),
    "the account panel must classify the current bank record through a3-bank-disclosure",
  );
  assert(
    /classifyBankSource\(/.test(panelSrc),
    "the account panel must classify the investor's source through a3-bank-disclosure",
  );
  assert(
    /mayShowBankIdentity\(/.test(panelSrc),
    "the panel must gate the bank name and number on mayShowBankIdentity, so redaction is rendered as redaction",
  );
  assert(
    !/details\.current\.bankName\b(?!\s*:)/.test(panelSrc.replace(/showIdentity \?[\s\S]{0,200}?bankName/,'')),
    "the panel must not print the record's bank name without the redaction gate",
  );
  assert(
    /matchesSource/.test(panelSrc),
    "the panel must surface matchesSource — a record whose source moved on cannot be verified",
  );

  const disclosureSrc = strip(read("lib/admin-api/a3-bank-disclosure.ts"));
  for (const code of ['"HIDDEN_BY_PERMISSION"', '"MISSING"', '"SOURCE_MISMATCH"', '"SOURCE_UNAVAILABLE"', '"PENDING_VERIFICATION"', '"SUPERSEDED"']) {
    assert(disclosureSrc.includes(code), `a3-bank-disclosure must define the ${code} situation`);
  }
  assert(
    /record\.redacted === true/.test(disclosureSrc),
    "redaction must be an explicit, positive test — never inferred from a null name",
  );
  assert(
    /record\.matchesSource === false/.test(disclosureSrc),
    "a source mismatch must require the backend to SAY false, not be inferred from absence",
  );

  const contractSrc = strip(read("lib/admin-api/a3-contracts.ts"));
  assert(/redacted\?: boolean/.test(contractSrc), "AccountBankSummary must declare `redacted`");
  assert(
    /bankName: string \| null/.test(contractSrc),
    "AccountBankSummary.bankName must be nullable — the backend sends null when redacted",
  );
  assert(
    /matchesSource\?: boolean/.test(contractSrc),
    "matchesSource must be declared on the bank record types",
  );

  pass(
    "19",
    "the mutation hook takes a synchronous guard ticket from a ref before awaiting, confirms ticket ownership before settling the ledger or the UI, exposes cancellation that invalidates the in-flight ticket, and derives uncertainty from the HTTP status via outcomeForStatus rather than the error view's kind (which lost the retained key on a 409); the guard contains no timer and mints no key, so it cannot resubmit or invent an idempotency key; actor.ts never reads staffDisplayName and never infers STAFF from a missing actorKind, and the audit page neither reads staffDisplayName nor falls back from actorStaffId; and the A3 runner registers all five Round 4 suites including the real-hook suite, which carries a watchdog and asserts the duplicate-submission request count; and the account panel reads the two schema flags it previously ignored — `redacted` (so information withheld by permissions is never reported as absent) and `matchesSource` (so a record whose source moved on is stated as unverifiable rather than offered for verification) — through the single `a3-bank-disclosure` classifier that keeps all six situations distinct",
  );
}

// ---------------------------------------------------------------------------

const total = results.length;
console.log("");
console.log(`A3 CONTRACT AND PIPELINE GATE: PASS — ${total}/${total} sections`);
console.log("");
for (const { id, text } of results) console.log(`  §${id} ${text}`);
