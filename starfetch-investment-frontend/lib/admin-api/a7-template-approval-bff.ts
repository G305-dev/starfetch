/** Maker-only template approval request. Parent id is an untrusted BFF-only lookup hint. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial,STAFF_CSRF_HEADER} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {callAdmin} from "./upstream";
import {a7TemplateSyntheticWriteAllowed} from "./a7-template-synthetic-gate";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validateA1Session} from "./session-a1";
import {validIfMatch,validIdempotencyKey} from "./a2-headers";
import {validOperationalRequest} from "./operational-contract-validate";
import {validA67Response} from "./a67-response-semantics";
import {classifyA2Error} from "./a2-errors";
import {a7ApprovalDetailEligible,a7ApprovalReceiptMatches,a7ApprovalReference,a7ApprovalReplayCandidate} from "./a7-approval-policy";
import {matchA7TemplateWrite} from "./a7-template-write";
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export function templateApprovalEligible(value:unknown,parentId:string,versionId:string,etag:string):boolean {return a7ApprovalDetailEligible("NOTIFICATION_TEMPLATE_APPROVE",value,parentId,versionId,etag)}

export async function handleA7TemplateApprovalRequest(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=request.headers.get("host"),denied=adminBffHostDenial(host,request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const match=matchA7TemplateWrite(request.method,segments);if(!match||match.operation.operationId!=="requestTemplateApproval")return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");
 if(!a7TemplateSyntheticWriteAllowed(host))return fail(503,"FEATURE_UNAVAILABLE","Template approval requests are restricted to isolated testing.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration unavailable.");if(!sameOrigin(request))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(request)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 const parent=(request.headers.get("x-sf-template-id")??"").toLowerCase(),versionId=match.params.versionId;if(!uuid.test(parent)||!versionId)return fail(400,"VALIDATION_FAILED","The parent template lookup hint is required.");
 if(request.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")??""))return fail(400,"VALIDATION_FAILED","Invalid request.");
 const len=Number(request.headers.get("content-length")??0);if(!Number.isFinite(len)||len<0||len>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await request.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}
 if(!row(body)||!validOperationalRequest("a67","requestTemplateApproval",body)||typeof body.reason!=="string"||body.reason!==body.reason.trim())return fail(400,"VALIDATION_FAILED","A valid reason is required.");
 const idem=validIdempotencyKey(request.headers.get("idempotency-key"));if(!idem)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");
 const etag=validIfMatch(request.headers.get("if-match"));if(!etag||!/^"[1-9]\d{0,8}"$/.test(etag))return fail(428,"PRECONDITION_REQUIRED","Current template version is required.");
 const token=request.headers.get("x-sf-step-up");if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,"STEP_UP_REQUIRED","Re-authentication is required.");
 const args={credentialValue,activity:"passive" as const,requestHeaders:request.headers};const session=await callAdmin({operation:"session",...args});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const actor=validateA1Session(session.json);if(!actor.ok||!actor.session.permissions.includes("notifications.read")||!actor.session.permissions.includes("notifications.templates.manage"))return fail(403,"FORBIDDEN","Template management permission is required.");
 const detail=await callAdmin({operation:"a7.getNotificationTemplate",params:{templateId:parent},...args});if(!detail.ok||detail.status!==200)return fail(409,"RESOURCE_VERSION_STALE","The template version or available action changed. Reload before submitting.");
 if(!templateApprovalEligible(detail.json,parent,versionId,etag)){const approvalId=a7ApprovalReference("NOTIFICATION_TEMPLATE_APPROVE",detail.json,parent,versionId);if(!approvalId)return fail(409,"RESOURCE_VERSION_STALE","The template version or available action changed. Reload before submitting.");const prior=await callAdmin({operation:"approval",params:{approvalId},...args});if(!prior.ok||prior.status!==200||!a7ApprovalReplayCandidate("NOTIFICATION_TEMPLATE_APPROVE",prior.json,approvalId,versionId,etag,actor.session.staffId,body.reason))return fail(409,"RESOURCE_VERSION_STALE","The prior approval could not be confirmed. Reload before submitting.");}
 // The backend validates the opaque grant, including SHA-256 of the exact forwarded bytes, and rechecks all state transactionally.
 const result=await callAdmin({operation:"a7.requestTemplateApproval",params:{versionId},body:text,credentialValue,csrfToken:request.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:idem,ifMatch:etag,stepUpToken:token,activity:"interactive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(504,"UPSTREAM_UNREACHABLE","The outcome is unknown. Check approvals before retrying.");if(!validA67Response("requestTemplateApproval",result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed.");return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE})}
 if(result.status!==202||!a7ApprovalReceiptMatches("NOTIFICATION_TEMPLATE_APPROVE",result.json,versionId,etag,actor.session.staffId,body.reason))return fail(502,"INVALID_RESPONSE","The approval receipt could not be confirmed. Check approvals before retrying.");
 return NextResponse.json(result.json,{status:202,headers:NO_STORE});
}
