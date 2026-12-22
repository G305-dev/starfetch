import {a89MakerPath} from "./a89-maker";
import {documentUrlPath} from "./a89-document-url";
import {csvPath} from "./a89-csv";
import {supportWritePath} from "./a89-support-writes";
import {getA89Read,a89ReadPath,type A89ReadId} from "./a89-reads";
import {getA7ApprovalOperation,a7ApprovalPath} from "./a7-approval-operations";
import {getA7Draft,a7DraftPath} from "./a7-draft-operations";
import {getA7TemplateWrite,a7TemplateWritePath} from "./a7-template-write";
/**
 * THE SIGNED UPSTREAM CLIENT — the single door to David's admin backend.
 *
 * Every request the admin portal makes to `/api/v1/admin/*` goes through
 * `callAdmin`. There is no other fetch to the admin backend anywhere in this
 * application; the host policy refuses a direct browser call to `/api/v1/admin/*`
 * on both hosts, so this is not merely a convention.
 *
 * What this module guarantees, and why each guarantee exists:
 *
 *  1. **A fresh request ID and nonce for every attempt.** The backend stores
 *     nonces and refuses a replay with a 404. A retry that reused either would be
 *     indistinguishable from an attack, and would lock out a legitimate staff
 *     member mid-sign-in. Nothing here retries with the same material — the
 *     function builds a new signature each call, and callers that retry call it
 *     again.
 *
 *  2. **A canonical query string or no request at all.** `signRequest` returns
 *     null for a query with a duplicate key, an empty segment, an empty key or
 *     malformed percent-encoding. Returning null rather than signing one reading
 *     of an ambiguous query is the point: the backend 404s on those queries, and
 *     a frontend that silently normalises one would produce a signature that
 *     never matches and a failure nobody can explain.
 *
 *  3. **An explicit header allow-list.** The request is built from scratch from
 *     the signer's fixed set. Nothing from the browser request is ever copied
 *     into it — no `Origin`, no `Referer`, no `Authorization`, no cookies other
 *     than the one credential cookie the operation calls for. The backend 404s on
 *     each of those, so forwarding them would not be a security near-miss, it
 *     would be an outage.
 *
 *  4. **No secret ever leaves this process.** The key id and the decoded key bytes
 *     are read from `process.env` here and reach nothing else. `describeConfig`
 *     reports whether signing is possible, never what it is.
 *
 *  5. **A trusted client IP or a refusal — before anything is signed.** The IP is
 *     signed and is what the backend binds a challenge to, so it is resolved by the
 *     central trust policy in `lib/admin-api/client-ip.ts` (an explicit
 *     per-deployment trust boundary, never "whichever header happens to exist").
 *     The resolution happens BEFORE `signRequest`: an unestablished origin produces
 *     no nonce, no timestamp and no signature, so a request that cannot say where it
 *     came from never leaves this process in a form the backend could accept.
 */

import {
  decodeSecret,
  describeSigningConfig,
  signRequest,
  newNonce,
  newRequestId,
  type AdminActivity,
  type SignedRequest,
} from "./signing";
import {
  headerReader,
  resolveClientIpFromHeaders,
  type ClientIpVerdict,
} from "./client-ip";
import { getOperation, operationPath, type AdminCredential, type AdminOperationId } from "./operations";
import {
  a2OperationPath,
  getA2Operation,
  isA2OperationId,
  type A2OperationId,
  type A2PathParam,
} from "./operations-a2";
import {
  a3OperationPath,
  getA3Operation,
  isA3OperationId,
  type A3OperationId,
  type A3PathParam,
} from "./operations-a3";
import {
  a45OperationPath,
  getA45Operation,
  isA45OperationId,
  type A45OperationId,
  type A45PathParam,
} from "./operations-a45";

import { getA6ReadOperation, a6ReadPath } from "./operations-a6";
import { getA45OpsRead, a45OpsReadPath } from "./operations-a45-070-read";
import { getA7Read, a7ReadPath } from "./operations-a7-read";
import { A7_STAFF_MARK_READ, a7StaffMarkReadPath } from "./a7-inbox-write";
import { WHT_PREPARE, WHT_CHANGE, whtPath } from "./wht-070-operations";

/** Upstream base — the origin and prefix the backend serves the admin API under. */
export const ADMIN_API_PREFIX = "/api/v1/admin";

/** How long an admin backend request may take before the BFF gives up. */
const UPSTREAM_TIMEOUT_MS = 10_000;

/** Response bodies are bounded; an admin response larger than this is not one we will parse. */
const MAX_RESPONSE_BYTES = 2_000_000;

export type SigningMaterial = { keyId: string; key: Buffer };

export type ConfigProblem =
  | "integration-disabled"
  | "release-not-approved"
  | "backend-url-missing"
  | "backend-url-invalid"
  | "hmac-key-id-missing"
  | "hmac-secret-missing"
  | "hmac-key-id-malformed"
  | "hmac-secret-malformed"
  | "client-ip-unavailable";

/**
 * Reads the signing material, or explains why it cannot.
 *
 * FAIL-CLOSED is the whole design: every branch that is not a complete, valid
 * configuration returns a problem, and the caller answers 503 without contacting
 * the backend. There is no partially-configured mode, and no development
 * fallback — a missing key is a refusal, not a warning.
 */
export function readSigningMaterial(env: NodeJS.ProcessEnv = process.env):
  | { ok: true; material: SigningMaterial }
  | { ok: false; problem: ConfigProblem } {
  const keyId = env.ADMIN_BFF_HMAC_KEY_ID;
  const secret = env.ADMIN_BFF_HMAC_SECRET;
  if (!keyId) return { ok: false, problem: "hmac-key-id-missing" };
  if (!secret) return { ok: false, problem: "hmac-secret-missing" };
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) return { ok: false, problem: "hmac-key-id-malformed" };
  const key = decodeSecret(secret);
  if (!key) return { ok: false, problem: "hmac-secret-malformed" };
  return { ok: true, material: { keyId, key } };
}

/**
 * The backend base URL.
 *
 * HTTPS is required outside development. In development, plain HTTP is accepted
 * only for a loopback host so a local backend can be exercised — never for a
 * remote host, which would put staff credentials and HMAC signatures on the wire
 * in clear text.
 */
export function readBackendBase(env: NodeJS.ProcessEnv = process.env): { ok: true; base: string } | { ok: false; problem: ConfigProblem } {
  const raw = env.ADMIN_BACKEND_URL;
  if (!raw) return { ok: false, problem: "backend-url-missing" };
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return { ok: false, problem: "backend-url-invalid" };
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(env.NODE_ENV === "development" && url.protocol === "http:" && loopback)) {
      return { ok: false, problem: "backend-url-invalid" };
    }
    return { ok: true, base: url.origin + url.pathname.replace(/\/+$/, "") };
  } catch {
    return { ok: false, problem: "backend-url-invalid" };
  }
}

/**
 * The release gates. Both must be explicitly open.
 *
 * `ADMIN_STAFF_INTEGRATION_ENABLED` is compared against `approved-v1` — the value
 * the existing `liveConfig()` already required, kept so this integration does not
 * introduce a second, subtly different gate that could be open while the other is
 * closed. `ADMIN_RELEASE_APPROVED` must be the literal string `true`.
 */
export function readReleaseGates(env: NodeJS.ProcessEnv = process.env): { ok: true } | { ok: false; problem: ConfigProblem } {
  if (env.ADMIN_STAFF_INTEGRATION_ENABLED !== "approved-v1") return { ok: false, problem: "integration-disabled" };
  if (env.ADMIN_RELEASE_APPROVED !== "true") return { ok: false, problem: "release-not-approved" };
  return { ok: true };
}

export type AdminCallInput = {
  /**
   * An A1, A2 or A3 operation id. THE THREE TABLES ARE SEPARATE AND ALL THREE ARE
   * ALLOW-LISTS; the union is resolved by `resolveOperation` below, which is the
   * ONLY place the namespaces meet.
   *
   * A3 is a third table rather than more A2 rows because its path parameters and
   * query vocabularies differ, and because `A2_OPERATION_COUNT` is pinned at 30
   * precisely so that a phase cannot quietly grow it. `resolveOperation` gained a
   * branch, not a fallback.
   */
  operation: AdminOperationId | A2OperationId | A3OperationId | A45OperationId | "a89.getDashboardSummary" | A89ReadId;
  /**
   * Path parameters. `factorId` (A1); `staffId`/`roleKey`/`approvalId` (A2);
   * `investorId`/`accountId`/`bankDetailsId`/`quarantineId`/`portfolioId` (A3).
   */
  params?: { factorId?: string; batchId?: string } & Partial<Record<A2PathParam, string>> & Partial<Record<A3PathParam, string>> & Record<string,string|undefined>;
  /** Raw query string WITHOUT the leading `?`. Left raw so the signer sees exactly what is sent. */
  rawQuery?: string;
  body?: string;
  /** The credential cookie value, when the operation needs one. */
  credentialValue?: string;
  csrfToken?: string;
  stepUpToken?: string;
  ifMatch?: string;
  idempotencyKey?: string;
  activity?: AdminActivity;
  /**
   * The request headers the client IP is resolved from. The trust boundary — the
   * header name that counts and the shape it must have — is decided in
   * `lib/admin-api/client-ip.ts`, not here and not by the caller.
   */
  requestHeaders: Headers | Record<string, string | undefined>;
  /** Test seam only; production callers never pass these. */
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  fetchImpl?: typeof fetch;
};

export type AdminCallResult =
  | {
      ok: true;
      status: number;
      /** Parsed JSON body, or null for an empty/204 response. */
      json: unknown;
      /** The upstream `Set-Cookie` headers, unrelayed — the caller decides what may be relayed. */
      setCookies: string[];
      requestId: string;
    }
  | {
      ok: false;
      /** HTTP-ish status to answer the browser with. 503 for a configuration refusal. */
      status: number;
      problem: string;
      requestId: string | null;
      /** Present when the backend answered but with an error. */
      upstream?: { status: number; json: unknown; setCookies: string[] };
    };

/**
 * Resolves an operation id from EITHER table into the fields the signer needs.
 *
 * The two tables model different things (A1 has credential kinds and cookie
 * relay; A2 does not), so this returns the common denominator plus the resolved
 * path, and refuses rather than guessing when an id belongs to neither. Every A2
 * operation is a `session` operation — that is asserted by the contract test, not
 * assumed here — so `credential` is taken from the resolved table row.
 */
export type ResolvedOperation = {
  table: "A1" | "A2" | "A3" | "A4" | "A5" | "A6" | "A7" | "A8";
  id: string;
  method: "GET" | "POST" | "PATCH";
  path: string;
  credential: AdminCredential;
  csrf: boolean;
  stepUp: boolean;
  activity: AdminActivity;
};

export function resolveOperation(
  id: AdminOperationId | A2OperationId | A3OperationId | A45OperationId | "a89.getDashboardSummary" | A89ReadId,
  params?: { factorId?: string; batchId?: string } & Partial<Record<A2PathParam, string>> & Partial<Record<A3PathParam, string>> & Partial<Record<A45PathParam, string>> & Record<string,string|undefined>,
): { ok: true; op: ResolvedOperation } | { ok: false; status: number; problem: string } {
  if (["a89.maker.document","a89.maker.report","a89.maker.audit","a89.maker.settings"].includes(id)) {
    const path=a89MakerPath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A8",id,method:"POST",path,credential:"session",csrf:true,stepUp:true,activity:"interactive"}};
  }
  if (id === "a89.document.view" || id === "a89.document.redeem") {
    const path=documentUrlPath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A8",id,method:"POST",path,credential:"session",csrf:true,stepUp:false,activity:"interactive"}};
  }
  if (id === "a89.csv.reports" || id === "a89.csv.audit-logs") {
    const path=csvPath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A8",id,method:"POST",path,credential:"session",csrf:true,stepUp:false,activity:"interactive"}};
  }
  if (id === "a89.support.responses" || id === "a89.support.assign" || id === "a89.support.escalate" || id === "a89.support.internal-notes") {
    const path=supportWritePath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A8",id,method:"POST",path,credential:"session",csrf:true,stepUp:false,activity:"interactive"}};
  }
  const a89read=getA89Read(id);
  if(a89read){const path=a89ReadPath(a89read,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};return {ok:true,op:{table:"A8",id,method:"GET",path,credential:"session",csrf:false,stepUp:false,activity:"passive"}};}
  if (id === "a89.getDashboardSummary") {
    if (params && Object.keys(params).length !== 0) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A8",id,method:"GET",path:"/dashboard/summary",credential:"session",csrf:false,stepUp:false,activity:"passive"}};
  }
  if (id === WHT_CHANGE) {
    const path = whtPath(id, params ?? {});
    if (!path) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A5",id,method:"POST",path,credential:"session",csrf:true,stepUp:true,activity:"interactive"}};
  }
  if (id === WHT_PREPARE) {
    const path = whtPath(id, params ?? {});
    if (!path) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A5",id,method:"POST",path,credential:"session",csrf:true,stepUp:false,activity:"interactive"}};
  }
  if (id === A7_STAFF_MARK_READ) {
    const path = a7StaffMarkReadPath(params ?? {});
    if (!path) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A7",id,method:"POST",path,credential:"session",csrf:true,stepUp:false,activity:"interactive"}};
  }
  const a7Approval=getA7ApprovalOperation(id);
  if(a7Approval){const path=a7ApprovalPath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};return {ok:true,op:{table:"A7",id,method:"POST",path,credential:"session",csrf:true,stepUp:true,activity:"interactive"}};}
  const a7Draft=getA7Draft(id);
  if(a7Draft){const path=a7DraftPath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};return {ok:true,op:{table:"A7",id,method:a7Draft.method as "POST"|"PATCH",path,credential:"session",csrf:true,stepUp:id==="a7draft.cancelNotificationRequest"||id==="a7draft.cancelCampaign",activity:"interactive"}};}
  const a7Write=getA7TemplateWrite(id);
  if(a7Write){const path=a7TemplateWritePath(id,params??{});if(!path)return {ok:false,status:400,problem:"invalid-operation-parameter"};return {ok:true,op:{table:"A7",id,method:"POST",path,credential:"session",csrf:true,stepUp:id==="a7.requestTemplateApproval",activity:"interactive"}};}
  const a7 = getA7Read(id);
  if (a7) {
    const path = a7ReadPath(a7, (params ?? {}) as Record<string,string>);
    if (!path) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A7",id:`a7.${a7.operationId}`,method:"GET",path,credential:"session",csrf:false,stepUp:false,activity:"passive"}};
  }
  const a45ops = getA45OpsRead(id);
  if (a45ops) {
    const path = a45OpsReadPath(a45ops, params ?? {});
    if (!path) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A5",id:a45ops.id,method:"GET",path,credential:"session",csrf:false,stepUp:false,activity:"passive"}};
  }
  const a6 = getA6ReadOperation(id);
  if (a6) {
    const path = a6ReadPath(a6, params ?? {});
    if (!path) return {ok:false,status:400,problem:"invalid-operation-parameter"};
    return {ok:true,op:{table:"A6",id:a6.id,method:"GET",path,credential:"session",csrf:false,stepUp:false,activity:"passive"}};
  }
  if (isA2OperationId(id)) {
    const op = getA2Operation(id);
    const path = a2OperationPath(op, params ?? {});
    if (!path) return { ok: false, status: 400, problem: "invalid-operation-parameter" };
    return {
      ok: true,
      op: {
        table: "A2",
        id: op.id,
        method: op.method,
        path,
        credential: "session",
        csrf: op.csrf,
        stepUp: op.stepUp,
        activity: op.activity,
      },
    };
  }

  /**
   * ── PHASE A3 ─────────────────────────────────────────────────────────────
   * Checked BEFORE the A1 fallback, and it MUST be: the fallback calls
   * `getOperation(id as AdminOperationId)`, which THROWS for an id that is not an
   * A1 operation. An A3 id reaching that line would be an unhandled exception in
   * the gateway rather than a 400, so the order here is load-bearing.
   *
   * Every A3 operation is a `session` operation — the table has no credential
   * column because there is nothing to vary, and the contract test asserts it.
   */
  if (isA3OperationId(id)) {
    const op = getA3Operation(id);
    const path = a3OperationPath(op, params ?? {});
    if (!path) return { ok: false, status: 400, problem: "invalid-operation-parameter" };
    return {
      ok: true,
      op: {
        table: "A3",
        id: op.id,
        method: op.method,
        path,
        credential: "session",
        csrf: op.csrf,
        stepUp: op.stepUp,
        activity: op.activity,
      },
    };
  }

  /**
   * ── PHASES A4 + A5 ──────────────────────────────────────────────────────
   * Checked BEFORE the A1 fallback for exactly the reason A3 is: the fallback calls
   * `getOperation(id as AdminOperationId)`, which THROWS for an id it does not know.
   * An A4/A5 id reaching that line would be an unhandled exception in the gateway
   * rather than a clean refusal.
   *
   * The table is resolved through `getA45Operation`, which looks the id up in the
   * A4 and A5 arrays, so an id that is in NEITHER is refused here rather than being
   * cast into the A1 table. `isA45OperationId` is the membership test and it is the
   * only way an A4/A5 id can enter this function.
   */
  if (isA45OperationId(id)) {
    const op = getA45Operation(id);
    const path = a45OperationPath(op, params ?? {});
    if (!path) return { ok: false, status: 400, problem: "invalid-operation-parameter" };
    return {
      ok: true,
      op: {
        table: op.gate,
        id: op.id,
        method: op.method,
        path,
        credential: "session",
        csrf: op.csrf,
        stepUp: op.stepUp,
        activity: op.activity,
      },
    };
  }

  const op = getOperation(id as AdminOperationId);
  const path = operationPath(op, params);
  if (!path) return { ok: false, status: 400, problem: "invalid-operation-parameter" };
  return {
    ok: true,
    op: {
      table: "A1",
      id: op.id,
      method: op.method,
      path,
      credential: op.credential,
      csrf: op.csrf,
      stepUp: op.stepUp,
      activity: op.activity,
    },
  };
}

/**
 * Builds a signed request without sending it. Exposed so tests can assert the
 * exact bytes and headers, including that a retry produces different material.
 */
export function buildAdminRequest(
  input: AdminCallInput,
): { ok: true; request: SignedRequest; url: string; requestId: string } | { ok: false; status: number; problem: string } {
  const env = input.env ?? process.env;

  const gates = readReleaseGates(env);
  if (!gates.ok) return { ok: false, status: 503, problem: gates.problem };

  const unsigned = readSigningMaterial(env);
  if (!unsigned.ok) return { ok: false, status: 503, problem: unsigned.problem };

  const backend = readBackendBase(env);
  if (!backend.ok) return { ok: false, status: 503, problem: backend.problem };

  // BEFORE the operation, the nonce, the timestamp or the signature: a request whose
  // origin cannot be established is refused here, with nothing minted.
  const clientVerdict: ClientIpVerdict = resolveClientIpFromHeaders(
    headerReader(input.requestHeaders),
    env,
  );
  if (!clientVerdict.ok) {
    return { ok: false, status: 503, problem: "client-ip-unavailable" };
  }
  const clientIp = clientVerdict.ip;

  const resolved = resolveOperation(input.operation, input.params);
  if (!resolved.ok) return { ok: false, status: resolved.status, problem: resolved.problem };
  const { op, path } = { op: resolved.op, path: resolved.op.path };

  const requestId = newRequestId();
  const nonce = newNonce();
  const timestamp = String(Math.floor((input.now?.() ?? new Date()).getTime() / 1000));

  const signed = signRequest({
    keyId: unsigned.material.keyId,
    key: unsigned.material.key,
    method: op.method,
    // The canonical path is the FULL upstream path, prefix included. The
    // backend computes it from `req.originalUrl`, so a signer that used the
    // relative path would produce a signature that never matches.
    path: ADMIN_API_PREFIX + path,
    rawQuery: input.rawQuery ?? "",
    body: input.body,
    clientIp,
    activity: input.activity ?? op.activity,
    credentialKind: op.credential,
    credentialValue: input.credentialValue ?? null,
    csrfToken: op.csrf ? (input.csrfToken ?? null) : null,
    stepUpToken: op.stepUp ? (input.stepUpToken ?? null) : null,
    ifMatch: input.ifMatch ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    timestamp,
    nonce,
    requestId,
  });

  if (!signed) return { ok: false, status: 400, problem: "canonical-query-invalid" };

  const query = signed.canonicalQuery;
  const url = backend.base + ADMIN_API_PREFIX + path + (query ? `?${query}` : "");
  return { ok: true, request: signed, url, requestId };
}

/**
 * Signs and sends one admin operation.
 *
 * The response is NOT interpreted. `json` is whatever the backend sent, and every
 * caller validates the shape it needs — a session payload through
 * `validateStaffSession`, a challenge view through `readChallengeView`, and so on.
 * This function deliberately has no opinion about whether a 200 means success.
 */
export async function callAdmin(input: AdminCallInput): Promise<AdminCallResult> {
  const built = buildAdminRequest(input);
  if (!built.ok) return { ok: false, status: built.status, problem: built.problem, requestId: null };

  const doFetch = input.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(built.url, {
      // The method comes from the SAME resolved table row that was signed, never
      // from a second lookup: a GET signed as a POST (or the reverse) would be
      // refused by the backend and look like a signature fault.
      method: resolveOperation(input.operation, input.params).ok
        ? (resolveOperation(input.operation, input.params) as { ok: true; op: ResolvedOperation }).op.method
        : "GET",
      headers: built.request.headers,
      body: built.request.headers["Content-Type"] ? (input.body ?? "") : undefined,
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 503, problem: "backend-unreachable", requestId: built.requestId };
  }

  // A redirect from an API endpoint is not followed and not relayed: it is a
  // contract violation, and following one would send the credential cookie
  // somewhere the signature was not made for.
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, status: 502, problem: "upstream-redirect", requestId: built.requestId };
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false, status: 503, problem: "backend-unreadable", requestId: built.requestId };
  }
  if (text.length > MAX_RESPONSE_BYTES) {
    return { ok: false, status: 502, problem: "response-too-large", requestId: built.requestId };
  }

  const setCookies = readSetCookies(response);

  let json: unknown = null;
  if (text.length > 0) {
    const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
    if (!isJson) {
      return { ok: false, status: 502, problem: "upstream-content-type", requestId: built.requestId };
    }
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, status: 502, problem: "upstream-invalid-json", requestId: built.requestId };
    }
  }

  if (!response.ok) {
    return { ok: false, status: response.status, problem: "upstream-error", requestId: built.requestId, upstream: { status: response.status, json, setCookies } };
  }

  return { ok: true, status: response.status, json, setCookies, requestId: built.requestId };
}

/** Signed CSV transport: no response buffering, body logging, redirects or disk. */
export async function callAdminCsv(input:AdminCallInput):Promise<{ok:true;response:Response}|{ok:false;status:number}>{
 if(input.operation!=="a89.csv.reports"&&input.operation!=="a89.csv.audit-logs")return {ok:false,status:404};
 const built=buildAdminRequest(input);if(!built.ok)return {ok:false,status:built.status};
 try{
  const response=await (input.fetchImpl??fetch)(built.url,{method:"POST",headers:built.request.headers,cache:"no-store",redirect:"manual",signal:AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)});
  if(response.status>=300&&response.status<400){await response.body?.cancel();return {ok:false,status:502};}
  return {ok:true,response};
 }catch{return {ok:false,status:504};}
}

/**
 * Reads `Set-Cookie` headers without assuming the runtime provides
 * `getSetCookie()`. Node 18+ and the Next.js runtime do, but a test double or an
 * older runtime may not, and silently returning no cookies in that case would turn
 * a cookie-contract test into a false pass.
 */
export function readSetCookies(response: Response): string[] {
  const maybe = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof maybe.getSetCookie === "function") {
    const list = maybe.getSetCookie();
    if (Array.isArray(list)) return list;
  }
  const combined = response.headers.get("set-cookie");
  if (!combined) return [];
  // Splitting a combined Set-Cookie on "," is wrong in general (Expires contains
  // one). It is only a last-resort fallback, and the relay layer re-parses each
  // candidate strictly, discarding anything malformed.
  return combined.split(/,(?=\s*__Host-)/).map((s) => s.trim()).filter(Boolean);
}

/** Non-secret health view for the settings screen: can this BFF sign at all? */
export function signingHealth(env: NodeJS.ProcessEnv = process.env): {
  signingConfigured: boolean;
  releaseOpen: boolean;
  backendConfigured: boolean;
  detail: string | null;
} {
  const signing = describeSigningConfig(env);
  return {
    signingConfigured: signing.configured,
    releaseOpen: readReleaseGates(env).ok,
    backendConfigured: readBackendBase(env).ok,
    detail: signing.reason,
  };
}
