/** Contract-bound signed reads; backend remains the authorization and KYC entitlement boundary. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial} from "@/lib/admin/host-policy";
import {NO_STORE,fail} from "./bff";
import {callAdmin,readReleaseGates,readSigningMaterial,readBackendBase} from "./upstream";
import {resolveClientIpFromHeaders} from "./client-ip";
import {credentialCookieName} from "./cookies";
import {validSchema67} from "./a67-schema-validate";
import {A89_READ_SCHEMAS,A89_REPORT_CATALOGUE} from "./a89-reads-contract";
import {matchA89Read,a89ReadQuery,type A89ReadId} from "./a89-reads";
const schemas=A89_READ_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>;
const row=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
export async function handleA89Read(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const denied=adminBffHostDenial(request.headers.get("host"),request.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const matched=matchA89Read(request.method,segments);if(!matched)return fail(404,"RESOURCE_NOT_FOUND","Unknown operation.");const {operation,params}=matched;
 if(!operation.flags.every(flag=>process.env[flag]==='approved-v1')||!readReleaseGates().ok||!readSigningMaterial().ok||!readBackendBase().ok)return fail(503,"FEATURE_UNAVAILABLE","This section is not available.");
 if(!resolveClientIpFromHeaders(request.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","The admin service could not complete the request.");
 const cookie=credentialCookieName('session'),credentialValue=cookie?request.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 const query=a89ReadQuery(operation,request.nextUrl.searchParams);if(query===null)return fail(400,"VALIDATION_FAILED","Invalid query parameters.");
 const result=await callAdmin({operation:`a89.read.${operation.operationId}` as A89ReadId,params,rawQuery:query,credentialValue,activity:'passive',requestHeaders:request.headers});
 if(!result.ok){if(!result.upstream)return fail(result.problem==='backend-unreachable'?504:502,'ADMIN_REQUEST_FAILED','The admin service could not complete the request.');
  const st=result.upstream.status;if(st===401)return fail(401,'UNAUTHENTICATED','Staff sign-in required.');if(st===403)return fail(403,'FORBIDDEN','Permission denied.');if(st===404)return fail(404,'RESOURCE_NOT_FOUND','Resource not found.');if(st===400)return fail(400,'VALIDATION_FAILED','Invalid request.');if(st===503)return fail(503,'FEATURE_UNAVAILABLE','This section is not available.');return fail(502,'INVALID_RESPONSE','The service response could not be confirmed.');}
 if(result.status!==200||!validSchema67(operation.response,result.json,0,schemas)||!row(result.json)||!row(result.json.data))return fail(502,'INVALID_RESPONSE','The service response could not be confirmed.');
 const data=result.json.data,expected=params.documentId??params.ticketId??params.exportId;
 if(expected&&['getDocument','getSupportTicket','getReportExport','getAuditExport'].includes(operation.operationId)&&(typeof data.id!=='string'||data.id.toLowerCase()!==expected))return fail(502,'INVALID_RESPONSE','The service response could not be confirmed.');
 if(operation.operationId==='getReportCatalogue'){
  const catalogue=A89_REPORT_CATALOGUE as unknown as Record<string,{columns:readonly string[];sourcePermission:string;maxRows:number}>;
  if(!Array.isArray(data.items)||data.items.length!==4||new Set(data.items.map(x=>row(x)?x.reportKey:null)).size!==4||data.items.some(x=>{if(!row(x)||typeof x.reportKey!=='string'||!Object.hasOwn(catalogue,x.reportKey))return true;const official=catalogue[x.reportKey];return x.sourcePermission!==official.sourcePermission||x.maxRows!==official.maxRows||JSON.stringify(x.columns)!==JSON.stringify(official.columns)}))return fail(502,'INVALID_RESPONSE','The report catalogue could not be confirmed.');
 }
 if(operation.operationId==='getSettings'){
  if(!row(data.floors)||!row(data.security)||!row(data.security.settings)||data.floors.mfaRequired!==true||data.floors.maxConcurrentSessions!==1||data.floors.idleTimeoutMinutesMax!==15||data.floors.absoluteTimeoutHoursMax!==8)return fail(502,'INVALID_RESPONSE','Settings safety floors could not be confirmed.');
 }
 if(operation.operationId==='getReportExport'&&data.kind!=='REPORT'||operation.operationId==='getAuditExport'&&data.kind!=='AUDIT')return fail(502,'INVALID_RESPONSE','The service response could not be confirmed.');
 // The contract allows audit details and export parameter objects to contain arbitrary keys.
 // They are not rendered here; do not forward unbounded backend objects to the browser.
 if(operation.operationId==='listAuditLogs'&&Array.isArray(data.items)){
  const safeItems=data.items.map(item=>row(item)?{...item,details:null}:item);
  return NextResponse.json({...result.json,data:{...data,items:safeItems}},{status:200,headers:NO_STORE});
 }
 if((operation.operationId==='getReportExport'||operation.operationId==='getAuditExport')&&row(data.parameters)){
  const safe:Record<string,string>={};for(const key of ['from','to','action','actorStaffId']){const v=data.parameters[key];if(typeof v==='string'&&v.length<=100&&!/[\u0000-\u001f\u007f]/.test(v))safe[key]=v}
  return NextResponse.json({...result.json,data:{...data,parameters:safe}},{status:200,headers:NO_STORE});
 }
 return NextResponse.json(result.json,{status:200,headers:NO_STORE});
}
