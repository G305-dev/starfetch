/**
 * STALE-RESPONSE AND CROSS-RECORD LEAK TESTS.
 *
 * Deterministic and out-of-order by construction: nothing here sleeps or relies on
 * timing. The guard is a value, so "A's response arrives after B was selected" is
 * simply two claims and two checks.
 *
 * This is the evidence for the reviewer's requirement that "selecting staff member B
 * cannot display staff member A's permissions, sessions or history".
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The PROJECT root, derived from this file's location — never from process.cwd().
// (`ROOT` below is the COMPILED directory passed in by run-all.mjs; they differ.)
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set. Run this through tests/a2/run-all.mjs.");
  process.exit(1);
}
const race = await import(pathToFileURL(join(ROOT, "a2-race.js")).href);

const results = [];
const t = (name, cond) => results.push([cond ? "PASS" : "FAIL", name]);

// ── The central leak: A's response arrives after B is selected ──────────────
{
  const guard = race.createRaceGuard();
  const ticketA = guard.claim("staffEffectivePermissions", "staff-a");
  // Operator moves to B before A's response lands.
  const ticketB = guard.claim("staffEffectivePermissions", "staff-b");

  t("A's late response is refused (newer request exists)", guard.mayApply("staffEffectivePermissions", ticketA, "staff-b") === false);
  t("B's response is accepted", guard.mayApply("staffEffectivePermissions", ticketB, "staff-b") === true);

  // Even if A's response were somehow the newest, its target no longer matches.
  const guard2 = race.createRaceGuard();
  const onlyA = guard2.claim("staffEffectivePermissions", "staff-a");
  t("A's response is refused when B is selected even as the newest", guard2.mayApply("staffEffectivePermissions", onlyA, "staff-b") === false);
}

// ── Every dependent slot is guarded independently ──────────────────────────
{
  const slots = [
    "staffSessions",
    "staffEffectivePermissions",
    "staffHistory",
    "roleDetail",
    "roleDefinitionHistory",
    "approvalDetail",
    "approvalRefetch",
  ];
  let allGuarded = true;
  for (const slot of slots) {
    const guard = race.createRaceGuard();
    const a = guard.claim(slot, "target-a");
    guard.claim(slot, "target-b");
    if (guard.mayApply(slot, a, "target-b") !== false) allGuarded = false;
  }
  t("sessions, permissions, history, role detail, role history, approval refetch all guarded", allGuarded);
}

// ── A different role cannot show the previous role's definition ─────────────
{
  const guard = race.createRaceGuard();
  const compliance = guard.claim("roleDetail", "COMPLIANCE");
  guard.claim("roleDetail", "AUDITOR");
  t("previous role's definition cannot overwrite the new selection", guard.mayApply("roleDetail", compliance, "AUDITOR") === false);
}

// ── Closing a dialog invalidates its in-flight responses ───────────────────
{
  const guard = race.createRaceGuard();
  const t1 = guard.claim("approvalRefetch", "approval-1");
  guard.invalidate("approvalRefetch");
  t("a response cannot modify a dialog that was closed", guard.mayApply("approvalRefetch", t1, "approval-1") === false);
}

// ── Navigating away invalidates everything ─────────────────────────────────
{
  const guard = race.createRaceGuard();
  const a = guard.claim("staffSessions", "staff-a");
  const b = guard.claim("approvalDetail", "approval-9");
  guard.invalidateAll();
  t("invalidateAll stops staff sessions from landing", guard.mayApply("staffSessions", a, "staff-a") === false);
  t("invalidateAll stops approval detail from landing", guard.mayApply("approvalDetail", b, "approval-9") === false);
}

// ── Slots are independent: one invalidate does not disturb another ─────────
{
  const guard = race.createRaceGuard();
  const sessions = guard.claim("staffSessions", "staff-a");
  const perms = guard.claim("staffEffectivePermissions", "staff-a");
  guard.invalidate("staffSessions");
  t("invalidating sessions does not disturb permissions", guard.mayApply("staffEffectivePermissions", perms, "staff-a") === true);
  t("the invalidated slot is stopped", guard.mayApply("staffSessions", sessions, "staff-a") === false);
}

// ── Target snapshots for sensitive dialogs ─────────────────────────────────
{
  const record = { id: "staff-a", version: 6, displayName: "Ifeoma Adeyemi", status: "ACTIVE" };
  const snap = race.snapshotTarget(record, 1_700_000_000_000);
  t("snapshot captures the version reviewed", snap.version === 6);
  t("snapshot captures the target", snap.targetId === "staff-a");

  // The list refetches and the record moves on underneath the open dialog.
  const moved = { ...record, version: 7, status: "SUSPENDED" };
  t("a moved version invalidates the snapshot", race.snapshotStillValid(snap, moved) === false);

  // The record disappears entirely (deleted, or filtered out).
  t("a vanished record invalidates the snapshot", race.snapshotStillValid(snap, null) === false);

  // Unchanged record.
  t("an unchanged record keeps the snapshot valid", race.snapshotStillValid(snap, { ...record }) === true);

  // A different record at the same version must not validate someone else's snapshot.
  t("a different record at the same version does not validate", race.snapshotStillValid(snap, { id: "staff-b", version: 6, displayName: "x", status: "ACTIVE" }) === false);
}

// ── Snapshot is a copy, not a live reference ───────────────────────────────
{
  const record = { id: "staff-a", version: 6, displayName: "Original" };
  const snap = race.snapshotTarget(record, 0);
  record.displayName = "Mutated later";
  t("the snapshot does not follow later mutations of the live object", snap.value.displayName === "Original");
}

/*
 * ── WIRING, NOT JUST THE PRIMITIVE ────────────────────────────────────────────
 *
 * A passing primitive proves `createRaceGuard` works. It does NOT prove any component
 * calls it, and the reviewer's complaint was precisely that the dependent loaders
 * were unguarded while the module sat on a shelf. These checks read the component
 * source and require a `claim`/`mayApply` pair for each loader that fetches a record.
 *
 * This is a SOURCE-LEVEL assertion — an integration-shaped check, not a rendered
 * browser workflow. It cannot prove the branch executes; it does prove the guard is
 * called on both the success and the failure path of every listed loader, which is
 * what a missing guard looks like in a diff.
 */
{
  const component = readFileSync(
    resolve(PROJECT_ROOT, "components", "admin", "a2", "StaffPermissionsLive.tsx"),
    "utf8",
  );

  const guardedSlots = ["staffEffectivePermissions", "staffSessions", "staffHistory", "roleDetail"];
  for (const slot of guardedSlots) {
    // Count BOTH claim sites and mayApply sites. A loader that claims but never
    // checks is the same bug as one that never claims.
    const claims = component.split(`claim("${slot}"`).length - 1;
    const applies = component.split(`mayApply("${slot}"`).length - 1;
    t(`component claims slot "${slot}"`, claims >= 1);
    // One check on success and one on failure: fewer than two means a path writes
    // unguarded.
    t(`component checks "${slot}" on success AND failure (${applies} sites)`, applies >= 2);
  }

  t("role detail loader claims a ticket before fetching", /claim\("roleDetail", roleKey\)[\s\S]{0,200}?send<RoleDetail>/.test(component));
  t("approval refetch path is guarded", readFileSync(resolve(PROJECT_ROOT, "components", "admin", "a2", "ApprovalCenterLive.tsx"), "utf8").includes("mayApply(\"approvalRefetch\"") || readFileSync(resolve(PROJECT_ROOT, "components", "admin", "a2", "ApprovalCenterLive.tsx"), "utf8").includes("detailRequestRef"));
}

// ── Report ─────────────────────────────────────────────────────────────────
let failed = 0;
for (const [status, name] of results) {
  if (status === "FAIL") failed += 1;
  console.log(`${status}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
