/** WHT draft preparation only. This handler is deliberately restricted to the isolated synthetic A4/A5 environment. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial,STAFF_CSRF_HEADER} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {whtSyntheticWriteAllowed} from "./wht-synthetic-gate";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validIdempotencyKey} from "./a2-headers";
import {classifyA2Error} from "./a2-errors";
import {validOperationalResponse} from "./operational-contract-validate";
import {validWhtPrepare} from "./wht-070-contract";
import {matchWhtWrite,WHT_PREPARE} from "./wht-070-operations";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export async function handleWhtPrepare(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const matched=matchWhtWrite(request.method,segments);if(!matched||matched.id!==WHT_PREPARE)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 if(!whtSyntheticWriteAllowed(request.headers.get("host")))return fail(503,"FEATURE_UNAVAILABLE","WHT preparation is restricted to isolated synthetic testing.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 if(!sameOrigin(request))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");
 if(csrfVerdict(request)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(request.nextUrl.search)return fail(400,"VALIDATION_FAILED","This operation does not accept filters.");
 if(request.headers.has("if-match")||request.headers.has("x-sf-step-up"))return fail(400,"VALIDATION_FAILED","Unexpected write header.");
 if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")??""))return fail(415,"INVALID_CONTENT_TYPE","JSON is required.");
 const length=Number(request.headers.get("content-length")??"0");if(!Number.isFinite(length)||length<0||length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");
 const text=await request.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}
 if(!validWhtPrepare(body)||!row(body))return fail(400,"VALIDATION_FAILED","The WHT request is invalid.");
 const idem=validIdempotencyKey(request.headers.get("idempotency-key"));if(!idem)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");
 // The signed session is forwarded; the service must re-check finance.wht.prepare in its transaction.
 const result=await callAdmin({operation:WHT_PREPARE,body:text,credentialValue,csrfToken:request.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:idem,activity:"interactive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The outcome could not be confirmed; check batches before retrying.");
  if(!validOperationalResponse("a45","prepareWhtRemittanceBatch",result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");
  return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE});}
 if(result.status!==201||!validOperationalResponse("a45","prepareWhtRemittanceBatch",result.status,result.json)||!row(result.json)||!row(result.json.data))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 const d=result.json.data;
 if(d.status!=="DRAFT"||d.policyBasis!=="SYNTHETIC_TEST_ONLY"||d.releaseDecisionId!==null||d.amountMinor!==body.expectedAmountMinor||d.scheduleHash!==body.expectedScheduleHash||d.currency!==body.currency||d.periodStart!==body.periodStart||d.periodEnd!==body.periodEnd||d.whtPolicyCode!==body.whtPolicyCode||d.authorityCode!==body.authorityCode||d.clearingAccountCode!==body.clearingAccountCode||d.authorizedAt!==null||d.settledAt!==null||d.journalId!==null||d.correctionJournalId!==null)return fail(502,"INVALID_RESPONSE","The draft could not be confirmed.");
 return NextResponse.json(result.json,{status:201,headers:NO_STORE});
}
