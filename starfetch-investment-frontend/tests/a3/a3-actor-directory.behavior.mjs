/**
 * AUTHORIZED STAFF DIRECTORY — Round 5, item 4.
 *
 * `resolveStaffNames` is not a pure function: it performs a read through the A2 gateway.
 * So this suite injects a `global.fetch` that answers the `/api/admin-gateway/staff`
 * request the way the BFF would, and asserts on what the resolver makes of each answer.
 *
 * The properties that matter, and why each is a real requirement rather than a
 * code-shape preference:
 *
 *   1. A resolvable id WITH permission yields the name.
 *   2. A 403 yields NO name and stops asking — the viewer is not entitled, and David's
 *      rule says to show "Staff (identity unavailable)" rather than hammer the endpoint.
 *   3. A malformed directory row yields NO name rather than a half-built one.
 *   4. No ids means no request at all, so opening the audit page does not become a
 *      staff-list query.
 *   5. A name can only come from `displayName` — never an email, never a fallback field.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = process.env.A2_COMPILED_ROOT;
if (!root) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}

const Dir = require(`${root}/a3-actor-directory.js`);

/**
 * ── THE VIEWER'S PERMISSIONS (Round 6, item 4) ─────────────────────────────
 *
 * From Round 6 the resolver checks `staff.read` BEFORE it prepares a request, so a viewer
 * without it generates ZERO directory traffic. Every case in this suite that expects to
 * reach the network must therefore state the permission — which is the point of the
 * change: the resolver no longer infers entitlement from a 403 it provoked.
 */
const WITH_PERMISSION = ["accounts.read", "staff.read"];
const WITHOUT_PERMISSION = ["accounts.read", "security.monitor.read"];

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
// A fetch stub
// ---------------------------------------------------------------------------

const ORIGINAL_FETCH = global.fetch;
let calls = [];

/**
 * Answer the gateway the way `a3-client.send` expects.
 *
 * The gateway envelope is `{ data: {...}, requestId }`, and a paged read expects
 * `{ data: [...], meta: { page, pageSize, total } }` inside it. Building that here means
 * the resolver is exercised against the same shape the real client parses.
 */
function stubFetch({ status = 200, rows = null, body = null } = {}) {
  calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "Not permitted." } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    /*
     * THE PAGED SHAPE `readA3Page` ACTUALLY PARSES: `{ items, page, pageSize, total }`,
     * flat inside the gateway's `data` envelope. The first version of this stub nested a
     * `meta` object instead, which `readA3Page` correctly refused — the resolver then
     * resolved nothing, and the failures were mine, not the module's.
     */
    const payload = body ?? {
      items: rows,
      page: 1,
      pageSize: 100,
      total: Array.isArray(rows) ? rows.length : 0,
    };
    return new Response(JSON.stringify({ data: payload, requestId: "synthetic-request" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function restoreFetch() {
  global.fetch = ORIGINAL_FETCH;
}

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

// ---------------------------------------------------------------------------
// 1. A resolvable id with permission yields the name
// ---------------------------------------------------------------------------
console.log("\n── 1. An authorized resolution ──");
{
  stubFetch({
    rows: [
      { staffId: A, displayName: "Adaeze Synthetic (Operations)", status: "ACTIVE" },
      { staffId: B, displayName: "Bayo Synthetic (Compliance)", status: "ACTIVE" },
      { staffId: C, displayName: "Chidi Synthetic (Operations)", status: "ACTIVE" },
    ],
  });
  const r = await Dir.resolveStaffNames([A, B], { viewerPermissions: WITH_PERMISSION });
  check("the viewer is authorized", r.authorized === true, String(r.authorized));
  check("no denial was recorded", r.denied === false, String(r.denied));
  check("both names resolved", r.names.size === 2, r.names.size);
  check("A resolved to its display name", r.names.get(A) === "Adaeze Synthetic (Operations)", r.names.get(A));
  check("B resolved to its display name", r.names.get(B) === "Bayo Synthetic (Compliance)", r.names.get(B));
  check("an id not asked for is not included", r.names.has(C) === false, Array.from(r.names.keys()).join(","));
  check("exactly one request was made", calls.length === 1, calls.join(","));
  check("the request went to the closed staff route", /\/api\/admin-gateway\/staff/.test(calls[0]), calls[0]);
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 2. Case-insensitivity, because ids arrive in either case
// ---------------------------------------------------------------------------
console.log("\n── 2. Id case does not lose a resolution ──");
{
  stubFetch({ rows: [{ staffId: A.toUpperCase(), displayName: "Adaeze Synthetic" }] });
  const r = await Dir.resolveStaffNames([A.toLowerCase()], { viewerPermissions: WITH_PERMISSION });
  check("an upper-case directory id resolves a lower-case request", r.names.size === 1, r.names.size);
  check("and the name is the right one", r.names.get(A) === "Adaeze Synthetic", r.names.get(A));
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 3. A 403 yields no name and stops asking
// ---------------------------------------------------------------------------
console.log("\n── 3. No permission means no name ──");
{
  stubFetch({ status: 403 });
  const r = await Dir.resolveStaffNames([A, B], { viewerPermissions: WITH_PERMISSION });
  check("no name is returned", r.names.size === 0, r.names.size);
  check("the viewer is reported as NOT authorized", r.authorized === false, String(r.authorized));
  check("and the refusal is recorded as a denial", r.denied === true, String(r.denied));
  check("exactly one request was made — it did not page after a refusal", calls.length === 1, calls.length);
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 4. Other failures resolve to nothing but do not claim a denial
// ---------------------------------------------------------------------------
console.log("\n── 4. A transient fault is not a permission fact ──");
{
  stubFetch({ status: 500 });
  const r = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION });
  check("no name is returned", r.names.size === 0, r.names.size);
  check("the viewer is NOT recorded as unauthorized", r.authorized === true, String(r.authorized));
  check("and not recorded as denied", r.denied === false, String(r.denied));
  restoreFetch();

  // A network-level throw must be handled the same way.
  calls = [];
  global.fetch = async () => {
    throw new Error("synthetic network failure");
  };
  const t = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION });
  check("a thrown fetch yields no name", t.names.size === 0, t.names.size);
  check("and does not claim a denial", t.denied === false, String(t.denied));
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 5. Malformed rows yield nothing rather than half a name
// ---------------------------------------------------------------------------
console.log("\n── 5. A row that cannot be read is skipped, not guessed ──");
{
  stubFetch({
    rows: [
      { staffId: A, displayName: "Adaeze Synthetic" }, // valid
      { staffId: B }, // no displayName
      { staffId: C, displayName: "   " }, // blank displayName
      { id: "44444444-4444-4444-8444-444444444444", displayName: "Id field instead" }, // `id` accepted
      { staffId: "not-a-uuid", displayName: "Bad id" }, // malformed id
      { displayName: "No id at all" },
      null,
      "a string row",
      [],
    ],
  });
  const r = await Dir.resolveStaffNames([A, B, C, "44444444-4444-4444-8444-444444444444"], { viewerPermissions: WITH_PERMISSION });
  check("only the readable rows resolved", r.names.size === 2, Array.from(r.names.entries()).join(" | "));
  check("the valid row resolved", r.names.get(A) === "Adaeze Synthetic", r.names.get(A));
  check("the row missing displayName did not resolve", r.names.has(B) === false);
  check("the blank displayName did not resolve", r.names.has(C) === false);
  check("a row keyed by `id` resolves", r.names.get("44444444-4444-4444-8444-444444444444") === "Id field instead");
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 6. A name is only ever displayName
// ---------------------------------------------------------------------------
console.log("\n── 6. Only displayName is a name ──");
{
  stubFetch({
    rows: [
      { staffId: A, email: "adaeze@example.invalid", name: "From name field", fullName: "From fullName" },
      { staffId: B, email: "bayo@example.invalid", displayName: "Bayo Synthetic" },
    ],
  });
  const r = await Dir.resolveStaffNames([A, B], { viewerPermissions: WITH_PERMISSION });
  check("a row with only email/name/fullName does NOT resolve", r.names.has(A) === false, r.names.get(A));
  check("a row with displayName resolves", r.names.get(B) === "Bayo Synthetic", r.names.get(B));
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 7. No ids means no request
// ---------------------------------------------------------------------------
console.log("\n── 7. Nothing to resolve means nothing is fetched ──");
{
  stubFetch({ rows: [] });
  const empty = await Dir.resolveStaffNames([], { viewerPermissions: WITH_PERMISSION });
  check("an empty request list makes NO network call", calls.length === 0, calls.length);
  check("and returns an empty result", empty.names.size === 0, empty.names.size);
  check("authorized defaults to true (no denial was observed)", empty.authorized === true, String(empty.authorized));

  calls = [];
  const junk = await Dir.resolveStaffNames(["not-a-uuid", "", "   "], { viewerPermissions: WITH_PERMISSION });
  check("only junk ids also make NO network call", calls.length === 0, calls.length);
  check("and yield nothing", junk.names.size === 0, junk.names.size);
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 8. Paging stops at the limit
// ---------------------------------------------------------------------------
console.log("\n── 8. Paging is bounded ──");
{
  // A full page that never contains the wanted id: the resolver must stop at `limit`.
  const full = Array.from({ length: 100 }, (_, i) => ({
    staffId: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
    displayName: `Staff ${i} (synthetic)`,
  }));
  stubFetch({ rows: full });
  const r = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION, limit: 2 });
  check("no name resolved", r.names.size === 0, r.names.size);
  check("paging stopped at the configured limit", calls.length === 2, calls.length);
  check("the first page was requested", /page=1/.test(calls[0]), calls[0]);
  check("and the second", calls.length > 1 && /page=2/.test(calls[1]), calls[1]);

  /*
   * A FULL PAGE THAT DOES NOT CONTAIN THE WANTED ID STILL PAGES ON, up to the limit. That
   * is correct — the id may be on a later page — and the first version of this test
   * asserted otherwise. What matters is that the WORK IS BOUNDED, which the check above
   * establishes.
   */
  calls = [];
  const bounded = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION, limit: 5 });
  check("an absent id still pages on, but stops at the limit", calls.length === 5, calls.length);
  check("and yields nothing", bounded.names.size === 0, bounded.names.size);

  // A page shorter than pageSize proves the directory ended, so paging stops.
  calls = [];
  stubFetch({ rows: full.slice(0, 20) });
  const shortPage = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION, limit: 5 });
  check("a short page ends the paging", calls.length === 1, calls.length);
  check("and yields nothing for an absent id", shortPage.names.size === 0, shortPage.names.size);
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 9. A malformed envelope is not a name
// ---------------------------------------------------------------------------
console.log("\n── 9. A response that does not match the paging contract ──");
{
  stubFetch({ body: { nope: true } });
  const r = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION });
  check("no name is produced from an unusable envelope", r.names.size === 0, r.names.size);
  check("and no denial is claimed", r.denied === false, String(r.denied));
  restoreFetch();

  stubFetch({ rows: "not an array" });
  const r2 = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION });
  check("no name is produced when `data` is not a list", r2.names.size === 0, r2.names.size);
  restoreFetch();
}

// ---------------------------------------------------------------------------
// 10. THE PERMISSION IS CHECKED BEFORE ANY REQUEST (Round 6, item 4)
//
// The brief's requirement is exact: an unauthorized viewer generates ZERO directory
// requests. Not one refused request — zero. The stub below records every URL it is asked
// for, so "zero" is asserted directly rather than inferred from the empty result.
// ---------------------------------------------------------------------------
console.log("\n── 10. An unauthorized viewer generates no directory request ──");
{
  stubFetch({ rows: [{ staffId: A, displayName: "Ada Okonkwo" }] });
  const r = await Dir.resolveStaffNames([A, B], { viewerPermissions: WITHOUT_PERMISSION });
  check("no name is resolved without the permission", r.names.size === 0, r.names.size);
  check("ZERO requests reached the gateway", calls.length === 0, calls.join(", "));
  check("the result reports the viewer is not authorized", r.authorized === false, String(r.authorized));
  /*
   * `denied` must stay FALSE. Nothing was refused, so claiming a refusal would be a
   * fabricated fact in the audit trail: the operator would read "the backend refused you"
   * when the backend was never asked.
   */
  check("no refusal is claimed, because nothing was asked", r.denied === false, String(r.denied));
  restoreFetch();

  // An absent permission list is treated exactly like an empty one: do not ask.
  stubFetch({ rows: [{ staffId: A, displayName: "Ada Okonkwo" }] });
  const omitted = await Dir.resolveStaffNames([A]);
  check("an omitted permission list issues ZERO requests", calls.length === 0, calls.join(", "));
  check("and is reported as unauthorized", omitted.authorized === false, String(omitted.authorized));
  restoreFetch();

  stubFetch({ rows: [{ staffId: A, displayName: "Ada Okonkwo" }] });
  const emptyList = await Dir.resolveStaffNames([A], { viewerPermissions: [] });
  check("an empty permission list issues ZERO requests", calls.length === 0, calls.join(", "));
  restoreFetch();

  // A permission that merely LOOKS like it must not satisfy an exact check.
  for (const near of [["staff.read.all"], ["staff.readonly"], ["STAFf.READ"], ["staff"]]) {
    stubFetch({ rows: [{ staffId: A, displayName: "Ada Okonkwo" }] });
    const near1 = await Dir.resolveStaffNames([A], { viewerPermissions: near });
    check(`"${near[0]}" does not stand in for staff.read`, calls.length === 0, calls.join(", "));
    check(`"${near[0]}" yields no name`, near1.names.size === 0, near1.names.size);
    restoreFetch();
  }

  // And the positive control, in the same section, so the zeros above mean something:
  stubFetch({ rows: [{ staffId: A, displayName: "Ada Okonkwo" }] });
  const permitted = await Dir.resolveStaffNames([A], { viewerPermissions: WITH_PERMISSION });
  check("WITH the permission a request IS made", calls.length === 1, calls.length);
  check("and the name resolves", permitted.names.get(A.toLowerCase()) === "Ada Okonkwo", permitted.names.get(A.toLowerCase()));
  restoreFetch();
}

console.log("");
if (failed > 0) {
  console.error(`${passed}/${passed + failed} passed — ${failed} FAILED`);
  process.exit(1);
}
console.log(`${passed}/${passed} passed`);
