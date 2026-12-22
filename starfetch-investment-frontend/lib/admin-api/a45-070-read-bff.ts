/** Signed A4/A5 0.7.0 operational reads; deliberately excluded from inspection mode. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial} from "@/lib/admin/host-policy";
import {NO_STORE,fail} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {readPhaseGate} from "./a45-bff";
import {matchA45OpsRead} from "./operations-a45-070-read";
import {buildA45OpsReadQuery} from "./a45-070-read-query";
import {validOperationalResponse} from "./operational-contract-validate";
import {classifyA2Error} from "./a2-errors";
export async function handleA45OpsRead(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const matched=matchA45OpsRead(request.method,segments);if(!matched)return fail(404,"RESOURCE_NOT_FOUND","Unknown Admin operation");
 const {operation,params}=matched;
 if(!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration is not configured or enabled.");
 const gate=readPhaseGate("A5");if(!gate.enabled||gate.readOnly)return fail(503,"FEATURE_UNAVAILABLE","This operational read is unavailable.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 const query=buildA45OpsReadQuery(operation.contractId,request.nextUrl.searchParams);if(!query.ok)return fail(400,"VALIDATION_FAILED",query.reason);
 const result=await callAdmin({operation:operation.id,params,rawQuery:query.query,credentialValue,activity:"passive",requestHeaders:request.headers});
 if(!result.ok){
  if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,result.problem==="backend-unreachable"?"UPSTREAM_UNREACHABLE":"ADMIN_REQUEST_FAILED","The admin service could not complete the request.");
  if(!validOperationalResponse("a45",operation.contractId,result.upstream.status,result.upstream.json))return fail(502,"INVALID_RESPONSE","The service error response could not be confirmed.");
  return NextResponse.json({error:classifyA2Error(result.upstream.status,result.upstream.json)},{status:result.upstream.status,headers:NO_STORE});
 }
 if(result.status!==200||!validOperationalResponse("a45",operation.contractId,result.status,result.json))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 const data=(result.json as {data:Record<string,unknown>}).data;
 if(operation.contractId==="getWhtSchedule"){
  const search=new URLSearchParams(query.query);
  if(data.currency!==search.get("currency")||data.periodStart!==search.get("periodStart")||data.periodEnd!==search.get("periodEnd"))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 }
 if(operation.contractId==="getAccountBalanceContract"){
  if(!Array.isArray(data.balances)||(!data.viewerCanReadReservations&&Array.isArray(data.reservations)&&data.reservations.length>0))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
  for(const b of data.balances){
   if(!b||typeof b!=="object")return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
   for(const key of ["available","reserved","posted","postedPrincipal"]){
    const v=(b as Record<string,unknown>)[key] as {minor?:unknown;state?:unknown}|null;
    if(!v||(v.state==="UNKNOWN"&&v.minor!==null)||(v.state==="VERIFIED_ZERO"&&v.minor!=="0")||((v.state==="VERIFIED"||v.state==="LEDGER_ONLY")&&typeof v.minor!=="string"))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
   }
  }
 }
 if(params.accountId&&(typeof data.accountId!=="string"||data.accountId.toLowerCase()!==params.accountId))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 if(params.batchId&&(typeof data.id!=="string"||data.id.toLowerCase()!==params.batchId))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 return NextResponse.json(result.json,{status:200,headers:NO_STORE});
}
