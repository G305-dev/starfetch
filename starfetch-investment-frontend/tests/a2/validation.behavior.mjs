/**
 * RUNTIME RESPONSE VALIDATION — behavioural tests.
 *
 * Covers the reviewer's 8.1–8.4 requirements: the independent-recovery result in full,
 * ordinary maker requests returning 202, and the security summary category structure
 * (which was validated as a bare number and is an object per the contract).
 *
 * A validator that accepts everything is worse than none, because it converts a
 * rendering crash into a page that quietly shows nothing. Every "valid" case below is
 * paired with near-miss invalid cases.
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

// ─────────────────────────────────────────────────────────────────────────────
// 8.4  SECURITY SUMMARY — the category structure
// ─────────────────────────────────────────────────────────────────────────────
const CATS = [
  "FAILED_AUTH", "MFA_RESETS", "RECOVERY", "SESSION_REVOCATIONS",
  "PERMISSION_CHANGES", "INVITATIONS", "STATUS_CHANGES", "MAKER_CHECKER",
];

const goodSummary = () => ({
  generatedAt: new Date().toISOString(),
  auditChain: "INTACT",
  categories: Object.fromEntries(CATS.map((c, i) => [c, { last24h: i, last7d: i + 10 }])),
  recoveryRestrictedStaff: 1,
  pendingApprovals: 2,
  pendingEmergencyRecoveries: 0,
  openCredentialTickets: 1,
});

{
  t("valid summary is accepted", v.validateSecuritySummary(goodSummary()).ok === true);

  // THE ROUND-2 BUG: categories were validated as bare numbers.
  const numericCategories = { ...goodSummary(), categories: { FAILED_AUTH: 4 } };
  const r = v.validateSecuritySummary(numericCategories);
  t("REGRESSION: a bare-number category is REJECTED (round-2 accepted it)", r.ok === false);
  t("the rejection names the windowed object", /object/i.test(r.reason));

  const missing7d = { ...goodSummary(), categories: { FAILED_AUTH: { last24h: 4 } } };
  t("a category missing last7d is rejected", v.validateSecuritySummary(missing7d).ok === false);

  const missing24h = { ...goodSummary(), categories: { FAILED_AUTH: { last7d: 4 } } };
  t("a category missing last24h is rejected", v.validateSecuritySummary(missing24h).ok === false);

  const fractional = { ...goodSummary(), categories: { FAILED_AUTH: { last24h: 4.5, last7d: 12 } } };
  t("a fractional count is rejected", v.validateSecuritySummary(fractional).ok === false);

  const negative = { ...goodSummary(), categories: { FAILED_AUTH: { last24h: -1, last7d: 12 } } };
  t("a negative count is rejected", v.validateSecuritySummary(negative).ok === false);

  const stringCount = { ...goodSummary(), categories: { FAILED_AUTH: { last24h: "4", last7d: 12 } } };
  t("a stringly-typed count is rejected", v.validateSecuritySummary(stringCount).ok === false);

  // 7d < 24h is arithmetically impossible → the two windows disagree.
  const inverted = { ...goodSummary(), categories: { FAILED_AUTH: { last24h: 20, last7d: 12 } } };
  const inv = v.validateSecuritySummary(inverted);
  t("7d < 24h is rejected as inconsistent", inv.ok === false);
  t("the inconsistency is explained", /smaller/i.test(inv.reason));

  const unknownCategory = { ...goodSummary(), categories: { ...goodSummary().categories, TOTALLY_NEW: { last24h: 1, last7d: 2 } } };
  t("an unknown category key is rejected rather than silently dropped", v.validateSecuritySummary(unknownCategory).ok === false);

  t("categories as an array is rejected", v.validateSecuritySummary({ ...goodSummary(), categories: [] }).ok === false);
  t("categories missing is rejected", v.validateSecuritySummary({ ...goodSummary(), categories: undefined }).ok === false);

  // The eight approved categories must ALL be representable.
  t("all eight approved categories validate", CATS.every((c) => {
    const s = goodSummary();
    return v.validateSecuritySummary({ ...s, categories: { [c]: { last24h: 1, last7d: 2 } } }).ok === true;
  }));

  // auditChain and the scalar counters
  t("auditChain BROKEN is accepted (it is reported, not refused)", v.validateSecuritySummary({ ...goodSummary(), auditChain: "BROKEN" }).ok === true);
  t("auditChain UNKNOWN is rejected", v.validateSecuritySummary({ ...goodSummary(), auditChain: "UNKNOWN" }).ok === false);
  t("a non-integer scalar counter is rejected", v.validateSecuritySummary({ ...goodSummary(), pendingApprovals: 1.5 }).ok === false);
  t("zero counts are accepted (0 is data, not absence)", v.validateSecuritySummary({ ...goodSummary(), pendingApprovals: 0 }).ok === true);
  t("a non-timestamp generatedAt is rejected", v.validateSecuritySummary({ ...goodSummary(), generatedAt: "yesterday" }).ok === false);
}

// ─────────────────────────────────────────────────────────────────────────────
// 8.1  INDEPENDENT RECOVERY — the complete expected result
// ─────────────────────────────────────────────────────────────────────────────
const RECOVERY_TARGET = "7a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";

/**
 * THE CONTRACT-FAITHFUL SUCCESS SHAPE.
 *
 * `authorizer.kind` is `STAFF` — the enum's only member in
 * ADMIN_A2_GOVERNANCE_OPENAPI.yaml v1.1.1-a2-ir. Round 3's fixture said
 * `INDEPENDENT_AUTHORIZER`, which the backend never sends; because the fixture agreed
 * with the wrong validator, the suite passed while the real happy path was broken.
 * The fixture now matches the contract, so it can fail for the right reasons.
 */
const goodRecovery = () => ({
  id: "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e",
  action: "STAFF_RECOVERY_COMPLETE",
  status: "APPROVED",
  decisionMode: "INDEPENDENT_AUTHORIZATION",
  authorization: "INDEPENDENT",
  checker: null,
  authorizer: {
    staffId: RECOVERY_TARGET,
    kind: "STAFF",
    displayName: "Adeola Balogun",
  },
  target: { type: "STAFF", id: RECOVERY_TARGET, staffId: RECOVERY_TARGET, version: 6 },
  decidedAt: new Date().toISOString(),
  executedAt: new Date().toISOString(),
});

{
  // ── POSITIVE: the authoritative shape is accepted ──────────────────────────
  t("the contract's STAFF authorizer is accepted", v.validateIndependentRecoveryResult(goodRecovery()).ok === true);

  // It must be accepted with the expected-target check applied too — that is the
  // form the application actually calls.
  t(
    "the STAFF authorizer is accepted when bound to the intended account",
    v.validateIndependentRecoveryResult(goodRecovery(), { staffId: RECOVERY_TARGET }).ok === true,
  );

  // The accepted result carries the identity out, so the UI can name the authorizer.
  {
    const r = v.validateIndependentRecoveryResult(goodRecovery());
    t(
      "an accepted recovery exposes the authorizer identity",
      r.ok === true && r.value.authorizerStaffId === RECOVERY_TARGET && r.value.authorizerDisplayName === "Adeola Balogun",
    );
  }

  // ── NEGATIVE: every documented deviation is refused ────────────────────────
  const cases = [
    ["wrong action", { ...goodRecovery(), action: "STAFF_SUSPEND" }],
    ["PENDING status", { ...goodRecovery(), status: "PENDING" }],
    ["REJECTED status", { ...goodRecovery(), status: "REJECTED" }],
    ["two-person decision mode", { ...goodRecovery(), decisionMode: "MAKER_CHECKER" }],
    ["authorization not INDEPENDENT", { ...goodRecovery(), authorization: "CHECKER" }],
    ["a checker is present", { ...goodRecovery(), checker: { staffId: "x" } }],
    ["authorizer missing", { ...goodRecovery(), authorizer: undefined }],
    ["authorizer without staffId", { ...goodRecovery(), authorizer: { kind: "STAFF" } }],
    ["authorizer with an unknown kind", { ...goodRecovery(), authorizer: { staffId: RECOVERY_TARGET, kind: "SOMEONE" } }],
    ["authorizer staffId not a uuid", { ...goodRecovery(), authorizer: { staffId: "not-a-uuid", kind: "STAFF" } }],
    ["authorizer displayName missing", { ...goodRecovery(), authorizer: { staffId: RECOVERY_TARGET, kind: "STAFF" } }],
    ["decidedAt missing", { ...goodRecovery(), decidedAt: undefined }],
    ["executedAt missing", { ...goodRecovery(), executedAt: undefined }],
    ["the whole thing is null", null],
    ["the whole thing is a string", "APPROVED"],
  ];
  for (const [name, payload] of cases) {
    const r = v.validateIndependentRecoveryResult(payload);
    t(`independent recovery refused: ${name}`, r.ok === false);
  }

  /*
   * ── THE ROUND 3 DEFECT, PINNED AS A TEST ──────────────────────────────────
   *
   * `INDEPENDENT_AUTHORIZER` is not a contract value. It is refused outright, and is
   * NOT accepted as an alternative spelling of `STAFF`. If someone "fixes" the
   * validator by widening the accepted set, this fails.
   */
  {
    const r = v.validateIndependentRecoveryResult({
      ...goodRecovery(),
      authorizer: { ...goodRecovery().authorizer, kind: "INDEPENDENT_AUTHORIZER" },
    });
    t("INDEPENDENT_AUTHORIZER is rejected — it is not a contract value", r.ok === false);
    t(
      "INDEPENDENT_AUTHORIZER is not silently accepted as an alias of STAFF",
      r.ok === false && /INDEPENDENT_AUTHORIZER/.test(String(r.reason)),
    );
  }

  /*
   * ── A CONTRADICTORY RESULT MUST NOT READ AS SUCCESS ────────────────────────
   *
   * These are the shapes that would let the portal announce a recovery that did not
   * happen as claimed: approved-but-not-independent, independent-but-rejected,
   * independent-but-awaiting-a-checker.
   */
  const contradictory = [
    ["APPROVED + MAKER_CHECKER + INDEPENDENT", { status: "APPROVED", decisionMode: "MAKER_CHECKER", authorization: "INDEPENDENT" }],
    ["REJECTED + INDEPENDENT_AUTHORIZATION", { status: "REJECTED", decisionMode: "INDEPENDENT_AUTHORIZATION" }],
    ["PENDING + INDEPENDENT + null checker", { status: "PENDING", decisionMode: "INDEPENDENT_AUTHORIZATION", authorization: "INDEPENDENT", checker: null }],
    ["APPROVED + INDEPENDENT + a checker", { status: "APPROVED", decisionMode: "INDEPENDENT_AUTHORIZATION", authorization: "INDEPENDENT", checker: { staffId: "x", displayName: "y" } }],
  ];
  for (const [name, patch] of contradictory) {
    const r = v.validateIndependentRecoveryResult({ ...goodRecovery(), ...patch });
    t(`a contradictory recovery is not success: ${name}`, r.ok === false);
  }

  /*
   * ── IT MUST BE ABOUT THE INTENDED ACCOUNT ─────────────────────────────────
   *
   * A perfectly valid response for a DIFFERENT staff member is still not this
   * operator's success. The handler passes the record it acted on.
   */
  {
    const other = "99999999-9999-4999-8999-999999999999";
    const r = v.validateIndependentRecoveryResult(
      { ...goodRecovery(), target: { type: "STAFF", id: other, staffId: other, version: 6 } },
      { staffId: RECOVERY_TARGET },
    );
    t("a recovery for a different account is not this account's success", r.ok === false);
  }

  // An absent target is tolerated (the field is optional in the schema) and is
  // reported as null rather than guessed.
  {
    const { target, ...noTarget } = goodRecovery();
    const r = v.validateIndependentRecoveryResult(noTarget, { staffId: RECOVERY_TARGET });
    t("an absent target is accepted and reported as null", r.ok === true && r.value.targetStaffId === null);
  }

  // Refusals must explain themselves — a silent false is not actionable.
  const explained = v.validateIndependentRecoveryResult({ ...goodRecovery(), status: "PENDING" });
  t("a refused recovery explains why", typeof explained.reason === "string" && explained.reason.length > 5);
}

// ─────────────────────────────────────────────────────────────────────────────
// ROLE DEFINITION HISTORY (GET /roles/{roleKey})
//
// Round 3's report said no role history endpoint existed. It does, and the frontend
// already fetches it; what was missing was presentation. These tests pin the
// validator's deliberately structural contract: the entry shape is not specified by
// the schema, so it must not invent fields — but it must still refuse rubbish.
// ─────────────────────────────────────────────────────────────────────────────
{
  // ABSENT is a distinct fact from EMPTY. The panel says different things for each.
  {
    const r = v.validateRoleHistory(undefined);
    t("absent role history is accepted as absent", r.ok === true && r.value.absent === true);
    t("absent role history is not reported as empty", r.ok === true && r.value.entries.length === 0);
  }
  {
    const r = v.validateRoleHistory(null);
    t("null role history is treated as absent", r.ok === true && r.value.absent === true);
  }

  // A genuinely empty list is NOT absent.
  {
    const r = v.validateRoleHistory([]);
    t("empty role history is present and empty", r.ok === true && r.value.absent === false);
    t("empty role history has no entries", r.ok === true && r.value.entries.length === 0);
  }

  // A well-formed history is passed through.
  {
    const r = v.validateRoleHistory([
      { version: 3, status: "PENDING", permissions: ["staff.read"] },
      { version: 2, status: "APPROVED", permissions: ["staff.read", "kyc.read"] },
    ]);
    t("a well-formed role history is accepted", r.ok === true);
    t("all history entries are preserved", r.ok === true && r.value.entries.length === 2);
  }

  // Partial entries are fine: the schema specifies nothing, so absent fields are not
  // errors. An entry with only a version must still render.
  {
    const r = v.validateRoleHistory([{ version: 7 }]);
    t("a history entry with only a version is accepted", r.ok === true);
  }

  // ── §8: THE POPULATED FIXTURE, THROUGH THE REAL VALIDATOR ──────────────────
  // The synthetic backend used to answer `history: []` for every role, so the panel
  // could only ever be seen in its empty state and "populated" was never demonstrated.
  // This block takes the fixture the stub now serves, verbatim in shape, and proves
  // the shipped validator accepts it AND that the fields the panel actually reads
  // (`version`, `status`, `permissions`, a timestamp, an actor) survive validation.
  // If someone changes the fixture into a shape the panel cannot render, this fails.
  {
    const populated = [
      {
        version: 5, status: "PENDING", changeType: "PERMISSIONS_ADDED",
        permissions: ["staff.read", "staff.permissions.approve"],
        permissionsAdded: ["staff.permissions.approve"], permissionsRemoved: [],
        requestedBy: { staffId: "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d", displayName: "Adeola Balogun (synthetic)" },
        changedBy: "Adeola Balogun (synthetic)",
        approvalRequestId: "f5a6b7c8-d9e0-4f1a-8b2c-3d4e5f6a7b8c",
        reason: "Add the checker permission so a second Super Admin can review access changes.",
        createdAt: "2026-11-17T06:00:00.000Z", changedAt: "2026-11-17T06:00:00.000Z", effectiveAt: null,
      },
      {
        version: 4, status: "APPROVED", changeType: "PERMISSIONS_REMOVED",
        permissions: ["staff.read"], permissionsAdded: [], permissionsRemoved: ["ledger.write"],
        changedBy: "Ngozi Eze (synthetic)",
        reason: "Separation of duties: read-only ledger access for this role.",
        createdAt: "2026-11-05T09:00:00.000Z", changedAt: "2026-11-05T09:00:00.000Z", effectiveAt: "2026-11-06T09:00:00.000Z",
      },
      {
        version: 3, status: "APPROVED", changeType: "DESCRIPTION_CHANGED",
        permissions: ["staff.read", "ledger.write"], permissionsAdded: [], permissionsRemoved: [],
        changedBy: "Adeola Balogun (synthetic)",
        reason: "Clarify the role description after the Q3 permission review.",
        createdAt: "2026-09-30T11:00:00.000Z", changedAt: "2026-09-30T11:00:00.000Z", effectiveAt: "2026-10-01T11:00:00.000Z",
      },
    ];

    const r = v.validateRoleHistory(populated);
    t("the populated role-history fixture is accepted", r.ok === true);
    t("every populated entry survives validation", r.ok === true && r.value.entries.length === 3);
    t("the populated fixture is not mistaken for absent", r.ok === true && r.value.absent === false);

    // Everything the panel reads must be present and of the right type, per entry.
    if (r.ok === true) {
      const rendered = r.value.entries.every((entry) => {
        const versionOk = typeof entry.version === "number";
        const statusOk = typeof entry.status === "string";
        const permsOk = Array.isArray(entry.permissions) && entry.permissions.every((p) => typeof p === "string");
        const atOk = typeof entry.changedAt === "string" || typeof entry.createdAt === "string" || typeof entry.at === "string";
        const byOk = typeof entry.changedBy === "string" || typeof entry.actorName === "string";
        return versionOk && statusOk && permsOk && atOk && byOk;
      });
      t("every entry carries the fields the panel renders (v/status/perms/at/by)", rendered);

      // Ordering: newest first, which is what the panel presents without sorting.
      const versions = r.value.entries.map((entry) => entry.version);
      t("the fixture is ordered newest-first as the panel presents it", versions.join(",") === "5,4,3");
    }

    // And the genuinely-empty state must still be distinguishable from this one.
    const empty = v.validateRoleHistory([]);
    t("the populated fixture is distinguishable from the empty state", empty.ok === true && empty.value.absent === false && empty.value.entries.length === 0);
  }

  // Malformed shapes are refused, so the UI reports "not displayed" rather than
  // rendering half a record.
  const bad = [
    ["a string", "history"],
    ["an object", { entries: [] }],
    ["a list of strings", ["v1", "v2"]],
    ["a list containing null", [null]],
    ["an entry with a non-numeric version", [{ version: "three" }]],
    ["an entry with a float version", [{ version: 1.5 }]],
    ["an entry with non-string permissions", [{ permissions: [1, 2] }]],
    ["an entry with a non-string status", [{ status: 42 }]],
  ];
  for (const [name, payload] of bad) {
    const r = v.validateRoleHistory(payload);
    t(`role history refused: ${name}`, r.ok === false);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Approval records, staff records, capabilities, pagination
// ─────────────────────────────────────────────────────────────────────────────
{
  const caps = {
    governance: "ENABLED",
    emergencyRecovery: "ENABLED",
    permissions: [],
    actions: { STAFF_INVITE: { request: true } },
  };
  t("valid capabilities accepted", v.validateCapabilities(caps).ok === true);
  t("legacy {state:...} capabilities rejected", v.validateCapabilities({ governance: { state: "ENABLED" } }).ok === false);
  t("capabilities with actions as an array rejected", v.validateCapabilities({ ...caps, actions: [] }).ok === false);
}

{
  const page = { items: [{ id: "a" }], page: 1, pageSize: 25, total: 1 };
  t("a valid page is accepted", v.validatePage(page, () => ({ ok: true, value: {} })).ok === true);
  t("page 0 is rejected", v.validatePage({ ...page, page: 0 }, () => ({ ok: true, value: {} })).ok === false);
  t("pageSize 0 is rejected", v.validatePage({ ...page, pageSize: 0 }, () => ({ ok: true, value: {} })).ok === false);
  t("a negative total is rejected", v.validatePage({ ...page, total: -1 }, () => ({ ok: true, value: {} })).ok === false);
  t("items not an array is rejected", v.validatePage({ ...page, items: {} }, () => ({ ok: true, value: {} })).ok === false);
  const badItem = v.validatePage({ ...page, items: [{}] }, () => ({ ok: false, reason: "nope" }));
  t("a malformed item is rejected with its index", badItem.ok === false && /items\[0\]/.test(badItem.reason));
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
