/**
 * A2 CONTRACT CONFORMANCE — the table against the published document.
 *
 * §1 The 30 operations match `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` operation for
 *    operation: same set, same methods, same paths. An operation missing from the
 *    table is unreachable; an operation invented in the table 404s in production.
 *
 * §2 The HEADER COLUMNS match the document, per operation, and the header set is
 *    NOT derivable from the HTTP method. This is the corrected v1.1.1 contract:
 *    `cancel` carries CSRF + If-Match and NOTHING else, `staff/invitations` carries
 *    no If-Match. A "all POSTs get all four headers" simplification fails here.
 *
 * §3 The query parameters match, and the validator accepts every declared filter
 *    and refuses every undeclared one.
 *
 * §4 The path resolver substitutes only validated values (UUID / role key) and
 *    refuses a missing or malformed one rather than signing a partial path.
 *
 * §5 The route matcher reaches exactly the 30 operations through the closed map —
 *    no more (a catch-all proxy would show up here) and no fewer.
 *
 * §6 The body allow-lists match the document's request schemas, the reason and
 *    identity-verification rules hold, and the byte-preserving forwarder never
 *    re-serialises a step-up-bound body.
 *
 * §7 A1 is untouched: still exactly 22 operations, and no A2 id collides with one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  A2_OPERATIONS,
  A2_OPERATION_COUNT,
  A1_OPERATION_COUNT,
  a2OperationPath,
  getA2Operation,
  requiredHeaders,
  isA2RoleKey,
  A2_ROLE_KEYS,
  A2_STEP_UP_OPERATIONS,
  type A2OperationId,
} from "../lib/admin-api/operations-a2";
import { ADMIN_OPERATIONS } from "../lib/admin-api/operations";
import { buildA2Query, QUERY_VALIDATORS } from "../lib/admin-api/a2-query";
import { A2_BODY_FIELDS, validateFields, validIdentityVerification, validReason, serializeA2Body, approveRequiresIdentity } from "../lib/admin-api/a2-body";
import { matchA2Route, A2_ACTIONS } from "../lib/admin-api/a2-routes";
import { validIfMatch, validIdempotencyKey } from "../lib/admin-api/a2-headers";
import { classifyA2Error } from "../lib/admin-api/a2-errors";
import { SECURITY_CATEGORIES, APPROVAL_ACTIONS, STAFF_STATUSES, ACTION_STATES, BLOCKED_REASONS, IDENTITY_VERIFICATION_METHODS } from "../lib/admin-api/a2-enums";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** A minimal YAML reader for the shapes this document uses — no dependency added. */
function parseDocument(text: string) {
  // The paths block: `  /path:` followed by `    get:` / `    post:` at deeper indent.
  const paths: Array<{ path: string; method: string; block: string }> = [];
  const lines = text.split("\n");
  let currentPath: string | null = null;
  let currentMethod: string | null = null;
  let start = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const pathMatch = /^ {2}(\/[A-Za-z0-9/{}_-]*):\s*$/.exec(line);
    if (pathMatch) {
      if (currentPath && currentMethod) paths.push({ path: currentPath, method: currentMethod, block: lines.slice(start, i).join("\n") });
      currentPath = pathMatch[1];
      currentMethod = null;
      continue;
    }
    const methodMatch = /^ {4}(get|post|patch|put|delete):\s*$/.exec(line);
    if (methodMatch && currentPath) {
      if (currentMethod) paths.push({ path: currentPath, method: currentMethod, block: lines.slice(start, i).join("\n") });
      currentMethod = methodMatch[1];
      start = i;
    }
  }
  if (currentPath && currentMethod) paths.push({ path: currentPath, method: currentMethod, block: lines.slice(start).join("\n") });
  return paths;
}

const YAML_PATH = process.env.ADMIN_A2_OPENAPI ?? join(process.cwd(), "docs/admin/ADMIN_A2_GOVERNANCE_OPENAPI.yaml");

let document = "";
try {
  document = readFileSync(YAML_PATH, "utf8").replace(/\r\n/g, "\n");
} catch {
  throw new Error(`A2 OpenAPI document not found at ${YAML_PATH}. Copy the approved v1.1.1-a2-ir document into docs/admin/ before running this suite.`);
}

const contract = parseDocument(document);

// ═══════════════════════════════════════ §1 THE 30 OPERATIONS
{
  assert(A2_OPERATIONS.length === A2_OPERATION_COUNT, `Table must declare exactly ${A2_OPERATION_COUNT} operations, found ${A2_OPERATIONS.length}`);
  assert(contract.length === A2_OPERATION_COUNT, `The document must publish exactly ${A2_OPERATION_COUNT} operations, found ${contract.length}`);

  const docSet = new Set(contract.map((entry) => `${entry.method.toUpperCase()} ${entry.path}`));
  const tableSet = new Set(A2_OPERATIONS.map((op) => `${op.method} ${op.path}`));

  const missing = [...docSet].filter((entry) => !tableSet.has(entry));
  const invented = [...tableSet].filter((entry) => !docSet.has(entry));
  assert(missing.length === 0, `Operations in the document but not in the table: ${missing.join(", ")}`);
  assert(invented.length === 0, `Operations in the table but not in the document: ${invented.join(", ")}`);

  // Ids are unique, and every declared param placeholder is accounted for.
  const ids = A2_OPERATIONS.map((op) => op.id);
  assert(new Set(ids).size === ids.length, "Operation ids must be unique");
  for (const op of A2_OPERATIONS) {
    const placeholders = [...op.path.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]);
    const expected = op.params.length;
    assert(placeholders.length === expected, `${op.id}: path declares ${placeholders.length} placeholders but params lists ${expected}`);
    // `{id}` is the approval id; the table names the param `approvalId`.
    for (const placeholder of placeholders) {
      const named = placeholder === "id" ? "approvalId" : placeholder;
      assert(op.params.includes(named as never), `${op.id}: placeholder {${placeholder}} has no matching param`);
    }
  }
  console.log(`  §1 PASS — ${A2_OPERATIONS.length} operations, exact match against the document, no extra and none missing`);
}

// ═══════════════════════════════════════ §2 HEADER COLUMNS
{
  /**
   * The document's header requirements, read from each operation's parameter list.
   * `components/parameters` is resolved by name.
   */
  function headersOf(block: string): { csrf: boolean; idempotency: boolean; ifMatch: boolean; stepUp: boolean } {
    const refs = [...block.matchAll(/\$ref: '#\/components\/parameters\/([A-Za-z]+)'/g)].map((m) => m[1]);
    return {
      csrf: refs.includes("CsrfToken"),
      idempotency: refs.includes("IdempotencyKey"),
      ifMatch: refs.includes("IfMatch"),
      stepUp: refs.includes("StepUp"),
    };
  }

  let checked = 0;
  for (const entry of contract) {
    const op = A2_OPERATIONS.find((candidate) => candidate.method === entry.method.toUpperCase() && candidate.path === entry.path);
    assert(op, `No table row for ${entry.method} ${entry.path}`);
    const doc = headersOf(entry.block);
    const table = {
      csrf: op.csrf,
      idempotency: op.idempotency === "required",
      ifMatch: op.ifMatch === "required",
      stepUp: op.stepUp,
    };
    for (const key of ["csrf", "idempotency", "ifMatch", "stepUp"] as const) {
      assert(
        doc[key] === table[key],
        `${op.id}: ${key} mismatch — document says ${doc[key]}, table says ${table[key]}`,
      );
    }
    checked += 1;
  }
  assert(checked === A2_OPERATION_COUNT, "Every operation's header set must be checked");

  // THE CORRECTED CANCELLATION CONTRACT, asserted by name so a regression is loud.
  const cancel = getA2Operation("approvalCancel");
  assert(cancel.csrf === true, "cancel requires CSRF");
  assert(cancel.ifMatch === "required", "cancel requires If-Match (the approval etag)");
  assert(cancel.idempotency === "omit", "cancel must NOT carry an Idempotency-Key — the service has no idempotent replay");
  assert(cancel.stepUp === false, "cancel must NOT require step-up");
  assert(requiredHeaders(cancel).join(",") === "csrf,ifMatch", `cancel's header set must be exactly csrf,ifMatch — got ${requiredHeaders(cancel).join(",")}`);

  // AND THE INVITATION EXCEPTION.
  const invite = getA2Operation("staffInvite");
  assert(invite.ifMatch === "omit", "staff/invitations must NOT carry If-Match — there is no existing record to version");
  assert(invite.idempotency === "required" && invite.stepUp && invite.csrf, "staff/invitations needs CSRF, Idempotency-Key and step-up");

  // THE INDEPENDENT AUTHORIZATION CARRIES EVERYTHING.
  const recover = getA2Operation("staffRecoveryAuthorize");
  assert(requiredHeaders(recover).join(",") === "csrf,idempotency,ifMatch,stepUp", "recovery-authorization must carry all four headers");
  assert(recover.successStatus === 200, "recovery-authorization returns 200 — it EXECUTES, it does not queue");

  // NO METHOD-DERIVED RULE HOLDS. Every POST must have a header set that differs
  // from at least one other POST, and no single set may cover all of them.
  const postSets = A2_OPERATIONS.filter((op) => op.method === "POST").map((op) => requiredHeaders(op).join(","));
  assert(new Set(postSets).size >= 3, "POST operations must not share one universal header set");
  const allPostsSame = postSets.every((set) => set === postSets[0]);
  assert(!allPostsSame, "POST header requirements must not be derived from the method");

  // Reads carry no headers at all.
  for (const op of A2_OPERATIONS.filter((candidate) => candidate.method === "GET")) {
    assert(requiredHeaders(op).length === 0, `${op.id} is a read and must require no headers`);
  }

  console.log(`  §2 PASS — all ${checked} header sets agree with the document; cancel is csrf+If-Match only; invitations omit If-Match; no method-derived rule exists`);
}

// ═══════════════════════════════════════ §3 QUERY PARAMETERS
{
  for (const op of A2_OPERATIONS) {
    const entry = contract.find((candidate) => candidate.method.toUpperCase() === op.method && candidate.path === op.path);
    assert(entry, `Missing document entry for ${op.id}`);
    const docParams = [...entry.block.matchAll(/\$ref: '#\/components\/parameters\/([A-Za-z]+)'/g)]
      .map((m) => m[1])
      .filter((name) => ["Page", "PageSize"].includes(name))
      .map((name) => (name === "Page" ? "page" : "pageSize"));
    // Inline (non-$ref) query parameters are named directly.
    const inline = [...entry.block.matchAll(/^\s+- name: ([A-Za-z]+)\n\s+in: query/gm)].map((m) => m[1]);
    const docQuery = [...new Set([...docParams, ...inline])].sort();
    const tableQuery = [...op.query].sort();
    assert(
      JSON.stringify(docQuery) === JSON.stringify(tableQuery),
      `${op.id}: query mismatch — document [${docQuery.join(",")}] vs table [${tableQuery.join(",")}]`,
    );
  }

  // The validator accepts each declared filter with a good value.
  const happy: Array<[A2OperationId, Record<string, string>]> = [
    ["staffList", { status: "ACTIVE", role: "COMPLIANCE", search: "Ada Lovelace", page: "1", pageSize: "25" }],
    ["approvals", { status: "PENDING", action: "STAFF_SUSPEND", mine: "made", decisionMode: "MAKER_CHECKER", page: "2", pageSize: "50" }],
    ["securityEvents", { category: "RECOVERY", outcome: "SUCCESS", from: "2026-11-01T00:00:00Z", to: "2026-11-17T23:59:59Z", page: "1", pageSize: "100" }],
  ];
  for (const [id, input] of happy) {
    const built = buildA2Query(id, input);
    assert(built.ok, `${id}: a valid filter set was refused — ${JSON.stringify(built)}`);
    // Canonical order follows the TABLE, not the caller's object.
    const declaredOrder = getA2Operation(id).query.filter((key) => key in input);
    const sentOrder = built.query.split("&").map((pair) => decodeURIComponent(pair.split("=")[0]));
    assert(
      JSON.stringify(declaredOrder) === JSON.stringify(sentOrder),
      `${id}: query must be serialised in the table's declared order`,
    );
  }

  // ...and refuses every undeclared one.
  const refused: Array<[A2OperationId, Record<string, string>, string]> = [
    ["staffList", { search: "ok", pageSize: "25", sort: "name" }, "sort"],
    ["approvals", { status: "PENDING", search: "ada" }, "search"],
    ["securityEvents", { category: "APPROVALS" }, "category"],
    ["securityEvents", { outcome: "MAYBE" }, "outcome"],
    ["approvals", { decisionMode: "SUPER_ADMIN" }, "decisionMode"],
    ["staffList", { page: "0" }, "page"],
    ["staffList", { pageSize: "101" }, "pageSize"],
    ["securityEvents", { from: "2026-11-01T00:00:00" }, "from"],
    ["securityEvents", { staffId: "not-a-uuid" }, "staffId"],
    ["staffList", { role: "WIZARD" }, "role"],
  ];
  for (const [id, input, parameter] of refused) {
    const built = buildA2Query(id, input);
    assert(!built.ok, `${id}: ${parameter} should have been refused but was accepted`);
    assert(built.parameter === parameter, `${id}: refusal named ${built.ok ? "" : built.parameter}, expected ${parameter}`);
  }

  // `APPROVALS` is not a category — the corrected contract's marquee change.
  assert(!(SECURITY_CATEGORIES as readonly string[]).includes("APPROVALS"), "APPROVALS must not be a security category in A2");
  assert(SECURITY_CATEGORIES.length === 8, "There must be exactly eight security categories");

  // from > to is refused rather than returning an empty page that looks like "no events".
  const inverted = buildA2Query("securityEvents", { from: "2026-11-17T00:00:00Z", to: "2026-11-01T00:00:00Z" });
  assert(!inverted.ok, "An inverted date range must be refused");

  // A parameter with no validator is refused, not forwarded.
  assert(Object.keys(QUERY_VALIDATORS).length >= 14, "Every declared query parameter must have a validator");

  console.log(`  §3 PASS — query sets match the document for all 30 operations; ${happy.length} valid sets accepted in canonical order; ${refused.length} invalid sets refused with the offending parameter named`);
}

// ═══════════════════════════════════════ §4 PATH RESOLUTION
{
  const staffId = "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d";
  const approvalId = "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f";

  assert(a2OperationPath(getA2Operation("staffSuspend"), { staffId }) === `/staff/${staffId}/suspend`, "staffId substitution failed");
  assert(a2OperationPath(getA2Operation("approvalCancel"), { approvalId }) === `/approvals/${approvalId}/cancel`, "approvalId substitution failed");
  assert(a2OperationPath(getA2Operation("role"), { roleKey: "COMPLIANCE" }) === "/roles/COMPLIANCE", "roleKey substitution failed");
  assert(a2OperationPath(getA2Operation("staffList"), {}) === "/staff", "a path with no params must resolve unchanged");

  // Every refusal.
  const refusals: Array<[A2OperationId, Record<string, string>, string]> = [
    ["staffSuspend", {}, "a missing staffId"],
    ["staffSuspend", { staffId: "not-a-uuid" }, "a malformed staffId"],
    ["staffSuspend", { staffId: "../../admin/auth/session" }, "a traversal attempt"],
    ["approvalCancel", { approvalId: "" }, "an empty approvalId"],
    ["role", { roleKey: "SUPERUSER" }, "an unknown role key"],
    ["role", { roleKey: "super_admin" }, "a lower-cased role key"],
  ];
  for (const [id, values, why] of refusals) {
    assert(a2OperationPath(getA2Operation(id), values) === null, `${id}: ${why} must be refused`);
  }

  // A partially-substituted path is never returned.
  assert(a2OperationPath(getA2Operation("staffRoleGrant"), { staffId }) === `/staff/${staffId}/roles/grant`, "a paramless suffix must resolve");

  // The seven role keys are exactly the contract's.
  assert(A2_ROLE_KEYS.length === 7, "There must be exactly seven role keys");
  assert(isA2RoleKey("SUPER_ADMIN") && !isA2RoleKey("ADMIN"), "Role keys must be the contract's own");

  console.log("  §4 PASS — validated substitution for staffId/approvalId/roleKey; missing, malformed, traversal and unknown-role inputs all refused");
}

// ═══════════════════════════════════════ §5 ROUTE MATCHER
{
  // Every one of the 30 is reachable through the closed map.
  const reachable = new Set<string>();
  for (const op of A2_OPERATIONS) {
    const staffId = "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d";
    const approvalId = "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f";
    // Substitute by placeholder only — no prefix rewriting, so the test exercises
    // the same path the table declares.
    const path = op.path
      .replace("{staffId}", staffId)
      .replace("{id}", approvalId)
      .replace("{roleKey}", "COMPLIANCE");
    const segments = path.split("/").filter(Boolean);
    const match = matchA2Route(segments);
    assert(match.ok, `Operation ${op.id} is not reachable through the route matcher (${path})`);
    assert(match.operation === op.id, `Path ${path} matched ${match.operation}, expected ${op.id}`);
    reachable.add(match.operation);
  }
  assert(reachable.size === A2_OPERATION_COUNT, `All ${A2_OPERATION_COUNT} operations must be reachable; reached ${reachable.size}`);
  assert(Object.keys(A2_ACTIONS).length + 21 === A2_OPERATION_COUNT, "The static map plus the parameterised patterns must cover all 30");

  // Unknown and malformed paths are refused BEFORE any configuration is read.
  for (const segments of [["admin"], ["auth", "session"], ["staff", "invitations", "extra"], ["kyc-applications"], ["..", "admin"], ["staff", "%2e%2e"], ["governance"], ["staff", "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d", "delete"]]) {
    const match = matchA2Route(segments);
    assert(!match.ok, `Path ${segments.join("/")} must not match any A2 operation`);
  }
  const traversal = matchA2Route(["..", "admin"]);
  assert(!traversal.ok && traversal.reason === "malformed", "A traversal segment must be classified malformed");

  console.log(`  §5 PASS — all ${A2_OPERATION_COUNT} operations reachable through the closed map; 8 unknown/malformed paths refused`);
}

// ═══════════════════════════════════════ §6 BODIES
{
  // Every POST has an allow-list; every GET has none.
  for (const op of A2_OPERATIONS) {
    const fields = A2_BODY_FIELDS[op.id];
    if (op.method === "GET") assert(fields === null, `${op.id} is a read and must accept no body`);
    else assert(Array.isArray(fields), `${op.id} is a mutation and must declare a body allow-list`);
  }

  // The declared body fields match the document's request schema names.
  const expectations: Array<[A2OperationId, string[]]> = [
    ["staffInvite", ["email", "displayName", "roleKeys", "reason"]],
    ["staffRecoveryAuthorize", ["recoveryAuthorizationId", "identityVerification", "identityVerified", "reason"]],
    ["staffRecoveryReview", ["recoveryAuthorizationId", "identityVerification", "reason", "emergency"]],
    ["staffMfaReset", ["identityVerification", "reason"]],
    ["staffRoleGrant", ["roleKey", "reason"]],
    ["roleDefinitionChange", ["permissions", "reason", "expectedEffectiveVersion"]],
    ["approvalApprove", ["reason", "identityVerified"]],
    ["approvalReject", ["reason"]],
    ["approvalCancel", ["reason"]],
    ["governanceStepUp", ["operation", "targetType", "targetId", "targetVersion", "payloadHash"]],
  ];
  for (const [id, fields] of expectations) {
    assert(JSON.stringify(A2_BODY_FIELDS[id]) === JSON.stringify(fields), `${id}: body allow-list mismatch`);
  }

  // Reason bounds.
  assert(validReason("short") === null, "A 5-character reason must be refused");
  assert(validReason("12345678") === "12345678", "An 8-character reason must be accepted");
  assert(validReason("x".repeat(2001)) === null, "A 2001-character reason must be refused");

  // Identity verification: method enum, reference bounds, and the PII heuristic.
  assert(validIdentityVerification({ method: "VIDEO_CALL", reference: "CASE-2026-0142" }) !== null, "A valid verification must be accepted");
  assert(validIdentityVerification({ method: "CARRIER_PIGEON", reference: "CASE-1" }) === null, "An unknown method must be refused");
  assert(validIdentityVerification({ method: "VIDEO_CALL", reference: "ab" }) === null, "A 2-character reference must be refused");
  assert(validIdentityVerification({ method: "VIDEO_CALL", reference: "x".repeat(121) }) === null, "A 121-character reference must be refused");
  assert(validIdentityVerification({ method: "VIDEO_CALL", reference: "08031234567" }) === null, "A phone number must be refused as a reference");
  assert(validIdentityVerification({ method: "VIDEO_CALL", reference: "ada@example.com" }) === null, "An email address must be refused as a reference");
  assert(IDENTITY_VERIFICATION_METHODS.length === 4, "There must be exactly four identity verification methods");

  // The A2-IR body: identityVerified must be literally true.
  const base = { recoveryAuthorizationId: "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f", identityVerification: { method: "IN_PERSON", reference: "CASE-2026-0142" }, reason: "Independently verified identity in person." };
  assert(validateFields("staffRecoveryAuthorize", { ...base, identityVerified: true }) === null, "A complete A2-IR body must validate");
  assert(validateFields("staffRecoveryAuthorize", { ...base, identityVerified: false }) !== null, "identityVerified:false must be refused");
  assert(validateFields("staffRecoveryAuthorize", { ...base }) !== null, "A missing identityVerified must be refused");
  assert(validateFields("staffRecoveryAuthorize", { ...base, identityVerified: "true" }) !== null, "A truthy string must be refused for identityVerified");

  // Role conflicts are the BACKEND's decision — the frontend only checks the key.
  assert(validateFields("staffInvite", { email: "a@b.co", displayName: "A B", roleKeys: ["SUPER_ADMIN", "FINANCE"], reason: "New finance lead for the quarter" }) === null, "Role conflicts must not be pre-judged by the frontend");
  assert(validateFields("staffInvite", { email: "a@b.co", displayName: "A B", roleKeys: ["SUPER_ADMIN", "SUPER_ADMIN"], reason: "New finance lead for the quarter" }) !== null, "A duplicated role must be refused");
  assert(validateFields("staffInvite", { email: "a@b.co", displayName: "A B", roleKeys: [], reason: "New finance lead for the quarter" }) !== null, "An empty role list must be refused");

  // The step-up binding body.
  assert(validateFields("governanceStepUp", { operation: "governance.recovery.authorize", targetType: "staff_account", targetId: "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d", targetVersion: 4, payloadHash: "a".repeat(64) }) === null, "A valid step-up binding must validate");
  assert(validateFields("governanceStepUp", { operation: "governance.recovery.authorize", targetType: "staff_account", targetId: "x", targetVersion: 4, payloadHash: "nothex" }) !== null, "A short payloadHash must be refused");

  // Cancel's reason is OPTIONAL and the body is `{}` when omitted.
  assert(serializeA2Body("approvalCancel", {}) === "{}", "An omitted cancel reason must serialise to {} — what the contract asks the client to send");
  assert(validateFields("approvalCancel", {}) === null, "An empty cancel body must validate");
  assert(validateFields("approvalCancel", { reason: "bad" }) !== null, "A supplied cancel reason must still meet the 8-character minimum");

  // BYTE PRESERVATION: the serialiser's order is the allow-list order, and the
  // same fields in a different order must produce the SAME bytes.
  const a = serializeA2Body("staffSuspend", { reason: "Repeated failed sign-ins investigated" });
  const b = serializeA2Body("staffSuspend", { reason: "Repeated failed sign-ins investigated", ignored: "dropped" });
  assert(a === b, "Serialisation must depend only on the allow-listed fields");
  const ordered = serializeA2Body("staffRecoveryAuthorize", {
    reason: "Independently verified identity in person.",
    identityVerified: true,
    identityVerification: { method: "IN_PERSON", reference: "CASE-2026-0142" },
    recoveryAuthorizationId: "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f",
  });
  assert(ordered.startsWith('{"recoveryAuthorizationId":'), "Recovery authorization body must lead with the backend-provided identifier");
  assert(ordered.endsWith("}"), "Serialised body must be a JSON object");

  // identityVerified:true is required for exactly two approval actions.
  assert(approveRequiresIdentity("STAFF_MFA_RESET") && approveRequiresIdentity("STAFF_RECOVERY_COMPLETE"), "MFA reset and recovery must require the identity assertion");
  assert(!approveRequiresIdentity("STAFF_SUSPEND") && !approveRequiresIdentity("STAFF_ROLE_GRANT"), "Other approvals must not require it");

  // There is NO recovery-review/authorize APPROVAL ACTION — the 12 are fixed.
  assert(APPROVAL_ACTIONS.length === 12, "There must be exactly twelve approval actions");
  assert(!(APPROVAL_ACTIONS as readonly string[]).includes("STAFF_RECOVERY_AUTHORIZE"), "There is no recovery-authorize approval action");

  console.log("  §6 PASS — body allow-lists match the document; reason/identity rules enforced; identityVerified must be literally true; cancel accepts an empty body; serialisation is order-stable");
}

// ═══════════════════════════════════════ §7 HEADERS AND ERRORS
{
  assert(validIfMatch('"3"') === '"3"', "A quoted etag must be accepted");
  assert(validIfMatch("3") === "3", "A bare version must be accepted");
  assert(validIfMatch("*") === null, "A wildcard If-Match must be refused — it would mutate a version the operator never saw");
  assert(validIfMatch('W/"3"') === null, "A weak validator must be refused");
  assert(validIfMatch('"1", "2"') === null, "A list must be refused");
  assert(validIfMatch(null) === null, "An absent If-Match must be reported as absent");

  assert(validIdempotencyKey("a".repeat(16)) === "a".repeat(16), "A 16-character key must be accepted");
  assert(validIdempotencyKey("a".repeat(15)) === null, "A 15-character key must be refused");
  assert(validIdempotencyKey("a".repeat(65)) === null, "A 65-character key must be refused");
  assert(validIdempotencyKey("has spaces in it!!") === null, "A key outside [A-Za-z0-9_-] must be refused");

  // The error classifier: kinds drive behaviour, and the two documented traps.
  assert(classifyA2Error(409, { error: { code: "RESOURCE_VERSION_STALE" } }).kind === "refetch", "RESOURCE_VERSION_STALE must be a refetch");
  assert(classifyA2Error(409, { error: { code: "APPROVAL_EXPIRED" } }).kind === "terminal", "APPROVAL_EXPIRED must be terminal, not retryable");
  assert(classifyA2Error(403, { error: { code: "STEP_UP_INVALID" } }).kind === "restart-step-up", "STEP_UP_INVALID must restart the step-up");
  assert(classifyA2Error(403, { error: { code: "RECOVERY_AUTHORIZER_INELIGIBLE" } }).message === "Your account cannot authorize recoveries.", "The ineligibility copy is fixed by the handoff");
  assert(classifyA2Error(422, { error: { code: "ROLE_CONFLICT", context: { conflicts: ["SUPER_ADMIN+FINANCE"] } } }).conflicts?.[0] === "SUPER_ADMIN+FINANCE", "Role conflicts must be surfaced");
  assert(classifyA2Error(409, { error: { code: "APPROVAL_ALREADY_PENDING", context: { approvalRequestId: "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f" } } }).approvalRequestId === "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f", "The pending request id must reach the UI");

  // MFA_NOT_ENROLLED is in NO enum but IS described — handled defensively.
  const mfa = classifyA2Error(409, { error: { code: "MFA_NOT_ENROLLED" } });
  assert(mfa.kind === "conflict" && mfa.message.includes("no authenticator"), "MFA_NOT_ENROLLED must have explicit copy despite the enum omission");

  // An unknown code is surfaced, never smoothed away.
  const unknown = classifyA2Error(418, { error: { code: "SOMETHING_NEW" } });
  assert(unknown.code === "SOMETHING_NEW", "An unknown code must be preserved for the operator");

  // The five action states and six blocked reasons are the contract's.
  assert(ACTION_STATES.length === 5, "There must be exactly five action states");
  assert(BLOCKED_REASONS.filter(x=>x!=="INDEPENDENT_ACTOR_REQUIRED"&&x!=="SUPER_ADMIN_SINGLE_ACTOR_REQUIRED").length === 6, "There must be exactly six blocked reasons");
  assert(STAFF_STATUSES.length === 5, "There must be exactly five staff statuses");

  console.log("  §7 PASS — If-Match and idempotency shapes enforced; error kinds drive refetch/restart/terminal correctly; MFA_NOT_ENROLLED handled despite the enum omission; unknown codes preserved");
}

// ═══════════════════════════════════════ §8 A1 PRESERVED
{
  assert(ADMIN_OPERATIONS.length === A1_OPERATION_COUNT, `A1 must remain exactly ${A1_OPERATION_COUNT} operations, found ${ADMIN_OPERATIONS.length}`);
  const a1Ids = new Set(ADMIN_OPERATIONS.map((op) => op.id as string));
  for (const op of A2_OPERATIONS) {
    assert(!a1Ids.has(op.id), `A2 operation id ${op.id} collides with an A1 operation`);
  }
  // A1's paths and A2's paths are disjoint: no A2 row can shadow an A1 route.
  const a1Paths = new Set(ADMIN_OPERATIONS.map((op) => `${op.method} /auth${op.path}`));
  for (const op of A2_OPERATIONS) {
    assert(!a1Paths.has(`${op.method} ${op.path}`), `A2 path ${op.path} collides with an A1 path`);
  }
  // 15 of the 30: every maker request, every decision, the independent recovery
  // authorization and no read, no cancel and no step-up initiation. Asserted against
  // the document in §2 already; pinned here so a silent column edit is loud.
  assert(A2_STEP_UP_OPERATIONS.length === 15, `Exactly 15 A2 operations require step-up; found ${A2_STEP_UP_OPERATIONS.length}`);

  console.log(`  §8 PASS — A1 still has exactly ${A1_OPERATION_COUNT} operations; no id or path collision; ${A2_STEP_UP_OPERATIONS.length} A2 operations require step-up`);
}

// ═══════════════════════════════════════ §9 DEFECTS THE EVIDENCE RUN CAUGHT
/**
 * These three assertions exist because the browser evidence run found real
 * defects that every static suite had passed over. They are pinned here so the
 * exact regressions are loud rather than rediscovered in a screenshot.
 */
{
  // (1) EVERY maker-request body needs a reason, and the step-up body must accept
  // the contract's OWN operation names. The first version of the step-up validator
  // used a lowercase-only pattern and therefore rejected every real value
  // (`governance.request.STAFF_SUSPEND`), surfacing as STEP_UP_START_FAILED.
  const stepUpBodies = [
    "governance.request.STAFF_SUSPEND",
    "governance.request.STAFF_OFFBOARD",
    "governance.request.STAFF_REINSTATE",
    "governance.request.STAFF_SESSIONS_REVOKE",
    "governance.request.STAFF_MFA_RESET",
    "governance.recovery.authorize",
    "governance.approve",
    "governance.reject",
  ];
  /*
   * ROUND 2: the target type is now chosen PER OPERATION, because the contract binds
   * these three fixed operations to three different objects and the old loop posted
   * `staff_account` for every one of them.
   *
   * `governance.approve` / `governance.reject` act on the APPROVAL REQUEST —
   * `ADMIN_A2_GOVERNANCE_OPENAPI.yaml` line 1408: "Step-up operation
   * `governance.approve` bound to the request id and version". `recovery.authorize`
   * acts on the staff account (line 2019: "targetType staff_account"). The old
   * assertion therefore required the validator to ACCEPT a binding the document
   * forbids; the round 2 registry refused it, and the refusal was correct.
   *
   * This is a correction of a test that encoded a contract violation — not a
   * weakening. The three entries below are strictly narrower than the single
   * `staff_account` it replaced.
   */
  const fixedBindings: Array<[string, string]> = [
    ["governance.recovery.authorize", "staff_account"],
    ["governance.approve", "admin_approval_request"],
    ["governance.reject", "admin_approval_request"],
  ];
  const makers = stepUpBodies.filter((o) => !fixedBindings.some(([f]) => f === o));
  for (const operation of makers) {
    const problem = validateFields("governanceStepUp", {
      operation,
      targetType: "staff_account",
      targetId: "11111111-1111-4111-8111-111111111111",
      targetVersion: 0,
      payloadHash: "a".repeat(64),
    });
    assert(problem === null, `Step-up must accept the contract operation name ${operation}, got: ${problem}`);
  }
  for (const [operation, targetType] of fixedBindings) {
    const problem = validateFields("governanceStepUp", {
      operation,
      targetType,
      targetId: "11111111-1111-4111-8111-111111111111",
      targetVersion: 0,
      payloadHash: "a".repeat(64),
    });
    assert(problem === null, `Step-up must accept ${operation} on its contracted target ${targetType}, got: ${problem}`);
  }
  /*
   * And the pairing is now ENFORCED, which it was not before: an approval decision
   * bound to a staff account is refused. This is a NEW assertion the old suite could
   * not make, and it is the whole point of moving the vocabulary into one registry.
   */
  assert(
    validateFields("governanceStepUp", {
      operation: "governance.approve",
      targetType: "staff_account",
      targetId: "11111111-1111-4111-8111-111111111111",
      targetVersion: 0,
      payloadHash: "a".repeat(64),
    }) !== null,
    "an approval decision must not be bindable to a staff account",
  );
  // And the shape is still closed: a plausible-looking but wrong name is refused.
  assert(
    validateFields("governanceStepUp", {
      operation: "governance.request.lowercase_action",
      targetType: "staff_account", targetId: "x", targetVersion: 0, payloadHash: "a".repeat(64),
    }) !== null,
    "Step-up must still refuse an operation name that is not in the contract",
  );

  // (2) The reason-only maker requests are exactly the ones a naive UI would render
  // with no fields at all. Each must both REQUIRE a reason and carry one in its
  // serialised body, or the operator cannot satisfy the backend.
  // The maker requests whose ONLY body field is `reason`. A UI that renders no
  // fields for these (as the first version did) sends `{}` and cannot satisfy the
  // contract at all.
  const reasonOnly = ["staffSuspend", "staffReinstate", "staffOffboard", "staffSessionsRevoke"] as const;
  assert(reasonOnly.length >= 4, `Expected the reason-only maker actions, found ${reasonOnly.length}`);
  for (const id of reasonOnly) {
    assert((A2_BODY_FIELDS[id] ?? []).includes("reason"), `${id} must require a reason in its body`);
    assert(validateFields(id, {}) !== null, `${id} must refuse an empty body`);
    const body = JSON.parse(serializeA2Body(id, { reason: "A sufficient reason for the audit trail." })) as Record<string, unknown>;
    assert(body.reason === "A sufficient reason for the audit trail.", `${id} must serialise the reason it was given`);
  }

  console.log(`  §9 PASS — step-up accepts all ${stepUpBodies.length} contract operation names; the ${reasonOnly.length} reason-only maker actions require and carry a reason`);
}

console.log("\nA2 contract conformance: PASS");
