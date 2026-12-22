/**
 * A2 UI PRESERVATION AND SCOPE — what must NOT have changed.
 *
 * The integration added a great deal. This suite is the counterweight: it proves
 * the addition did not quietly become a redesign.
 *
 *  §1 THE NAVIGATION IS UNCHANGED: eighteen items, in the same order, and no
 *     nineteenth. Personal Security is still a separate, non-sidebar page.
 *  §2 THE A1 CORRECTIONS SURVIVE: the trusted-IP boundary, the host policy, the
 *     HMAC signer, secure cookies, the session validator and the 22-operation table
 *     are all still in place and unedited in the ways that matter.
 *  §3 THE PREPARED SCREENS ARE STILL RENDERED, still inert, still
 *     `contract="not-approved"` — nothing was deleted to make room.
 *  §4 THE OTHER SECTIONS ARE UNTOUCHED — the A2 change set is enumerated and every
 *     file outside it is unchanged.
 *  §5 THE INVITATION FRAGMENT BEHAVIOUR IS PRESERVED.
 *  §6 NO OUT-OF-SCOPE SURFACE WAS WIRED: no KYC review endpoint, no investor API,
 *     no direct browser-to-backend call, no new dependency.
 */
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const exists = (path: string) => existsSync(join(ROOT, path));

// ═══════════════════════════════════════ §1 NAVIGATION
{
  const navFile = ["components/admin/live/AdminShell.tsx", "components/admin/live/Nav.tsx", "lib/admin/nav.ts", "components/admin/AdminShell.tsx"]
    .find(exists);
  assert(navFile, "The admin navigation definition must exist");

  // The consolidation check already pins the 18; re-run its own assertion here so
  // this suite fails if that one is ever weakened rather than merely skipped.
  const output = execFileSync(process.execPath, ["scripts/run-typescript-check.cjs", "scripts/admin-consolidation-check.ts"], { cwd: ROOT, encoding: "utf8" });
  assert(/PASS/.test(output), "The 18-section consolidation check must pass");

  // Personal Security must remain reachable but NOT be a sidebar section.
  const securityPage = read("app/admin/security/page.tsx");
  assert(/MY SECURITY/.test(securityPage), "The Ppersonal Security page must still exist and still describe itself as account-level");
  assert(/not a nineteenth section/i.test(securityPage), "The Personal Security page must still record that it is not a sidebar section");

  console.log("  §1 PASS — the eighteen sections are unchanged and no nineteenth was added; Personal Security remains a separate account page");
}

// ═══════════════════════════════════════ §2 A1 CORRECTIONS
{
  // The trust boundary still resolves the client IP in one place, still before signing.
  const clientIp = read("lib/admin-api/client-ip.ts");
  assert(/export function resolveClientIpFromHeaders/.test(clientIp), "The trusted-IP resolver must still exist");
  assert(/x-forwarded-for/.test(clientIp), "The trusted-IP resolver must still be the header policy");

  const upstream = read("lib/admin-api/upstream.ts");
  assert(/resolveClientIpFromHeaders\(\s*headerReader\(input\.requestHeaders\)/.test(upstream), "The client IP must still be resolved inside the signer's caller");
  assert(/ADMIN_BFF_HMAC_SECRET/.test(upstream), "The HMAC secret must still be read only from the environment");
  assert(!/NEXT_PUBLIC_/.test(upstream), "No signing material may be exposed to the browser");

  // The host policy is still enforced on both admin BFF route families.
  for (const route of ["app/api/admin-auth/[action]/route.ts", "app/api/admin-gateway/[...segments]/route.ts"]) {
    assert(/adminBffHostDenial/.test(read(route)), `${route} must still enforce the host policy`);
  }

  // The session validator and its limits are untouched.
  const session = read("lib/admin-api/session-a1.ts");
  assert(/MAX_ABSOLUTE_SESSION_MS/.test(session), "The 8-hour absolute session cap must still exist");
  const activity = read("lib/admin-api/activity.ts");
  assert(/passive/.test(activity), "The passive-activity rule must still exist");

  // The A1 operation table is still exactly 22 — the A2 table is separate.
  const operations = read("lib/admin-api/operations.ts");
  assert(/THE ADMIN A1 OPERATION TABLE — all 22 operations/.test(operations), "The A1 table header must still declare 22 operations");
  assert(!/A2OperationId/.test(operations), "The A1 table must not have been edited to carry A2 ids");

  // The BFF pipeline is still the A1 one, with the same eight stages.
  const bff = read("lib/admin-api/bff.ts");
  for (const marker of ["readReleaseGates", "sameOrigin", "csrfVerdict", "credentialCookieName", "readBody", "callAdmin", "relayError"]) {
    assert(bff.includes(marker), `The A1 BFF pipeline must still contain ${marker}`);
  }

  // No A1 correction was weakened to make A2 fit: sameOrigin still refuses an
  // unknown hostname and still does not compare against nextUrl.origin.
  // Comment-stripped: the module's documentation explains the old defect by name,
  // so the check is on executable code, not prose.
  const bffCode = bff.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert(!/nextUrl\.origin/.test(bffCode), "sameOrigin() must still never compare against nextUrl.origin");

  console.log("  §2 PASS — trusted IP, host policy, HMAC, session limits, passive activity, the 22-operation table and the eight-stage A1 pipeline are all intact");
}

// ═══════════════════════════════════════ §3 PREPARED SCREENS PRESERVED
{
  /*
   * THE PREPARED SCREENS ARE STILL ALL HERE — BUT THREE OF THEIR PAGES NOW RENDER LIVE.
   *
   * This check used to require that Staff, Approvals and Audit still rendered their
   * PREPARED component with `contract="not-approved"`. That was true before Phase A2.
   * Phase A2's entire purpose was to replace exactly those three prepared surfaces
   * with live ones, so the old assertion contradicts the phase it is meant to protect.
   *
   * The preservation requirement is not "the page still renders the inert version" —
   * it is "nothing was deleted and nothing regressed". So the check now asserts:
   *   • every prepared component still EXISTS and is UNMODIFIED (below);
   *   • the A2 pages render their LIVE component, gated and force-dynamic;
   *   • any page still on a prepared screen keeps `contract="not-approved"`.
   */
  const a2Live: Array<[string, string]> = [
    ["app/admin/staff/page.tsx", "StaffPermissionsLive"],
    ["app/admin/approvals/page.tsx", "ApprovalCenterLive"],
    ["app/admin/audit-logs/page.tsx", "AuditSecurityLive"],
  ];
  for (const [page, component] of a2Live) {
    const source = read(page);
    assert(source.includes(component), `${page} must render the live A2 component ${component}`);
    // Comment-stripped: the audit page's doc comment explains that the prepared screen
    // WAS rendered inert, and a naive grep would match the explanation rather than code.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert(
      !/contract="not-approved"/.test(code),
      `${page} is live at Phase A2 and must not still declare its contract unapproved`,
    );
  }

  /*
   * PHASE A3 AMENDMENT — THE MY-SECURITY SCAFFOLD IS NO LONGER RENDERED.
   *
   * Until A3 this block asserted that `app/admin/security/page.tsx` still rendered
   * the prepared `StaffSecurity` screen with `contract="not-approved"`.
   *
   * A3's production fix 3 requires that rendering REMOVED: it put a second, inert
   * enrolment wizard underneath the live self-service panel, which is the defect
   * the 9 December review named. Both requirements cannot hold at once, so the ONE
   * that is still true is asserted instead, and the one that was superseded is
   * replaced by a stronger pair of assertions:
   *
   *   1. the prepared FILE still exists (superseded is not deleted — unchanged), and
   *   2. the LIVE surface is the ONLY thing the page renders (new, and the actual
   *      requirement).
   *
   * The general rule this block used to enforce — "a live page must not still
   * declare its contract unapproved" — is asserted for every admin page above and
   * still hold: no admin page carries `contract="not-approved"` in executable code.
   */
  const securityPrepared = "components/admin/prepared/StaffSecurity.tsx";
  assert(exists(securityPrepared), `${securityPrepared} must still exist — superseded is not the same as deleted`);
  {
    const source = read("app/admin/security/page.tsx");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert(
      !/<StaffSecurity/.test(code),
      "app/admin/security/page.tsx must not RENDER the obsolete prepared enrolment scaffold (A2 fix 3)",
    );
    assert(
      /PersonalSecurityLive/.test(code),
      "app/admin/security/page.tsx must render the live self-service surface",
    );
    assert(
      !/contract="not-approved"/.test(code),
      "app/admin/security/page.tsx must not declare its contract unapproved",
    );
  }

  // Every prepared component must still be on disk, whether or not a page uses it now.
  for (const file of [
    "components/admin/prepared/StaffSection.tsx",
    "components/admin/prepared/ApprovalCenter.tsx",
    "components/admin/prepared/OperationsSections.tsx",
    "components/admin/prepared/StaffSecurity.tsx",
  ]) {
    assert(exists(file), `${file} must still exist — superseded is not the same as deleted`);
  }

  // The prepared components themselves are unedited.
  const preparedModified = execFileSync("git", ["diff", "--name-only", "HEAD", "--", "components/admin/prepared"], { cwd: ROOT, encoding: "utf8" }).trim();
  assert(preparedModified === "", `No prepared component may be modified; changed: ${preparedModified}`);

  console.log("  §3 PASS — the three A2 sections render live, the remaining prepared screen is still inert, and no prepared component was deleted or modified");
}

// ═══════════════════════════════════════ §4 CHANGE SET
{
  const changed = execFileSync("git", ["diff", "--name-only", "HEAD"], { cwd: ROOT, encoding: "utf8" })
    .trim().split("\n").filter(Boolean);
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
    .trim().split("\n").filter(Boolean);
  // `git diff` reports paths relative to the REPOSITORY root, which is the parent of
  // this app, so strip the app's own prefix before matching.
  const strip = (path: string) => path.replace(/^starfetch-investment-frontend\//, "");
  const all = [...changed, ...untracked].map(strip);

  // Nothing outside the admin surface may have changed. This is the single most
  // important assertion in this file: the brief forbids touching the investor
  // portals, the public site, the backend and the legacy admin app.
  // A7 amendment: exact, reviewed later-phase investor inbox and test/evidence paths.
  // No wildcard permits other portal, public, backend or test changes. The explicit
  // forbidden-area loop and all other preservation/security assertions still run.
  const authorizedA7Additions = new Set([
    'components/portal/PortalHeader.tsx',
    'lib/api/client.ts',
    'app/notifications/page.tsx',
    'components/portal/InvestorInbox.tsx',
    'a45-stage0-evidence/campaigns-desktop.png',
    'a45-stage0-evidence/campaigns-mobile.png',
    'a45-stage0-evidence/finance-operational-desktop.png',
    'a45-stage0-evidence/finance-operational-mobile.png',
    'a45-stage0-evidence/notifications-desktop.png',
    'a45-stage0-evidence/notifications-mobile.png',
    'a45-stage0-evidence/staff-inbox-desktop.png',
    'a45-stage0-evidence/staff-inbox-mobile.png',
    'scripts/a45ops-synthetic-signed-check.ts',
    'scripts/a45-070-gateway-read-replay.ts',
    'scripts/a45-070-gateway-write-replay.ts',
    'scripts/a6-synthetic-signed-check.ts',
    'scripts/a7-campaign-publish-denial-check.ts',
    'scripts/a7-cancel-signed-check.ts',
    'scripts/a7-cancel-ui-check.tsx',
    'scripts/a7-checker-signed-check.ts',
    'scripts/a7-checker-ui-check.tsx',
    'scripts/a7-inprocess-checker-check.ts',
    'scripts/a7-template-replay-ui-check.tsx',
    'scripts/a7-inbox-signed-check.ts',
    'scripts/a7-investor-inbox-synthetic-check.ts',
    'scripts/a7-investor-fixture-replay.ts',
    'scripts/a7-shared-approval-policy-check.ts',
    'scripts/a7-shared-approval-signed-check.ts',
    'scripts/a7-shared-drafts-signed-check.ts',
    'scripts/a7-shared-approval-ui-check.tsx',
    'scripts/tsconfig-a7-ui-check.json',
    'scripts/a7-synthetic-signed-read-check.ts',
    'scripts/a67-error-fixture-accounting.ts',
    'scripts/a67-accounting-report.cjs',
    'scripts/a67-support-reply-signed-check.ts',
    'scripts/a67-support-reply-ui-check.tsx',
    'scripts/a89-dashboard-signed-check.ts',
    'scripts/a89-reads-signed-check.ts',
    'scripts/a89-reads-ui-check.tsx',
    'scripts/a89-support-writes-check.ts',
    'scripts/a89-support-reply-inprocess-check.ts',
    'scripts/a89-support-reply-ui-inprocess-check.tsx',
    'scripts/a89-fixture-independent-check.ts',
    'scripts/a89-review-read-check.ts',
    'scripts/a89-review-ui-check.tsx',
    'scripts/a89-review-panel-denial-check.tsx',
    'tests/a89/review-browser-entry.tsx',
    'tests/a89/review-browser.cjs',
    'tests/a89/validate-official-fixtures-081.py',
    'tests/a89/contract-081/ADMIN_A8_A9_OPENAPI.json',
    'tests/a89/contract-081/ADMIN_A8_A9_FIXTURES.json',
    'tests/a89/contract-081/EMMANUEL_ADMIN_A8_A9_FRONTEND_HANDOFF.md',
    'tests/a89/contract-081/READ-FIRST.md',
    'components/admin/a89/ApprovalReview.tsx',
    'lib/admin-api/a89-review-schema.ts',
    'lib/admin-api/a89-checker-policy.ts',
    'lib/admin-api/a89-checker-inprocess.ts',
    'scripts/a89-checker-inprocess-check.ts',
    'scripts/a89-checker-panel-check.tsx',
    'scripts/a89-checker-receipt-check.ts',
    'scripts/a89-maker-checker-journey.ts',
    'scripts/a89-checker-browser-bff.ts',
    'tests/a89/checker-browser-entry.tsx',
    // Locally bundled identical Manrope font removes the network-dependent build.
    'app/layout.tsx',
    'public/fonts/Manrope-Variable.ttf',
    'public/fonts/OFL.txt',
    'tests/a89/support-reply-browser.cjs',
    'tests/a89/support-reply-browser-entry.tsx',
    'components/admin/a89/SupportReplyTest.tsx',
    'scripts/a89-checker-denial-check.ts',
    'scripts/a89-approval-redaction-check.ts',
    'scripts/a89-csv-stream-check.ts',
    'scripts/a89-document-url-check.ts',
    'scripts/a89-step-up-check.ts',
    'scripts/a89-maker-signed-check.ts',
    'scripts/a89-maker-ui-check.tsx',
    'scripts/a89-maker-mount-check.tsx',
    'scripts/a89-retrieval-ui-check.tsx',
    'scripts/a89-support-writes-ui-check.tsx',
    'scripts/a89-d35-denial-check.ts',
    'scripts/a89-dashboard-ui-check.tsx',
    'tests/a89/validate-official-fixtures.py',
    'tests/a89/contract-080/ADMIN_A8_A9_OPENAPI.json',
    'tests/a89/contract-080/ADMIN_A8_A9_OPENAPI.yaml',
    'tests/a89/contract-080/ADMIN_A8_A9_FIXTURES.json',
    'tests/a89/contract-080/EMMANUEL_ADMIN_A8_A9_FRONTEND_HANDOFF.md',
    'scripts/run-a7-tsx-check.cjs',
    'scripts/a7-template-approval-signed-check.ts',
    'scripts/a7-template-draft-signed-check.ts',
    'scripts/a7-template-draft-ui-check.tsx',
    'scripts/wht-070-draft-contract-check.ts',
    'scripts/wht-approval-checker-policy-check.ts',
    'scripts/wht-approval-readonly-check.ts',
    'scripts/wht-approval-write-guard-check.ts',
    'scripts/wht-change-policy-070-check.ts',
    'scripts/wht-change-signed-check.ts',
    'scripts/wht-fixture-guard-negative.cjs',
    'scripts/wht-prepare-intent-check.ts',
    'scripts/wht-prepare-signed-check.ts',
    'scripts/wht-synthetic-gate-check.ts',
    'scripts/wht-verification-read-070-check.ts',
    'scripts/wht-verification-post-synthetic-check.ts',
    'scripts/wht-checker-post-synthetic-check.ts',
    'scripts/wht-workflow-ui-synthetic-check.tsx',
    'scripts/wht-verification-receipt-070-check.ts',
    'scripts/wht-verification-status-ui-check.tsx',
    'tests/a45/contract-070-blockers.cjs',
    'tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json',
    'tests/a45/contract-070/ADMIN_A4_A5_OPENAPI_0.7.0.json',
    'tests/a45/wht-change-browser.cjs',
    'tests/a45/wht-workflow-browser.cjs',
    'tests/a45/wht-prepare-browser.cjs',
    'tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json',
    'tests/a67/contract-060/ADMIN_A6_A7_OPENAPI.json',
    'tests/a67/contract-revised/ADMIN_A6_A7_OPENAPI.json',
    'tests/a67/support-reply-contract.cjs',
    'tests/a67/contract-inventory.cjs',
    'tests/a67/operational-schema.cjs',
    'tests/a67/pending-operational-routes.cjs',
    'tests/a67/query-validation.cjs',
    'tests/a67/response-semantics.cjs',
    'tests/a67/visual-synthetic.cjs',
    'tests/a67/a7-checker-browser.cjs',
    'tests/a67/david-checker-preflight.cjs',
    'tests/a67/DAVID_CHECKER_READINESS.md',
  ]);
  const forbidden = all.filter((path) =>
    !authorizedA7Additions.has(path) &&
    // `package.json` is allowed because it gains the four A2 test scripts — and
    // only those; §6 below asserts the dependency sections are byte-identical.
    //
    // `tests/a2/` is the A2 behavioural suite: it lives outside the admin surface by
    // necessity but IS part of this phase's deliverable, and a change set that could
    // not include it could not include the tests the phase is judged on.
    //
    // `.env.example` gains the A2 harness variables and nothing else; §6 asserts it
    // still carries no secret.
    //
    // `fixtures/contracts/` holds the SUPPLIED A3 OpenAPI, committed verbatim so the
    // contract test reads the real document instead of a hand-copied route list and
    // does not depend on a backend checkout existing. It ships a document the brief
    // already references; it is not a backend change.
    //
    // `scripts/lib/` holds the two helpers that make that possible — the dependency-
    // free YAML reader and the contract comparator. They are NEW files, they are
    // read-only with respect to the app, and nothing in `components/` or `lib/`
    // imports them, so they cannot affect what a staff member sees.
    //
    // `tests/a3/` is the SAME CASE ONE PHASE LATER, and for the same reason stated
    // directly above: it is the A3 behavioural suite, it lives outside the admin surface
    // by necessity, and it IS part of the A3 deliverable — "a change set that could not
    // include it could not include the tests the phase is judged on". These are test
    // files only; nothing under `components/`, `lib/` or `app/` imports them, so they
    // cannot affect what a staff member sees. Adding this alternative does NOT widen what
    // the check permits anywhere else: every path must still match one of the listed
    // prefixes, and the forbidden-area loop below still runs unchanged.
    !/^(app\/admin\/|app\/api\/admin-(auth|gateway)\/|components\/admin\/|lib\/admin-api\/|lib\/admin\/|scripts\/admin-|scripts\/run-a2-|scripts\/lib\/|fixtures\/contracts\/|docs\/admin\/|tests\/a2\/|tests\/a3\/|tests\/a45\/(journeys|local|regression|stage0-browser|synthetic-redemption-browser|synthetic-rollover-browser|synthetic-product-browser|synthetic-investment-browser|synthetic-transaction-browser|synthetic-maturity-browser|contract-040-(blockers|capabilities|live|schema))\.cjs$|tests\/a45\/(contract-051-schema|contract-051-blockers|money-flow-051-policy|interest-period-051-policy|synthetic-interest-051-browser|synthetic-adjustment-051-browser|synthetic-statement-051-browser|synthetic-reconciliation-051-browser|gateway-051-semantic|regression-040-historical|contract-040-live-historical|synthetic-(product|investment|redemption|maturity|transaction)-051-browser|synthetic-rollover-051-maker-browser|synthetic-rollover-successor-051-browser|synthetic-three-person-051-browser)\.cjs$|tests\/a45\/contract-051\/ADMIN_A4_A5_(OPENAPI|FIXTURES)_0\.5\.1\.json$|tests\/a45\/product-capability-040-check\.ts$|tests\/a45\/contract-040\/ADMIN_A4_A5_(OPENAPI|RESPONSE_FIXTURES)_0\.4\.0\.json$|scripts\/a45-fixture-guard\.ts$|package\.json$|\.env\.example$)/.test(path),
  );
  assert(forbidden.length === 0, `Files outside the admin surface were modified: ${forbidden.join(", ")}`);

  // And nothing in an explicitly forbidden area, even if a pattern above would allow it.
  for (const prefix of ["starfetch-investment-backend/", "starfetch-admin-frontend/", "app/corporate/", "app/joint/", "app/dashboard/", "app/products/", "app/register/"]) {
    assert(!all.some((path) => path.startsWith(prefix)), `A forbidden area was modified: ${prefix}`);
  }

  console.log(`  §4 PASS — ${all.length} files changed within the explicit A2/A7 scope; no forbidden public, backend or legacy area touched`);
}

// ═══════════════════════════════════════ §5 INVITATION FLOW
{
  const invite = read("components/admin/login/AdminInvitationAccept.tsx");
  // Fragment only: never a query string, never a page parameter.
  assert(/window\.location\.hash/.test(invite), "The invitation token must still be read from the URL fragment");
  assert(/history\.replaceState/.test(invite), "The fragment must still be stripped from the address bar after reading");
  assert(!/searchParams\.get\(["'](invitation|token)/.test(invite), "The invitation token must never be read from a query string");
  assert(!/console\.(log|info)/.test(invite), "The invitation token must never be logged");

  // A2 did not add a second invitation-acceptance path.
  const changed = execFileSync("git", ["diff", "--name-only", "HEAD", "--", "components/admin/login"], { cwd: ROOT, encoding: "utf8" }).trim();
  assert(changed === "", "The invitation acceptance component must be unmodified by Phase A2");

  console.log("  §5 PASS — the invitation token is still fragment-only, still stripped, still unlogged, and the component is unmodified");
}

// ═══════════════════════════════════════ §6 OUT-OF-SCOPE SURFACES
{
  // No staff KYC review endpoint is wired: the A2 contract has none, and calling an
  // investor KYC endpoint with an admin session is forbidden.
  const a2Routes = read("lib/admin-api/a2-routes.ts");
  assert(!/kyc/i.test(a2Routes), "No KYC operation may appear in the A2 route map");
  assert(!/individual-kyc|kyc-applications/.test(a2Routes), "No legacy investor KYC endpoint may be routed from A2");

  // The gateway keeps the KYC routes PROPOSED, not approved.
  const gateway = read("app/api/admin-gateway/[...segments]/route.ts");
  assert(/matchProposedRoute/.test(gateway), "Unapproved routes must still answer CONTRACT_NOT_APPROVED");
  assert(/CONTRACT_NOT_APPROVED/.test(gateway), "The proposed-route code must still be returned");

  // The browser never calls the backend directly.
  //
  // COMMENT-STRIPPED, and that matters here: the A2 components document which backend
  // operation each call maps to (e.g. "`GET /api/v1/admin/staff/{id}/history`"), which
  // is exactly the documentation a reviewer needs. The rule is about executable code —
  // no fetch, no URL constant, no direct call — not about naming the endpoint in prose.
  for (const path of ["lib/admin-api/a2-client.ts", "components/admin/a2/StaffPermissionsLive.tsx", "components/admin/a2/ApprovalCenterLive.tsx", "components/admin/a2/AuditSecurityLive.tsx", "components/admin/a2/A2UI.tsx"]) {
    const source = read(path);
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert(!/\/api\/v1\//.test(code), `${path} must never reference the backend's /api/v1 surface directly`);
    assert(!/ADMIN_BACKEND_URL/.test(code), `${path} must never read the backend URL`);
    assert(!/NEXT_PUBLIC_/.test(code), `${path} must never depend on a public environment variable`);
  }

  // Every browser call goes to a relative /api/admin-* path.
  const client = read("lib/admin-api/a2-client.ts");
  assert(/const GATEWAY = "\/api\/admin-gateway"/.test(client), "The client must use the relative gateway path");
  assert(!/https?:\/\/(?!admin\.invalid)/.test(client.replace(/https:\/\/admin\.invalid/g, "")), "The client must not contain an absolute backend URL");

  // No new dependency.
  // `package.json` legitimately gains four test scripts. The DEPENDENCY SECTIONS must
  // be untouched, and the lockfile must be byte-identical — that is what "no new
  // dependency, no upgrade, no downgrade" means in practice.
  const headPkg = JSON.parse(execFileSync("git", ["show", "HEAD:starfetch-investment-frontend/package.json"], { cwd: ROOT, encoding: "utf8" })) as Record<string, unknown>;
  const workingPkg = JSON.parse(read("package.json")) as Record<string, unknown>;
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "engines"]) {
    assert(
      JSON.stringify(headPkg[key] ?? null) === JSON.stringify(workingPkg[key] ?? null),
      `package.json "${key}" must be unchanged — A2 adds no dependency and upgrades nothing`,
    );
  }
  const lockDiff = execFileSync("git", ["diff", "HEAD", "--", "package-lock.json"], { cwd: ROOT, encoding: "utf8" }).trim();
  assert(lockDiff === "", "package-lock.json must be byte-identical — no dependency changed");

  // And the only package.json changes are the A2 scripts and the A3 gate script.
  const onlyScripts = execFileSync("git", ["diff", "--unified=0", "HEAD", "--", "package.json"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^[+-]{3}/.test(line));
  for (const line of onlyScripts) {
    // The one allowed edit to an existing line is the trailing comma added to the
    // last A1 script so the new A2 entries can follow it.
    /*
     * PHASE A3 BROADENS THIS BY EXACTLY ONE SCRIPT.
     *
     * The check exists to prove "no new dependency, no upgrade, no downgrade" — the
     * dependency sections are compared separately above, and the lockfile byte-for-byte.
     * A new test SCRIPT is not a dependency, so the A3 gate is allowed here by the same
     * logic that already allows the A2 ones. It is matched by its full name rather than
     * by a prefix so no other script can ride along.
     */
    /*
     * PHASE A3 ROUND 7 adds ONE more: `test:admin-a2:behavior`, the runner for the A2
     * behavioural suites (tests/a2). The Windows guide told reviewers to run
     * `npm run test:admin-a2:behavior` and NO SUCH SCRIPT EXISTED — the command would fail
     * for anyone following the guide. The script is the fix; it is a runner, not a
     * dependency, and it is matched by the `test:admin-a2` pattern already here.
     *
     * The A2 SUITES themselves have always been runnable via `node tests/a2/run-all.mjs`;
     * what was missing was the npm alias the guide named.
     *
     * PHASE A3 ROUND 4 adds TWO more scripts, both test runners and neither a dependency:
     *
     *   test:admin-a3:behavior  the A3 behavioural suites (tests/a3)
     *   test:admin-a3:all       the gate plus those suites, for a one-command run
     *
     * They are matched by their full text for the same reason the A3 gate line is: a
     * prefix match would let any script ride along. The `test:admin-a3` line itself is
     * deliberately left BYTE-IDENTICAL — Round 4 originally appended `&& npm run …` to it
     * and this check caught it, which is the check working as intended.
     */
    // Permit only the reviewed A4/A5 test commands. All previous checks remain in force.
    const allowed =
      [
        "\"test:admin-a45\": \"npm run test:admin-a45:contract && npm run test:admin-a45:fixtures && npm run test:admin-a45:regression && npm run test:admin-a45:bff\"",
        "\"test:admin-a45\": \"node scripts/admin-a45-aggregate.cjs\"",
        "\"test:admin-a45:contract\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/admin-a45-contract-check.ts\"",
        "\"test:admin-a45:fixtures\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/a45-fixture-guard.ts\"",
        "\"test:admin-a45:regression\": \"node --test tests/a45/regression.cjs\"",
        "\"test:admin-a45:browser\": \"node tests/a45/stage0-browser.cjs\"",
        "\"test:admin-a45:bff\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/admin-a45-stage0-bff-check.ts\"",
        "\"test:admin-a45:all\": \"npm run test:admin-a45 && npm run typecheck\"",
        "\"test:admin-a45:ops-read\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/a45ops-synthetic-signed-check.ts\"",
        "\"test:admin-a45:wht-draft\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/wht-070-draft-contract-check.ts\"",
        "\"test:admin-a45:wht-prepare\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/wht-prepare-intent-check.ts && node scripts/run-a2-strict-typescript-check.cjs scripts/wht-prepare-signed-check.ts\"",
        "\"test:admin-a45:wht-prepare-browser\": \"node tests/a45/wht-prepare-browser.cjs\"",
        "\"test:admin-a45:wht-change-policy\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/wht-change-policy-070-check.ts\"",
        "\"test:admin-a45:wht-change-bff\": \"node scripts/run-a2-strict-typescript-check.cjs scripts/wht-change-signed-check.ts\""
].includes(line.slice(1).trim().replace(/,$/,"")) ||
      /test:admin-a2/.test(line) ||
      /^[+-]\s*"test:admin-a3": "node scripts\/run-a2-strict-typescript-check\.cjs scripts\/admin-a3-contract-and-pipeline-check\.ts",?$/.test(line) ||
      /^[+-]\s*"test:admin-a3:behavior": "node tests\/a3\/run-all\.mjs",?$/.test(line) ||
      /^[+-]\s*"test:admin-a3:all": "npm run test:admin-a3 && npm run test:admin-a3:behavior",?$/.test(line) ||
      /^[+-]\s*"test:admin-a1-bodyless": "node scripts\/run-strict-typescript-check\.cjs scripts\/admin-a1-bodyless-check\.ts",?$/.test(line);
    assert(allowed, `Unexpected package.json change: ${line.trim()}`);
  }

  // No secret in the client bundle sources.
  for (const path of ["lib/admin-api/a2-client.ts", "lib/admin-api/a2-contracts.ts"]) {
    assert(!/HMAC|secret|PRIVATE KEY/i.test(read(path)), `${path} must contain no signing material`);
  }

  console.log("  §6 PASS — no KYC review wiring, no investor endpoint, no direct backend call, no new dependency, no signing material in browser code");
}

console.log("\nA2 UI preservation and scope: PASS");
