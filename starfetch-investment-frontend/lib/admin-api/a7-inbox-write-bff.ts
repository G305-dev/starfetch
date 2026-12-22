/** Owner-scoped mark-read only; CSRF protected, no body, no idempotency or step-up. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial,STAFF_CSRF_HEADER} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {A7_STAFF_MARK_READ,matchA7StaffMarkRead} from "./a7-inbox-write";
import {validA67Response} from "./a67-response-semantics";
import {classifyA2Error} from "./a2-errors";
export async function handleA7StaffMarkRead(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const params=matchA7StaffMarkRead(request.method,segments);if(!params)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation");
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 if(process.env.ADMIN_STAFF_GOVERNANCE_ENABLED!=="approved-v1"||process.env.ADMIN_NOTIFICATIONS_ENABLED!=="approved-v1")return NextResponse.json({error:{code:"FEATURE_UNAVAILABLE",message:"This section is not available.",context:{feature:"NOTIFICATIONS"}}},{status:503,headers:NO_STORE});
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 if(!sameOrigin(request))return fail(403,"ORIGIN_REJECTED","Invalid request origin.");
 if(csrfVerdict(request)!=="ok")return fail(403,"CSRF_REJECTED","Security token required.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(request.nextUrl.search||request.headers.has("idempotency-key")||request.headers.has("if-match")||request.headers.has("x-sf-step-up"))return fail(400,"VALIDATION_FAILED","Unexpected query or header.");
 if((Number(request.headers.get("content-length"))||0)>0||(await request.text()).length>0)return fail(400,"VALIDATION_FAILED","This operation takes no body.");
 const result=await callAdmin({operation:A7_STAFF_MARK_READ,params,credentialValue,csrfToken:request.headers.get(STAFF_CSRF_HEADER)??undefined,activity:"interactive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The admin service could not complete the request.");
  if(!validA67Response("markStaffInboxRead",result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");
  return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE});}
 if(result.status!==200||!validA67Response("markStaffInboxRead",result.status,result.json))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 const data=(result.json as {data:{id:string;read:boolean}}).data;if(data.id.toLowerCase()!==params.messageId||data.read!==true)return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 return NextResponse.json(result.json,{status:200,headers:NO_STORE});
}
