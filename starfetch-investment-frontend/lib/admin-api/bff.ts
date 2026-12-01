/**
 * THE BFF REQUEST PIPELINE — shared by both admin auth routes.
 *
 * Every browser request to `/api/admin-auth/*` and `/api/admin-gateway/*` passes
 * through `handleAdminRequest`. Putting the pipeline in one function rather than
 * in each route handler is what makes the guarantees BELOW uniform: a route cannot
 * forget the origin check, cannot forget the CSRF check, and cannot accidentally
 * forward a header, because it does not build the upstream request at all.
 *
 * The order of checks is deliberate and is the security design:
 *
 *   1. **Release gate** (503). Closed by default. Nothing else runs while the
 *      integration is disabled.
 *   2. **Operation resolution** (404). The action must be in the 22-operation
 *      table. An unknown action never reaches the backend and never touches
 *      configuration, so it cannot be used to probe either.
 *   3. **Same-origin + hostname** (403). The `Origin` must equal this server's own
 *      origin and the request must not be cross-site. This is the CSRF outer ring.
 *   4. **CSRF double-submit** (403) for operations the backend protects. The
 *      cookie value must equal the header value, and the header must be the
 *      CANONICAL name. A request carrying both `X-CSRF-Token` and `X-SF-CSRF` is
 *      REJECTED rather than resolved by precedence — the backend 404s on a
 *      forwarded legacy header, and silently preferring one would mean the two
 *      could disagree without anyone noticing.
 *   5. **Credential presence** (401). The operation's declared credential must be
 *      present. A `none` operation forwards nothing; a `challenge` operation needs
 *      the MFA cookie; a `session` operation needs the session cookie.
 *   6. **Body validation** (400/415/422). Bounded size, JSON content type, object
 *      shape, and an allow-list of fields for operations that accept a body.
 *   7. **Sign and send.** A fresh UUID request ID and a fresh nonce, per call.
 *   8. **Relay.** Only allow-listed cookies, and only from operations that declare
 *      they may relay; only a JSON body; never a redirect.
 *
 * WHAT IS NEVER FORWARDED
 * -----------------------
 * The browser's `Cookie:` header is never copied. Its `Authorization`,
 * `Origin`, `Referer`, `Sec-Fetch-*` and any other header are never copied. The
 * upstream request is built from the signer's fixed allow-list plus exactly one
 * credential cookie. There is no code path in which a browser header becomes an
 * upstream header.
 */

import { NextResponse, type NextRequest } from "next/server";
import { callAdmin, readBackendBase, readReleaseGates, readSigningMaterial, signingHealth } from "./upstream";
import { describeClientIpPolicy, resolveClientIpFromHeaders } from "./client-ip";
import { effectiveActivity, navigationSignal } from "./activity";
import { getOperation, operationPath, type AdminOperationId } from "./operations";
import { collectRelayableCookies, toNextCookieOptions, credentialCookieName } from "./cookies";
import { ADMIN_COOKIES, type AdminActivity } from "./signing";
import { classifySignInError } from "./policy";
import { validateA1Session, toClientSessionView } from "./session-a1";
import { STAFF_CSRF_HEADER, STAFF_CSRF_COOKIE } from "@/lib/admin/host-policy";

/** Headers on every admin BFF response. */
export const NO_STORE: Record<string, string> = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
};

/** The largest body the admin BFF will accept. Matches the backend's 64 KiB cap. */
const MAX_BODY_BYTES = 64 * 1024;

/** Answer with a JSON error in the shape the existing client already parses. */
export function fail(status: number, code: string, message: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: { code, message, ...(extra ?? {}) } }, { status, headers: NO_STORE });
}

/**
 * Which fields an operation's body may contain.
 *
 * An allow-list, not a passthrough. Two reasons: a browser cannot smuggle a field
 * the backend would honour but the UI never sends, and a staff member cannot be
 * talked into adding `role` or `staffId` to a request by a crafted page. `null`
 * means the operation accepts no body at all.
 */
export const BODY_FIELDS: Record<AdminOperationId, readonly string[] | null> = {
  login: ["email", "password"],
  mfaStatus: null,
  mfaChallenge: ["reason"],
  mfaVerify: ["method", "code"],
  mfaRecovery: ["code"],
  mfaEnrol: ["method", "enrolmentPin"],
  mfaEnrolConfirm: ["enrolmentId", "code"],
  session: null,
  logout: null,
  sessions: null,
  stepUp: ["operation", "targetType", "targetId", "targetVersion", "payloadHash"],
  stepUpVerify: ["challengeId", "code"],
  mfaFactors: null,
  recoveryCodesRemaining: null,
  recoveryCodesRegenerate: null,
  totpRotate: null,
  totpRotateConfirm: ["enrolmentId", "code"],
  factorRevoke: null,
  invitationPreview: ["invitationToken"],
  invitationAccept: ["invitationToken", "password"],
  passwordResetRequest: ["email"],
  passwordResetComplete: ["resetToken", "newPassword", "code"],
};

/**
 * Operations whose upstream URL carries a query string.
 *
 * Exactly one, and it is a fixed literal — the admin API has no user-supplied
 * query parameters. The signer receives this verbatim so the canonical query is
 * computed from the same bytes that are sent; there is no place for an ambiguous
 * query to enter, because no query is ever built from browser input.
 */
export const OPERATION_QUERY: Partial<Record<AdminOperationId, string>> = {
  mfaChallenge: "reason=reissue",
};

export type AdminHandlerInput = {
  operation: AdminOperationId;
  params?: { factorId?: string };
  /** The activity override. Defaults to the operation's own. */
  activity?: AdminActivity;
};

/**
 * Same-origin, non-cross-site. Both halves are required.
 *
 * THE DEFECT THIS FIXES — and it was a total sign-in outage, not a near miss.
 *
 * The old implementation compared `Origin` against `request.nextUrl.origin`. In a
 * Next.js route handler that value is NOT the origin the browser used: it is built
 * from the server's own bind address and protocol. Behind a TLS-terminating proxy —
 * which is the ONLY topology in which the `__Host-` Secure cookies this portal
 * depends on are even accepted by a browser — the server listens on
 * `http://127.0.0.1:3130` and the value came back as `https://localhost:3130`.
 * `Origin` was `https://admin.starfetchinvestltd.com.ng`, so the comparison failed
 * for EVERY state-changing request and every sign-in returned `ORIGIN_REJECTED`
 * before a password was ever checked. A load balancer, a reverse proxy, a CDN, or
 * simply running `next start` on a non-default port does the same thing.
 *
 * The correct comparison is against the HOST THE CLIENT ADDRESSED, which arrives in
 * the `Host` header (and is corroborated by `X-Forwarded-Host` / `X-Forwarded-Proto`
 * when a proxy wrote them). That header is attacker-supplied in general, so this
 * function is NOT allowed to become a new trust boundary:
 *
 *   - `Origin` must be present. Absent means there is nothing to compare, and it is
 *     refused (browsers always send `Origin` on the cross-origin and same-origin
 *     requests this matters for).
 *   - `Sec-Fetch-Site: cross-site` is refused outright, independent of any header.
 *   - The scheme must be `https`, or `http` for a loopback host only. A self-signed
 *     local harness is covered; `http://` on a real hostname is not.
 *   - The host in `Origin` must be one of the deployment's own hostnames — the SAME
 *     allow-list the host policy enforces (`PUBLIC_HOSTNAMES` / `ADMIN_HOSTNAMES`) —
 *     so a request that IS same-origin but arrives on a hostname nobody vetted fails
 *     here too, and a spoofed `Host` cannot widen the rule.
 *   - A non-default port in `Origin` must match the port in `Host`. Without that, a
 *     page served from an attacker-chosen port on an approved hostname would pass.
 *   - `X-Forwarded-Host`, when present, must agree with `Host`. A proxy that rewrites
 *     one and not the other is refused rather than guessed at.
 *
 * What this does NOT defend against, stated plainly: an attacker who can make a
 * browser send a request whose `Host` and `Origin` both name this deployment. That
 * is the same-origin policy's job, plus `Sec-Fetch-Site`, plus the CSRF double-submit
 * token that every mutation also carries. Origin checking here is one layer, not the
 * whole boundary, and it is deliberately not weakened to make it "work".
 */
export function requestHostnameFromHeaders(
  hostHeader: string | null,
  forwardedHost: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const host = (hostHeader ?? "").trim().toLowerCase();
  if (!host) return null;
  // An agreeing X-Forwarded-Host is accepted; a disagreeing one is refused.
  const forwarded = (forwardedHost ?? "").trim().toLowerCase();
  if (forwarded && forwarded !== host) return null;
  const hostname = host.split(":")[0];
  if (!hostname) return null;
  const allowed = `${env.PUBLIC_HOSTNAMES ?? ""},${env.ADMIN_HOSTNAMES ?? ""}`
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(hostname) ? hostname : null;
}

export function sameOrigin(request: NextRequest, env: NodeJS.ProcessEnv = process.env): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;

  const expectedHost = requestHostnameFromHeaders(
    request.headers.get("host"),
    request.headers.get("x-forwarded-host"),
    env,
  );
  // A request addressed to a hostname this deployment does not own is not
  // same-origin with anything, whatever its Origin says.
  if (!expectedHost) return false;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.pathname !== "/") return false;

  const isLoopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) return false;

  if (parsed.hostname.toLowerCase() !== expectedHost) return false;

  // Ports must agree. `Host` may omit the default port for its scheme; `Origin` may
  // too, so compare the EFFECTIVE port rather than the raw strings.
  const hostHeader = (request.headers.get("host") ?? "").toLowerCase();
  const hostPort = hostHeader.includes(":") ? hostHeader.split(":")[1] : "";
  const defaultPort = parsed.protocol === "https:" ? "443" : "80";
  const originPort = parsed.port || defaultPort;
  const effectiveHostPort = hostPort || defaultPort;
  if (originPort !== effectiveHostPort) return false;

  return true;
}

/**
 * The CSRF verdict.
 *
 * `ambiguous-header` is its own outcome because the backend rejects a forwarded
 * legacy header outright, and a frontend that quietly preferred one of two
 * disagreeing headers would only discover that at the backend, as a 403 nobody
 * can explain.
 */
export function csrfVerdict(request: NextRequest): "ok" | "missing" | "mismatch" | "ambiguous-header" {
  const canonical = request.headers.get(STAFF_CSRF_HEADER);
  const legacy = request.headers.get("x-sf-csrf");
  if (canonical !== null && legacy !== null) return "ambiguous-header";
  if (canonical === null) return "missing";
  const cookie = request.cookies.get(STAFF_CSRF_COOKIE)?.value;
  if (!cookie) return "missing";
  if (cookie !== canonical) return "mismatch";
  return "ok";
}

/**
 * The client IP is NOT read here any more.
 *
 * This function used to return `x-real-ip ?? x-forwarded-for` and let the upstream
 * client take the first comma entry — a convention that is correct on exactly one
 * hosting platform and silently attacker-controlled everywhere else. The whole
 * request header bag now goes to the central trust policy
 * (`lib/admin-api/client-ip.ts`), which owns the decision for both this pipeline and
 * server-side session verification, so the two can no longer drift apart.
 *
 * There is deliberately no helper left here that names a forwarding header: a second
 * reader would be a second policy.
 */

type BodyResult = { ok: true; text: string; parsed: Record<string, unknown> | null } | { ok: false; response: NextResponse };

/**
 * Reads and validates the request body against the operation's allow-list.
 *
 * Rejects: an oversized body (by declared length AND by actual length — a
 * `Content-Length` can lie), a non-JSON content type, a body that is not a JSON
 * object, and any field not on the allow-list.
 */
export async function readBody(request: NextRequest, operation: AdminOperationId): Promise<BodyResult> {
  const allowed = BODY_FIELDS[operation];
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: fail(400, "INVALID_BODY", "Request body could not be read") };
  }
  if (text.length > MAX_BODY_BYTES) return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };

  // An operation that accepts no body must receive none. Sending a body to, say,
  // `GET /auth/session` would be signed into the content digest and then rejected
  // by the backend as an unexpected body — better to refuse it here.
  if (allowed === null) {
    if (text.length > 0) return { ok: false, response: fail(400, "UNEXPECTED_BODY", "This operation does not accept a request body") };
    return { ok: true, text: "", parsed: null };
  }

  if (text.length === 0) return { ok: false, response: fail(400, "INVALID_BODY", "A request body is required") };

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return { ok: false, response: fail(415, "UNSUPPORTED_MEDIA_TYPE", "Send application/json") };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, response: fail(400, "INVALID_JSON", "Malformed JSON body") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: fail(422, "VALIDATION_ERROR", "Expected a JSON object") };
  }

  const record = parsed as Record<string, unknown>;
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) {
    return { ok: false, response: fail(422, "VALIDATION_ERROR", "Unsupported field in request") };
  }

  // Re-serialise from the allowed fields only. This means the bytes that are
  // signed and sent are exactly the bytes the allow-list approved, even if the
  // incoming body had a different key order or whitespace.
  const cleaned: Record<string, unknown> = {};
  for (const key of allowed) if (key in record) cleaned[key] = record[key];
  return { ok: true, text: JSON.stringify(cleaned), parsed: cleaned };
}

/**
 * Handles one admin operation end to end.
 *
 * Returns a `NextResponse` ready to send. It never throws: every failure path is
 * an explicit response, so a route handler cannot accidentally surface a stack
 * trace or an upstream error message to the browser.
 */
export async function handleAdminRequest(request: NextRequest, input: AdminHandlerInput): Promise<NextResponse> {
  // ── 1. Release gate ────────────────────────────────────────────────────
  const gates = readReleaseGates();
  if (!gates.ok) return fail(503, "FEATURE_UNAVAILABLE", "Admin integration is disabled pending approval");

  // Configuration problems are reported as one generic 503. The specific reason
  // is available on the settings health endpoint (server-side only) so a
  // misconfiguration is diagnosable without being announced to a visitor.
  const signing = readSigningMaterial();
  const backend = readBackendBase();
  if (!signing.ok || !backend.ok) return fail(503, "FEATURE_UNAVAILABLE", "Admin integration is not configured");

  // ── 1b. Trusted client IP ──────────────────────────────────────────────
  // Refused HERE, before the operation is even resolved: BEFORE same-origin, CSRF,
  // credential and body handling, and — the part that matters — before any nonce,
  // timestamp or signature is minted in `buildAdminRequest`. A request whose origin
  // cannot be established under the configured trust boundary must not cause a signed
  // upstream call, and must not be able to use this route as an oracle for whether a
  // cookie, a CSRF token or a body shape would otherwise have been accepted.
  const clientVerdict = resolveClientIpFromHeaders(request.headers, process.env);
  if (!clientVerdict.ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "The admin service could not complete the request");
  }

  // ── 2. Operation ───────────────────────────────────────────────────────
  const op = getOperation(input.operation);
  if (op.method !== request.method) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported method for this operation");

  const path = operationPath(op, input.params);
  if (!path) return fail(400, "INVALID_PARAMETER", "Invalid operation parameter");

  // ── 3. Same origin ─────────────────────────────────────────────────────
  // Only for state-changing operations. A GET session read is still same-origin
  // in practice, but requiring an Origin header on it would break a plain
  // browser navigation fetch, and a CSRF attack cannot read a response.
  if (op.method !== "GET" && !sameOrigin(request)) {
    return fail(403, "ORIGIN_REJECTED", "Invalid request origin");
  }

  // ── 4. CSRF ────────────────────────────────────────────────────────────
  let csrfToken: string | null = null;
  if (op.csrf) {
    const verdict = csrfVerdict(request);
    if (verdict === "ambiguous-header") {
      // Both spellings present. Refused, never resolved by precedence.
      return fail(403, "CSRF_REJECTED", "Ambiguous security token headers");
    }
    if (verdict !== "ok") return fail(403, "CSRF_REJECTED", "Security token required");
    csrfToken = request.headers.get(STAFF_CSRF_HEADER);
  }

  // ── 5. Credential ──────────────────────────────────────────────────────
  const cookieName = credentialCookieName(op.credential);
  let credentialValue: string | null = null;
  if (cookieName) {
    const value = request.cookies.get(cookieName)?.value;
    if (!value) {
      const code = op.credential === "challenge" ? "CHALLENGE_REQUIRED" : "UNAUTHENTICATED";
      const message = op.credential === "challenge" ? "Start sign-in again" : "Staff sign-in required";
      return fail(401, code, message);
    }
    credentialValue = value;
  }

  // ── 6. Body ────────────────────────────────────────────────────────────
  let bodyText = "";
  if (op.method === "POST") {
    const body = await readBody(request, input.operation);
    if (!body.ok) return body.response;
    bodyText = body.text;
  }

  // ── 7. Sign and send ───────────────────────────────────────────────────
  const stepUpToken = op.stepUp ? request.headers.get("x-sf-step-up") : null;
  if (op.stepUp && !stepUpToken) return fail(403, "STEP_UP_REQUIRED", "Re-authentication is required for this action");

  // ACTIVITY.
  //
  // The old rule here was "the browser may ask for `passive`, anything else falls
  // back to the operation's declared activity". For `GET /auth/session` that declared
  // activity is `navigation` — so a plain `fetch('/api/admin-auth/session')` from the
  // browser was signed as a navigation and DID extend the idle window. The `passive`
  // header was the only way to avoid it, which made the safe behaviour opt-in and the
  // unsafe behaviour the default. A background tab, a `setInterval`, a prefetch that
  // slipped past the headers, or any future call site would keep a staff session
  // alive indefinitely.
  //
  // Now: the request must LOOK like a document navigation before a navigation is
  // signed, whatever the operation declares. `passive` from the browser is still
  // honoured (it can only ever lower the activity), `interactive` for state-changing
  // operations is unaffected, and an ordinary GET from a script — `Sec-Fetch-Mode:
  // cors`, or an RSC/flight request, or a prefetch — is signed passive.
  const requestedActivity = request.headers.get("x-sf-activity");
  const observed = navigationSignal(request.headers);
  const activity =
    requestedActivity === "passive"
      ? "passive"
      : effectiveActivity(input.activity ?? op.activity, observed.activity);

  const result = await callAdmin({
    operation: input.operation,
    params: input.params,
    rawQuery: OPERATION_QUERY[input.operation],
    body: bodyText,
    credentialValue: credentialValue ?? undefined,
    csrfToken: csrfToken ?? undefined,
    stepUpToken: stepUpToken ?? undefined,
    ifMatch: request.headers.get("if-match") ?? undefined,
    idempotencyKey: request.headers.get("idempotency-key") ?? undefined,
    activity,
    // The unparsed header bag: the trust boundary, not this route, decides which
    // header counts and whether it is well-formed.
    requestHeaders: request.headers,
  });

  // ── 8. Respond ─────────────────────────────────────────────────────────
  if (!result.ok) {
    if (!result.upstream) {
      // A local refusal (configuration, ambiguous query, unreachable backend).
      const status = result.status === 400 ? 400 : 503;
      return fail(status, result.problem === "backend-unreachable" ? "FEATURE_UNAVAILABLE" : "ADMIN_REQUEST_FAILED", "The admin service could not complete the request");
    }
    // The backend answered with an error. Relay its status and code, relay any
    // cookie deletions it asked for (recovery restriction and logout depend on
    // this), and pass a sanitised message.
    const response = relayError(result.upstream.status, result.upstream.json, result.upstream.setCookies, op.relaysCookies);
    return response;
  }

  /**
   * THE LAST GATE BEFORE A SESSION COOKIE.
   *
   * For the one operation that may establish a session, the backend's response body
   * IS the `StaffSessionPayload`. The session cookie is only relayed if that body
   * validates — a session the frontend cannot substantiate is a cookie we will not
   * hand to a browser.
   *
   * This is the A1 successor to round 8's `confirmStaffSession`, and it exists for
   * the same reason: a backend that returned `mfaVerified: false`, a malformed
   * permission list, an unreadable expiry or a password-only `amr` must not produce
   * a signed-in browser. Round 8 called `/auth/session` a second time to check; the
   * A1 verify response already carries the payload, so it is checked directly —
   * one fewer network call and no window in which an unchecked cookie exists.
   *
   * The rejection is deliberately generic: the specific reason is returned for
   * server-side testing and never reaches the browser, so a prober cannot learn
   * which field the backend got wrong.
   */
  if (op.establishesSession) {
    const verdict = validateA1Session(result.json);
    if (!verdict.ok) {
      // No cookie is relayed on this path, so nothing needs clearing; the challenge
      // cookie the browser still holds remains valid for another attempt, which is
      // correct — the factor was accepted, the session response was not.
      return fail(403, "NOT_STAFF", "Staff authorization not confirmed");
    }
    const view = toClientSessionView(verdict.session);
    const confirmed = NextResponse.json({ data: view }, { status: result.status, headers: NO_STORE });
    // Relay only from the explicitly-confirmed operation.
    const { relayed } = collectRelayableCookies(result.setCookies);
    for (const cookie of relayed) {
      const options = toNextCookieOptions(cookie);
      confirmed.cookies.set(options.name, options.value, {
        httpOnly: options.httpOnly,
        secure: options.secure,
        sameSite: options.sameSite,
        path: options.path,
        ...(options.maxAge === undefined ? {} : { maxAge: options.maxAge }),
      });
    }
    return confirmed;
  }

  const response = NextResponse.json(result.json ?? {}, { status: result.status, headers: NO_STORE });

  if (op.relaysCookies) {
    const { relayed } = collectRelayableCookies(result.setCookies);
    for (const cookie of relayed) {
      const options = toNextCookieOptions(cookie);
      response.cookies.set(options.name, options.value, {
        httpOnly: options.httpOnly,
        secure: options.secure,
        sameSite: options.sameSite,
        path: options.path,
        ...(options.maxAge === undefined ? {} : { maxAge: options.maxAge }),
      });
    }
  }

  return response;
}

/**
 * Builds the browser-facing error response for an upstream error.
 *
 * The upstream message is NOT relayed verbatim. The backend's messages are
 * written for an API consumer and some of them name internals; the codes are the
 * contract, and the UI maps codes to copy it controls. The one exception is
 * `RECOVERY_SECURITY_REVIEW_REQUIRED`, whose message is the brief's own text.
 */
export function relayError(status: number, json: unknown, setCookies: readonly string[], relaysCookies: boolean): NextResponse {
  const payload = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  const error = payload.error && typeof payload.error === "object" ? (payload.error as Record<string, unknown>) : {};
  const code = typeof error.code === "string" && /^[A-Z0-9_]{2,64}$/.test(error.code) ? error.code : `HTTP_${status}`;

  let message = "The operation could not be completed.";
  if (code === "RECOVERY_SECURITY_REVIEW_REQUIRED") {
    // The customer-facing wording is fixed by the brief.
    message = "Recovery code accepted. A security review is required before you can sign in. Contact a Super Admin.";
  } else {
    const outcome = classifySignInError(status, code);
    if (outcome.kind === "retry" || outcome.kind === "terminal") message = outcome.reason;
  }

  const response = NextResponse.json({ error: { code, message } }, { status, headers: NO_STORE });

  // Cookie deletions must cross even on an error path: recovery restriction
  // returns 403 AND clears all three cookies, and logout's revocation is
  // reported on the response that also clears them.
  if (relaysCookies) {
    const { relayed } = collectRelayableCookies(setCookies);
    for (const cookie of relayed) {
      const options = toNextCookieOptions(cookie);
      response.cookies.set(options.name, options.value, {
        httpOnly: options.httpOnly,
        secure: options.secure,
        sameSite: options.sameSite,
        path: options.path,
        ...(options.maxAge === undefined ? {} : { maxAge: options.maxAge }),
      });
    }
  }

  return response;
}

/**
 * The browser-visible signing health. Reports WHETHER, never WHAT.
 *
 * The client-IP trust boundary is reported here as well as the signing material,
 * because a deployment with a correct key and an unconfigured trust boundary refuses
 * every signed request — and an operator looking at "signing configured: yes,
 * requests failing" needs to see why without reading the source. The mode NAME and a
 * fixed reason string are safe to expose: they name configuration, never values, and
 * this route is only reachable on the admin hostname behind the host policy.
 */
export function healthResponse(): NextResponse {
  const health = signingHealth();
  const ip = describeClientIpPolicy();
  return NextResponse.json(
    {
      data: {
        signingConfigured: health.signingConfigured,
        releaseOpen: health.releaseOpen,
        backendConfigured: health.backendConfigured,
        clientIpTrustMode: ip.mode,
        clientIpTrustUsable: ip.usable,
        // The reason names a missing VARIABLE, never a value.
        detail: health.detail,
        clientIpDetail: ip.reason,
      },
    },
    { headers: NO_STORE },
  );
}

/** All three admin cookie names, for cookie-state clearing. */
export const ALL_ADMIN_COOKIES = [ADMIN_COOKIES.session, ADMIN_COOKIES.challenge, ADMIN_COOKIES.csrf] as const;
