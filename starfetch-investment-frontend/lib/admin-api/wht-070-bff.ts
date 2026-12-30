import {isMakerDecisionMode} from "./approval-authorization";
/** Synthetic-only WHT writes. No money action is activated in production. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial,STAFF_CSRF_HEADER} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {readPhaseGate} from "./a45-bff";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validIfMatch,validIdempotencyKey} from "./a2-headers";
import {classifyA2Error} from "./a2-errors";
import {validOperationalResponse} from "./operational-contract-validate";
import {validWhtPrepare,validWhtChange,WHT_ACTIONS,isWhtAction} from "./wht-070-contract";
import {matchWhtWrite,WHT_CHANGE,WHT_PREPARE} from "./wht-070-operations";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export async function handleWhtWrite(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const match=matchWhtWrite(request.method,segments);if(!match)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation");
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 const phase=readPhaseGate("A5");if(!phase.enabled||phase.readOnly)return fail(503,"FEATURE_UNAVAILABLE","WHT changes are unavailable during inspection.");
 const base=readBackendBase();if(process.env.NODE_ENV!=="development"||!base.ok||new URL(base.base).hostname!=="127.0.0.1"||request.headers.get("host")?.split(":")[0]!=="admin.a45.test")return fail(503,"FEATURE_UNAVAILABLE","WHT write integration is restricted to an isolated synthetic environment.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 if(!sameOrigin(request))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(request)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(request.nextUrl.search)return fail(400,"VALIDATION_FAILED","This operation does not accept filters.");
 if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")??""))return fail(415,"INVALID_CONTENT_TYPE","JSON is required.");
 const length=Number(request.headers.get("content-length")??"0");if(!Number.isFinite(length)||length<0||length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");
 const text=await request.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}
 if(!(match.id===WHT_PREPARE?validWhtPrepare(body):validWhtChange(body))||!row(body))return fail(400,"VALIDATION_FAILED","The WHT request is invalid.");
 const idem=validIdempotencyKey(request.headers.get("idempotency-key"));if(!idem)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");
 let version:string|undefined,stepUp:string|undefined;
 if(match.id===WHT_CHANGE){const m=validIfMatch(request.headers.get("if-match"));if(!m||!/^"[1-9]\d{0,8}"$/.test(m))return fail(428,"PRECONDITION_REQUIRED","The current batch version is required.");version=m;
  const token=request.headers.get("x-sf-step-up");if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,"STEP_UP_REQUIRED","Re-authentication is required.");stepUp=token;
 }else if(request.headers.has("if-match")||request.headers.has("x-sf-step-up"))return fail(400,"VALIDATION_FAILED","Unexpected write header.");
 const id=match.id===WHT_PREPARE?"prepareWhtRemittanceBatch":"requestWhtRemittanceChange";
 const result=await callAdmin({operation:match.id,params:match.params,body:text,credentialValue,csrfToken:request.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:idem,ifMatch:version,stepUpToken:stepUp,activity:"interactive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The outcome could not be confirmed; do not blindly retry a remittance.");
  if(!validOperationalResponse("a45",id,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");
  return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE});}
 const expectedStatus=match.id===WHT_PREPARE?201:202;if(result.status!==expectedStatus||!validOperationalResponse("a45",id,result.status,result.json)||!row(result.json)||!row(result.json.data))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 const d=result.json.data;
 if(match.id===WHT_PREPARE){if(d.status!=="DRAFT"||d.amountMinor!==body.expectedAmountMinor||d.scheduleHash!==body.expectedScheduleHash||d.currency!==body.currency||d.periodStart!==body.periodStart||d.periodEnd!==body.periodEnd||d.whtPolicyCode!==body.whtPolicyCode||d.authorityCode!==body.authorityCode||d.clearingAccountCode!==body.clearingAccountCode)return fail(502,"INVALID_RESPONSE","The draft could not be confirmed.");return NextResponse.json(result.json,{status:201,headers:NO_STORE});}
 if(!isWhtAction(body.action)||!isMakerDecisionMode(d)||d.status!=="PENDING"||d.action!==body.action||!row(d.target)||d.target.type!=="wht_remittance_batch"||d.target.id!==match.params.batchId||d.target.version!==Number(version!.slice(1,-1))||d.requiredMakerPermission!==WHT_ACTIONS[body.action].maker||d.requiredCheckerPermission!==WHT_ACTIONS[body.action].checker||!row(d.maker)||typeof d.maker.staffId!=="string"||!row(result.json.meta))return fail(502,"INVALID_RESPONSE","The approval receipt could not be confirmed.");
 return NextResponse.json({data:{id:d.id,status:d.status,action:d.action,makerStaffId:d.maker.staffId},meta:{requestId:result.json.meta.requestId}},{status:202,headers:NO_STORE});
}
