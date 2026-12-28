/** Cancellation of manual/campaign requests, restricted to the existing synthetic gate. */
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
import {matchA7Draft} from "./a7-draft-operations";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export async function handleA7Cancel(req:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=req.headers.get("host"),denial=adminBffHostDenial(host,req.nextUrl.pathname);if(denial!==null)return new NextResponse(null,{status:denial,headers:NO_STORE});
 const m=matchA7Draft(req.method,segments);if(!m||!["cancelNotificationRequest","cancelCampaign"].includes(m.operation.operationId))return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");
 const campaign=m.operation.operationId==="cancelCampaign",permission=campaign?"campaigns.publish":"notifications.schedule",operation=campaign?"campaigns.request.cancel":"notifications.request.cancel",id=m.params.campaignId??m.params.requestId;
 if(!a7TemplateSyntheticWriteAllowed(host)||(campaign&&process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1"))return fail(503,"FEATURE_UNAVAILABLE","Cancellation is restricted to isolated testing.");
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration unavailable.");if(!sameOrigin(req))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(req)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(req.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")??""))return fail(400,"VALIDATION_FAILED","Invalid request.");const length=Number(req.headers.get("content-length")??0);if(!Number.isFinite(length)||length<0||length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await req.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}if(!row(body)||!validOperationalRequest("a67",m.operation.operationId,body)||typeof body.reason!=="string"||body.reason!==body.reason.trim())return fail(400,"VALIDATION_FAILED","Cancellation reason is invalid.");
 const key=validIdempotencyKey(req.headers.get("idempotency-key"));if(!key)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");const etag=validIfMatch(req.headers.get("if-match"));if(!etag||!/^"[1-9]\d{0,8}"$/.test(etag))return fail(428,"PRECONDITION_REQUIRED","The current version is required.");const token=req.headers.get("x-sf-step-up");if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,"STEP_UP_REQUIRED","Re-authentication is required.");
 const args={credentialValue,activity:"passive" as const,requestHeaders:req.headers},session=await callAdmin({operation:"session",...args});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const actor=validateA1Session(session.json);if(!actor.ok||!actor.session.permissions.includes(permission))return fail(403,"FORBIDDEN","The required permission is missing.");
 const read=campaign?"getCampaign":"getNotificationRequest",detail=await callAdmin({operation:`a7.${read}`,params:m.params,...args});if(!detail.ok||detail.status!==200||!validA67Response(read,200,detail.json)||!row(detail.json)||!row(detail.json.data))return fail(503,"FEATURE_UNAVAILABLE","Current request could not be confirmed.");const d=detail.json.data,version=Number(etag.slice(1,-1)),a=row(d.availableActions)?d.availableActions.cancel:null,b=row(a)?a.stepUp:null;
 const targetMatches=d.id===id&&d.kind===(campaign?"CAMPAIGN":"MANUAL");
 const current=targetMatches&&d.etag===etag&&d.version===version&&["DRAFT","APPROVED","SCHEDULED","DISPATCHING"].includes(String(d.status))&&row(a)&&a.state==="AVAILABLE"&&a.requiredPermission===permission&&Array.isArray(a.blockers)&&a.blockers.length===0&&row(b)&&b.operation===operation&&b.targetType==="notification_request"&&b.targetId===id&&b.targetVersion===version;
 // A matching terminal state is not proof that THIS key committed. It only allows
 // the original request to reach the backend ledger, which must compare exact bytes
 // and key before doing anything; a new key must still fail the stale If-Match.
 const replayCandidate=targetMatches&&d.status==="CANCELLED"&&d.version===version+1&&d.etag===`"${version+1}"`&&d.cancelledByStaffId===actor.session.staffId&&typeof d.cancelledAt==="string";
 if(!current&&!replayCandidate)return fail(409,"RESOURCE_VERSION_STALE","The request or available action changed. Reload before cancellation.");
 const result=await callAdmin({operation:`a7draft.${m.operation.operationId}`,params:m.params,body:text,credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:key,ifMatch:etag,stepUpToken:token,activity:"interactive",requestHeaders:req.headers});
 if(!result.ok){if(!result.upstream)return fail(504,"UPSTREAM_UNREACHABLE","The outcome is unknown; inspect the request before retrying.");if(!validA67Response(m.operation.operationId,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The cancellation outcome could not be confirmed.");return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE})}
 if(result.status!==200||!validA67Response(m.operation.operationId,200,result.json)||!row(result.json)||!row(result.json.data))return fail(502,"INVALID_RESPONSE","The cancellation outcome could not be confirmed.");const r=result.json.data;if(r.id!==id||r.kind!==(campaign?"CAMPAIGN":"MANUAL")||r.status!=="CANCELLED"||r.version!==version+1||r.etag!==`"${version+1}"`||r.cancelledByStaffId!==actor.session.staffId||r.cancelReason!==body.reason||typeof r.cancelledAt!=="string")return fail(502,"INVALID_RESPONSE","The cancellation outcome could not be confirmed.");return NextResponse.json(result.json,{status:200,headers:NO_STORE});
}
