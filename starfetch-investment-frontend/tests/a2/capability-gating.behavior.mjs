/**
 * CAPABILITY GATING — behavioural tests.
 *
 * The reviewer asked for tests demonstrating BOTH permitted and denied role definition
 * actions. Both are here, and the denied cases outnumber the permitted ones on
 * purpose: a gate that fails open is the failure that matters, so most of the surface
 * area under test is "should be refused".
 *
 * The thing these tests are really pinning is that a ROLE NAME is never consulted.
 * `SUPER_ADMIN` appears in several fixtures precisely to prove it grants nothing.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set. Run this through tests/a2/run-all.mjs.");
  process.exit(1);
}
const v = await import(pathToFileURL(join(ROOT, "a2-validate.js")).href);

const results = [];
const t = (name, cond) => results.push([cond ? "PASS" : "FAIL", name]);

/** A deployment that offers everything, to a viewer who may do everything. */
const full = {
  governance: "ENABLED",
  emergencyRecovery: "ENABLED",
  credentialDelivery: "OPERATOR_CLI",
  permissions: ["staff.role.assign.request", "staff.invite.request", "governance.approve"],
  actions: {
    ROLE_DEFINITION_CHANGE: { request: true, decide: true },
    STAFF_INVITE: { request: true, decide: true },
  },
  independentRecoveryAuthorization: { allowed: true, reason: null },
  viewer: { staffId: "staff-me", roles: ["SUPER_ADMIN"], role: "SUPER_ADMIN" },
};

// ── PERMITTED ───────────────────────────────────────────────────────────────
{
  const gate = v.mayChangeRoleDefinition(full);
  t("PERMITTED: action present + request:true + permission held", gate.allowed === true);
  t("PERMITTED: no reason attached to an allow", gate.reason === undefined);
}

// ── DENIED: capabilities not loaded yet ─────────────────────────────────────
{
  const gate = v.mayChangeRoleDefinition(null);
  t("DENIED: null capabilities (not yet loaded)", gate.allowed === false);
  t("DENIED: null capabilities explains itself", /not loaded/i.test(gate.reason));
}

// ── DENIED: governance disabled for the deployment ──────────────────────────
{
  t("DENIED: governance UNAVAILABLE", v.mayChangeRoleDefinition({ ...full, governance: "UNAVAILABLE" }).allowed === false);
  t("DENIED: governance absent", v.mayChangeRoleDefinition({ ...full, governance: undefined }).allowed === false);
  t("DENIED: governance an unknown string", v.mayChangeRoleDefinition({ ...full, governance: "ENABLEDD" }).allowed === false);
}

// ── DENIED: the action is not offered ──────────────────────────────────────
{
  const withoutAction = { ...full, actions: { STAFF_INVITE: { request: true } } };
  t("DENIED: ROLE_DEFINITION_CHANGE absent from actions", v.mayChangeRoleDefinition(withoutAction).allowed === false);
  t("DENIED: actions map missing entirely", v.mayChangeRoleDefinition({ ...full, actions: undefined }).allowed === false);
}

// ── DENIED: the action exists but this viewer may not request it ────────────
{
  const noRequest = { ...full, actions: { ROLE_DEFINITION_CHANGE: { request: false, decide: true } } };
  const gate = v.mayChangeRoleDefinition(noRequest);
  t("DENIED: request:false", gate.allowed === false);
  t("DENIED: request:false explains the permission", /permission/i.test(gate.reason));

  // `decide: true` alone must not be enough. Being able to APPROVE a change is not
  // being able to make one — conflating them would let a checker propose their own
  // changes and then wave them through.
  t("DENIED: decide:true without request:true is not enough", v.mayChangeRoleDefinition({
    ...full, actions: { ROLE_DEFINITION_CHANGE: { request: false, decide: true } },
  }).allowed === false);
}

// ── DENIED: the action says yes but the permission list does not ────────────
{
  const noPermission = { ...full, permissions: ["staff.invite.request"] };
  const gate = v.mayChangeRoleDefinition(noPermission);
  t("DENIED: action yes, permission absent", gate.allowed === false);
  t("DENIED: names the specific missing permission", /staff\.role\.assign\.request/.test(gate.reason));
}

// ── DENIED: permissions malformed ──────────────────────────────────────────
{
  t("DENIED: permissions not an array", v.mayChangeRoleDefinition({ ...full, permissions: "staff.role.assign.request" }).allowed === false);
  t("DENIED: permissions undefined", v.mayChangeRoleDefinition({ ...full, permissions: undefined }).allowed === false);
  t("DENIED: permissions containing non-strings", v.mayChangeRoleDefinition({ ...full, permissions: [1, 2, 3] }).allowed === false);
}

// ── THE ROLE NAME IS NEVER CONSULTED ───────────────────────────────────────
{
  // A SUPER_ADMIN with no permission must be refused.
  const superAdminNoPerm = { ...full, permissions: [], viewer: { staffId: "x", roles: ["SUPER_ADMIN"], role: "SUPER_ADMIN" } };
  t("DENIED: SUPER_ADMIN without the permission is refused", v.mayChangeRoleDefinition(superAdminNoPerm).allowed === false);

  // The same permission with no role at all must be allowed: authority comes from the
  // permission, not from a role that happens to carry it.
  const permNoRole = { ...full, viewer: { staffId: "x", roles: [], role: undefined } };
  t("PERMITTED: the permission alone is sufficient, no role needed", v.mayChangeRoleDefinition(permNoRole).allowed === true);

  // A made-up role must not help.
  const inventedRole = { ...full, permissions: [], viewer: { roles: ["ROLE_DEFINITION_EDITOR"] } };
  t("DENIED: an invented role grants nothing", v.mayChangeRoleDefinition(inventedRole).allowed === false);
}

// ── Cross-check: the other gates still behave ──────────────────────────────
{
  t("staff invite gate: permitted", v.mayRequest(full, "STAFF_INVITE").allowed === true);
  t("staff invite gate: denied when action absent", v.mayRequest(full, "STAFF_OFFBOARD").allowed === false);
  t("staff invite gate: denied with null capabilities", v.mayRequest(null, "STAFF_INVITE").allowed === false);
  t("independent recovery: permitted", v.mayAuthorizeIndependently(full, { state: "AVAILABLE" }).allowed === true);
  t("independent recovery: denied when the gate says no", v.mayAuthorizeIndependently({ ...full, independentRecoveryAuthorization: { allowed: false, reason: "NOT_SUPER_ADMIN" } }, { state: "AVAILABLE" }).allowed === false);
  t("independent recovery: denied with null capabilities", v.mayAuthorizeIndependently(null, { state: "AVAILABLE" }).allowed === false);
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
