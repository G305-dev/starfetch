import {isA89CheckerInProcess} from './a89-checker-inprocess';
import {a89DecisionReceiptMatches,type A89CheckedIntent} from './a89-checker-policy';
import {isA89StepUpOperation,isA89ApprovalAction,validA89ApprovalDetails,validA89ApprovalDetail} from "./a89-step-up-policy";
import {a89SyntheticMakerAllowed} from "./a89-synthetic-maker-gate";
import {isA7InProcessTransport} from "./a7-inprocess-transport";
import {a7DecisionReceiptMatches,type A7CheckedIntent} from "./a7-checker-policy";
import {a7TemplateSyntheticWriteAllowed} from "./a7-template-synthetic-gate";
/**
 * THE A2 BFF PIPELINE — the admin gateway for the 30 governance operations.
 *
 * This is an EXTENSION of the A1 pipeline (`bff.ts`), not a bypass of it. It
 * reuses the same release gate, the same signing material, the same trusted
 * client-IP resolution, the same same-origin rule, the same CSRF double-submit,
 * the same credential cookie and the same `callAdmin` client. What it adds is
 * specific to A2:
 *
 *   - a 30-operation allow-list (`operations-a2.ts`) instead of A1's 22;
 *   - per-operation header requirements read from the contract's own columns,
 *     including two operations (`cancel`) that must NOT carry an idempotency key
 *     and one that must NOT carry an `If-Match`;
 *   - validated, canonical query strings for the filtered lists;
 *   - body allow-lists with nested-object handling for `identityVerification`;
 *   - a rule that a step-up token is never stored server-side and never logged.
 *
 * THE PIPELINE ORDER, AND WHY
 * ---------------------------
 *   1. Host policy (404/503) — the admin hostname only. Independent of everything
 *      below, so a request on the wrong hostname cannot even learn whether the
 *      integration is enabled.
 *   2. Release gate (503) — closed by default. `ADMIN_STAFF_INTEGRATION_ENABLED`
 *      and `ADMIN_RELEASE_APPROVED` are both required, unchanged from A1. A2 has
 *      no separate flag: the governance flags the handoff names
 *      (`ADMIN_STAFF_GOVERNANCE_ENABLED`, `ADMIN_EMERGENCY_RECOVERY_ENABLED`) are
 *      BACKEND env variables, and the frontend learns their state from
 *      `governance/capabilities` rather than from its own configuration.
 *   3. Operation resolution (404/405) — the browser sends a stable action name;
 *      this file maps it to one table row.
 *   4. Trusted client IP (503) — BEFORE any nonce, timestamp or signature is
 *      minted, exactly as in A1.
 *   5. Same-origin (403) — POST only, using the same implementation as A1.
 *   6. CSRF (403) — per the table's `csrf` column.
 *   7. Credential (401) — every A2 operation is a `session` operation.
 *   8. Query validation (400) — canonical string or refusal.
 *   9. Body validation (400/413/415/422) — allow-list, nested shape, bounded.
 *  10. Required headers (403/428/422) — step-up, If-Match and idempotency, each
 *      read from the table; `omit` means the header is STRIPPED, not trusted.
 *  11. Sign, send, relay — `callAdmin` does the signing; only JSON is relayed, no
 *      redirect is followed, and no cookie is relayed (no A2 operation sets one).
 *
 * WHAT NEVER HAPPENS HERE
 * -----------------------
 *   - No `Set-Cookie` relay. No A2 operation establishes or refreshes a session,
 *     so the column is absent by construction rather than set to false by hand.
 *   - No body logging: not on success, not on error, not at debug level. The
 *     reason a body is never logged is that A2 request bodies contain the
 *     operator's free-text justification and the identity-verification reference,
 *     and response bodies contain staff records.
 *   - No catch-all proxy: the segment path is matched against the table's
 *     patterns. An unlisted path is 404 and never reaches the signer.
 *   - No browser header reaches the upstream request. `callAdmin` builds the
 *     upstream headers from the signer's allow-list.
 */

import { NextResponse, type NextRequest } from "next/server";
import { callAdmin, readBackendBase, readReleaseGates, readSigningMaterial } from "./upstream";
import { resolveClientIpFromHeaders } from "./client-ip";
import { navigationSignal } from "./activity";
import { adminBffHostDenial } from "@/lib/admin/host-policy";
import { sameOrigin, csrfVerdict, fail, NO_STORE } from "./bff";
import { STAFF_CSRF_HEADER } from "@/lib/admin/host-policy";
import { credentialCookieName } from "./cookies";
import {
  a2OperationPath,
  getA2Operation,
  type A2Operation,
  type A2OperationId,
  type A2PathParam,
} from "./operations-a2";
import { buildA2Query } from "./a2-query";
import { A2_ACTIONS, matchA2Route } from "./a2-routes";
import { validIfMatch, validIdempotencyKey } from "./a2-headers";
import { A2_BODY_FIELDS, readA2Body } from "./a2-body";
import { classifyA2Error, emptyA2ErrorView } from "./a2-errors";
import { validResponseSchema051 } from "./a45-contract-051-validate";
import { isWhtStepUpOperation } from "./step-up-registry";
import { whtSyntheticWriteAllowed } from "./wht-synthetic-gate";
import {guardWhtApprovalWrite} from "./wht-approval-write-preflight";
import {isWhtAction} from "./wht-070-contract";
import {approvalAuthorization} from "./approval-authorization";
import {validateApproval} from "./a2-validate";
import {validWhtApprovalDetails070} from "./operational-contract-validate";

/** The step-up header as it appears on the browser-facing request. */
const H_STEP_UP = "x-sf-step-up";

/** The largest body the A2 gateway accepts. Nested identity data needs headroom over A1's 64 KiB. */
const MAX_A2_BODY_BYTES = 64 * 1024;

/** Same shape A1 uses, so one browser error handler covers both surfaces. */
export type A2HandlerInput = {
  operation: A2OperationId;
  path?: Partial<Record<A2PathParam, string>>;
  /** Query values, validated and canonicalised inside. */
  query?: Record<string, string | number | undefined | null>;
};

/**
 * Handles one A2 operation end to end.
 *
 * Never throws; every path is an explicit response. The returned body is either
 * `{ data, meta }` relayed from the backend or `{ error: { code, message, ... } }`
 * in the same envelope A1 uses, so the browser's error handling is one code path.
 */
export async function handleA2Request(
  request: NextRequest,
  input: A2HandlerInput,
  segments: readonly string[],
  isolatedTransport?: typeof fetch,
): Promise<NextResponse> {
  // A caller-provided in-process transport is a test seam, never populated by the HTTP route.
  // It is forbidden in production and every call for this request uses the same seam.
  if (isolatedTransport && (process.env.NODE_ENV !== "development" || !(isA7InProcessTransport(isolatedTransport) || isA89CheckerInProcess(isolatedTransport)))) return fail(503,"FEATURE_UNAVAILABLE","Isolated transport is not available.");
  // ── 1. Host policy ─────────────────────────────────────────────────────
  const denied = adminBffHostDenial(request.headers.get("host"), request.nextUrl.pathname);
  if (denied !== null) {
    return new NextResponse(null, { status: denied, headers: NO_STORE });
  }

  // ── 2. Release gate + configuration ────────────────────────────────────
  if (!readReleaseGates().ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "Admin integration is disabled pending approval");
  }
  if (!readSigningMaterial().ok || !readBackendBase().ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "Admin integration is not configured");
  }

  // ── 3. Operation ───────────────────────────────────────────────────────
  const op = getA2Operation(input.operation);
  if (op.method !== request.method) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported method for this operation");

  const resolved = a2OperationPath(op, input.path ?? {});
  if (!resolved) return fail(400, "INVALID_PARAMETER", "Invalid operation parameter");

  // The matcher already ran in the route, but re-assert agreement here so a
  // future route that forgets to call it cannot silently sign a different path.
  // (`matchA2Route` is the authority on what a segment list means.)
  const match = matchA2Route(segments);
  if (!match.ok) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");
  if (match.operation !== op.id) return fail(404, "RESOURCE_NOT_FOUND", "Unknown Admin operation");

  // ── 4. Trusted client IP, before anything is minted ────────────────────
  if (!resolveClientIpFromHeaders(request.headers, process.env).ok) {
    return fail(503, "FEATURE_UNAVAILABLE", "The admin service could not complete the request");
  }

  // ── 5. Same origin (POST only) ─────────────────────────────────────────
  if (op.method !== "GET" && !sameOrigin(request)) {
    return fail(403, "ORIGIN_REJECTED", "Invalid request origin");
  }

  // ── 6. CSRF ────────────────────────────────────────────────────────────
  let csrfToken: string | null = null;
  if (op.csrf) {
    const verdict = csrfVerdict(request);
    if (verdict === "ambiguous-header") return fail(403, "CSRF_REJECTED", "Ambiguous security token headers");
    if (verdict !== "ok") return fail(403, "CSRF_REJECTED", "Security token required");
    csrfToken = request.headers.get(STAFF_CSRF_HEADER);
  }

  // ── 7. Credential: all 30 A2 operations need the staff session ─────────
  // EVERY A2 operation is a `session` operation: the table has no credential
  // column because there is nothing to vary. The contract test asserts that all
  // 30 sit behind staff auth, so this constant is checked, not assumed.
  const cookieName = credentialCookieName("session");
  const credentialValue = cookieName ? request.cookies.get(cookieName)?.value ?? null : null;
  if (!credentialValue) return fail(401, "UNAUTHENTICATED", "Staff sign-in required");

  // ── 8. Query ───────────────────────────────────────────────────────────
  let rawQuery = "";
  if (op.query.length > 0) {
    const supplied: Record<string, string> = {};
    for (const [key, value] of request.nextUrl.searchParams.entries()) {
      // A repeated key is ambiguous: two `status` filters have no defined meaning
      // and the signer would see whichever the URL serialiser kept.
      if (supplied[key] !== undefined) return fail(400, "VALIDATION_FAILED", "A filter was supplied more than once");
      supplied[key] = value;
    }
    const built = buildA2Query(op, supplied);
    if (!built.ok) return fail(400, "VALIDATION_FAILED", built.reason);
    rawQuery = built.query;
  } else if (request.nextUrl.search.length > 0) {
    // An operation with no declared query parameters receiving one is refused,
    // not silently stripped: a stripped parameter is a filter the user set that
    // quietly did nothing.
    return fail(400, "VALIDATION_FAILED", "This operation does not accept filters");
  }

  // ── 9. Body ────────────────────────────────────────────────────────────
  let bodyText = "";
  if (op.method === "POST") {
    const body = await readA2Body(request, op, MAX_A2_BODY_BYTES);
    if (!body.ok) return body.response;
    bodyText = body.text;
    if (op.id === "governanceStepUp" && ["governance.request.NOTIFICATION_TEMPLATE_APPROVE","governance.request.NOTIFICATION_SEND","governance.request.NOTIFICATION_RETRY","governance.request.NOTIFICATION_SETTINGS_CHANGE","governance.request.CAMPAIGN_APPROVE","notifications.request.cancel","campaigns.request.cancel"].includes(String((JSON.parse(bodyText) as {operation?:unknown}).operation)) && (!a7TemplateSyntheticWriteAllowed(request.headers.get("host")) || ((JSON.parse(bodyText) as {operation?:unknown}).operation === "governance.request.CAMPAIGN_APPROVE" || (JSON.parse(bodyText) as {operation?:unknown}).operation === "campaigns.request.cancel") && process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1"))
      return fail(503, "FEATURE_UNAVAILABLE", "Template step-up is restricted to isolated testing.");
    if (op.id === "governanceStepUp" && isA89StepUpOperation((JSON.parse(bodyText) as {operation?:unknown}).operation) && !a89SyntheticMakerAllowed(request.headers.get("host")))
      return fail(503, "FEATURE_UNAVAILABLE", "A8/A9 maker step-up is restricted to isolated testing.");
    if (op.id === "governanceStepUp" && isWhtStepUpOperation((JSON.parse(bodyText) as {operation?:unknown}).operation)) {
      if (!whtSyntheticWriteAllowed(request.headers.get("host")))
        return fail(503, "FEATURE_UNAVAILABLE", "WHT step-up is restricted to isolated testing.");
    }
  }

  // ── 10. Required headers, per operation ────────────────────────────────
  //
  // STEP-UP. Read, never stored: the token lives for the duration of this
  // function call and is handed straight to the signer. It is not cached, not put
  // in a cookie, not written to a log line.
  let stepUpToken: string | null = null;
  if (op.stepUp) {
    const raw = request.headers.get(H_STEP_UP);
    if (!raw) return fail(403, "STEP_UP_REQUIRED", "Re-authentication is required for this action");
    // A step-up token is opaque; only its presence and a sane bound are checked.
    if (raw.length < 8 || raw.length > 4096) return fail(403, "STEP_UP_INVALID", "Re-authentication is required for this action");
    stepUpToken = raw;
  }

  // IF-MATCH. `omit` operations must not carry one, so an unexpected header is
  // DROPPED here rather than forwarded — the signed request then describes
  // exactly the contract, and an operation that has no version cannot appear to.
  let ifMatch: string | null = null;
  if (op.ifMatch === "required") {
    const raw = validIfMatch(request.headers.get("if-match"));
    if (!raw) {
      // The contract distinguishes these: a missing/unparsable If-Match is 428,
      // and it is a frontend bug (the UI should always have the etag), so the
      // message says what to do rather than blaming the user.
      return fail(428, "PRECONDITION_REQUIRED", "The current record version must be supplied");
    }
    ifMatch = raw;
  }

  // IDEMPOTENCY. Same rule in the other direction: `cancel` declares `omit`.
  let idempotencyKey: string | null = null;
  if (op.idempotency === "required") {
    const raw = validIdempotencyKey(request.headers.get("idempotency-key"));
    if (!raw) return fail(422, "VALIDATION_FAILED", "A valid idempotency key (16–64 characters) is required");
    idempotencyKey = raw;
  }

  // Generic A2 decisions first identify the authoritative approval action.
  // WHT requires the separate development-only synthetic gate and signed preflight.
  let a7Intent:A7CheckedIntent|undefined;
  let a89Intent:A89CheckedIntent|undefined;
  let whtDecision:{approval:unknown;actor:string;kind:"approve"|"reject"|"cancel";bodyText:string}|undefined;
  if (op.id === "approvalApprove" || op.id === "approvalReject" || op.id === "approvalCancel") {
    const kind=op.id === "approvalApprove" ? "approve" : op.id === "approvalReject" ? "reject" : "cancel";
    const verdict = await guardWhtApprovalWrite(input.path?.approvalId, credentialValue, request.headers,"approval",{kind,etag:ifMatch??"",bodyText,transport:isolatedTransport});
    if (!verdict.ok) return fail(verdict.status, verdict.code, verdict.message);
    a7Intent=verdict.a7;
    a89Intent=verdict.a89;
    whtDecision=verdict.whtDecision;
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
    fetchImpl: isolatedTransport,
  });

  if (!result.ok) {
    if (!result.upstream) {
      /*
       * AN UNREACHABLE BACKEND IS NOT A DISABLED FEATURE, AND FOR A WRITE THE
       * DIFFERENCE IS THE WHOLE DECISION.
       *
       * `FEATURE_UNAVAILABLE` (503) tells the portal "this integration is switched
       * off; nothing was attempted" — a definitive answer. Sending it because the
       * backend did not answer tells the portal the write definitely did not happen,
       * so it releases the idempotency key and offers a clean retry. If the request
       * had in fact reached the backend and committed, that retry is a DUPLICATE.
       *
       * The two cases are now distinct:
       *
       *   400 with a malformed request → ADMIN_REQUEST_FAILED, definitive.
       *   No answer at all             → 504 UPSTREAM_UNREACHABLE, which
       *                                  `classifyA2Error` classes as `retry-later`
       *                                  ⇒ UNCERTAIN, so the intent is held and the
       *                                  operator is told the outcome is unknown.
       */
      if (result.problem === "backend-unreachable") {
        return fail(504, "UPSTREAM_UNREACHABLE", "The admin backend did not answer. The outcome of this request is unknown.");
      }
      const status = result.status === 400 ? 400 : 502;
      return fail(status, "ADMIN_REQUEST_FAILED", "The admin service could not complete the request.");
    }
    // The backend answered. Its code is the contract; the message is OURS, mapped
    // from the code, because the backend's messages are written for API consumers
    // and some of them name internals.
    const view = classifyA2Error(result.upstream.status, result.upstream.json);
    // The correlation id lives in the upstream envelope's `error.requestId`, NOT in
    // `context`, so `classifyA2Error` does not carry it. It is attached here so the
    // operator can quote it, and it travels as part of the same view object.
    const upstreamError = (result.upstream.json as { error?: Record<string, unknown> } | null)?.error;
    const requestId = typeof upstreamError?.requestId === "string" ? upstreamError.requestId : undefined;
    return NextResponse.json(
      { error: requestId ? { ...view, requestId } : view },
      { status: result.upstream.status, headers: NO_STORE },
    );
  }

  if(whtDecision){
    const previous=validateApproval(whtDecision.approval),next=validateApproval(result.json&&typeof result.json==="object"?(result.json as {data?:unknown}).data:undefined);
    let reason:unknown;try{reason=(JSON.parse(whtDecision.bodyText) as {reason?:unknown}).reason}catch{return fail(502,"INVALID_RESPONSE","The decision outcome could not be confirmed.")}
    if(result.status!==200||!previous.ok||!next.ok||approvalAuthorization(next.value)!==approvalAuthorization(previous.value)||next.value.id!==previous.value.id||next.value.action!==previous.value.action||next.value.target?.id!==previous.value.target?.id||next.value.target?.version!==previous.value.target?.version||next.value.maker?.staffId!==previous.value.maker?.staffId||next.value.version<=previous.value.version||next.value.status!==(whtDecision.kind==="approve"?"APPROVED":whtDecision.kind==="reject"?"REJECTED":"CANCELLED")||(whtDecision.kind!=="cancel"&&(next.value.checker?.staffId!==whtDecision.actor||next.value.decisionReason!==reason))||!validWhtApprovalDetails070(next.value.details,String(next.value.action)))return fail(502,"INVALID_RESPONSE","The decision outcome could not be confirmed. Reload before acting.");
  }
  if(a89Intent && (result.status!==200 || !result.json || typeof result.json!=="object" || !a89DecisionReceiptMatches((result.json as {data?:unknown}).data,a89Intent))) return fail(502,"INVALID_RESPONSE","The decision outcome could not be confirmed. Reload the approval before acting.");
  if(a7Intent && (result.status!==200 || !result.json || typeof result.json!=="object" || !a7DecisionReceiptMatches((result.json as {data?:unknown}).data,a7Intent))) return fail(502,"INVALID_RESPONSE","The decision outcome could not be confirmed. Reload the approval before acting.");

  // The A2 endpoint remains the sole owner. If it advertises the A4/A5 extensions,
  // validate the full 0.4.0 envelope; legacy A2-only capabilities stay unchanged.
  if (op.id === "capabilities" && result.json && typeof result.json === "object") {
    const data = (result.json as {data?:unknown}).data;
    if (data && typeof data === "object" && Object.hasOwn(data, "directActions") &&
        !validResponseSchema051("getCapabilities", result.status, result.json))
      return fail(502, "INVALID_RESPONSE", "Capabilities could not be confirmed.");
  }

  // Never forward an unredacted WHT details object to the browser. The 0.7 schema
  // has a closed details map and permits only the masked reference, never bankReference.
  if ((op.id === "approval" || op.id === "approvals") && result.json && typeof result.json === "object") {
    const data = (result.json as {data?:unknown}).data;
    const items = op.id === "approval" ? [data] : data && typeof data === "object" && Array.isArray((data as {items?:unknown}).items) ? (data as {items:unknown[]}).items : [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as {action?:unknown; details?:unknown};
      if (isA89ApprovalAction(record.action)) {
        if (!validA89ApprovalDetails(record.details,record.action,op.id === "approval") || (op.id === "approval" && (!validA89ApprovalDetail(record) || (record as {id?:unknown}).id !== input.path?.approvalId))) return fail(502,"INVALID_RESPONSE","A8/A9 approval details could not be confirmed safely.");
        // The handoff does not define an execution-result payload safe for this UI.
        if (Object.hasOwn(record,"executionResult")) (record as {executionResult?:unknown}).executionResult=null;
      }
      if (isWhtAction(record.action) && !validWhtApprovalDetails070(record.details,record.action))
        return fail(502,"INVALID_RESPONSE","WHT approval details could not be confirmed safely.");
    }
  }

  // A2 never relays cookies: no operation in the table establishes or rotates a
  // session. If the backend ever set one here it would be dropped, and that is
  // the correct direction.
  return NextResponse.json(result.json ?? { data: null }, { status: result.status, headers: NO_STORE });
}

export { A2_BODY_FIELDS, emptyA2ErrorView };
// Re-exported so the route handler and the tests share one import site.
export { A2_ACTIONS, matchA2Route, A2_STATIC_SEGMENTS, a2ReachableOperationIds, a2StaticPaths } from "./a2-routes";
export { validIfMatch, validIdempotencyKey } from "./a2-headers";
export type { RouteMatch } from "./a2-routes";
export type { A2Operation };
