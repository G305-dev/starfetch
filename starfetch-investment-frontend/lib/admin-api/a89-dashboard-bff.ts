/** Isolated A8 dashboard read, never a generic reverse proxy. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial} from "@/lib/admin/host-policy";
import {NO_STORE,fail} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validDashboard89} from "./a89-dashboard-validation";
export async function handleA89Dashboard(request:NextRequest):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 if(request.method!=="GET")return fail(405,"METHOD_NOT_ALLOWED","Method not allowed.");
 if(request.nextUrl.search)return fail(400,"VALIDATION_FAILED","Dashboard does not accept query parameters.");
 if(process.env.ADMIN_DASHBOARD_ENABLED!=="approved-v1"||process.env.ADMIN_STAFF_GOVERNANCE_ENABLED!=="approved-v1"||!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","Dashboard integration is unavailable.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 const cookie=credentialCookieName("session"),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 const result=await callAdmin({operation:"a89.getDashboardSummary",credentialValue,activity:"passive",requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==="backend-unreachable"?504:502,"ADMIN_REQUEST_FAILED","The admin service could not complete the request.");
  if(result.upstream.status===401)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
  if(result.upstream.status===403)return fail(403,"FORBIDDEN","You are not authorized to view the dashboard.");
  if(result.upstream.status===503)return fail(503,"FEATURE_UNAVAILABLE","Dashboard integration is unavailable.");
  return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");}
 if(result.status!==200||!validDashboard89(result.json))return fail(502,"INVALID_RESPONSE","The service response could not be confirmed.");
 return NextResponse.json(result.json,{status:200,headers:NO_STORE});
}
