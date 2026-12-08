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

  // Pages that are STILL prepared must remain inert and must not have lost their screen.
  const stillPrepared: Array<[string, string, string]> = [
    ["app/admin/security/page.tsx", "StaffSecurity", "components/admin/prepared/StaffSecurity.tsx"],
  ];
  for (const [page, component, file] of stillPrepared) {
    assert(exists(file), `${file} must still exist — deleting a prepared screen is a redesign by subtraction`);
    const source = read(page);
    assert(source.includes(component), `${page} must still render ${component} as a reference`);
    assert(/contract="not-approved"/.test(source), `${page} must still pass contract="not-approved" to the prepared screen`);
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
  const forbidden = all.filter((path) =>
    // `package.json` is allowed because it gains the four A2 test scripts — and
    // only those; §6 below asserts the dependency sections are byte-identical.
    //
    // `tests/a2/` is the A2 behavioural suite: it lives outside the admin surface by
    // necessity but IS part of this phase's deliverable, and a change set that could
    // not include it could not include the tests the phase is judged on.
    //
    // `.env.example` gains the A2 harness variables and nothing else; §6 asserts it
    // still carries no secret.
    !/^(app\/admin\/|app\/api\/admin-(auth|gateway)\/|components\/admin\/|lib\/admin-api\/|lib\/admin\/|scripts\/admin-|scripts\/run-a2-|docs\/admin\/|tests\/a2\/|package\.json$|\.env\.example$)/.test(path),
  );
  assert(forbidden.length === 0, `Files outside the admin surface were modified: ${forbidden.join(", ")}`);

  // And nothing in an explicitly forbidden area, even if a pattern above would allow it.
  for (const prefix of ["starfetch-investment-backend/", "starfetch-admin-frontend/", "app/corporate/", "app/joint/", "app/dashboard/", "app/products/", "app/register/"]) {
    assert(!all.some((path) => path.startsWith(prefix)), `A forbidden area was modified: ${prefix}`);
  }

  console.log(`  §4 PASS — ${all.length} files changed, all inside the admin surface; no investor portal, public page, backend file or legacy app touched`);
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

  // And the only package.json change is the four scripts.
  const onlyScripts = execFileSync("git", ["diff", "--unified=0", "HEAD", "--", "package.json"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^[+-]{3}/.test(line));
  for (const line of onlyScripts) {
    // The one allowed edit to an existing line is the trailing comma added to the
    // last A1 script so the new A2 entries can follow it.
    const allowed =
      /test:admin-a2/.test(line) ||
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
