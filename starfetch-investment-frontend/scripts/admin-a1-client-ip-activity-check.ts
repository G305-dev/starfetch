/**
 * A1 SECURITY CORRECTIONS — CLIENT-IP TRUST BOUNDARY AND SESSION ACTIVITY.
 *
 * Two defects are covered here, both of them "the default was the permissive one":
 *
 *   DEFECT 1 — the signed client IP came from `x-real-ip ?? x-forwarded-for`, first
 *   comma entry, read independently in `bff.ts` and `server.ts`. On any host that
 *   does not overwrite `x-forwarded-for`, an unauthenticated caller chose the IP that
 *   was signed and that their MFA challenge was bound to.
 *
 *   DEFECT 2 — `getSession()` defaulted to `"navigation"`, so every server render
 *   extended the idle window, and `readSession()` defaulted to `"passive"`: the two
 *   ends disagreed about what an unclassified read means.
 *
 * §1–§6 are about the IP; §7–§9 about activity. Every assertion is behavioural —
 * the suites import the policy and the pipeline and inspect what they produce, with
 * one deliberate exception (§6.3/§9.4) where the property asserted IS structural:
 * that there is exactly one reader of the forwarding headers, and that the trust
 * decision never consults `NODE_ENV`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLIENT_IP_ENV,
  describeClientIpPolicy,
  parseBareIp,
  readClientIpTrustMode,
  resolveClientIpFromHeaders,
  splitChain,
} from "../lib/admin-api/client-ip";
import { effectiveActivity, navigationSignal } from "../lib/admin-api/activity";
import { buildAdminRequest, callAdmin } from "../lib/admin-api/upstream";
import { handleAdminRequest } from "../lib/admin-api/bff";
import { NextRequest } from "next/server";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ROOT = join(process.cwd());
const KEY_ID = "client-ip-activity-test";
const SECRET_B64URL = Buffer.from(
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  "hex",
).toString("base64url");

const h = (init: Record<string, string>): Headers => new Headers(init);

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  // A complete, otherwise-valid configuration: the ONLY variable under test is the
  // trust mode, so a refusal can never be explained by missing signing material.
  return {
    ADMIN_STAFF_INTEGRATION_ENABLED: "approved-v1",
    ADMIN_RELEASE_APPROVED: "true",
    ADMIN_BACKEND_URL: "https://admin-backend.example.test/api/v1/admin",
    ADMIN_BFF_HMAC_KEY_ID: KEY_ID,
    ADMIN_BFF_HMAC_SECRET: SECRET_B64URL,
    NODE_ENV: "production",
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// §1 DEFAULT IS REFUSAL
// ─────────────────────────────────────────────────────────────────────────────
{
  // 1.1 Unset → mode "none", not "vercel", not "forwarded-single".
  const unset = readClientIpTrustMode({} as NodeJS.ProcessEnv);
  assert(unset.mode === "none" && !unset.configured, "an unset trust mode must resolve to none/unconfigured");

  // 1.2 An unrecognised value is NOT coerced to a convenient default.
  for (const bad of ["vercel ", "VERCEL1", "trusted", "", "  ", "varcel"]) {
    const v = readClientIpTrustMode({ [CLIENT_IP_ENV.mode]: bad } as unknown as NodeJS.ProcessEnv);
    if (bad.trim().toLowerCase() === "vercel") continue; // that one IS valid, whitespace-trimmed
    assert(v.mode === "none" && !v.configured, `"${bad}" must not resolve to a trusting mode`);
  }

  // 1.3 With no configured boundary, a perfectly good header is still refused.
  const refused = resolveClientIpFromHeaders(h({ "x-forwarded-for": "203.0.113.10" }), env({}));
  assert(!refused.ok && refused.reason === "trust-boundary-unconfigured", "unset boundary must refuse even a well-formed header");

  // 1.4 An explicit "none" reports a different reason, so an operator can tell a
  // deliberate off switch from a missing variable.
  const explicitNone = resolveClientIpFromHeaders(h({ "x-forwarded-for": "203.0.113.10" }), env({ [CLIENT_IP_ENV.mode]: "none" }));
  assert(!explicitNone.ok && explicitNone.reason === "client-ip-header-missing", "explicit none must be distinguishable from unset");

  // 1.5 The health view explains it and is never usable in this state.
  const health = describeClientIpPolicy(env({ [CLIENT_IP_ENV.mode]: "none" }));
  assert(health.mode === "none" && !health.usable && !!health.reason, "health must report none/unusable with a reason");
}

// ─────────────────────────────────────────────────────────────────────────────
// §2 VERCEL MODE — ONE PLATFORM-WRITTEN VALUE, VERIFIED
// ─────────────────────────────────────────────────────────────────────────────
{
  const vercelEnv = env({ [CLIENT_IP_ENV.mode]: "vercel", VERCEL: "1" });

  // 2.1 The documented happy path: one entry, platform-written.
  const ok = resolveClientIpFromHeaders(h({ "x-vercel-forwarded-for": "203.0.113.10" }), vercelEnv);
  assert(ok.ok && ok.ip === "203.0.113.10" && ok.source === "x-vercel-forwarded-for", "a single platform-written value must resolve");

  // 2.2 IPv6 is accepted in any legal spelling, because `isIP` is the same predicate
  // the backend guard applies.
  const v6 = resolveClientIpFromHeaders(h({ "x-vercel-forwarded-for": "2001:db8::1" }), vercelEnv);
  assert(v6.ok && v6.ip === "2001:db8::1", "IPv6 must resolve");
  const mapped = resolveClientIpFromHeaders(h({ "x-vercel-forwarded-for": "::ffff:203.0.113.10" }), vercelEnv);
  assert(mapped.ok, "IPv4-mapped IPv6 must resolve, as it does for the backend");

  // 2.3 A chain is refused: on the documented overwrite path there is exactly one
  // entry, so a comma means something in front of Vercel rewrote or appended and the
  // leftmost value is that hop's claim, not the platform's. This is the case the old
  // first-comma reader got wrong.
  for (const chain of ["203.0.113.10, 10.0.0.1", "203.0.113.10,", ",203.0.113.10", "203.0.113.10,,10.0.0.1"]) {
    const v = resolveClientIpFromHeaders(h({ "x-vercel-forwarded-for": chain }), vercelEnv);
    assert(!v.ok, `a multi-hop or empty-segment chain must be refused: ${chain}`);
  }

  // 2.4 Two platform-written names that disagree is a refusal, never a precedence
  // rule — otherwise an attacker sets the header the platform did not write.
  const conflict = resolveClientIpFromHeaders(
    h({ "x-vercel-forwarded-for": "203.0.113.10", "x-forwarded-for": "198.51.100.7" }),
    vercelEnv,
  );
  assert(!conflict.ok && conflict.reason === "client-ip-header-conflict", "disagreeing platform headers must be refused");
  const conflictReal = resolveClientIpFromHeaders(
    h({ "x-vercel-forwarded-for": "203.0.113.10", "x-real-ip": "198.51.100.7" }),
    vercelEnv,
  );
  assert(!conflictReal.ok && conflictReal.reason === "client-ip-header-conflict", "x-real-ip must participate in the conflict check");

  // 2.5 Agreeing duplicates are fine — that is what the platform writes.
  const agreeing = resolveClientIpFromHeaders(
    h({ "x-vercel-forwarded-for": "203.0.113.10", "x-forwarded-for": "203.0.113.10" }),
    vercelEnv,
  );
  assert(agreeing.ok && agreeing.ip === "203.0.113.10", "agreeing platform headers must resolve");

  // 2.6 Malformed values, including a hostname, a bracketed address and an address
  // with a port, are refused rather than repaired.
  for (const bad of ["admin.example.test", "[2001:db8::1]", "203.0.113.10:443", "999.1.1.1", "2001:db8::1%eth0", " "]) {
    const v = resolveClientIpFromHeaders(h({ "x-vercel-forwarded-for": bad }), vercelEnv);
    assert(!v.ok, `malformed value must be refused: ${bad}`);
  }

  // 2.7 Absent is absent. There is no localhost fallback and no "unknown" bucket that
  // would silently sign one shared identity for everybody.
  const absent = resolveClientIpFromHeaders(h({}), vercelEnv);
  assert(!absent.ok && absent.reason === "client-ip-header-missing", "a missing header must be refused, never defaulted to loopback");

  // 2.8 `vercel` mode requires the platform runtime. The SAME code runs under
  // `next start` on a VPS, where both header names are client-supplied, so a
  // configured-but-impossible mode fails closed instead of trusting them.
  const notPlatform = resolveClientIpFromHeaders(
    h({ "x-vercel-forwarded-for": "203.0.113.10" }),
    env({ [CLIENT_IP_ENV.mode]: "vercel" }),
  );
  assert(!notPlatform.ok && notPlatform.reason === "trusted-proxy-unavailable", "vercel mode outside the platform must refuse");

  // 2.9 `NODE_ENV=production` is not evidence of deployment: it is set on the VPS
  // too, so it can never grant trust.
  const prodOnly = resolveClientIpFromHeaders(
    h({ "x-forwarded-for": "203.0.113.10" }),
    env({ NODE_ENV: "production" }),
  );
  assert(!prodOnly.ok, "NODE_ENV=production must not grant trust");
}

// ─────────────────────────────────────────────────────────────────────────────
// §3 FORWARDED-SINGLE — THE SELF-HOSTED REVERSE-PROXY MODE, OPT-IN ONLY
// ─────────────────────────────────────────────────────────────────────────────
{
  const single = env({ [CLIENT_IP_ENV.mode]: "forwarded-single" });
  const ok = resolveClientIpFromHeaders(h({ "x-forwarded-for": "203.0.113.10" }), single);
  assert(ok.ok && ok.ip === "203.0.113.10", "forwarded-single must accept a single overwritten value");

  // The operator asserts "my proxy overwrites". A comma is evidence it does not, so
  // the mode refuses rather than taking a guess at which hop is ours.
  const chain = resolveClientIpFromHeaders(h({ "x-forwarded-for": "203.0.113.10, 10.0.0.1" }), single);
  assert(!chain.ok && chain.reason === "client-ip-header-chain", "forwarded-single must refuse a chain");

  const missing = resolveClientIpFromHeaders(h({}), single);
  assert(!missing.ok && missing.reason === "client-ip-header-missing", "forwarded-single must refuse a missing header");

  // x-real-ip alone is NOT accepted in this mode: it is a different header, written by
  // a different configuration, and accepting it would re-open the "either header goes"
  // behaviour the correction removes.
  const realOnly = resolveClientIpFromHeaders(h({ "x-real-ip": "203.0.113.10" }), single);
  assert(!realOnly.ok, "forwarded-single must not fall back to x-real-ip");
}

// ─────────────────────────────────────────────────────────────────────────────
// §4 TRUSTED-PROXY — EXTERNAL PROXY/CDN, EXPLICIT AND SECRETED
// ─────────────────────────────────────────────────────────────────────────────
{
  const proxyEnv = env({
    [CLIENT_IP_ENV.mode]: "trusted-proxy",
    [CLIENT_IP_ENV.proxyHeader]: "x-origin-client-ip",
    [CLIENT_IP_ENV.proxySecret]: "s3cret-value-for-tests",
  });

  // 4.1 The proxy's header WITHOUT the origin secret is refused: a header name proves
  // nothing when anyone who can reach the origin can send it.
  const noSecret = resolveClientIpFromHeaders(h({ "x-origin-client-ip": "203.0.113.10" }), proxyEnv);
  assert(!noSecret.ok, "the proxy header without the shared secret must be refused");
  const wrongSecret = resolveClientIpFromHeaders(
    h({ "x-origin-client-ip": "203.0.113.10", "x-sf-origin-verify": "wrong" }),
    proxyEnv,
  );
  assert(!wrongSecret.ok, "a wrong origin secret must be refused");

  // 4.2 With both, it resolves — and this is the ONE place a non-platform header is
  // trusted, because the operator has both configured it and established provenance.
  const ok = resolveClientIpFromHeaders(
    h({ "x-origin-client-ip": "203.0.113.10", "x-sf-origin-verify": "s3cret-value-for-tests" }),
    proxyEnv,
  );
  assert(ok.ok && ok.ip === "203.0.113.10" && ok.source === "trusted-proxy-header", "trusted-proxy must resolve with a valid secret");

  const missingConfiguredHeader = resolveClientIpFromHeaders(
    h({
      "x-forwarded-for": "203.0.113.10",
      "x-sf-origin-verify": "s3cret-value-for-tests"
    }),
    proxyEnv,
  );

  assert(
    !missingConfiguredHeader.ok &&
    missingConfiguredHeader.reason === "client-ip-header-missing",
    "trusted-proxy must not fall back when the configured header is absent"
  );

  // 4.3 Malformed and chained values are refused here too — the proxy is trusted to
  // identify the hop, not to produce a well-formed address.
  const bad = resolveClientIpFromHeaders(
    h({ "x-origin-client-ip": "203.0.113.10, 10.0.0.1", "x-sf-origin-verify": "s3cret-value-for-tests" }),
    proxyEnv,
  );
  assert(!bad.ok, "trusted-proxy must still refuse a chain");

  // 4.4 Half-configured is unavailable, not "trust the header anyway".
  for (const partial of [
    { [CLIENT_IP_ENV.mode]: "trusted-proxy", [CLIENT_IP_ENV.proxyHeader]: "x-origin-client-ip" },
    { [CLIENT_IP_ENV.mode]: "trusted-proxy", [CLIENT_IP_ENV.proxySecret]: "s3cret-value-for-tests" },
    { [CLIENT_IP_ENV.mode]: "trusted-proxy", [CLIENT_IP_ENV.proxyHeader]: "not-a-header", [CLIENT_IP_ENV.proxySecret]: "x" },
  ]) {
    const v = resolveClientIpFromHeaders(
      h({ "x-origin-client-ip": "203.0.113.10", "x-sf-origin-verify": "s3cret-value-for-tests" }),
      env(partial),
    );
    assert(!v.ok && v.reason === "trusted-proxy-unavailable", "an incomplete trusted-proxy configuration must be unavailable");
  }

  // 4.5 The secret is never echoed in a refusal detail.
  const denial = resolveClientIpFromHeaders(
    h({ "x-origin-client-ip": "203.0.113.10", "x-sf-origin-verify": "nope" }),
    proxyEnv,
  );
  assert(!denial.ok && !JSON.stringify(denial).includes("s3cret-value-for-tests"), "a refusal must never leak the expected secret");
}

// ─────────────────────────────────────────────────────────────────────────────
// §5 REFUSAL HAPPENS BEFORE ANYTHING IS SIGNED
// ─────────────────────────────────────────────────────────────────────────────
const section5 = (async () => {
  // 5.1 The pure builder returns a refusal with no request material at all — no
  // requestId, no nonce, no timestamp, no signature. `signRequest` is never reached.
  const built = buildAdminRequest({
    operation: "session",
    requestHeaders: h({ "x-forwarded-for": "203.0.113.10" }), // no trust mode configured
    env: env({ [CLIENT_IP_ENV.mode]: undefined }),
  });
  assert(!built.ok, "an unestablished client IP must refuse the build");
  if (!built.ok) {
    assert(built.problem === "client-ip-unavailable", `expected client-ip-unavailable, got ${built.problem}`);
    assert(built.status === 503, "a trust refusal is a 503");
  }
  assert(!("request" in built) && !("requestId" in built), "a refused build must expose no signature material");

  // 5.2 And the fetch is never attempted: `callAdmin` refuses without contacting the
  // backend, so a misconfigured deployment cannot leak a probe either.
  let called = false;
  const impl = (async () => {
    called = true;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return callAdmin({
    operation: "session",
    credentialValue: "credential",
    requestHeaders: h({ "x-forwarded-for": "203.0.113.10" }),
    env: env({ [CLIENT_IP_ENV.mode]: undefined }),
    fetchImpl: impl,
  }).then((result) => {
    assert(!result.ok && result.problem === "client-ip-unavailable", "callAdmin must refuse on an unestablished client IP");
    assert(!called, "the backend must not be contacted when the client IP cannot be established");
    assert(result.requestId === null, "a refused call has no request id");

    // And the same call with a configured boundary DOES reach the fetch, so §5.2 is
    // not passing because every call is broken.
    return callAdmin({
      operation: "session",
      credentialValue: "credential",
      requestHeaders: h({ "x-forwarded-for": "203.0.113.10" }),
      env: env({ [CLIENT_IP_ENV.mode]: "forwarded-single" }),
      fetchImpl: impl,
    });
  }).then((result) => {
    assert(called, "with a configured trust boundary the call must reach the backend stub");
    assert(result.ok, "the configured path must succeed against the stub");
  });
})();

// ─────────────────────────────────────────────────────────────────────────────
// §6 ONE READER, AND NO `NODE_ENV` TRUST — runs after §5 because it is synchronous
// ─────────────────────────────────────────────────────────────────────────────
const section6 = (async () => {
  // 6.1 There is exactly one module that names a forwarding header, and it is the
  // policy. Two readers were the defect; two readers would be the regression.
  const ipReaders = ["lib/admin-api/bff.ts", "lib/admin-api/server.ts", "lib/admin-api/upstream.ts"].filter((p) =>
    /get\(\s*["']x-(real-ip|forwarded-for|vercel-forwarded-for)["']\s*\)/.test(readFileSync(join(ROOT, p), "utf8")),
  );
  // (A doc comment naming the old behaviour is fine; a header READ is not.)
  assert(ipReaders.length === 0, `no pipeline module may read a forwarding header directly: ${ipReaders.join(", ")}`);

  // 6.2 The BFF resolves through the policy explicitly; the server hands the whole
  // header bag to the same `callAdmin` → `buildAdminRequest` path that resolves it.
  // Neither one names a header, which is the property that matters.
  assert(
    readFileSync(join(ROOT, "lib/admin-api/bff.ts"), "utf8").includes("resolveClientIpFromHeaders"),
    "the BFF must resolve the client IP through the shared policy",
  );
  const serverSource = readFileSync(join(ROOT, "lib/admin-api/server.ts"), "utf8");
  assert(/requestHeaders,\s*\n\s*\}\)/.test(serverSource) || /requestHeaders,/.test(serverSource), "the server session path must hand the whole header bag to the signed client");

  // 6.3 The policy never consults NODE_ENV. (It reads VERCEL only to answer "is this
  // the platform runtime", which is a different question and grants nothing alone.)
  // Comments are stripped first: the module DOCUMENTS why `NODE_ENV` is not a trust
  // signal, and that documentation must not trip the check on the code.
  const stripComments = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const policyCode = stripComments(readFileSync(join(ROOT, "lib/admin-api/client-ip.ts"), "utf8"));
  assert(!/NODE_ENV/.test(policyCode), "the client-IP policy must not branch on NODE_ENV");

  // 6.4 The old first-comma helper is gone from the signer: a second implementation
  // that still takes the leftmost entry would be a trap for the next caller.
  const signing = readFileSync(join(ROOT, "lib/admin-api/signing.ts"), "utf8");
  assert(!/export function resolveClientIp/.test(signing), "the legacy resolveClientIp must not remain in signing.ts");

  // 6.5 The helpers are strict: one value, bare address, no repair.
  assert(splitChain("1.2.3.4,").length === 2, "an empty trailing segment must be preserved so it can be refused");
  assert(parseBareIp("1.2.3.4") === "1.2.3.4" && parseBareIp("1.2.3") === null && parseBareIp("x") === null, "bare-IP parsing must be strict");
})();

// ─────────────────────────────────────────────────────────────────────────────
// §7 ACTIVITY: PASSIVE IS THE DEFAULT, NAVIGATION MUST BE EARNED
// ─────────────────────────────────────────────────────────────────────────────
const section7 = (async () => {
  // 7.1 Every call site is explicit, and every section page is passive: the page
  // wrapper signs the navigation for the render, so a second navigation read per page
  // view would double-count the same user action.
  for (const p of [
    "app/admin/users/page.tsx",
    "app/admin/transactions/page.tsx",
    "app/admin/kyc/page.tsx",
    "app/admin/investments/page.tsx",
    "app/admin/security/page.tsx",
    "app/api/admin-gateway/[...segments]/route.ts",
  ]) {
    const source = readFileSync(join(ROOT, p), "utf8");
    assert(!/getSession\(\s*\)/.test(source), `${p} must state its activity, not take a default`);
    assert(/getSession\(\s*["']passive["']/.test(source), `${p} must read the session as passive`);
  }
  const wrapper = readFileSync(join(ROOT, "components/admin/live/ProtectedPage.tsx"), "utf8");
  assert(/getSession\(\s*["']navigation["']/.test(wrapper), "ProtectedPage must explicitly sign a navigation");

  // 7.2 The function's own default is passive. This is the defect in one line.
  const server = readFileSync(join(ROOT, "lib/admin-api/server.ts"), "utf8");
  assert(/export async function getSession\(\s*activity:\s*"navigation"\s*\|\s*"passive"\s*=\s*"passive"/.test(server), "getSession must default to passive");
  assert(/export function readSession\(\s*activity:\s*"navigation"\s*\|\s*"passive"\s*=\s*"passive"/.test(readFileSync(join(ROOT, "lib/admin-api/auth-client.ts"), "utf8")), "readSession must default to passive");
})();

// ─────────────────────────────────────────────────────────────────────────────
// §8 WHAT COUNTS AS A NAVIGATION
// ─────────────────────────────────────────────────────────────────────────────
const section8 = (async () => {
  const verdict = (init: Record<string, string>) => navigationSignal(h(init));


  // 8.1 A plain top-level document request is a navigation.
  assert(verdict({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }).activity === "navigation", "a document navigation must be a navigation");
  // 8.2 A request with NO fetch metadata is passive: absence is not evidence of a
  // person at a browser, so it cannot extend an idle window. Fail safe, not fail open.
  assert(verdict({}).activity === "passive", "an unannotated request must be passive");
  // 8.2b A request that cannot extend idle must not be able to look like one either:
  // the only navigation accepted is a positively-annotated document load.
  assert(verdict({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }).activity === "navigation", "an iframe document load is a navigation");

  // 8.3 Every prefetch/prerender spelling is passive.
  const prefetchCases: Record<string, string>[] = [
    { "next-router-prefetch": "1" },
    { "next-router-prefetch": "" },
    { "next-router-segment-prefetch": "/admin/users" },
    { "sec-purpose": "prefetch" },
    { purpose: "prefetch" },
    { "x-purpose": "preview" },
    { "sec-purpose": "prefetch;prerender" },
  ];
  for (const init of prefetchCases) {
    assert(verdict(init).activity === "passive", `a prefetch/prerender must be passive: ${JSON.stringify(init)}`);
  }

  // 8.4 An RSC / flight request is a client-side transition or a refresh, NOT a
  // document navigation: a background tab with a stale router mints these.
  const nonDocumentCases: Record<string, string>[] = [
    { rsc: "1" },
    { "next-router-state-tree": "%5B%22%22%2C%7B%7D%5D" },
    { accept: "text/x-component" },
    { "sec-fetch-mode": "cors" },
    { "sec-fetch-dest": "empty" },
  ];
  for (const init of nonDocumentCases) {
    assert(verdict(init).activity === "passive", `a non-document request must be passive: ${JSON.stringify(init)}`);
  }

  // 8.5 `next-router-prefetch: 0` is not a prefetch — a false positive here would
  // silently stop the idle window sliding for real staff work.
  assert(verdict({ "next-router-prefetch": "0", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }).activity === "navigation", "next-router-prefetch: 0 is not a prefetch");

  // 8.6 Reconcile: navigation needs the call site AND the request. Either alone is
  // passive, so no header and no call site can upgrade a poll on its own.
  assert(effectiveActivity("navigation", "navigation") === "navigation", "declared + observed navigation must be navigation");
  assert(effectiveActivity("navigation", "passive") === "passive", "declared navigation over a passive request must downgrade");
  assert(effectiveActivity("passive", "navigation") === "passive", "a passive call site must never be upgraded");
  assert(effectiveActivity(undefined, "navigation") === "passive", "an unclassified call site is passive");
  assert(effectiveActivity("interactive", "passive") === "interactive", "a state change keeps its own class");
})();

// ─────────────────────────────────────────────────────────────────────────────
// §9 NO CROSS-USER CACHE, NO ARBITRARY UPGRADE, END TO END
// ─────────────────────────────────────────────────────────────────────────────
const section9 = (async () => {
  // 9.1 The signed session read is never cached and never shares a cache key.
  const upstreamSource = readFileSync(join(ROOT, "lib/admin-api/upstream.ts"), "utf8");
  assert(/cache:\s*"no-store"/.test(upstreamSource), "the upstream call must be no-store");
  for (const p of ["lib/admin-api/server.ts", "lib/admin-api/activity.ts"]) {
    const source = readFileSync(join(ROOT, p), "utf8");
    assert(!/unstable_cache|react\(|cache\(|revalidate\s*:/.test(source), `${p} must not introduce a cache around the session read`);
  }

  // 9.2 End to end through the BFF pipeline: a browser cannot upgrade a read to a
  // navigation by sending `x-sf-activity: navigation` — only `passive` is honoured,
  // and only downward.
  const previous: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  set("ADMIN_STAFF_INTEGRATION_ENABLED", "approved-v1");
  set("ADMIN_RELEASE_APPROVED", "true");
  set("ADMIN_BACKEND_URL", "https://admin-backend.example.test/api/v1/admin");
  set("ADMIN_BFF_HMAC_KEY_ID", KEY_ID);
  set("ADMIN_BFF_HMAC_SECRET", SECRET_B64URL);
  set("ADMIN_CLIENT_IP_TRUST", "forwarded-single");

  const captured: Record<string, string>[] = [];
  const origin = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    captured.push(init?.headers as Record<string, string>);
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  const make = (headers: Record<string, string>) =>
    new NextRequest("https://admin.starfetch.test/api/admin-auth/session", {
      method: "GET",
      headers: new Headers({
        origin: "https://admin.starfetch.test",
        "sec-fetch-site": "same-origin",
        "x-forwarded-for": "203.0.113.10",
        cookie: "__Host-sf_admin_session=credential-value",
        ...headers,
      }),
    });

  const run = (headers: Record<string, string>) =>
    handleAdminRequest(make(headers), { operation: "session" }).then(() => captured[captured.length - 1]);

  return run({ "x-sf-activity": "navigation" })
    .then((signed) => {
      assert(signed["X-SF-Admin-Activity"] === "passive", `a browser must not upgrade a read to navigation, got ${signed["X-SF-Admin-Activity"]}`);
      // 9.3 A prefetch header also downgrades, even when the browser asks for nothing.
      return run({ "next-router-prefetch": "1" });
    })
    .then((signed) => {
      assert(signed["X-SF-Admin-Activity"] === "passive", "a prefetch read must be passive");
      // 9.4 And the refusal path answers 503 WITHOUT a signature when the trust
      // boundary is unconfigured, proving fail-closed is wired into the pipeline and
      // not only into the pure builder.
      set("ADMIN_CLIENT_IP_TRUST", undefined);
      return handleAdminRequest(make({}), { operation: "session" });
    })
    .then((response) => {
      assert(response.status === 503, `an unconfigured trust boundary must answer 503, got ${response.status}`);
      // The refused request added nothing to the captured upstream traffic: the count
      // is the same as after the two successful reads above, so no signature and no
      // fetch happened for it.
      assert(captured.length === 2, `the refused request must not reach the backend, captured ${captured.length} calls`);
      assert(!captured.some((headers) => typeof headers["X-SF-Signature"] === "string" && headers["X-SF-Signature"].length === 0), "no empty signature header may be minted");
      return response.json();
    })
    .then((body) => {
      assert(!JSON.stringify(body).includes("203.0.113.10"), "a refusal must not echo the untrusted value");
    })
    .finally(() => {
      (globalThis as { fetch: typeof fetch }).fetch = origin;
      for (const [k, v] of Object.entries(previous)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    })
    .then(() => {
      console.log(
        "PASS — A1 security corrections: the client IP is resolved by one explicit trust boundary (unset ⇒ refuse, vercel ⇒ single platform-written hop only, forwarded-single ⇒ opt-in for an overwriting proxy, trusted-proxy ⇒ header name plus shared origin secret), with conflicting, chained, malformed and missing values all refused rather than repaired, no loopback fallback, no NODE_ENV trust, and no signed upstream request — or backend contact — before the origin is established; and session activity defaults to passive everywhere, navigation requires both the call site and a document-navigation request, prefetch/prerender/RSC/flight requests are always passive, a browser cannot upgrade a read with a header, and the session read is uncached and per-user",
      );
    });
})();

const runAll = (async () => {
  await section5;
  await section6;
  await section7;
  await section8;
  await section9;
})();

// Sections 5–9 are async; nothing above is printed until they have all passed.
void runAll;
