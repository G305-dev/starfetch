/**
 * THE A4/A5 BFF PIPELINE — the admin gateway for the products, investments, maturities,
 * transactions, finance, ledger, statement and reconciliation operations.
 *
 * This is an EXTENSION of the A1/A2/A3 pipeline, not a bypass of it. It reuses the same
 * release gate, the same signing material, the same trusted client-IP resolution, the same
 * same-origin rule, the same CSRF double-submit, the same credential cookie and the same
 * `callAdmin` client. What it adds is specific to A4/A5:
 *
 *   - two DISJOINT allow-lists (`operations-a45.ts`), so A4 and A5 gate independently;
 *   - per-operation header requirements from the contract's own columns;
 *   - validated canonical query strings for the A4/A5 filter vocabularies;
 *   - body allow-lists plus PER-ACTION payload narrowing, which is what stops an approval
 *     being turned into an amendment.
 *
 * THE PIPELINE ORDER (identical to A3, and for the same reasons)
 * --------------------------------------------------------------
 *   1. Host policy (404/503) — the admin hostname only.
 *   2. Release gate (503) — unchanged from A1.
 *   3. PHASE GATE (503) — A4 and A5 independently, from the contract's own flags.
 *   4. Operation resolution (404/405).
 *   5. Trusted client IP (503) — before any nonce, timestamp or signature.
 *   6. Same-origin (403) — POST and PATCH.
 *   7. CSRF (403).
 *   8. Credential (401).
 *   9. Query validation (400).
 *  10. Body validation (400/413/415/422).
 *  11. Required headers (403/428/422) — step-up, If-Match, idempotency.
 *  12. Sign, send, relay.
 *
 * THE PHASE GATE IS THE NEW STEP, AND IT SITS AT 3
 * ------------------------------------------------
 * Contract §6: "Proposed separate backend env gates … ADMIN_PRODUCTS_INVESTMENTS_ENABLED
 * and ADMIN_FINANCIAL_LEDGER_ENABLED, default OFF … Enabling one is not implicit activation
 * of the other."
 *
 * A recognised route is gated before signing. The router refuses unknown paths with 404.
 * The backend independently checks authority and phase availability.
 *
 * WHAT NEVER HAPPENS HERE
 * -----------------------
 *   - No catch-all proxy: an unlisted path is 404 and never reaches the signer.
 *   - No body logging, on any path, at any level. A4/A5 bodies carry operator notes and
 *     external settlement references.
 *   - No cookie relay: no A4/A5 operation establishes or rotates a session.
 *   - No mock path: there is no import of the fixtures in this file. A fixture can only be
 *     reached through the test harness's mock server, which is a separate process.
 */

import { validA45Response } from "./a45-response";
import {guardWhtApprovalWrite} from "./wht-approval-write-preflight";
import {whtVerificationReceiptMatches070} from "./wht-change-policy-070";
import { operationId051, validResponseSchema051 } from "./a45-contract-051-validate";
import { NextResponse, type NextRequest } from "next/server";
import { callAdmin, readBackendBase, readReleaseGates, readSigningMaterial } from "./upstream";
import { resolveClientIpFromHeaders } from "./client-ip";
import { navigationSignal } from "./activity";
import { adminBffHostDenial, STAFF_CSRF_HEADER } from "@/lib/admin/host-policy";
import { sameOrigin, csrfVerdict, fail, NO_STORE } from "./bff";
import { credentialCookieName } from "./cookies";
import { classifyA2Error } from "./a2-errors";
import { validIfMatch, validIdempotencyKey } from "./a2-headers";
import { a45Operation, type A45Operation } from "./operations-a45";
import { buildA45Query } from "./a45-query";
import { MAX_A45_BODY_BYTES, operationHasBody, validateA45Body } from "./a45-body";
import { matchA4Route, matchA5Route, type A45RouteMatch } from "./a45-routes";

const H_STEP_UP = "x-sf-step-up";

export type A45HandlerInput = {
  operation: string;
  path?: Record<string, string>;
  /** Which phase's allow-list matched. Set by the gateway, re-verified here. */
  gate: "A4" | "A5";
};

/**
 * Read one phase's enablement.
 *
 * §6: both flags "default OFF". An unset flag is therefore DISABLED, not enabled — the
 * check is an equality against the approved value, so a typo, an empty string or any other
 * value leaves the phase closed. This is the opposite of the usual `if (process.env.X)`
 * shape and it is deliberate: a financial surface must not open because someone set a
 * variable to "false".
 *
 * The flag names are the ones §6 proposes and are marked as such: "confirm exact names in
 * final contract". They are recorded in the delta document.
 */
export function readPhaseGate(
  phase: "A4" | "A5",
  env: NodeJS.ProcessEnv = process.env,
): { enabled: boolean; reason: string; readOnly?: true } {
  if (env.ADMIN_STAFF_GOVERNANCE_ENABLED !== "approved-v1" || env.ADMIN_INVESTOR_ACCOUNTS_ENABLED !== "approved-v1")
    return {enabled:false,reason:"A2 governance and A3 investment accounts must be enabled."};
  const inspection = env.ADMIN_A4A5_READ_ONLY_ENABLED;
  if (inspection !== undefined) {
    return inspection === "approved-v1"
      ? { enabled: true, readOnly: true, reason: "A4/A5 read-only inspection is enabled." }
      : { enabled: false, reason: "A4/A5 inspection setting is invalid; all financial operations are closed." };
  }
  const variable = phase === "A4" ? "ADMIN_PRODUCTS_INVESTMENTS_ENABLED" : "ADMIN_FINANCIAL_LEDGER_ENABLED";
  const value = env[variable];
  if (value === undefined || value === "") {
    return { enabled: false, reason: `${phase} is not enabled on this deployment (${variable} is not set).` };
  }
  if (value !== "approved-v1") {
    return {
      enabled: false,
      reason: `${phase} is not enabled on this deployment (${variable} is not the approved value).`,
    };
  }
  return { enabled: true, reason: `${phase} is enabled.` };
}

// Match the backend's explicit inspection allowlist; never widen to all GETs.
const INSPECTION_OPERATIONS = {
  A4: new Set(["products", "product", "investments", "investment", "maturities", "maturity"]),
  A5: new Set(["transactions", "transaction", "financeSummary", "financeLedger", "financeJournal", "financeStatements", "financeStatement", "financeReconciliation", "financeReconciliationItem"]),
};

export function inspectionOperationAllowed(phase: "A4" | "A5", operation: string, method: string): boolean {
  return method === "GET" && INSPECTION_OPERATIONS[phase].has(operation);
}

/** Does this path belong to this phase? Used by the gateway to choose a handler. */
export function matchA45Route(segments: readonly string[], method: string): A45RouteMatch | null {
  const a4 = matchA4Route(segments, method);
  if (a4.ok) return a4;
  const a5 = matchA5Route(segments, method);
  if (a5.ok) return a5;
  // Only report "malformed" if BOTH refused for that reason; otherwise the path simply
  // belongs to neither phase and the gateway should fall through to its own 404.
  if (["products", "investments", "maturities", "transactions", "finance"].includes(segments[0]))
    return { ok: false, reason: "unknown" };
  if (a4.reason === "malformed" && a5.reason === "malformed") return { ok: false, reason: "malformed" };
  return null;
}

async function readA45Body(
  request: NextRequest,
  op: A45Operation,
): Promise<{ ok: true; text: string } | { ok: false; response: NextResponse }> {
  const takesBody = operationHasBody(op.id);
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_A45_BODY_BYTES) {
    return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: fail(400, "INVALID_BODY", "Request body could not be read") };
  }
  if (new TextEncoder().encode(text).length > MAX_A45_BODY_BYTES)
    return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };

  if (!takesBody) {
    // A READ with a body is a caller bug, not something to forward.
    if (text.length > 0)
      return {
        ok: false,
        response: fail(400, "UNEXPECTED_BODY", "This operation does not accept a request body"),
      };
    return { ok: true, text: "" };
  }

  if (text.length === 0)
    return { ok: false, response: fail(400, "INVALID_BODY", "A request body is required") };

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.split(";")[0].trim().toLowerCase() !== "application/json") {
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

  const verdict = validateA45Body(op.id, parsed as Record<string, unknown>);
  if (!verdict.ok) return { ok: false, response: fail(400, "VALIDATION_FAILED", verdict.problem) };

  // THE ORIGINAL BYTES, not a re-serialisation: the step-up digest covers them.
  return { ok: true, text };
}

/**
 * Handles one A4/A5 operation end to end.
 *
 * Never throws; every path is an explicit response. The returned body is either
 * `{ data, meta }` relayed from the backend or `{ error: { code, message, … } }` in the same
 * envelope A1, A2 and A3 use, so the browser's error handling is one code path across all
 * four phases.
 */
export async function handleA45Request(
  request: NextRequest,
  input: A45HandlerInput,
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

  // ── 3. PHASE GATE ──────────────────────────────────────────────────────
  const gate = readPhaseGate(input.gate);
  if (!gate.enabled) return fail(503, "FEATURE_UNAVAILABLE", gate.reason);
  if (gate.readOnly && !inspectionOperationAllowed(input.gate, input.operation, request.method))
    return fail(503, "FEATURE_UNAVAILABLE", "Financial changes and quotes are disabled during read-only inspection.");
  // Both quote endpoints depend on the financial ledger even though they are A4 reads.
  if (["redemptionQuote", "rolloverQuote", "interestSchedule", "interestPeriodChangeRequest"].includes(input.operation) && !readPhaseGate("A5").enabled)
    return NextResponse.json({error:{code:"FEATURE_UNAVAILABLE",message:"Financial ledger is unavailable.",context:{feature:"FINANCIAL_LEDGER"}}},{status:503,headers:NO_STORE});

  // ── 4. Operation ───────────────────────────────────────────────────────
  const op = a45Operation(input.operation);
  if (!op) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");

  /**
   * THE TABLE AND THE MATCHER MUST AGREE, AND THE GATE MUST MATCH TOO.
   *
   * Three separate assertions, all cheap, all closing a real defect class:
   *   - the row exists in a table at all;
   *   - the row belongs to the phase the gateway claims (an A5 row reached through the A4
   *     allow-list would bypass the A5 gate);
   *   - the matcher re-derives the SAME operation from the same segments, so a route that
   *     forgets to call `matchA45Route` cannot silently sign a different path.
   */
  if (op.gate !== input.gate) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");
  if (op.method !== request.method)
    return fail(405, "METHOD_NOT_ALLOWED", "Unsupported method for this operation");

  if (op.method !== "GET") {
    const base = readBackendBase();
    if (
      process.env.NODE_ENV !== "development" ||
      !base.ok ||
      new URL(base.base).hostname !== "127.0.0.1" ||
      request.headers.get("host")?.split(":")[0] !== "admin.a45.test"
    ) {
      return fail(503, "FEATURE_UNAVAILABLE", "The write contract is awaiting review.");
    }
  }
  const resolved = resolvePath(op, input.path ?? {});
  if (!resolved) return fail(400, "INVALID_PARAMETER", "Invalid operation parameter");

  const match =
    input.gate === "A4" ? matchA4Route(segments, request.method) : matchA5Route(segments, request.method);
  if (!match.ok) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");
  if (match.operation !== op.id || JSON.stringify(match.path) !== JSON.stringify(input.path ?? {}))
    return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");

  // ── 5. Trusted client IP, before anything is minted ────────────────────
  if (!resolveClientIpFromHeaders(request.headers, process.env).ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "The admin service could not complete the request");
  }

  // ── 6. Same origin for POST and PATCH ─────────────────────────────────────────
  if (op.method !== "GET" && !sameOrigin(request))
    return fail(403, "ORIGIN_REJECTED", "Invalid request origin");

  // ── 7. CSRF ────────────────────────────────────────────────────────────
  let csrfToken: string | null = null;
  if (op.csrf) {
    const verdict = csrfVerdict(request);
    if (verdict === "ambiguous-header") return fail(403, "CSRF_REJECTED", "Ambiguous security token headers");
    if (verdict !== "ok") return fail(403, "CSRF_REJECTED", "Security token required");
    csrfToken = request.headers.get(STAFF_CSRF_HEADER);
  }

  // ── 8. Credential ──────────────────────────────────────────────────────
  const cookieName = credentialCookieName("session");
  const credentialValue = cookieName ? (request.cookies.get(cookieName)?.value ?? null) : null;
  if (!credentialValue) return fail(401, "UNAUTHENTICATED", "Staff sign-in required");

  // ── 9. Query ───────────────────────────────────────────────────────────
  let rawQuery = "";
  if (op.query.length > 0) {
    const supplied: Record<string, string> = {};
    for (const [key, value] of request.nextUrl.searchParams.entries()) {
      // A repeated key is ambiguous: two `status` filters have no defined meaning.
      if (supplied[key] !== undefined)
        return fail(400, "VALIDATION_FAILED", "A filter was supplied more than once");
      supplied[key] = value;
    }
    const built = buildA45Query(op, supplied);
    if (!built.ok) return fail(400, "VALIDATION_FAILED", `${built.parameter}: ${built.reason}`);
    rawQuery = built.query;
  } else if (request.nextUrl.search.length > 0) {
    // An operation with no declared query receiving one is REFUSED, not silently
    // stripped: a stripped parameter is a filter the user set that did nothing.
    return fail(400, "VALIDATION_FAILED", "This operation does not accept filters");
  }

  // ── 10. Body ───────────────────────────────────────────────────────────
  let bodyText = "";
  if (op.method !== "GET") {
    if (
      (!op.stepUp && request.headers.has(H_STEP_UP)) ||
      (op.ifMatch === "omit" && request.headers.has("if-match")) ||
      (op.idempotency === "omit" && request.headers.has("idempotency-key"))
    )
      return fail(400, "INVALID_PARAMETER", "Unexpected write header.");
    const body = await readA45Body(request, op);
    if (!body.ok) return body.response;
    bodyText = body.text;
    const action = (JSON.parse(bodyText) as {action?:string}).action;
    if (op.gate === "A4" && ["INVESTMENT_FUNDING_VERIFY","INVESTMENT_FUNDING_RELEASE","INVESTMENT_BOOK","INVESTMENT_REDEMPTION","INVESTMENT_ROLLOVER","MATURITY_SETTLEMENT","INTEREST_PAYMENT_SETTLEMENT"].includes(action ?? "") && !readPhaseGate("A5").enabled)
      return NextResponse.json({error:{code:"FEATURE_UNAVAILABLE",message:"Financial ledger is unavailable.",context:{feature:"FINANCIAL_LEDGER"}}},{status:503,headers:NO_STORE});
  }

  // ── 11. Required headers ───────────────────────────────────────────────
  // STEP-UP. Read, never stored: the token lives for this function call and is handed
  // straight to the signer. Not cached, not in a cookie, not logged.
  let stepUpToken: string | null = null;
  if (op.stepUp) {
    const raw = request.headers.get(H_STEP_UP);
    if (!raw) return fail(403, "STEP_UP_REQUIRED", "Re-authentication is required for this action");
    if (raw.length < 8 || raw.length > 4096 || /[\s,]/.test(raw))
      return fail(403, "STEP_UP_INVALID", "Re-authentication is required for this action");
    stepUpToken = raw;
  }

  /*
   * IF-MATCH — `required` or `omit` for this phase; there is no `optional` row.
   *
   * `required` → 428 when missing or unparsable. `omit` → DROPPED unconditionally, so the
   * signed request describes exactly the contract and an operation with no version cannot
   * appear to have one.
   */
  let ifMatch: string | null = null;
  if (op.ifMatch === "required") {
    const raw = validIfMatch(request.headers.get("if-match"));
    if (!raw || !(op.id === "financeAdjustmentRequest" ? /^"(0|[1-9]\d{0,8})"$/.test(raw) : /^"[1-9]\d{0,8}"$/.test(raw)))
      return fail(428, "PRECONDITION_REQUIRED", "The current record version must be supplied");
    ifMatch = raw;
  }

  // IDEMPOTENCY.
  let idempotencyKey: string | null = null;
  if (op.idempotency === "required") {
    const raw = validIdempotencyKey(request.headers.get("idempotency-key"));
    if (!raw) return fail(400, "IDEMPOTENCY_KEY_REQUIRED", "A valid idempotency key (16–64 characters) is required");
    idempotencyKey = raw;
  }

  // The verification body names the approval, not its action. Re-read the
  // action from signed verification status. WHT requires the synthetic-only gate.
  let whtVerification: {approval:unknown;actor:string;body:unknown}|undefined;
  if (op.id === "moneyFlowVerify") {
    const approvalId = (JSON.parse(bodyText) as {approvalRequestId?:unknown}).approvalRequestId;
    const verdict = await guardWhtApprovalWrite(typeof approvalId === "string" ? approvalId : undefined, credentialValue, request.headers, "verification",{kind:"verify",etag:"",bodyText});
    if (!verdict.ok) return fail(verdict.status, verdict.code, verdict.message);
    whtVerification=verdict.whtVerification;
  }

  // ── 12. Sign, send, relay ──────────────────────────────────────────────
  const observed = navigationSignal(request.headers);
  const activity =
    op.activity === "passive" ? "passive" : observed.activity === "passive" ? "passive" : op.activity;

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
       * AN UNREACHABLE BACKEND IS NOT A DISABLED FEATURE — the same distinction A3 makes.
       *
       * A 503 `FEATURE_UNAVAILABLE` means "switched off; nothing was attempted". Sending it
       * because the backend did not answer would tell the portal the write definitely did
       * not happen, so it would release the idempotency key and offer a clean retry. If the
       * request had in fact committed, that retry is a DUPLICATE. 504 is classified as
       * `retry-later` ⇒ UNCERTAIN, so the intent is held instead.
       */
      if (result.problem === "backend-unreachable") {
        return fail(
          504,
          "UPSTREAM_UNREACHABLE",
          "The admin backend did not answer. The outcome of this request is unknown.",
        );
      }
      const status = result.status === 400 ? 400 : 502;
      return fail(status, "ADMIN_REQUEST_FAILED", "The admin service could not complete the request.");
    }

    const contractId = operationId051(op.method, op.path);
    if (!contractId || !validResponseSchema051(contractId, result.upstream.status, result.upstream.json))
      return fail(502, "INVALID_RESPONSE", "The service error response could not be confirmed.");
    const view = classifyA2Error(result.upstream.status, result.upstream.json);
    const upstreamError = (result.upstream.json as { error?: Record<string, unknown> } | null)?.error;
    const requestId =
      typeof upstreamError?.requestId === "string" && /^[a-zA-Z0-9._-]{1,100}$/.test(upstreamError.requestId)
        ? upstreamError.requestId
        : undefined;

    /*
     * `context.blockers`, `context.currentVersion` AND `context.approvalRequestId` SURVIVE.
     *
     * The shared relay whitelists a fixed set of context keys. A4/A5 422s carry blocker
     * codes (contract §4), and a 409 stale-version response carries the version that is now
     * current — without which the operator cannot refresh deliberately, only guess. Only
     * string codes and bounded primitives are relayed, so the backend cannot push arbitrary
     * content into the browser through these fields.
     */
    const rawContext =
      upstreamError?.context && typeof upstreamError.context === "object"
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
        .filter((code): code is string => typeof code === "string" && /^[A-Z][A-Z_0-9]{0,79}$/.test(code))
        .slice(0, 20);
      if (codes.length) blockers = codes;
    }
    const currentVersion =
      typeof rawContext.currentVersion === "number" && Number.isInteger(rawContext.currentVersion)
        ? rawContext.currentVersion
        : typeof rawContext.currentVersion === "string" && /^\d{1,12}$/.test(rawContext.currentVersion)
          ? Number(rawContext.currentVersion)
          : undefined;
    const approvalRequestId =
      typeof rawContext.approvalRequestId === "string" &&
      /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(rawContext.approvalRequestId)
        ? rawContext.approvalRequestId
        : undefined;

    const extra = {
      ...(view as Record<string, unknown>),
      ...(blockers ? { blockers } : {}),
      ...(currentVersion !== undefined ? { currentVersion } : {}),
      ...(approvalRequestId ? { approvalRequestId } : {}),
      ...(typeof rawContext.statementId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(rawContext.statementId) ? {statementId:rawContext.statementId} : {}),
    };

    return NextResponse.json(
      { error: requestId ? { ...extra, requestId } : extra },
      { status: result.upstream.status, headers: NO_STORE },
    );
  }

  if(whtVerification&&!whtVerificationReceiptMatches070(result.json,whtVerification.approval,whtVerification.actor,whtVerification.body))return fail(502,"INVALID_RESPONSE","The verification outcome could not be confirmed. Reload before acting.");
  // No A4/A5 operation establishes or rotates a session, so no cookie is ever relayed.
  const body = bodyText ? JSON.parse(bodyText) : {};
  // M32 verification does not carry authorizationMode itself. For a same-actor
  // record fetch the authoritative approval on the signed channel; never infer
  // single-actor authority from equality of two staff IDs.
  let approvalProof:unknown=whtVerification?.approval;
  if(op.id==="moneyFlowVerify"||op.id==="moneyFlowVerification"){
    const d=(result.json as {data?:Record<string,unknown>}|null)?.data;
    const v=op.id==="moneyFlowVerify"?d:d?.verification as Record<string,unknown>|null|undefined;
    if(v&&typeof v.makerStaffId==="string"&&v.makerStaffId===v.verifiedByStaffId&&!approvalProof){
      const id=op.id==="moneyFlowVerify"?body.approvalRequestId:input.path?.approvalRequestId;
      if(typeof id!=="string")return fail(502,"INVALID_RESPONSE","Verification authority could not be confirmed.");
      const proof=await callAdmin({operation:"approval",params:{approvalId:id},credentialValue,activity:"passive",requestHeaders:request.headers});
      if(!proof.ok||proof.status!==200)return fail(502,"INVALID_RESPONSE","Verification authority could not be confirmed.");
      approvalProof=(proof.json as {data?:unknown}|null)?.data;
    }
  }
  if (!validA45Response(op, result.status, result.json, input.path ?? {}, body, ifMatch, rawQuery,approvalProof)) {
    return fail(
      502,
      "INVALID_RESPONSE",
      "The service response could not be confirmed. Refresh before any retry.",
    );
  }
  const { data, meta } = result.json as { data: Record<string, unknown>; meta: { requestId: string } };
  // A maker submission only needs its validated receipt. Fetch the approval from its own permission-scoped endpoint.
  const view =
    op.successStatus === 202
      ? {
          id: data.id,
          status: data.status,
          action: data.action,
          makerStaffId: (data.maker as { staffId: string }).staffId,
        }
      : data;
  return NextResponse.json(
    { data: view, meta: { requestId: meta.requestId } },
    { status: result.status, headers: NO_STORE },
  );
}

/** Path substitution — refuses a missing or non-UUID parameter rather than emitting `undefined`. */
function resolvePath(op: A45Operation, values: Record<string, string>): string | null {
  let path = op.path;
  for (const param of op.params) {
    const raw = values[param];
    if (typeof raw !== "string" || raw.length === 0) return null;
    if (!/^[0-9a-f-]{36}$/i.test(raw)) return null;
    const token = `{${param}}`;
    if (!path.includes(token)) return null;
    path = path.replace(token, raw.toLowerCase());
  }
  // A token left unsubstituted would be signed literally; refuse it.
  if (/\{[a-zA-Z]+\}/.test(path)) return null;
  return path;
}

export { matchA4Route, matchA5Route } from "./a45-routes";
export { validIfMatch, validIdempotencyKey } from "./a2-headers";
