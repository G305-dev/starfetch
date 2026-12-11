/**
 * THE A3 BFF PIPELINE — the admin gateway for the 13 investor, account and
 * portfolio operations.
 *
 * This is an EXTENSION of the A1/A2 pipeline, not a bypass of it. It reuses the
 * same release gate, the same signing material, the same trusted client-IP
 * resolution, the same same-origin rule, the same CSRF double-submit, the same
 * credential cookie and the same `callAdmin` client. What it adds is specific to A3:
 *
 *   - a 13-operation allow-list (`operations-a3.ts`);
 *   - per-operation header requirements read from the contract's own columns,
 *     including the ONE operation whose `If-Match` is `optional` — where the BFF
 *     must forward a valid version but must NOT answer 428 for its absence, because
 *     the backend accepts the request without it;
 *   - validated, canonical query strings for four different filter vocabularies;
 *   - body allow-lists that make "staff never type bank details" true at the
 *     boundary as well as in the component.
 *
 * THE PIPELINE ORDER (identical to A2, and for the same reasons)
 * --------------------------------------------------------------
 *   1. Host policy (404/503) — the admin hostname only.
 *   2. Release gate (503) — closed by default; `ADMIN_STAFF_INTEGRATION_ENABLED`
 *      and `ADMIN_RELEASE_APPROVED` both required, unchanged from A1.
 *   3. Operation resolution (404/405) — the browser sends a stable action name.
 *   4. Trusted client IP (503) — BEFORE any nonce, timestamp or signature is minted.
 *   5. Same-origin (403) — POST only.
 *   6. CSRF (403) — per the table's column.
 *   7. Credential (401) — every A3 operation is a staff-session operation.
 *   8. Query validation (400) — canonical string or refusal.
 *   9. Body validation (400/413/415/422) — allow-list, exact shape, bounded.
 *  10. Required headers (403/428/422) — step-up, If-Match, idempotency, each read
 *      from the table; `omit` means STRIPPED, `optional` means forwarded-if-valid.
 *  11. Sign, send, relay.
 *
 * WHAT NEVER HAPPENS HERE
 * -----------------------
 *   - No catch-all proxy: an unlisted path is 404 and never reaches the signer.
 *   - No body logging, on any path, at any level. A3 bodies carry the operator's
 *     free-text justification and verification references.
 *   - No cookie relay: no A3 operation establishes or rotates a session.
 *   - No browser header reaches the upstream request; `callAdmin` builds the
 *     upstream headers from the signer's allow-list.
 *   - No A3-specific flag. The BACKEND's `ADMIN_INVESTOR_ACCOUNTS_ENABLED` is a
 *     backend env variable, and the frontend learns its state from the 503 answer
 *     and from `governance/capabilities` — never from a variable of its own.
 */

import { NextResponse, type NextRequest } from "next/server";
import { callAdmin, readBackendBase, readReleaseGates, readSigningMaterial } from "./upstream";
import { resolveClientIpFromHeaders } from "./client-ip";
import { navigationSignal } from "./activity";
import { adminBffHostDenial, STAFF_CSRF_HEADER } from "@/lib/admin/host-policy";
import { sameOrigin, csrfVerdict, fail, NO_STORE } from "./bff";
import { credentialCookieName } from "./cookies";
import {
  a3OperationPath,
  getA3Operation,
  type A3Operation,
  type A3OperationId,
  type A3PathParam,
} from "./operations-a3";
import { buildA3Query } from "./a3-query";
import { matchA3Route } from "./a3-routes";
import { validIfMatch, validIdempotencyKey } from "./a2-headers";
import { A3_BODY_FIELDS, validateA3Fields } from "./a3-body";
import { classifyA2Error } from "./a2-errors";

/** The step-up header as it appears on the browser-facing request. */
const H_STEP_UP = "x-sf-step-up";

/**
 * The largest body the A3 gateway accepts.
 *
 * 32 KiB is generous for every A3 body — the longest possible one is a 2000-character
 * reason plus a 500-character note — and small enough that the bound is meaningful.
 */
const MAX_A3_BODY_BYTES = 32 * 1024;

export type A3HandlerInput = {
  operation: A3OperationId;
  path?: Partial<Record<A3PathParam, string>>;
};

/** Reads and validates an A3 body, returning the ORIGINAL bytes. */
async function readA3Body(
  request: NextRequest,
  op: A3Operation,
): Promise<{ ok: true; text: string } | { ok: false; response: NextResponse }> {
  const allowed = A3_BODY_FIELDS[op.id];
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_A3_BODY_BYTES) {
    return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: fail(400, "INVALID_BODY", "Request body could not be read") };
  }
  if (text.length > MAX_A3_BODY_BYTES) return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };

  if (allowed === null) {
    // A READ with a body is a caller bug, not something to forward.
    if (text.length > 0) return { ok: false, response: fail(400, "UNEXPECTED_BODY", "This operation does not accept a request body") };
    return { ok: true, text: "" };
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
    return { ok: false, response: fail(400, "INVALID_BODY", "Expected a JSON object") };
  }

  const problem = validateA3Fields(op.id, parsed as Record<string, unknown>);
  if (problem) return { ok: false, response: fail(422, "VALIDATION_FAILED", problem) };

  // THE ORIGINAL BYTES, not a re-serialisation: the step-up digest covers them.
  return { ok: true, text };
}

/**
 * Handles one A3 operation end to end.
 *
 * Never throws; every path is an explicit response. The returned body is either
 * `{ data, meta }` relayed from the backend or `{ error: { code, message, ... } }`
 * in the same envelope A1 and A2 use, so the browser's error handling is one code
 * path across all three phases.
 */
export async function handleA3Request(
  request: NextRequest,
  input: A3HandlerInput,
  segments: readonly string[],
): Promise<NextResponse> {
  // ── 1. Host policy ─────────────────────────────────────────────────────
  const denied = adminBffHostDenial(request.headers.get("host"), request.nextUrl.pathname);
  if (denied !== null) return new NextResponse(null, { status: denied, headers: NO_STORE });

  // ── 2. Release gate + configuration ────────────────────────────────────
  if (!readReleaseGates().ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "Admin integration is disabled pending approval");
  }
  if (!readSigningMaterial().ok || !readBackendBase().ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "Admin integration is not configured");
  }

  // ── 3. Operation ───────────────────────────────────────────────────────
  const op = getA3Operation(input.operation);
  if (op.method !== request.method) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported method for this operation");

  const resolved = a3OperationPath(op, input.path ?? {});
  if (!resolved) return fail(400, "INVALID_PARAMETER", "Invalid operation parameter");

  /**
   * Re-assert agreement between the matcher and the operation, so a future route
   * that forgets to call `matchA3Route` cannot silently sign a DIFFERENT path.
   */
  const match = matchA3Route(segments);
  if (!match.ok) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");
  if (match.operation !== op.id) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");

  // ── 4. Trusted client IP, before anything is minted ────────────────────
  if (!resolveClientIpFromHeaders(request.headers, process.env).ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "The admin service could not complete the request");
  }

  // ── 5. Same origin (POST only) ─────────────────────────────────────────
  if (op.method !== "GET" && !sameOrigin(request)) return fail(403, "ORIGIN_REJECTED", "Invalid request origin");

  // ── 6. CSRF ────────────────────────────────────────────────────────────
  let csrfToken: string | null = null;
  if (op.csrf) {
    const verdict = csrfVerdict(request);
    if (verdict === "ambiguous-header") return fail(403, "CSRF_REJECTED", "Ambiguous security token headers");
    if (verdict !== "ok") return fail(403, "CSRF_REJECTED", "Security token required");
    csrfToken = request.headers.get(STAFF_CSRF_HEADER);
  }

  // ── 7. Credential: every A3 operation needs the staff session ─────────
  const cookieName = credentialCookieName("session");
  const credentialValue = cookieName ? request.cookies.get(cookieName)?.value ?? null : null;
  if (!credentialValue) return fail(401, "UNAUTHENTICATED", "Staff sign-in required");

  // ── 8. Query ───────────────────────────────────────────────────────────
  let rawQuery = "";
  if (op.query.length > 0) {
    const supplied: Record<string, string> = {};
    for (const [key, value] of request.nextUrl.searchParams.entries()) {
      // A repeated key is ambiguous: two `status` filters have no defined meaning.
      if (supplied[key] !== undefined) return fail(400, "VALIDATION_FAILED", "A filter was supplied more than once");
      supplied[key] = value;
    }
    const built = buildA3Query(op, supplied);
    if (!built.ok) return fail(400, "VALIDATION_FAILED", built.reason);
    rawQuery = built.query;
  } else if (request.nextUrl.search.length > 0) {
    // An operation with no declared query receiving one is REFUSED, not silently
    // stripped: a stripped parameter is a filter the user set that did nothing.
    return fail(400, "VALIDATION_FAILED", "This operation does not accept filters");
  }

  // ── 9. Body ────────────────────────────────────────────────────────────
  let bodyText = "";
  if (op.method === "POST") {
    const body = await readA3Body(request, op);
    if (!body.ok) return body.response;
    bodyText = body.text;
  }

  // ── 10. Required headers, per operation ────────────────────────────────
  //
  // STEP-UP. Read, never stored: the token lives for this function call and is
  // handed straight to the signer. Not cached, not in a cookie, not logged.
  let stepUpToken: string | null = null;
  if (op.stepUp) {
    const raw = request.headers.get(H_STEP_UP);
    if (!raw) return fail(403, "STEP_UP_REQUIRED", "Re-authentication is required for this action");
    if (raw.length < 8 || raw.length > 4096) return fail(403, "STEP_UP_INVALID", "Re-authentication is required for this action");
    stepUpToken = raw;
  }

  /**
   * IF-MATCH — THREE STATES, AND THE THIRD IS THE WHOLE POINT.
   *
   * `required`  → 428 when missing or unparsable.
   * `omit`      → DROPPED unconditionally, so the signed request describes exactly
   *               the contract and an operation with no version cannot appear to
   *               have one.
   * `optional`  → forwarded when present and valid, ABSENT when not, and NEVER 428.
   *               This exists for exactly one operation (the bank-details change
   *               request). Answering 428 there would refuse a request the backend
   *               accepts, and would do it as a "frontend bug" the operator cannot
   *               work around.
   */
  let ifMatch: string | null = null;
  if (op.ifMatch === "required") {
    const raw = validIfMatch(request.headers.get("if-match"));
    if (!raw) return fail(428, "PRECONDITION_REQUIRED", "The current record version must be supplied");
    ifMatch = raw;
  } else if (op.ifMatch === "optional") {
    const raw = validIfMatch(request.headers.get("if-match"));
    // A malformed value is dropped rather than forwarded: the backend binds the
    // current version when the header is absent, which is safer than sending
    // something it would reject.
    ifMatch = raw;
  }

  // IDEMPOTENCY.
  let idempotencyKey: string | null = null;
  if (op.idempotency === "required") {
    const raw = validIdempotencyKey(request.headers.get("idempotency-key"));
    if (!raw) return fail(422, "VALIDATION_FAILED", "A valid idempotency key (16–64 characters) is required");
    idempotencyKey = raw;
  }

  // ── 11. Sign, send, relay ──────────────────────────────────────────────
  const observed = navigationSignal(request.headers);
  const activity = op.activity === "passive" ? "passive" : observed.activity === "passive" ? "passive" : op.activity;

  const result = await callAdmin({
    operation: op.id,
    params: input.path,
    rawQuery,
    body: bodyText,
    credentialValue,
    csrfToken: csrfToken ?? undefined,
    stepUpToken: stepUpToken ?? undefined,
    ifMatch: ifMatch ?? undefined,
    idempotencyKey: idempotencyKey ?? undefined,
    activity,
    requestHeaders: request.headers,
  });

  if (!result.ok) {
    if (!result.upstream) {
      /**
       * AN UNREACHABLE BACKEND IS NOT A DISABLED FEATURE.
       *
       * `FEATURE_UNAVAILABLE` (503) means "switched off; nothing was attempted" — a
       * definitive answer. Sending it because the backend did not answer tells the
       * portal the write definitely did not happen, so it releases the idempotency
       * key and offers a clean retry. If the request had in fact committed, that
       * retry is a DUPLICATE. 504 is classified as `retry-later` ⇒ UNCERTAIN, so the
       * intent is held instead.
       */
      if (result.problem === "backend-unreachable") {
        return fail(504, "UPSTREAM_UNREACHABLE", "The admin backend did not answer. The outcome of this request is unknown.");
      }
      const status = result.status === 400 ? 400 : 502;
      return fail(status, "ADMIN_REQUEST_FAILED", "The admin service could not complete the request.");
    }

    /*
     * THE BACKEND ANSWERED, AND ITS CODE IS THE CONTRACT.
     *
     * `classifyA2Error` is reused rather than duplicated: it is the single
     * authority for code → kind → advice, it whitelists `context`, and A3's error
     * codes (VALIDATION_FAILED, FORBIDDEN, STEP_UP_*, SELF_APPROVAL_FORBIDDEN,
     * NOT_FOUND, RESOURCE_VERSION_STALE, APPROVAL_ALREADY_PENDING,
     * ACCOUNT_ACTION_BLOCKED, IDEMPOTENCY_KEY_REUSED, PRECONDITION_REQUIRED,
     * FEATURE_UNAVAILABLE) are a subset of the A2 vocabulary plus one.
     *
     * `ACCOUNT_ACTION_BLOCKED` is the addition, and its `context.blockers` are the
     * SAME string codes the detail responses carry. `a3-blocks.ts` normalises them;
     * this module's job is only to make sure they survive the boundary.
     */
    const view = classifyA2Error(result.upstream.status, result.upstream.json);
    const upstreamError = (result.upstream.json as { error?: Record<string, unknown> } | null)?.error;
    const requestId = typeof upstreamError?.requestId === "string" ? upstreamError.requestId : undefined;

    /**
     * `context.blockers` IS PART OF THE 422, NOT DECORATION.
     *
     * The A1 error relay whitelists a fixed set of context keys and `blockers` is
     * not among them, because no A1/A2 operation returns blockers. Without this
     * block a 422 `ACCOUNT_ACTION_BLOCKED` would reach the operator as "the change
     * could not be applied in the record's current state" with the actual reason
     * discarded — which is the same defect class as the dropped
     * `context.currentVersion` that A2 corrected.
     *
     * Only string codes (or objects with a string `code`) are relayed, length-bounded
     * and capped, so the backend cannot push arbitrary content into the browser
     * through this field.
     */
    const rawContext = (upstreamError?.context && typeof upstreamError.context === "object")
      ? (upstreamError.context as Record<string, unknown>)
      : {};
    let blockers: string[] | undefined;
    if (Array.isArray(rawContext.blockers)) {
      const codes = rawContext.blockers
        .map((entry) => {
          if (typeof entry === "string") return entry;
          if (entry && typeof entry === "object") {
            const code = (entry as { code?: unknown }).code;
            return typeof code === "string" ? code : null;
          }
          return null;
        })
        .filter((code): code is string => typeof code === "string" && code.length <= 80)
        .slice(0, 20);
      if (codes.length) blockers = codes;
    }
    // `currentVersion` is already carried by `classifyA2Error`; `blockers` is not.
    const extra = blockers ? { ...(view as Record<string, unknown>), blockers } : view;

    return NextResponse.json(
      { error: requestId ? { ...extra, requestId } : extra },
      { status: result.upstream.status, headers: NO_STORE },
    );
  }

  // A3 never relays cookies: no operation in the table establishes or rotates a session.
  return NextResponse.json(result.json ?? { data: null }, { status: result.status, headers: NO_STORE });
}

export { matchA3Route, A3_ACTIONS, A3_STATIC_SEGMENTS, a3ReachableOperationIds, a3StaticPaths } from "./a3-routes";
export { validIfMatch, validIdempotencyKey } from "./a2-headers";
