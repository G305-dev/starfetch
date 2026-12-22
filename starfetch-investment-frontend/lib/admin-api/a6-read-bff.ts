/** Read-only A6 signed pipeline. The existing financial inspection allowlist is unchanged. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial} from "@/lib/admin/host-policy";
import {NO_STORE,fail} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {readPhaseGate} from "./a45-bff";
import {matchA6ReadRoute} from "./operations-a6";
import {buildA67Query} from "./a67-query";
import {validA67Response} from "./a67-response-semantics";
import {classifyA2Error} from "./a2-errors";
export async function handleA6Read(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);
 if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const matched=matchA6ReadRoute(request.method,segments);
 if(!matched)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation");
 const {operation,params}=matched;
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 const gate=readPhaseGate(operation.gate);
 if(!gate.enabled||gate.readOnly)return NextResponse.json({error:{code:"FEATURE_UNAVAILABLE",message:"This financial read is unavailable.",context:{feature:operation.gate==="A4"?"PRODUCTS_INVESTMENTS":"FINANCIAL_LEDGER"}}},{status:503,headers:NO_STORE});
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 const cookieName=credentialCookieName("session"),credentialValue=cookieName?request.cookies.get(cookieName)?.value:undefined;
 if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 const query=buildA67Query(operation.contractId,request.nextUrl.searchParams);
 if(!query.ok)return fail(400,"VALIDATION_FAILED",query.reason);
 const result=await callAdmin({operation:operation.id,params,rawQuery:query.query,credentialValue,activity:"passive",requestHeaders:request.headers});
 if(!result.ok){
  if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The admin service could not complete the request.");
  if(!validA67Response(operation.contractId,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");
  const view=classifyA2Error(result.upstream.status,result.upstream.json);
  return NextResponse.json({error:view},{status:result.upstream.status,headers:NO_STORE});
 }
 if(result.status!==200||!validA67Response(operation.contractId,result.status,result.json))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 if(operation.contractId==="getAccountBalances"){
  const data=(result.json as {data:{accountId:string}}).data;
  if(data.accountId.toLowerCase()!==params.accountId)return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 }
 return NextResponse.json(result.json,{status:result.status,headers:NO_STORE});
}
