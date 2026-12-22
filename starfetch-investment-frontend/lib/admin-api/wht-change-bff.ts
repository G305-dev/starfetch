/** Synthetic-only signed WHT change-request BFF. No production mutation path. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial,STAFF_CSRF_HEADER} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {whtSyntheticWriteAllowed} from "./wht-synthetic-gate";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validateA1Session} from "./session-a1";
import {validIfMatch,validIdempotencyKey} from "./a2-headers";
import {classifyA2Error} from "./a2-errors";
import {validOperationalResponse} from "./operational-contract-validate";
import {validWhtChange,isWhtAction} from "./wht-070-contract";
import {canRequestWhtChange070,whtChangeReceiptMatches070} from "./wht-change-policy-070";
import {matchWhtWrite,WHT_CHANGE} from "./wht-070-operations";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export async function handleWhtChange(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const m=matchWhtWrite(request.method,segments);if(!m||m.id!==WHT_CHANGE||!m.params.batchId)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 if(!whtSyntheticWriteAllowed(request.headers.get("host")))return fail(503,"FEATURE_UNAVAILABLE","WHT changes are restricted to isolated synthetic testing.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 if(!sameOrigin(request))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(request)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(request.nextUrl.search)return fail(400,"VALIDATION_FAILED","This operation does not accept filters.");if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")??""))return fail(415,"INVALID_CONTENT_TYPE","JSON is required.");
 const length=Number(request.headers.get("content-length")??"0");if(!Number.isFinite(length)||length<0||length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await request.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}
 if(!validWhtChange(body)||!row(body)||!isWhtAction(body.action))return fail(400,"VALIDATION_FAILED","The WHT request is invalid.");
 const idem=validIdempotencyKey(request.headers.get("idempotency-key"));if(!idem)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");
 const version=validIfMatch(request.headers.get("if-match"));if(!version||!/^"[1-9]\d{0,8}"$/.test(version))return fail(428,"PRECONDITION_REQUIRED","The current batch version is required.");
 const token=request.headers.get("x-sf-step-up");if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,"STEP_UP_REQUIRED","Re-authentication is required.");
 // Signed reads bind the maker, current capabilities and exact reviewed version. The service rechecks all of these transactionally.
 const args={credentialValue,activity:"passive" as const,requestHeaders:request.headers};
 const session=await callAdmin({operation:"session",...args});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const checked=validateA1Session(session.json);if(!checked.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");
 const capabilities=await callAdmin({operation:"capabilities",...args});const detail=await callAdmin({operation:"a45ops.getWhtRemittanceBatch",params:{batchId:m.params.batchId},...args});
 if(!capabilities.ok||!detail.ok)return fail(503,"FEATURE_UNAVAILABLE","The current WHT authorization and batch could not be confirmed.");
 if(!row(detail.json)||!row(detail.json.data)||detail.json.data.id!==m.params.batchId||detail.json.data.etag!==version||!canRequestWhtChange070(capabilities.json,detail.json,checked.session.staffId,checked.session.permissions,body.action))return fail(403,"ACTION_BLOCKED","The WHT request is unavailable; reload the batch.");
 // Opaque grant verification (including action, target, version and hash of exact bytes) is performed by the backend, never inferred from token shape.
 const result=await callAdmin({operation:WHT_CHANGE,params:m.params,body:text,credentialValue,csrfToken:request.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:idem,ifMatch:version,stepUpToken:token,activity:"interactive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The outcome could not be confirmed; check the approval list before retrying.");if(!validOperationalResponse("a45","requestWhtRemittanceChange",result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE});}
 if(result.status!==202||!whtChangeReceiptMatches070(result.json,detail.json,checked.session.staffId,body)||!row(result.json)||!row(result.json.data)||!row(result.json.meta))return fail(502,"INVALID_RESPONSE","The approval receipt could not be confirmed; check the approval list before retrying.");
 return NextResponse.json({data:{id:result.json.data.id,status:"PENDING",action:body.action,makerStaffId:checked.session.staffId},meta:{requestId:result.json.meta.requestId}},{status:202,headers:NO_STORE});
}
