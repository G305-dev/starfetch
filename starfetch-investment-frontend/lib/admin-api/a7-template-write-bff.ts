/** Synthetic-development-only A7 template drafts. Never publishes or sends. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial,STAFF_CSRF_HEADER} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {callAdmin} from "./upstream";
import {a7TemplateSyntheticWriteAllowed} from "./a7-template-synthetic-gate";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validateA1Session} from "./session-a1";
import {validIdempotencyKey} from "./a2-headers";
import {validOperationalRequest} from "./operational-contract-validate";
import {validA67Response} from "./a67-response-semantics";
import {classifyA2Error} from "./a2-errors";
import {matchA7TemplateWrite} from "./a7-template-write";
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const contentFields=["channels","subject","bodyText","inAppTitle","inAppBody","ctaUrl","variables"] as const;
function sameContent(v:Record<string,unknown>,c:Record<string,unknown>){
 return contentFields.every(k=>{
  if(k==="channels"||k==="variables"){
   const actual=v[k],requested=c[k];
   if(!Array.isArray(actual)||!Array.isArray(requested))return false;
   if(!actual.every(x=>typeof x==="string")||!requested.every(x=>typeof x==="string"))return false;
   const expected=[...new Set(requested)];
   if(k==="channels"){
    const order=["IN_APP","EMAIL"];
    expected.sort((a,b)=>order.indexOf(a)-order.indexOf(b));
   }else{
    expected.sort();
   }
   return JSON.stringify(actual)===JSON.stringify(expected);
  }
  return JSON.stringify(v[k]??null)===JSON.stringify(c[k]??null);
 });
}
export async function handleA7TemplateWrite(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=request.headers.get("host"),denied=adminBffHostDenial(host,request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const match=matchA7TemplateWrite(request.method,segments);if(!match)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation.");
 if(!a7TemplateSyntheticWriteAllowed(host))return fail(503,"FEATURE_UNAVAILABLE","Template writes are restricted to isolated testing.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration unavailable.");
 if(!sameOrigin(request))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");if(csrfVerdict(request)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(request.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")??""))return fail(400,"VALIDATION_FAILED","Invalid request.");
 const len=Number(request.headers.get("content-length")??0);if(!Number.isFinite(len)||len<0||len>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await request.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}
 const id=match.operation.operationId;if(!obj(body)||!obj(body.content)||!validOperationalRequest("a67",id,body))return fail(400,"VALIDATION_FAILED","Template details are invalid.");
 const idem=validIdempotencyKey(request.headers.get("idempotency-key"));if(!idem)return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");
 const args={credentialValue,activity:"passive" as const,requestHeaders:request.headers};const session=await callAdmin({operation:"session",...args});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const actor=validateA1Session(session.json);if(!actor.ok||!actor.session.permissions.includes("notifications.templates.manage"))return fail(403,"FORBIDDEN","Template management permission is required.");
 if(id==="createNotificationTemplateVersion") {const current=await callAdmin({operation:"a7.getNotificationTemplate",params:match.params,...args});if(!current.ok||!validA67Response("getNotificationTemplate",200,current.json)||!obj(current.json)||!obj(current.json.data)||current.json.data.id!==match.params.templateId||!obj(current.json.data.availableActions)||!obj(current.json.data.availableActions.draftVersion)||current.json.data.availableActions.draftVersion.state!=="AVAILABLE"||!Array.isArray(current.json.data.availableActions.draftVersion.blockers)||current.json.data.availableActions.draftVersion.blockers.length!==0)return fail(403,"ACTION_BLOCKED","A new draft version is unavailable; reload the template.");}
 const result=await callAdmin({operation:`a7.${id}`,params:match.params,body:text,credentialValue,csrfToken:request.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:idem,activity:"interactive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,"UPSTREAM_UNREACHABLE","The outcome is unknown; check the template before retrying.");if(!validA67Response(id,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed.");return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE})}
 if(result.status!==201||!validA67Response(id,201,result.json)||!obj(result.json)||!obj(result.json.data)||!obj(result.json.meta))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed; check the template.");
 const d=result.json.data;if((id==="createNotificationTemplate"&&(d.templateKey!==body.templateKey||d.name!==body.name||d.category!==body.category||d.activeVersion!==null))||(id==="createNotificationTemplateVersion"&&d.id!==match.params.templateId)||!Array.isArray(d.versions))return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed; check the template.");
 const drafts=d.versions.filter((v:unknown)=>obj(v)&&v.status==="DRAFT"&&v.templateId===d.id&&v.createdByStaffId===actor.session.staffId&&v.approvalRequestId===null&&v.approvedByStaffId===null&&sameContent(v,body.content as Record<string,unknown>));if(drafts.length!==1)return fail(502,"INVALID_RESPONSE","The outcome could not be confirmed; check the template.");
 return NextResponse.json(result.json,{status:201,headers:NO_STORE});
}
