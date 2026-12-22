/** Shared isolated-testing-only draft writes. Never submits, approves, cancels or delivers. */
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
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
/** Backend canonicalizes audience user ids; other arrays and fields retain exact semantics. */
function eq(field:string,a:unknown,b:unknown):boolean {
 if(field==="audience"&&row(a)&&row(b)&&Array.isArray(a.userIds)&&Array.isArray(b.userIds))return JSON.stringify({...a,userIds:[...a.userIds].sort()})===JSON.stringify({...b,userIds:[...b.userIds].sort()});
 return JSON.stringify(a)===JSON.stringify(b);
}
function receiptMatches(data:unknown,body:Record<string,unknown>,actor:string,kind:string,id:string|undefined,oldVersion:number|undefined):boolean {
 if(!row(data)||typeof data.id!=="string"||!uuid.test(data.id)||(id&&data.id!==id)||data.kind!==kind||data.status!=="DRAFT"||data.createdByStaffId===undefined||!Number.isSafeInteger(data.version)||`"${data.version}"`!==data.etag||!row(data.currentVersion)||data.currentVersion.createdByStaffId!==actor)return false;
 if((!id&&data.createdByStaffId!==actor)||(oldVersion!==undefined&&data.version!==oldVersion+1))return false;
 const content=data.currentVersion;
 for(const [k,v] of Object.entries(body)){const actual=["name","objective"].includes(k)?data[k]:content[k];if(!eq(k,v,actual))return false}
 if(kind==="CAMPAIGN"&&(!row(data.availableActions)||!row(data.availableActions.publish)||data.availableActions.publish.state==="AVAILABLE"))return false;
 return true;
}
export async function handleA7Draft(req:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=req.headers.get("host"),denial=adminBffHostDenial(host,req.nextUrl.pathname);if(denial!==null)return new NextResponse(null,{status:denial,headers:NO_STORE});const match=matchA7Draft(req.method,segments);if(!match)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");
 const campaign=match.operation.feature==="CAMPAIGNS",edit=req.method==="PATCH",op=match.operation.operationId;
 if(!a7TemplateSyntheticWriteAllowed(host)||(campaign&&process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1"))return fail(503,"FEATURE_UNAVAILABLE","Draft writes are restricted to isolated testing.");
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration unavailable.");if(!sameOrigin(req))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(req)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(req.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")??""))return fail(400,"VALIDATION_FAILED","Invalid request.");const len=Number(req.headers.get("content-length")??0);if(!Number.isFinite(len)||len<0||len>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await req.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}if(!row(body)||!validOperationalRequest("a67",op,body))return fail(400,"VALIDATION_FAILED","Draft details are invalid.");
 const key=validIdempotencyKey(req.headers.get("idempotency-key"));if(!key)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");let etag:string|undefined;if(edit){const x=validIfMatch(req.headers.get("if-match"));if(!x||!/^"[1-9]\d{0,8}"$/.test(x))return fail(428,"PRECONDITION_REQUIRED","The current version is required.");etag=x}
 const args={credentialValue,activity:"passive" as const,requestHeaders:req.headers},session=await callAdmin({operation:"session",...args});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const actor=validateA1Session(session.json),permission=campaign?"campaigns.draft":"notifications.compose";if(!actor.ok||!actor.session.permissions.includes(permission))return fail(403,"FORBIDDEN","Draft permission is required.");
 const id=match.params.requestId??match.params.campaignId;if(edit){const current=await callAdmin({operation:campaign?"a7.getCampaign":"a7.getNotificationRequest",params:match.params,...args});if(!current.ok&&current.upstream?.status===404&&validA67Response(op,404,current.upstream.json))return NextResponse.json({error:classifyA2Error(404,current.upstream.json)},{status:404,headers:NO_STORE});if(!current.ok||current.status!==200||!validA67Response(campaign?"getCampaign":"getNotificationRequest",200,current.json)||!row(current.json)||!row(current.json.data))return fail(503,"FEATURE_UNAVAILABLE","The current draft could not be confirmed.");const d=current.json.data;if(d.id!==id||d.kind!==(campaign?"CAMPAIGN":"MANUAL")||d.status!=="DRAFT"||d.etag!==etag||!Number.isSafeInteger(d.version)||`"${d.version}"`!==etag||d.pendingApprovalRequestId!==null||!row(d.availableActions)||!row(d.availableActions.edit)||d.availableActions.edit.state!=="AVAILABLE"||d.availableActions.edit.requiredPermission!==permission||!Array.isArray(d.availableActions.edit.blockers)||d.availableActions.edit.blockers.length!==0)return fail(409,"RESOURCE_VERSION_STALE","The draft or available action changed; reload it.")}
 const result=await callAdmin({operation:`a7draft.${op}`,params:match.params,body:text,credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:key,ifMatch:etag,activity:"interactive",requestHeaders:req.headers});
 if(!result.ok){if(!result.upstream)return fail(504,"UPSTREAM_UNREACHABLE","The outcome is unknown; inspect the draft before retrying.");if(!validA67Response(op,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed.");return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE})}
 const status=edit?200:201;if(result.status!==status||!validA67Response(op,status,result.json)||!row(result.json)||!receiptMatches(result.json.data,body,actor.session.staffId,campaign?"CAMPAIGN":"MANUAL",id,etag?Number(etag.slice(1,-1)):undefined))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed; inspect the draft before retrying.");return NextResponse.json(result.json,{status,headers:NO_STORE});
}
