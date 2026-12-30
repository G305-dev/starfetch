/** Shared A7 approval-request maker pipeline. Checker decisions remain disabled. */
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
import {A7_APPROVAL_POLICIES,a7ApprovalDetailEligible,a7ApprovalReceiptMatches,a7ApprovalReference,a7ApprovalReplayCandidate} from "./a7-approval-policy";
import {matchA7ApprovalOperation} from "./a7-approval-operations";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export async function handleA7ApprovalRequest(req:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=req.headers.get("host"),denial=adminBffHostDenial(host,req.nextUrl.pathname);if(denial!==null)return new NextResponse(null,{status:denial,headers:NO_STORE});const m=matchA7ApprovalOperation(req.method,segments);if(!m)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");const p=A7_APPROVAL_POLICIES[m.action];
 if(!a7TemplateSyntheticWriteAllowed(host)||(p.feature==="CAMPAIGNS"&&process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1"))return fail(503,"FEATURE_UNAVAILABLE","Approval requests are restricted to isolated testing.");
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration unavailable.");if(!sameOrigin(req))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(req)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(req.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")??""))return fail(400,"VALIDATION_FAILED","Invalid request.");const len=Number(req.headers.get("content-length")??0);if(!Number.isFinite(len)||len<0||len>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await req.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}if(!row(body)||!validOperationalRequest("a67",p.operation,body)||typeof body.reason!=="string"||body.reason!==body.reason.trim())return fail(400,"VALIDATION_FAILED","Approval details are invalid.");
 const key=validIdempotencyKey(req.headers.get("idempotency-key"));if(!key)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");const etag=validIfMatch(req.headers.get("if-match"));if(!etag||!/^"(?:0|[1-9]\d{0,8})"$/.test(etag))return fail(428,"PRECONDITION_REQUIRED","The current version is required.");const token=req.headers.get("x-sf-step-up");if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,"STEP_UP_REQUIRED","Re-authentication is required.");
 const args={credentialValue,activity:"passive" as const,requestHeaders:req.headers},session=await callAdmin({operation:"session",...args});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const actor=validateA1Session(session.json);if(!actor.ok||!actor.session.permissions.includes(m.operation.permission)||!actor.session.permissions.includes(p.maker))return fail(403,"FORBIDDEN","The required permission is missing.");
 const target=m.params.requestId??m.params.deliveryId??m.params.campaignId??"global",detail=await callAdmin({operation:`a7.${p.read}`,params:m.params,...args});if(!detail.ok||detail.status!==200)return fail(409,"RESOURCE_VERSION_STALE","The resource or available action changed. Reload before submitting.");
 if(!a7ApprovalDetailEligible(m.action,detail.json,target,target,etag)){
  const approvalId=a7ApprovalReference(m.action,detail.json,target,target);if(!approvalId)return fail(409,"RESOURCE_VERSION_STALE","The resource or available action changed. Reload before submitting.");
  const prior=await callAdmin({operation:"approval",params:{approvalId},...args});if(!prior.ok||prior.status!==200||!a7ApprovalReplayCandidate(m.action,prior.json,approvalId,target,etag,actor.session.staffId,body.reason))return fail(409,"RESOURCE_VERSION_STALE","The prior approval could not be confirmed. Reload before submitting.");
  // This is only a candidate: the backend ledger must check exact key/body bytes.
 }
 // Upstream must validate the payload-bound grant and all checks transactionally.
 const result=await callAdmin({operation:`a7approval.${p.operation}`,params:m.params,body:text,credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:key,ifMatch:etag,stepUpToken:token,activity:"interactive",requestHeaders:req.headers});
 if(!result.ok){if(!result.upstream)return fail(504,"UPSTREAM_UNREACHABLE","The outcome is unknown; check approvals before retrying.");if(!validA67Response(p.operation,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed.");return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE})}
 if(result.status!==202||!a7ApprovalReceiptMatches(m.action,result.json,target,etag,actor.session.staffId,body.reason))return fail(502,"INVALID_RESPONSE","The approval receipt could not be confirmed; check approvals before retrying.");return NextResponse.json(result.json,{status:202,headers:NO_STORE});
}
