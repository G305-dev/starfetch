/** Staff-only A7 read pipeline. No writes, dispatch, investor routes or publication. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial} from "@/lib/admin/host-policy";
import {NO_STORE,fail} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {matchA7Read} from "./operations-a7-read";
import {buildA67Query} from "./a67-query";
import {validA67Response} from "./a67-response-semantics";
import {classifyA2Error} from "./a2-errors";
export async function handleA7Read(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const matched=matchA7Read(request.method,segments);if(!matched)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation");
 const {operation,params}=matched;
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 const feature=operation.feature;
 if(process.env.ADMIN_STAFF_GOVERNANCE_ENABLED!=="approved-v1"||process.env.ADMIN_NOTIFICATIONS_ENABLED!=="approved-v1"||(feature==="CAMPAIGNS"&&process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1"))return NextResponse.json({error:{code:"FEATURE_UNAVAILABLE",message:"This section is not available.",context:{feature}}},{status:503,headers:NO_STORE});
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 const query=buildA67Query(operation.operationId,request.nextUrl.searchParams);if(!query.ok)return fail(400,"VALIDATION_FAILED",query.reason);
 const result=await callAdmin({operation:`a7.${operation.operationId}`,params,rawQuery:query.query,credentialValue,activity:"passive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The admin service could not complete the request.");
  if(!validA67Response(operation.operationId,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");
  return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE});}
 if(result.status!==200||!validA67Response(operation.operationId,result.status,result.json))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 const data=(result.json as {data:Record<string,unknown>}).data;
 const id=params.templateId??params.deliveryId??params.requestId??params.campaignId;
 if(id){const actual=operation.operationId.endsWith("AudiencePreview")?data.requestId:data.id;if(typeof actual!=="string"||actual.toLowerCase()!==id)return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");}
 return NextResponse.json(result.json,{status:200,headers:NO_STORE});
}
