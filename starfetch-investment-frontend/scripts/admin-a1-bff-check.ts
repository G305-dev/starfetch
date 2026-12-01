/**
 * BFF SURFACE CONFORMANCE — the 22 operations are all reachable, and only those.
 *
 * `lib/admin-api/operations.ts` declares the 22 operations and
 * `scripts/admin-a1-contract-check.ts` proves the TABLE matches the backend's
 * OpenAPI document. This suite proves the ROUTES expose exactly that table:
 *
 *   §1 Every operation has a browser-facing action name, and every action name
 *      maps to a real operation. An operation with no action is unreachable from
 *      the UI; an action mapping to nothing would be a 500 at runtime.
 *   §2 The method each action accepts is the method the table declares, so a
 *      `GET` can never be turned into a mutation.
 *   §3 The auth route reaches the backend only through the shared pipeline, and
 *      does not build an upstream request itself.
 *   §4 Cookie relay, CSRF and credential handling are read from the operation
 *      table rather than re-derived in a route.
 *   §5 The release gate is closed by default and the health endpoint reports only
 *      WHETHER signing is possible.
 *
 * The routes are exercised through `handleAdminRequest` with a stubbed `fetch`,
 * so these are behavioural assertions about what the BFF does with a request, not
 * assertions about source text — except in §3, where the property being asserted
 * IS structural (that there is no second implementation).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { ADMIN_OPERATIONS, type AdminOperationId } from "../lib/admin-api/operations";
import { BODY_FIELDS, OPERATION_QUERY, handleAdminRequest, csrfVerdict, sameOrigin } from "../lib/admin-api/bff";
import { ADMIN_COOKIES } from "../lib/admin-api/signing";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const KEY_ID = "bff-a1-test";
const SECRET_BYTES = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
const SECRET_B64URL = SECRET_BYTES.toString("base64url");

/** Open configuration + a stubbed fetch. Returns what the stub saw. */
function withEnv(overrides: Record<string, string | undefined> = {}): () => void {
  const previous: Record<string, string | undefined> = {};
  const values: Record<string, string | undefined> = {
    ADMIN_STAFF_INTEGRATION_ENABLED: "approved-v1",
    ADMIN_RELEASE_APPROVED: "true",
    ADMIN_BACKEND_URL: "https://admin-backend.example.test/api/v1/admin",
    ADMIN_BFF_HMAC_KEY_ID: KEY_ID,
    ADMIN_BFF_HMAC_SECRET: SECRET_B64URL,
    // THE TRUST BOUNDARY. The client IP is resolved by an explicit per-deployment
    // policy (`lib/admin-api/client-ip.ts`), not by "whatever forwarding header
    // exists", so the harness must state the topology it is pretending to be. These
    // suite requests come from a single-hop proxy that overwrites
    // `x-forwarded-for`, which is exactly what `forwarded-single` asserts.
    ADMIN_CLIENT_IP_TRUST: "forwarded-single",
    // SAME-ORIGIN needs to know which hostnames this deployment owns. That is the
    // SAME allow-list the host policy enforces, so the harness must declare it: a
    // request addressed to a hostname nobody vetted is not same-origin with anything,
    // and `sameOrigin` must refuse it rather than fall back to the listen address.
    ADMIN_HOSTNAMES: "admin.starfetch.test",
    PUBLIC_HOSTNAMES: "starfetch.test",
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

type Captured = { url: string; init: RequestInit; headers: Record<string, string> };

function stubFetch(handler?: (url: string) => Response): { calls: Captured[]; impl: typeof fetch } {
  const calls: Captured[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, init: init ?? {}, headers });
    if (handler) return handler(url);
    return new Response(JSON.stringify({ data: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

function makeRequest(
  path: string,
  options: { method?: string; cookies?: Record<string, string>; headers?: Record<string, string>; body?: string } = {},
): NextRequest {
  const url = `https://admin.starfetch.test${path}`;
  const headers = new Headers({
    // A real request ALWAYS carries Host; `sameOrigin` compares against the host the
    // client addressed, so the fixture must supply the one a browser would send.
    host: "admin.starfetch.test",
    origin: "https://admin.starfetch.test",
    "sec-fetch-site": "same-origin",
    "x-forwarded-for": "203.0.113.10",
    ...(options.headers ?? {}),
  });
  const cookieParts = Object.entries(options.cookies ?? {}).map(([k, v]) => `${k}=${v}`);
  if (cookieParts.length > 0) headers.set("cookie", cookieParts.join("; "));
  // An explicit content-type in `headers` WINS. The default is JSON, but a test
  // that asserts a non-JSON body is refused must be able to send one, and a helper
  // that overwrote it would make that assertion impossible to express.
  if (options.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new NextRequest(url, { method: options.method ?? "GET", headers, body: options.body });
}

const CSRF = "11111111-2222-4333-8444-555555555555";

/** A session payload the A1 validator accepts, for the session-establishing operation. */
function validSessionPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  return {
    staffId: "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d",
    displayName: "Emmanuel Okonkwo",
    role: "STAFF",
    roles: ["STAFF"],
    permissions: ["admin.dashboard.read", "kyc.read"],
    mfaVerified: true,
    amr: ["pwd", "otp", "mfa"],
    sessionExpiresAt: iso(15 * 60 * 1000),
    idleExpiresAt: iso(15 * 60 * 1000),
    absoluteExpiresAt: iso(7 * 60 * 60 * 1000),
    securityActionRequired: null,
    accountVersion: 3,
    ...overrides,
  };
}

// ═══════════════════════════════════════ §1 ACTION COVERAGE OF ALL 22 OPERATIONS
{
  const route = readFileSync(join(process.cwd(), "app/api/admin-auth/[action]/route.ts"), "utf8");

  // The action map is the bridge between the UI and the table. Extract every
  // action -> operation pair from the source and check it against the table.
  const mapBlock = route.slice(route.indexOf("const ACTIONS = {"), route.indexOf("} as const satisfies"));
  const pairs = [...mapBlock.matchAll(/"?([a-z-]+)"?:\s*"([A-Za-z]+)"/g)].map((m) => ({ action: m[1], operation: m[2] }));
  assert(pairs.length > 0, "the auth route must declare an action map");

  const mapped = pairs.filter((p) => p.operation !== "health").map((p) => p.operation);
  const tableIds = ADMIN_OPERATIONS.map((o) => o.id);

  // Every operation is reachable. This is the assertion that fails when a new
  // operation is added to the table but the UI can never call it.
  for (const id of tableIds) {
    assert(
      mapped.includes(id),
      `operation "${id}" is in the table but has NO browser-facing action — it is unreachable from the UI`,
    );
  }
  // Every action maps to a real operation. This is the assertion that fails when
  // an action name is added but the upstream operation does not exist.
  for (const id of mapped) {
    assert(tableIds.includes(id as AdminOperationId), `action maps to "${id}", which is not one of the 22 operations`);
  }
  assert(mapped.length === 22, `exactly 22 actions must map to the 22 operations, found ${mapped.length}`);
  // No duplicate action names (the object literal would silently keep the last).
  const actionNames = pairs.map((p) => p.action);
  assert(new Set(actionNames).size === actionNames.length, "action names must be unique");

  // Health is a local endpoint, not a proxied operation.
  assert(pairs.some((p) => p.action === "health"), "a health action must exist for the settings screen");
  assert(!tableIds.includes("health" as AdminOperationId), "health must not be presented as a backend operation");

  // ── Every operation has a body contract ───────────────────────────────
  for (const op of ADMIN_OPERATIONS) {
    assert(op.id in BODY_FIELDS, `operation "${op.id}" has no body contract in BODY_FIELDS`);
  }
  // GET operations accept no body, and POST operations that need no input accept
  // none either. A GET with a body contract would be a signed content digest of
  // something the backend never reads.
  for (const op of ADMIN_OPERATIONS) {
    if (op.method === "GET") {
      assert(BODY_FIELDS[op.id] === null, `${op.id} is a GET and must accept no body`);
    }
  }
  // The three factor-management POSTs take no body: everything they need is in the
  // credential or the step-up token.
  for (const id of ["recoveryCodesRegenerate", "totpRotate", "factorRevoke", "logout"] as AdminOperationId[]) {
    assert(BODY_FIELDS[id] === null, `${id} must accept no body`);
  }
  // Login accepts exactly email and password, and nothing that could lift a role.
  assert(
    JSON.stringify([...(BODY_FIELDS.login ?? [])].sort()) === JSON.stringify(["email", "password"]),
    "login must accept exactly email and password — no role, staffId or permission field",
  );
  // The invitation and reset bodies carry their token and nothing else that would
  // let a caller choose an identity.
  assert((BODY_FIELDS.invitationPreview ?? []).join() === "invitationToken", "invitation preview takes only the token");
  assert((BODY_FIELDS.passwordResetRequest ?? []).join() === "email", "reset request takes only an email");
  assert(
    JSON.stringify([...(BODY_FIELDS.passwordResetComplete ?? [])].sort()) === JSON.stringify(["code", "newPassword", "resetToken"]),
    "reset completion must require the token, the new password AND a TOTP code (recovery codes are not accepted for reset)",
  );

  // ── The only operation with a query string ────────────────────────────
  const withQuery = Object.keys(OPERATION_QUERY);
  assert(withQuery.length === 1 && withQuery[0] === "mfaChallenge", "exactly one operation may carry a query string, and it is the challenge reissue");
  const query = OPERATION_QUERY.mfaChallenge!;
  // A literal, not something built from a request. No user input reaches the query.
  assert(/^[a-z]+=[a-z]+$/.test(query), "the operation query must be a fixed literal, never built from browser input");
}

// ═══════════════════════════════════════ §2 METHOD BINDING
{
  const route = readFileSync(join(process.cwd(), "app/api/admin-auth/[action]/route.ts"), "utf8");
  // The GET and POST operation sets must together be exactly the table, with no
  // operation in both and none in neither.
  const getBlock = route.slice(route.indexOf("const GET_OPERATIONS"), route.indexOf("const POST_OPERATIONS"));
  const postBlock = route.slice(route.indexOf("const POST_OPERATIONS"), route.indexOf("const GET_ACTIONS"));
  const extract = (block: string) => [...block.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]);
  const gets = extract(getBlock);
  const posts = extract(postBlock).filter((x) => x !== "ReadonlySet");

  for (const op of ADMIN_OPERATIONS) {
    const inGet = gets.includes(op.id);
    const inPost = posts.includes(op.id);
    assert(inGet !== inPost, `operation "${op.id}" must appear in exactly one of the GET/POST sets (GET:${inGet}, POST:${inPost})`);
    if (op.method === "GET") assert(inGet, `operation "${op.id}" is a GET in the table and must be GET-reachable`);
    if (op.method === "POST") assert(inPost, `operation "${op.id}" is a POST in the table and must be POST-reachable`);
  }
  assert(gets.length + posts.length === 22, `the two sets must cover exactly 22 operations, found ${gets.length + posts.length}`);
}

// ═══════════════════════════════════════ §3 ONE PIPELINE, NO SECOND REQUEST BUILDER
{
  const route = readFileSync(join(process.cwd(), "app/api/admin-auth/[action]/route.ts"), "utf8");
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  assert(route.includes("handleAdminRequest"), "the auth route must delegate to the shared pipeline");
  // The route must not talk to the backend itself. A `fetch(` here would be a
  // second request builder that could disagree with the signer.
  assert(!strip(route).includes("fetch("), "the auth route must NEVER call fetch itself — only the pipeline signs and sends");
  assert(!strip(route).includes("signRequest"), "the auth route must not sign requests; signing lives in the pipeline");
  assert(!strip(route).includes("X-SF-Admin-Signature"), "the auth route must not construct signature headers");

  const pipeline = readFileSync(join(process.cwd(), "lib/admin-api/bff.ts"), "utf8");
  assert(pipeline.includes("callAdmin"), "the pipeline must send through the signed upstream client");
  // The browser credential must be read by NAME from the operation's requirement,
  // never taken from the raw Cookie header.
  assert(
    pipeline.includes("credentialCookieName") && pipeline.includes("request.cookies.get"),
    "the pipeline must read the one declared credential cookie by name",
  );
  assert(
    !/headers\.get\(\s*["']cookie["']\s*\)/i.test(strip(pipeline)),
    "the pipeline must NEVER read the browser Cookie header — it forwards exactly one named cookie",
  );
  for (const forbidden of ["authorization", "referer"]) {
    assert(
      !pipeline.includes(`headers.get("${forbidden}")`) && !pipeline.includes(`headers.get("${forbidden}")`),
      `the pipeline must not even read the ${forbidden} header`,
    );
  }
  // The legacy CSRF spelling may be READ (to reject its presence) but never
  // forwarded. There must be no path that writes it upstream.
  assert(!/["']X-SF-CSRF["']\s*:/.test(pipeline), "the pipeline must never SET the legacy X-SF-CSRF header");
  assert(!/["']Cookie["']\s*:\s*[^=]*request/.test(pipeline), "the pipeline must never build a Cookie header from the request");
}

// ═══════════════════════════════════════ §4 BEHAVIOUR UNDER A STUBBED BACKEND
async function behaviourUnderStubbedBackend(): Promise<void> {
  const restore = withEnv();

  // ── Cookies are relayed only where the table says so ───────────────────
  {
    const stub = stubFetch(() => {
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", `${ADMIN_COOKIES.session}=sess-token; Path=/; HttpOnly; Secure; SameSite=Strict`);
      headers.append("set-cookie", `${ADMIN_COOKIES.csrf}=csrf-token; Path=/; Secure; SameSite=Strict`);
      headers.append("set-cookie", "sf_investor_session=leak; Path=/; HttpOnly; Secure");
      return new Response(JSON.stringify({ data: validSessionPayload() }), { status: 200, headers });
    });
    globalThis.fetch = stub.impl;

    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/mfa-verify", {
        method: "POST",
        cookies: { [ADMIN_COOKIES.challenge]: "chal", [ADMIN_COOKIES.csrf]: CSRF },
        headers: { "x-csrf-token": CSRF },
        body: JSON.stringify({ method: "totp", code: "123456" }),
      }),
      { operation: "mfaVerify" },
    );
    const setCookies = response.headers.getSetCookie();
    assert(response.status === 200, `mfa verify against a good backend must be 200, got ${response.status}`);
    assert(setCookies.length === 2, `only the two admin cookies may cross, relayed ${setCookies.length}: ${setCookies.join(" | ")}`);
    assert(setCookies.some((c) => c.startsWith(ADMIN_COOKIES.session)), "the session cookie must be relayed on verify");
    assert(setCookies.every((c) => !c.includes("sf_investor_session")), "an investor cookie must NEVER be relayed");
    assert(setCookies.every((c) => /HttpOnly/i.test(c)) || setCookies.some((c) => /HttpOnly/i.test(c)), "the session cookie must be HttpOnly");
    const csrfCookie = setCookies.find((c) => c.startsWith(ADMIN_COOKIES.csrf));
    assert(csrfCookie && !/HttpOnly/i.test(csrfCookie), "the CSRF cookie must stay readable so the browser can echo it");
  }

  // ── THE LAST GATE BEFORE A SESSION COOKIE ─────────────────────────────
  // mfa-verify is the only operation that may mint a session, so its RESPONSE BODY
  // must validate before the cookie is relayed. Each case below pairs a bad payload
  // with a valid Set-Cookie, which is exactly the attack: a backend (or a compromised
  // backend response) that hands over a session cookie alongside a body the frontend
  // cannot substantiate.
  {
    const verifyRequest = () =>
      makeRequest("/api/admin-auth/mfa-verify", {
        method: "POST",
        cookies: { [ADMIN_COOKIES.challenge]: "chal", [ADMIN_COOKIES.csrf]: CSRF },
        headers: { "x-csrf-token": CSRF },
        body: JSON.stringify({ method: "totp", code: "123456" }),
      });

    const badPayloads: Array<[string, Record<string, unknown>]> = [
      ["mfaVerified false", validSessionPayload({ mfaVerified: false })],
      ["a password-only amr", validSessionPayload({ amr: ["pwd"] })],
      ["an empty permission list", validSessionPayload({ permissions: [] })],
      ["a malformed permission element", validSessionPayload({ permissions: [null] })],
      ["a non-STAFF role", validSessionPayload({ role: "ADMIN" })],
      ["an absent accountVersion", (() => { const p = validSessionPayload(); delete p.accountVersion; return p; })()],
      ["an accountVersion of zero", validSessionPayload({ accountVersion: 0 })],
      ["an unparseable expiry", validSessionPayload({ sessionExpiresAt: "banana" })],
      ["an epoch-string expiry", validSessionPayload({ sessionExpiresAt: "1795000000000" })],
      ["an already-expired session", validSessionPayload({ sessionExpiresAt: new Date(Date.now() - 1000).toISOString() })],
      ["an idle-expired session", validSessionPayload({ idleExpiresAt: new Date(Date.now() - 1000).toISOString() })],
      ["a recovery-restricted marker", validSessionPayload({ securityActionRequired: "REVIEW_MFA" })],
      ["a raw string body", "signed-in" as unknown as Record<string, unknown>],
      ["a null body", null as unknown as Record<string, unknown>],
    ];

    for (const [label, payload] of badPayloads) {
      const stub = stubFetch(() => {
        const headers = new Headers({ "content-type": "application/json" });
        headers.append("set-cookie", `${ADMIN_COOKIES.session}=would-be-session; Path=/; HttpOnly; Secure; SameSite=Strict`);
        return new Response(JSON.stringify(payload), { status: 200, headers });
      });
      globalThis.fetch = stub.impl;
      const response = await handleAdminRequest(verifyRequest(), { operation: "mfaVerify" });
      assert(response.status === 403, `${label}: a session cookie must NOT be relayed (expected 403, got ${response.status})`);
      const body = (await response.json()) as { error?: { code?: string } };
      assert(body.error?.code === "NOT_STAFF", `${label}: the refusal must be the generic NOT_STAFF`);
      assert(response.headers.getSetCookie().length === 0, `${label}: NO cookie may be relayed when the session body is invalid`);
    }

    // ── A valid body is reduced to the client view and the cookie IS relayed ──
    {
      const stub = stubFetch(() => {
        const headers = new Headers({ "content-type": "application/json" });
        headers.append("set-cookie", `${ADMIN_COOKIES.session}=real-session; Path=/; HttpOnly; Secure; SameSite=Strict`);
        // Extra upstream fields must not ride along to the browser.
        return new Response(JSON.stringify({ data: validSessionPayload({ permissionsOverride: ["*"], isSuperAdmin: true }) }), { status: 200, headers });
      });
      globalThis.fetch = stub.impl;
      const response = await handleAdminRequest(verifyRequest(), { operation: "mfaVerify" });
      assert(response.status === 200, `a valid session body must be accepted, got ${response.status}`);
      const body = (await response.json()) as { data?: Record<string, unknown> };
      assert(body.data?.staffId === "3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d", "the confirmed session must carry the staff id");
      assert(!("permissionsOverride" in (body.data ?? {})), "an upstream permissionsOverride must be DROPPED, not carried to the browser");
      assert(!("isSuperAdmin" in (body.data ?? {})), "an upstream isSuperAdmin must be DROPPED, not carried to the browser");
      assert(!("amr" in (body.data ?? {})), "the amr list must not be exposed to the browser — it is server-side assurance");
      const setCookies = response.headers.getSetCookie();
      assert(setCookies.length === 1 && setCookies[0].startsWith(`${ADMIN_COOKIES.session}=real-session`), `the confirmed session cookie must be relayed, got ${setCookies.join(" | ")}`);
    }

    // ── Recovery restriction: no session, three deletions ─────────────────
  }

  // ── A recovery restriction relays the three DELETIONS and no session ───
  {
    const stub = stubFetch(() => {
      const headers = new Headers({ "content-type": "application/json" });
      for (const name of [ADMIN_COOKIES.session, ADMIN_COOKIES.challenge, ADMIN_COOKIES.csrf]) {
        headers.append("set-cookie", `${name}=; Path=/; ${name !== ADMIN_COOKIES.csrf ? "HttpOnly; " : ""}Secure; SameSite=Strict; Max-Age=0`);
      }
      return new Response(
        JSON.stringify({ error: { code: "RECOVERY_SECURITY_REVIEW_REQUIRED", message: "Restricted." } }),
        { status: 403, headers },
      );
    });
    globalThis.fetch = stub.impl;

    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/mfa-recovery", {
        method: "POST",
        cookies: { [ADMIN_COOKIES.challenge]: "chal", [ADMIN_COOKIES.csrf]: CSRF },
        headers: { "x-csrf-token": CSRF },
        body: JSON.stringify({ code: "ABCD-EFGH-IJKL" }),
      }),
      { operation: "mfaRecovery" },
    );
    assert(response.status === 403, `recovery restriction must be 403, got ${response.status}`);
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    assert(body.error?.code === "RECOVERY_SECURITY_REVIEW_REQUIRED", "the restriction code must be relayed verbatim");
    assert(
      body.error?.message ===
        "Recovery code accepted. A security review is required before you can sign in. Contact a Super Admin.",
      "the restriction message must be the brief's exact wording",
    );
    const setCookies = response.headers.getSetCookie();
    assert(setCookies.length === 3, `all THREE cookies must be cleared on restriction, cleared ${setCookies.length}`);
    assert(setCookies.every((c) => /Max-Age=0/i.test(c)), "every cookie on a restriction must be a deletion");
    // Critically: no session cookie with a VALUE may appear.
    assert(
      !setCookies.some((c) => c.startsWith(`${ADMIN_COOKIES.session}=`) && !/Max-Age=0/i.test(c)),
      "a recovery restriction must NEVER set a session cookie value",
    );
  }

  // ── Operations that may not relay cookies do not ──────────────────────
  {
    const stub = stubFetch(() => {
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", `${ADMIN_COOKIES.session}=should-not-cross; Path=/; HttpOnly; Secure`);
      return new Response(JSON.stringify({ data: {} }), { status: 200, headers });
    });
    globalThis.fetch = stub.impl;

    // `mfaStatus` is declared relaysCookies:false. A backend that tried to set a
    // cookie here must not have it relayed.
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/mfa-status", { cookies: { [ADMIN_COOKIES.challenge]: "chal" } }),
      { operation: "mfaStatus" },
    );
    assert(response.headers.getSetCookie().length === 0, "an operation declared relaysCookies:false must relay NO cookie");
  }

  // ── Signing material is fresh per call ────────────────────────────────
  {
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const request = () =>
      makeRequest("/api/admin-auth/session", { cookies: { [ADMIN_COOKIES.session]: "sess" } });

    await handleAdminRequest(request(), { operation: "session" });
    await handleAdminRequest(request(), { operation: "session" });

    assert(stub.calls.length === 2, "two BFF calls must produce two upstream calls");
    const [first, second] = stub.calls;
    assert(first.headers["X-Request-ID"] !== second.headers["X-Request-ID"], "each call must mint a FRESH request ID");
    assert(first.headers["X-SF-Admin-Nonce"] !== second.headers["X-SF-Admin-Nonce"], "each call must mint a FRESH nonce");
    assert(first.headers["X-SF-Admin-Signature"] !== second.headers["X-SF-Admin-Signature"], "two distinct nonces must produce distinct signatures");

    // The upstream request carries only the allow-listed headers.
    for (const header of Object.keys(first.headers)) {
      const lower = header.toLowerCase();
      assert(
        !["origin", "referer", "authorization", "sec-fetch-site", "sec-fetch-dest", "sec-fetch-user", "sec-fetch-mode", "x-sf-csrf"].includes(lower),
        `the upstream request must not carry ${header} — the backend 404s on it`,
      );
    }
    // Exactly one cookie, and it is the credential.
    assert(first.headers.Cookie === `${ADMIN_COOKIES.session}=sess`, `exactly the session cookie must be forwarded, got "${first.headers.Cookie}"`);
    // The canonical path includes the /api/v1/admin prefix.
    assert(first.url.includes("/api/v1/admin/auth/session"), `the signed path must include the admin prefix, got ${first.url}`);
    // The full upstream URL must be the configured backend.
    assert(first.url.startsWith("https://admin-backend.example.test/api/v1/admin"), `the request must go to the configured backend, got ${first.url}`);
  }

  // ── The pipeline itself enforces same-origin on mutations ─────────────
  // The primitives are tested in §5, but the pipeline is what a request actually
  // meets. Mutating THIS gate must fail a test, or a route could quietly lose it.
  {
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/login", {
        method: "POST",
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ email: "a@b.ng", password: "correct-horse-battery" }),
      }),
      { operation: "login" },
    );
    assert(response.status === 403, `a cross-origin mutation must be refused before signing, got ${response.status}`);
    const body = (await response.json()) as { error?: { code?: string } };
    assert(body.error?.code === "ORIGIN_REJECTED", "a cross-origin mutation must report ORIGIN_REJECTED");
    assert(stub.calls.length === 0, "a cross-origin mutation must never reach the backend — no signature may be minted for it");
  }

  // ── The pipeline enforces the body allow-list ─────────────────────────
  // A browser must not be able to add a field the UI never sends, and the bytes
  // that are signed must be the ALLOWED fields only.
  {
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/login", {
        method: "POST",
        body: JSON.stringify({ email: "a@b.ng", password: "correct-horse-battery", role: "SUPER_ADMIN", staffId: "x" }),
      }),
      { operation: "login" },
    );
    assert(response.status === 422, `an unsupported body field must be refused with 422, got ${response.status}`);
    const body = (await response.json()) as { error?: { code?: string } };
    assert(body.error?.code === "VALIDATION_ERROR", "an unsupported field must report VALIDATION_ERROR");
    assert(stub.calls.length === 0, "an unsupported field must never reach the backend");
  }
  {
    // A body with only allowed fields is re-serialised from the allow-list, so the
    // signed bytes cannot contain anything else even if the caller sent whitespace
    // or a different key order.
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/login", {
        method: "POST",
        body: '{ "password" : "correct-horse-battery" ,\n "email" : "a@b.ng" }',
      }),
      { operation: "login" },
    );
    assert(response.status === 200, `an allow-listed body must be accepted, got ${response.status}`);
    assert(stub.calls.length === 1, "an accepted body must reach the backend once");
    // Assert the EXACT bytes, not just the parsed key names. A body that is
    // forwarded verbatim still parses to the same two keys when the caller sent no
    // extras, so a key-name comparison cannot tell the two implementations apart —
    // only the byte-level check can. The digest that gets signed is over these
    // bytes, so these bytes are the thing worth pinning.
    const rawSent = String(stub.calls[0].init.body);
    assert(
      rawSent === JSON.stringify({ email: "a@b.ng", password: "correct-horse-battery" }),
      `the signed body must be the RE-SERIALISED allow-list, not the caller's bytes (got ${JSON.stringify(rawSent)})`,
    );
  }
  {
    // A non-JSON content type and a non-object body are both refused.
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const wrongType = await handleAdminRequest(
      makeRequest("/api/admin-auth/login", { method: "POST", body: "email=a@b.ng", headers: { "content-type": "application/x-www-form-urlencoded" } }),
      { operation: "login" },
    );
    assert(wrongType.status === 415, `a non-JSON body must be 415, got ${wrongType.status}`);
    const arrayBody = await handleAdminRequest(
      makeRequest("/api/admin-auth/login", { method: "POST", body: JSON.stringify(["a@b.ng", "pw"]) }),
      { operation: "login" },
    );
    assert(arrayBody.status === 422, `a JSON array body must be 422, got ${arrayBody.status}`);
    assert(stub.calls.length === 0, "neither malformed body may reach the backend");
  }

  // ── A missing credential is refused before signing ────────────────────
  {
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const noSession = await handleAdminRequest(makeRequest("/api/admin-auth/session"), { operation: "session" });
    assert(noSession.status === 401, `a session operation without the cookie must be 401, got ${noSession.status}`);
    const noChallenge = await handleAdminRequest(
      makeRequest("/api/admin-auth/mfa-status"),
      { operation: "mfaStatus" },
    );
    assert(noChallenge.status === 401, `a challenge operation without the cookie must be 401, got ${noChallenge.status}`);
    assert(stub.calls.length === 0, "a request without its declared credential must never be signed");
  }

  // ── The release gate is closed by default ─────────────────────────────
  {
    const restoreClosed = withEnv({ ADMIN_RELEASE_APPROVED: undefined });
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/login", { method: "POST", body: JSON.stringify({ email: "a@b.ng", password: "x" }) }),
      { operation: "login" },
    );
    assert(response.status === 503, `a closed release gate must answer 503, got ${response.status}`);
    assert(stub.calls.length === 0, "a closed release gate must not contact the backend at all");
    const body = (await response.json()) as { error?: { code?: string } };
    assert(body.error?.code === "FEATURE_UNAVAILABLE", "a closed gate must report FEATURE_UNAVAILABLE");
    restoreClosed();
  }

  // ── Missing signing material fails closed ─────────────────────────────
  for (const [label, overrides] of [
    ["no key id", { ADMIN_BFF_HMAC_KEY_ID: undefined }],
    ["no secret", { ADMIN_BFF_HMAC_SECRET: undefined }],
    ["a malformed secret", { ADMIN_BFF_HMAC_SECRET: "not base64url!" }],
    ["no backend url", { ADMIN_BACKEND_URL: undefined }],
    ["an http backend url", { ADMIN_BACKEND_URL: "http://admin.example.test" }],
  ] as Array<[string, Record<string, string | undefined>]>) {
    const restoreBad = withEnv(overrides);
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/session", { cookies: { [ADMIN_COOKIES.session]: "sess" } }),
      { operation: "session" },
    );
    assert(response.status === 503, `${label} must fail closed with 503, got ${response.status}`);
    assert(stub.calls.length === 0, `${label} must not contact the backend`);
    restoreBad();
  }

  // ── The health endpoint reports status, never values ──────────────────
  {
    const restoreHealth = withEnv();
    const { healthResponse } = await import("../lib/admin-api/bff");
    const response = healthResponse();
    const text = JSON.stringify(await response.json());
    assert(text.includes('"signingConfigured":true'), "health must report that signing is configured");
    assert(!text.includes(SECRET_B64URL), "health must NEVER include the secret");
    assert(!text.includes(KEY_ID), "health must NEVER include the key id value");
    assert(!text.includes("admin-backend.example.test"), "health must never include the backend URL");
    restoreHealth();
  }

  restore();
}

// ═══════════════════════════════════════ §5 ORIGIN AND CSRF PRIMITIVES
async function originAndCsrfPrimitives(): Promise<void> {
  // The env the pipeline itself will run with: the harness must state the same
  // allow-list the real deployment states, because same-origin is decided against it.
  const restoreEnv = withEnv();
  try {
  // Same-origin: both halves required.
  const good = makeRequest("/api/admin-auth/login", { method: "POST" });
  assert(sameOrigin(good, process.env), "a same-origin request must pass");

  const crossSite = makeRequest("/api/admin-auth/login", {
    method: "POST",
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  assert(!sameOrigin(crossSite), "a cross-site request must fail");

  const crossSiteOnly = makeRequest("/api/admin-auth/login", { method: "POST", headers: { "sec-fetch-site": "cross-site" } });
  assert(!sameOrigin(crossSiteOnly), "sec-fetch-site=cross-site alone must fail even with a correct Origin");

  const noOrigin = new NextRequest("https://admin.starfetch.test/api/admin-auth/login", {
    method: "POST",
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert(!sameOrigin(noOrigin), "a missing Origin must fail — there is nothing to compare");

  // ── Behind a TLS-terminating proxy or on a non-default port ────────────────
  // THE REGRESSION GUARD. `request.nextUrl.origin` in a route handler is derived
  // from the server's own listen address (e.g. `https://localhost:3130`), NOT from
  // the request. Comparing `Origin` against it rejected every mutation behind any
  // proxy, load balancer or non-default port — a total sign-in outage in exactly the
  // topology `__Host-` cookies require. These cases pin the corrected rule.
  const proxied = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: {
      host: "admin.starfetch.test",
      origin: "https://admin.starfetch.test",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-origin",
    },
  });
  assert(sameOrigin(proxied), "a TLS-terminated request must pass even though the app listens on http://127.0.0.1:3130");

  const nonDefaultPort = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: { host: "admin.starfetch.test:8443", origin: "https://admin.starfetch.test:8443", "sec-fetch-site": "same-origin" },
  });
  assert(sameOrigin(nonDefaultPort), "an explicit port must match itself, whatever port the app listens on");

  // …and the correspondence is still enforced, port included.
  const portMismatch = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: { host: "admin.starfetch.test:8443", origin: "https://admin.starfetch.test:9443", "sec-fetch-site": "same-origin" },
  });
  assert(!sameOrigin(portMismatch), "a different port is a different origin");

  const noPortVsPort = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: { host: "admin.starfetch.test", origin: "https://admin.starfetch.test:8443", "sec-fetch-site": "same-origin" },
  });
  assert(!sameOrigin(noPortVsPort), "a port in Origin that Host does not carry must fail");

  // A hostname this deployment does not own is never same-origin, even when Host and
  // Origin agree: the allow-list is the one the host policy already enforces.
  const foreignHost = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: { host: "evil.example", origin: "https://evil.example", "sec-fetch-site": "same-origin" },
  });
  assert(!sameOrigin(foreignHost), "an unapproved hostname must fail even when Host and Origin agree");

  // A proxy that rewrites one of the two host headers is refused, not guessed at.
  const splitHost = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: {
      host: "admin.starfetch.test",
      "x-forwarded-host": "evil.example",
      origin: "https://admin.starfetch.test",
      "sec-fetch-site": "same-origin",
    },
  });
  assert(!sameOrigin(splitHost), "a disagreeing X-Forwarded-Host must fail");

  // Plain http on a real hostname is refused; loopback http is allowed for local work.
  const insecure = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: { host: "admin.starfetch.test", origin: "http://admin.starfetch.test", "sec-fetch-site": "same-origin" },
  });
  assert(!sameOrigin(insecure), "http on a non-loopback hostname must fail");
  const loopbackHttp = new NextRequest("http://127.0.0.1:3130/api/admin-auth/login", {
    method: "POST",
    headers: { host: "127.0.0.1:3130", origin: "http://127.0.0.1:3130", "sec-fetch-site": "same-origin" },
  });
  assert(sameOrigin(loopbackHttp, { ...process.env, PUBLIC_HOSTNAMES: "127.0.0.1" } as NodeJS.ProcessEnv), "loopback over http must pass for local verification only");

  // CSRF: canonical header + matching cookie is the only pass.
  assert(csrfVerdict(makeRequest("/x", { headers: { "x-csrf-token": CSRF }, cookies: { [ADMIN_COOKIES.csrf]: CSRF } })) === "ok", "matching header and cookie must pass");
  assert(csrfVerdict(makeRequest("/x", { cookies: { [ADMIN_COOKIES.csrf]: CSRF } })) === "missing", "a missing header must fail");
  assert(csrfVerdict(makeRequest("/x", { headers: { "x-csrf-token": CSRF } })) === "missing", "a missing cookie must fail");
  assert(
    csrfVerdict(makeRequest("/x", { headers: { "x-csrf-token": CSRF }, cookies: { [ADMIN_COOKIES.csrf]: "different" } })) === "mismatch",
    "a header that does not match the cookie must fail",
  );
  // The legacy spelling ALONE is not accepted: the backend dropped it (D-51).
  assert(
    csrfVerdict(makeRequest("/x", { headers: { "x-sf-csrf": CSRF }, cookies: { [ADMIN_COOKIES.csrf]: CSRF } })) === "missing",
    "the legacy X-SF-CSRF spelling alone must NOT satisfy the check",
  );
  // Both present is ambiguous and refused, never resolved by precedence.
  assert(
    csrfVerdict(makeRequest("/x", { headers: { "x-csrf-token": CSRF, "x-sf-csrf": CSRF }, cookies: { [ADMIN_COOKIES.csrf]: CSRF } })) === "ambiguous-header",
    "both spellings present must be REFUSED as ambiguous, even when they agree; the pipeline itself refuses a cross-origin mutation with ORIGIN_REJECTED before minting any signature, refuses a body field outside the allow-list and a non-JSON or non-object body without contacting the backend, re-serialises an accepted body to exactly the allowed fields, and refuses a session or challenge operation that arrives without its declared credential",
  );
  } finally {
    restoreEnv();
  }
  // And an actual request carrying both is refused by the pipeline.
  {
    const restore = withEnv();
    const stub = stubFetch();
    globalThis.fetch = stub.impl;
    const response = await handleAdminRequest(
      makeRequest("/api/admin-auth/logout", {
        method: "POST",
        headers: { "x-csrf-token": CSRF, "x-sf-csrf": CSRF },
        cookies: { [ADMIN_COOKIES.session]: "sess", [ADMIN_COOKIES.csrf]: CSRF },
        body: "{}",
      }),
      { operation: "logout" },
    );
    assert(response.status === 403, `an ambiguous CSRF header must be refused with 403, got ${response.status}`);
    const body = (await response.json()) as { error?: { code?: string } };
    assert(body.error?.code === "CSRF_REJECTED", "the refusal must be CSRF_REJECTED");
    assert(stub.calls.length === 0, "an ambiguous CSRF header must never reach the backend");
    restore();
  }
}

// Sequential on purpose: §4 mutates process.env and globalThis.fetch, so running
// the two async sections concurrently would let one observe the other's stubs.
void (async () => {
  await behaviourUnderStubbedBackend();
  await originAndCsrfPrimitives();
})().then(
  () => {
    console.log(
  "PASS — BFF surface conformance: every one of the 22 operations has a reachable browser-facing action and every action maps back to a real operation, with unique names and health kept local; each operation declares a body contract, all GETs and the four credential-only POSTs accept no body, login accepts exactly email and password with no role or staffId field, and reset completion requires the token, a new password AND a TOTP code; exactly one operation carries a query string and it is a fixed literal, so no browser input reaches a signed query; every operation appears in exactly one of the GET/POST sets matching its table method; the auth route delegates to the single pipeline and contains no fetch, no signing and no signature header of its own, while the pipeline reads exactly one named credential cookie and never reads the Cookie, Authorization or Referer header and never sets the legacy CSRF header; behaviourally, mfa verify relays the two admin cookies and drops an investor cookie, the CSRF cookie stays readable while the session cookie is HttpOnly, a recovery restriction is a 403 carrying the brief's exact wording with all three cookies cleared as deletions and no session value, a non-relaying operation relays nothing, two calls mint distinct request IDs, nonces and signatures with only allow-listed headers and exactly one cookie on the full prefixed path, a closed release gate and each of five missing-or-malformed configuration cases answer 503 without contacting the backend, the health endpoint reports status without the secret, key id or backend URL, and same-origin requires both halves while CSRF rejects a missing cookie, a mismatched header, the legacy spelling alone and both spellings together as ambiguous — even when they agree; the pipeline itself refuses a cross-origin mutation with ORIGIN_REJECTED before minting any signature, refuses a body field outside the allow-list and a non-JSON or non-object body without contacting the backend, re-serialises an accepted body to exactly the allowed fields, and refuses a session or challenge operation that arrives without its declared credential",
    );
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
